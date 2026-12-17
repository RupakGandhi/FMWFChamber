import { copyMailConfig } from "../shared/programMail";
import { eq, and, desc, asc, sql, inArray, gte, isNull, lt, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql, { TypeCastField, TypeCastNext } from "mysql2";
import {
  InsertUser, users, User, systemSettings,
  programs, InsertProgram, Program,
  applications, InsertApplication, Application,
  reviewers, InsertReviewer, Reviewer,
  reviewerAssignments, InsertReviewerAssignment,
  scores, InsertScore, Score,
  emailLogs, InsertEmailLog,
  applicationDocuments, InsertApplicationDocument, ApplicationDocument,
  reviewerReminders, InsertReviewerReminder,
  archives, InsertArchive,
  checkins, InsertCheckin,
  applicantFlags, InsertApplicantFlag,
  waitlist, InsertWaitlist,
  participantForms, InsertParticipantForm,
  awardWins, InsertAwardWin,
  staffEditDrafts,
  applicationFiles,
  applicationDrafts, ApplicationDraft
} from "../drizzle/schema";
import { TRPCError } from "@trpc/server";
import { ENV } from './_core/env';
import { nanoid } from 'nanoid';

// Columns declared as json() in drizzle/schema.ts. Real MySQL auto-parses its
// native JSON type, but some MySQL-compatible hosts (e.g. MariaDB, where JSON
// is just a LONGTEXT alias) never report the column as JSON at the protocol
// level, so mysql2's built-in auto-parsing never triggers and these columns
// come back as raw strings. Force-parse them here by column name so program
// configuration and application data hydrate into objects on every host.
const JSON_COLUMN_NAMES = new Set([
  "formConfig", "scoringConfig", "emailConfig", "settings",
  "formData", "criteriaScores", "questionComments", "calendarSettings", "value", "data", "attendees", "payload",
]);

function parseJsonColumn(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// Defense in depth: the typeCast above has proven unreliable on Hostinger's
// production MySQL/MariaDB under Drizzle's prepared-statement query path
// (works in isolated scripts, not through the live pooled app connection —
// root cause not fully pinned down). Explicitly re-hydrate JSON columns here
// on every row so program/application data is correct regardless of what the
// driver already did.
function hydrateJsonFields<T extends Record<string, unknown>>(row: T, fields: readonly string[]): T {
  for (const field of fields) {
    const value = row[field];
    if (typeof value === "string") {
      try {
        (row as Record<string, unknown>)[field] = JSON.parse(value);
      } catch {
        // leave as-is if it doesn't parse
      }
    }
  }
  return row;
}

function hydrateJsonRows<T extends Record<string, unknown>>(rows: T[], fields: readonly string[]): T[] {
  for (const row of rows) hydrateJsonFields(row, fields);
  return rows;
}

const PROGRAM_JSON_FIELDS = ["formConfig", "scoringConfig", "emailConfig", "settings"] as const;
const APPLICATION_JSON_FIELDS = ["formData"] as const;
const SCORE_JSON_FIELDS = ["criteriaScores", "questionComments"] as const;
const ARCHIVE_JSON_FIELDS = ["data"] as const;
const PARTICIPANT_FORM_JSON_FIELDS = ["attendees"] as const;
const USER_JSON_FIELDS = ["calendarSettings"] as const;
const STAFF_DRAFT_JSON_FIELDS = ["payload"] as const;

let _db: ReturnType<typeof drizzle> | null = null;

function createDb(): ReturnType<typeof drizzle> | null {
  if (!process.env.DATABASE_URL) return null;
  try {
    const pool = mysql.createPool({
      uri: process.env.DATABASE_URL,
      // Bound how long a single connection attempt can hang before mysql2
      // gives up, so a slow/unavailable DB fails fast instead of holding a
      // request (and the process's small connection pool) open indefinitely.
      // Kept well under the 20s ceiling users were seeing in practice.
      connectTimeout: 8000,
      connectionLimit: 10,
      waitForConnections: true,
      queueLimit: 0,
      // Keep pooled TCP connections alive so the shared-host MySQL/network
      // layer doesn't silently drop them during idle periods, which would
      // otherwise surface as a hang on the next request's first query.
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      typeCast(field: TypeCastField, next: TypeCastNext) {
        if (JSON_COLUMN_NAMES.has(field.name)) {
          return parseJsonColumn(field.string());
        }
        return next();
      },
    });
    // mysql2's Pool is an EventEmitter; a background connection error (e.g.
    // the shared host resetting an idle TCP connection) that nothing listens
    // for is an unhandled 'error' event, which Node treats as fatal and
    // crashes the whole process — killing every in-flight request regardless
    // of route, not just whichever one triggered it. Log and let the pool
    // recover instead.
    pool.on("error", (error) => {
      console.error("[Database] Pool error:", error);
    });
    return drizzle(pool);
  } catch (error) {
    console.warn("[Database] Failed to connect:", error);
    return null;
  }
}

export async function getDb() {
  if (!_db) {
    _db = createDb();
  }
  return _db;
}

// Establish the pool at process startup rather than lazily on the first
// incoming request. Without this, whichever request happens to arrive first
// after a cold process start (e.g. after Hostinger's lsnode recycles an idle
// process) pays the full connection-setup cost inline and can exceed a tight
// client/proxy timeout — this has been observed as intermittent request
// failures on random routes, not any specific endpoint.
export function warmDb(): void {
  if (!_db) {
    _db = createDb();
  }
}

// User queries
export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }
  try {
    const values: InsertUser = { openId: user.openId };
    const updateSet: Record<string, unknown> = {};
    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];
    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };
    textFields.forEach(assignNullable);
    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = 'admin';
      updateSet.role = 'admin';
    }
    if (!values.lastSignedIn) {
      values.lastSignedIn = new Date();
    }
    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }
    await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

// Explicit grants are tied to an immutable staff identity. A generic user or a
// previous account with the same username must never inherit dashboard access.
const staffGrantKey = (openId: string) => `staff.viewOnly:${openId}`;

async function withStaffAccess(database: ReturnType<typeof drizzle>, row: User | undefined) {
  if (!row) return undefined;
  const user = hydrateJsonFields(row, USER_JSON_FIELDS);
  if (user.loginMethod !== "native" || user.role !== "user") return user;
  const [grant] = await database.select({ id: systemSettings.id }).from(systemSettings)
    .where(eq(systemSettings.key, staffGrantKey(user.openId))).limit(1);
  return { ...user, viewOnly: !!grant };
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return withStaffAccess(db, result[0]);
}

export async function getUserByUsername(username: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.username, username)).limit(1);
  return withStaffAccess(db, result[0]);
}

export async function listNativeStaffUsers() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      role: users.role,
      viewOnly: sql<boolean>`${users.role} = 'user' AND ${systemSettings.id} IS NOT NULL`.mapWith(Boolean),
      isActive: users.isActive,
      mustChangePassword: users.mustChangePassword,
      failedLoginAttempts: users.failedLoginAttempts,
      lockedUntil: users.lockedUntil,
      passwordUpdatedAt: users.passwordUpdatedAt,
      lastSignedIn: users.lastSignedIn,
      createdAt: users.createdAt,
    })
    .from(users)
    .leftJoin(systemSettings, eq(systemSettings.key, sql`CONCAT('staff.viewOnly:', ${users.openId})`))
    .where(eq(users.loginMethod, "native"))
    .orderBy(asc(users.name), asc(users.username));
}

export async function createNativeStaffUser(input: {
  username: string;
  passwordHash: string;
  name: string;
  email: string;
  role: "admin" | "user";
  mustChangePassword?: boolean;
  viewOnly?: boolean;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const openId = `native:${nanoid(32)}`;
  return db.transaction(async tx => {
    const result = await tx.insert(users).values({
      openId,
      username: input.username,
      passwordHash: input.passwordHash,
      name: input.name,
      email: input.email,
      loginMethod: "native",
      role: input.viewOnly ? "user" : input.role,
      isActive: true,
      mustChangePassword: input.mustChangePassword ?? true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      passwordUpdatedAt: new Date(),
      lastSignedIn: new Date("2000-01-01T00:00:00.000Z"),
    });
    if (input.viewOnly) {
      await tx.insert(systemSettings).values({ key: staffGrantKey(openId), value: true });
    }
    return result[0].insertId;
  });
}

export async function updateNativeStaffUser(id: number, values: Partial<InsertUser>) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");
  await database.update(users).set(values).where(and(eq(users.id, id), eq(users.loginMethod, "native")));
}

type StaffChange =
  | { action: "delete" }
  | { action: "update"; name: string; email: string; isActive: boolean; viewOnly?: boolean };

export async function changeStaffAccount(actor: User, id: number, change: StaffChange) {
  const database = await getDb();
  if (!database) throw new Error("Database not available");
  await database.transaction(async tx => {
    // Lock the same set in the same order for simultaneous removals or demotions.
    const staff = await tx.select({
      id: users.id, openId: users.openId, role: users.role, isActive: users.isActive,
      mustChangePassword: users.mustChangePassword,
    }).from(users).where(eq(users.loginMethod, "native")).orderBy(asc(users.id)).for("update");
    const admins = staff.filter(account => account.role === "admin" && account.isActive);
    if (actor.loginMethod === "native" && !admins.some(a => a.id === actor.id && !a.mustChangePassword)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Administrator access required." });
    }
    const target = staff.find(account => account.id === id);
    if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Staff account not found." });
    const removingAccess = change.action === "delete" || !change.isActive || change.viewOnly;
    if (removingAccess && (actor.id === id || target.openId === ENV.ownerOpenId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot remove access for this administrator." });
    }
    if (removingAccess && target.role === "admin" && target.isActive && admins.length <= 1) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "At least one active administrator is required." });
    }
    const key = staffGrantKey(target.openId);
    if (change.action === "delete") {
      await tx.delete(systemSettings).where(eq(systemSettings.key, key));
      await tx.delete(users).where(eq(users.id, id));
      return;
    }

    const { action, viewOnly, ...profile } = change;
    await tx.update(users).set({
      ...profile,
      role: viewOnly === undefined ? target.role : viewOnly ? "user" : "admin",
    }).where(eq(users.id, id));
    if (viewOnly === true) {
      await tx.insert(systemSettings).values({ key, value: true }).onDuplicateKeyUpdate({ set: { value: true } });
    } else if (viewOnly === false) {
      await tx.delete(systemSettings).where(eq(systemSettings.key, key));
    }
  });
}

// Program queries
export async function createProgram(program: InsertProgram) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(programs).values(program);
  return result[0].insertId;
}

export async function updateProgram(id: number, data: Partial<InsertProgram>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(programs).set(data).where(eq(programs.id, id));
}

/**
 * Save staff edits and advance the program's revision. When expectedRevision is given the
 * write only happens if nobody else saved first; returns false in that case.
 */
export async function saveProgramEdits(id: number, data: Partial<InsertProgram>, expectedRevision?: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const target = expectedRevision === undefined
    ? eq(programs.id, id)
    : and(eq(programs.id, id), eq(programs.revision, expectedRevision));
  const [result] = await db.update(programs)
    .set({ ...data, revision: sql`${programs.revision} + 1` })
    .where(target);
  return (result as unknown as { affectedRows: number }).affectedRows > 0;
}

export async function getPrograms(status?: string) {
  const db = await getDb();
  if (!db) return [];
  const rows = status
    ? await db.select().from(programs).where(eq(programs.status, status as any)).orderBy(desc(programs.year), asc(programs.name))
    : await db.select().from(programs).orderBy(desc(programs.year), asc(programs.name));
  return hydrateJsonRows(rows, PROGRAM_JSON_FIELDS);
}

export async function getProgramById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(programs).where(eq(programs.id, id)).limit(1);
  return result[0] ? hydrateJsonFields(result[0], PROGRAM_JSON_FIELDS) : undefined;
}

export async function getProgramBySlug(slug: string) {
  const db = await getDb();
  if (!db) return undefined;
  // Try exact match first
  const result = await db.select().from(programs).where(eq(programs.slug, slug)).limit(1);
  if (result[0]) return hydrateJsonFields(result[0], PROGRAM_JSON_FIELDS);
  // Fallback: try word-based fuzzy match (e.g., "military-appreciation-2026" matches "military-appreciation-night-2026")
  const allPrograms = hydrateJsonRows(await db.select().from(programs), PROGRAM_JSON_FIELDS);
  const inputWords = slug.split('-').filter(w => w.length > 2);
  const match = allPrograms.find(p => {
    const slugWords = p.slug.split('-');
    return inputWords.every(w => slugWords.includes(w));
  });
  return match;
}

export async function duplicateProgram(id: number, newYear: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const original = await getProgramById(id);
  if (!original) throw new Error("Program not found");
  const newSlug = `${original.slug.replace(/-\d{4}$/, '')}-${newYear}`;
  const newProgram: InsertProgram = {
    name: original.name.replace(/\d{4}/, String(newYear)),
    slug: newSlug,
    description: original.description,
    programType: original.programType,
    status: 'draft',
    year: newYear,
    formConfig: original.formConfig,
    scoringConfig: original.scoringConfig,
    emailConfig: copyMailConfig(original.emailConfig),
    settings: original.settings,
  };
  return createProgram(newProgram);
}

/** An independent copy of a program's setup. Applications, scores and links are not copied. */
export async function copyProgram(id: number, copy: { name: string; slug: string; year: number; createdBy?: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const original = await getProgramById(id);
  if (!original) throw new Error("Program not found");
  const clone = <T>(value: T): T => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
  const settings = clone(original.settings);
  if (settings) settings.ticketThresholdNotificationSent = false;
  return createProgram({
    name: copy.name,
    slug: copy.slug,
    description: original.description,
    programType: original.programType,
    status: 'draft',
    year: copy.year,
    formConfig: clone(original.formConfig),
    scoringConfig: clone(original.scoringConfig),
    emailConfig: copyMailConfig(clone(original.emailConfig)),
    settings,
    createdBy: copy.createdBy,
  });
}

// Application queries
export async function createApplication(application: Omit<InsertApplication, 'applicationNumber' | 'participantAccessToken'>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const appNumber = `APP-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;
  const participantAccessToken = nanoid(40);
  const result = await db.insert(applications).values({
    ...application,
    applicationNumber: appNumber,
    participantAccessToken,
  });
  return { id: result[0].insertId, applicationNumber: appNumber, participantAccessToken };
}

export async function getApplicationsByProgram(programId: number, status?: string) {
  const db = await getDb();
  if (!db) return [];
  const rows = status
    ? await db.select().from(applications)
        .where(and(eq(applications.programId, programId), eq(applications.status, status as any)))
        .orderBy(desc(applications.submittedAt))
    : await db.select().from(applications)
        .where(eq(applications.programId, programId))
        .orderBy(desc(applications.submittedAt));
  return hydrateJsonRows(rows, APPLICATION_JSON_FIELDS);
}

export async function getApplicationById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(applications).where(eq(applications.id, id)).limit(1);
  return result[0] ? hydrateJsonFields(result[0], APPLICATION_JSON_FIELDS) : undefined;
}

export async function getApplicationByParticipantToken(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(applications)
    .where(eq(applications.participantAccessToken, token))
    .limit(1);
  return result[0] ? hydrateJsonFields(result[0], APPLICATION_JSON_FIELDS) : undefined;
}

export async function updateApplication(id: number, data: Partial<InsertApplication>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(applications).set(data).where(eq(applications.id, id));
}

export async function updateApplicationScores(applicationId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const appScores = await db.select().from(scores).where(eq(scores.applicationId, applicationId));
  if (appScores.length === 0) return;
  const totalScores = appScores.map(s => parseFloat(s.totalScore || '0'));
  const avgScore = totalScores.reduce((a, b) => a + b, 0) / totalScores.length;
  const sumScore = totalScores.reduce((a, b) => a + b, 0);
  await db.update(applications).set({
    averageScore: String(avgScore.toFixed(2)),
    totalScore: String(sumScore.toFixed(2)),
    reviewCount: appScores.length
  }).where(eq(applications.id, applicationId));
}

export async function rankApplicationsByProgram(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(applications).set({ rank: null })
    .where(and(eq(applications.programId, programId), eq(applications.eligibilityStatus, 'ineligible')));
  const apps = await db.select().from(applications)
    .where(and(eq(applications.programId, programId), ne(applications.eligibilityStatus, 'ineligible')))
    .orderBy(desc(applications.averageScore));
  for (let i = 0; i < apps.length; i++) {
    await db.update(applications).set({ rank: i + 1 }).where(eq(applications.id, apps[i].id));
  }
}

// Reviewer queries
// One optional setting per reviewer keeps classifications independent from
// application permissions. Existing reviewers without a setting have no teams.
const reviewerTeamsKey = (id: number) => `reviewer.teams:${id}`;
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>["transaction"]>[0]>[0];

async function saveReviewerTeams(tx: Transaction, id: number, teams: string[]) {
  const key = reviewerTeamsKey(id);
  if (!teams.length) {
    await tx.delete(systemSettings).where(eq(systemSettings.key, key));
    return;
  }
  await tx.insert(systemSettings).values({ key, value: teams })
    .onDuplicateKeyUpdate({ set: { value: teams } });
}

export async function createReviewer(input: Omit<InsertReviewer, 'accessToken'> & { teams?: string[] }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const { teams, ...reviewer } = input;
  const accessToken = nanoid(32);
  return db.transaction(async tx => {
    const [result] = await tx.insert(reviewers).values({ ...reviewer, accessToken });
    if (teams?.length) await saveReviewerTeams(tx, result.insertId, teams);
    return { id: result.insertId, accessToken };
  });
}

export async function getReviewers() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ reviewer: reviewers, membership: systemSettings.value })
    .from(reviewers)
    .leftJoin(systemSettings, eq(systemSettings.key, sql`CONCAT('reviewer.teams:', ${reviewers.id})`))
    .where(eq(reviewers.isActive, true)).orderBy(asc(reviewers.name));
  return rows.map(({ reviewer, membership }) => {
    const teams = typeof membership === 'string' ? parseJsonColumn(membership) : membership;
    return { ...reviewer, teams: Array.isArray(teams) ? teams.filter((t): t is string => typeof t === "string") : [] };
  });
}

export async function getReviewerByToken(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(reviewers)
    .where(and(eq(reviewers.accessToken, token), eq(reviewers.isActive, true)))
    .limit(1);
  if (result[0]) {
    await db.update(reviewers).set({ lastAccessedAt: new Date() }).where(eq(reviewers.id, result[0].id));
  }
  return result[0];
}

export async function getReviewerById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(reviewers).where(eq(reviewers.id, id)).limit(1);
  return result[0];
}

export async function updateReviewer(id: number, data: Partial<InsertReviewer> & { teams?: string[] }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const { teams, ...profile } = data;
  await db.transaction(async tx => {
    const [reviewer] = await tx.select({ id: reviewers.id }).from(reviewers)
      .where(eq(reviewers.id, id)).for("update");
    if (!reviewer) throw new TRPCError({ code: "NOT_FOUND", message: "Reviewer not found." });
    if (Object.keys(profile).length) await tx.update(reviewers).set(profile).where(eq(reviewers.id, id));
    if (teams !== undefined) await saveReviewerTeams(tx, id, teams);
  });
}

export async function deleteReviewer(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.transaction(async tx => {
    await tx.select({ id: reviewers.id }).from(reviewers).where(eq(reviewers.id, id)).for("update");
    await tx.delete(reviewerAssignments).where(eq(reviewerAssignments.reviewerId, id));
    await tx.delete(systemSettings).where(eq(systemSettings.key, reviewerTeamsKey(id)));
    await tx.delete(reviewers).where(eq(reviewers.id, id));
  });
}

// Assignment queries
export async function assignReviewerToApplication(assignment: InsertReviewerAssignment) {
  const result = await bulkAssignReviewers(assignment.programId, [assignment.applicationId], [assignment.reviewerId], assignment);
  return result.assignmentId;
}

export async function getAssignmentsByReviewer(reviewerId: number, programId?: number) {
  const db = await getDb();
  if (!db) return [];
  if (programId) {
    return db.select().from(reviewerAssignments)
      .where(and(eq(reviewerAssignments.reviewerId, reviewerId), eq(reviewerAssignments.programId, programId)))
      .orderBy(asc(reviewerAssignments.status));
  }
  return db.select().from(reviewerAssignments)
    .where(eq(reviewerAssignments.reviewerId, reviewerId))
    .orderBy(asc(reviewerAssignments.status));
}

export async function getAssignmentsByApplication(applicationId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(reviewerAssignments)
    .where(eq(reviewerAssignments.applicationId, applicationId));
}

export async function updateAssignment(id: number, data: Partial<InsertReviewerAssignment>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(reviewerAssignments).set(data).where(eq(reviewerAssignments.id, id));
}

export async function bulkAssignReviewers(
  programId: number,
  applicationIds: number[],
  reviewerIds: number[],
  singleAssignment?: InsertReviewerAssignment,
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const apps = Array.from(new Set(applicationIds));
  const members = Array.from(new Set(reviewerIds));
  if (!apps.length || !members.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Select at least one application and one reviewer." });

  return db.transaction(async tx => {
    // Both assignment entry points lock the same program before reading existing
    // pairs. A retry sees the previous transaction's committed work.
    const [program] = await tx.select({ id: programs.id, name: programs.name, slug: programs.slug, programType: programs.programType, emailConfig: programs.emailConfig })
      .from(programs).where(eq(programs.id, programId)).for("update");
    if (!program) throw new TRPCError({ code: "NOT_FOUND", message: "Program not found." });

    const matchingApps = await tx.select({ id: applications.id }).from(applications)
      .where(and(eq(applications.programId, programId), inArray(applications.id, apps))).orderBy(asc(applications.id)).for("update");
    if (matchingApps.length !== apps.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Every selected application must belong to this program." });

    const activeReviewers = await tx.select({ id: reviewers.id, name: reviewers.name, email: reviewers.email, accessToken: reviewers.accessToken })
      .from(reviewers).where(and(inArray(reviewers.id, members), eq(reviewers.isActive, true))).orderBy(asc(reviewers.id)).for("update");
    if (activeReviewers.length !== members.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Every selected reviewer must exist and be active." });

    const existing = await tx.select({ id: reviewerAssignments.id, applicationId: reviewerAssignments.applicationId, reviewerId: reviewerAssignments.reviewerId })
      .from(reviewerAssignments).where(and(inArray(reviewerAssignments.applicationId, apps), inArray(reviewerAssignments.reviewerId, members)));
    const existingPairs = new Set(existing.map(row => `${row.applicationId}:${row.reviewerId}`));
    const newRows: InsertReviewerAssignment[] = [];
    const recipients = [];
    for (const reviewer of activeReviewers) {
      const start = newRows.length;
      for (const applicationId of apps) {
        if (!existingPairs.has(`${applicationId}:${reviewer.id}`)) {
          newRows.push({ ...singleAssignment, programId, applicationId, reviewerId: reviewer.id });
        }
      }
      const applicationCount = newRows.length - start;
      if (applicationCount) recipients.push({ ...reviewer, applicationCount });
    }

    // A single-assignment caller receives the existing ID on repeated requests.
    let assignmentId = existing[0]?.id;
    for (let offset = 0; offset < newRows.length; offset += 1000) {
      const result = await tx.insert(reviewerAssignments).values(newRows.slice(offset, offset + 1000));
      assignmentId ??= result[0].insertId;
    }
    return { count: newRows.length, assignmentId, program: hydrateJsonFields(program, ["emailConfig"]), recipients };
  });
}

export async function unassignReviewerFromApplication(reviewerId: number, applicationId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(reviewerAssignments)
    .where(and(
      eq(reviewerAssignments.reviewerId, reviewerId),
      eq(reviewerAssignments.applicationId, applicationId)
    ));
}

export async function bulkUnassignReviewers(applicationIds: number[], reviewerIds: number[]) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  let count = 0;
  for (const appId of applicationIds) {
    for (const revId of reviewerIds) {
      await db.delete(reviewerAssignments)
        .where(and(
          eq(reviewerAssignments.reviewerId, revId),
          eq(reviewerAssignments.applicationId, appId)
        ));
      count++;
    }
  }
  return count;
}

// Reassign reviewer - move assignment from one reviewer to another
export async function reassignReviewer(applicationId: number, fromReviewerId: number, toReviewerId: number, programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  // Check if the target reviewer is already assigned
  const existingAssignment = await db.select().from(reviewerAssignments)
    .where(and(
      eq(reviewerAssignments.applicationId, applicationId),
      eq(reviewerAssignments.reviewerId, toReviewerId)
    ))
    .limit(1);
  
  if (existingAssignment.length > 0) {
    throw new Error("Target reviewer is already assigned to this application");
  }
  
  // Remove the old assignment
  await db.delete(reviewerAssignments)
    .where(and(
      eq(reviewerAssignments.reviewerId, fromReviewerId),
      eq(reviewerAssignments.applicationId, applicationId)
    ));
  
  // Create the new assignment
  await db.insert(reviewerAssignments).values({
    reviewerId: toReviewerId,
    applicationId,
    programId,
    status: 'pending',
  });
  
  return true;
}

// Bulk reassign - move multiple applications from one reviewer to another
export async function bulkReassignReviewer(
  applicationIds: number[], 
  fromReviewerId: number, 
  toReviewerId: number, 
  programId: number
): Promise<{ success: number; skipped: number; errors: string[] }> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  let success = 0;
  let skipped = 0;
  const errors: string[] = [];
  
  for (const applicationId of applicationIds) {
    try {
      // Check if the from reviewer is actually assigned
      const fromAssignment = await db.select().from(reviewerAssignments)
        .where(and(
          eq(reviewerAssignments.applicationId, applicationId),
          eq(reviewerAssignments.reviewerId, fromReviewerId)
        ))
        .limit(1);
      
      if (fromAssignment.length === 0) {
        skipped++;
        continue; // Skip if not assigned
      }
      
      // Check if the target reviewer is already assigned
      const existingAssignment = await db.select().from(reviewerAssignments)
        .where(and(
          eq(reviewerAssignments.applicationId, applicationId),
          eq(reviewerAssignments.reviewerId, toReviewerId)
        ))
        .limit(1);
      
      if (existingAssignment.length > 0) {
        skipped++;
        continue; // Skip if already assigned
      }
      
      // Remove the old assignment
      await db.delete(reviewerAssignments)
        .where(and(
          eq(reviewerAssignments.reviewerId, fromReviewerId),
          eq(reviewerAssignments.applicationId, applicationId)
        ));
      
      // Create the new assignment
      await db.insert(reviewerAssignments).values({
        reviewerId: toReviewerId,
        applicationId,
        programId,
        status: 'pending',
      });
      
      success++;
    } catch (error) {
      errors.push(`Application ${applicationId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
  
  return { success, skipped, errors };
}

// Score queries
export async function submitScore(score: InsertScore) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const existing = await db.select().from(scores)
    .where(and(eq(scores.applicationId, score.applicationId), eq(scores.reviewerId, score.reviewerId)))
    .limit(1);
  if (existing.length > 0) {
    await db.update(scores).set({ ...score, updatedAt: new Date() }).where(eq(scores.id, existing[0].id));
    await db.update(reviewerAssignments).set({ status: 'completed', completedAt: new Date() })
      .where(and(
        eq(reviewerAssignments.applicationId, score.applicationId),
        eq(reviewerAssignments.reviewerId, score.reviewerId)
      ));
    await updateApplicationScores(score.applicationId);
    return existing[0].id;
  }
  const result = await db.insert(scores).values(score);
  // Update assignment status
  await db.update(reviewerAssignments).set({ status: 'completed', completedAt: new Date() })
    .where(and(
      eq(reviewerAssignments.applicationId, score.applicationId),
      eq(reviewerAssignments.reviewerId, score.reviewerId)
    ));
  // Update application scores
  await updateApplicationScores(score.applicationId);
  return result[0].insertId;
}

export async function getScoresByApplication(applicationId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(scores).where(eq(scores.applicationId, applicationId));
  return hydrateJsonRows(rows, SCORE_JSON_FIELDS);
}

export async function getScoreByReviewerAndApplication(reviewerId: number, applicationId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(scores)
    .where(and(eq(scores.reviewerId, reviewerId), eq(scores.applicationId, applicationId)))
    .limit(1);
  return result[0] ? hydrateJsonFields(result[0], SCORE_JSON_FIELDS) : undefined;
}

// Email log queries
export async function logEmail(log: InsertEmailLog) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(emailLogs).values(log);
  return result[0].insertId;
}

export async function updateEmailLog(id: number, data: Partial<InsertEmailLog>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(emailLogs).set(data).where(eq(emailLogs.id, id));
}

// Export helpers
export async function getApplicationsForExport(programId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(applications)
    .where(eq(applications.programId, programId))
    .orderBy(asc(applications.rank), desc(applications.averageScore));
  return hydrateJsonRows(rows, APPLICATION_JSON_FIELDS);
}

export async function getScoresForExport(programId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({
    applicationId: scores.applicationId,
    applicationNumber: applications.applicationNumber,
    applicantName: applications.applicantName,
    reviewerId: scores.reviewerId,
    reviewerName: reviewers.name,
    criteriaScores: scores.criteriaScores,
    questionComments: scores.questionComments,
    totalScore: scores.totalScore,
    comments: scores.comments,
    submittedAt: scores.submittedAt
  })
    .from(scores)
    .innerJoin(applications, eq(scores.applicationId, applications.id))
    .innerJoin(reviewers, eq(scores.reviewerId, reviewers.id))
    .where(eq(applications.programId, programId))
    .orderBy(asc(applications.rank));
  return hydrateJsonRows(rows, SCORE_JSON_FIELDS);
}

// Reviewer top-five data: submitted scores and assignments for one program
export async function getLeaderboardData(programId: number) {
  const db = await getDb();
  if (!db) return { applications: [], scores: [], assignments: [] };
  const [applicationRows, scoreRows, assignmentRows] = await Promise.all([
    db.select().from(applications).where(eq(applications.programId, programId)),
    db.select({
      applicationId: scores.applicationId,
      reviewerId: scores.reviewerId,
      reviewerName: reviewers.name,
      totalScore: scores.totalScore,
    }).from(scores)
      .innerJoin(reviewers, eq(scores.reviewerId, reviewers.id))
      .where(eq(scores.programId, programId)),
    db.select({
      applicationId: reviewerAssignments.applicationId,
      reviewerId: reviewerAssignments.reviewerId,
      reviewerName: reviewers.name,
    }).from(reviewerAssignments)
      .innerJoin(reviewers, eq(reviewerAssignments.reviewerId, reviewers.id))
      .where(eq(reviewerAssignments.programId, programId)),
  ]);
  return {
    applications: hydrateJsonRows(applicationRows, APPLICATION_JSON_FIELDS),
    scores: scoreRows.map(row => ({ ...row, totalScore: parseFloat(row.totalScore || '0') })),
    assignments: assignmentRows,
  };
}

// Award history (separate from applicant flags)
export async function getAwardWins() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(awardWins).orderBy(desc(awardWins.awardYear), asc(awardWins.recipientName));
}

export async function createAwardWin(data: InsertAwardWin) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.insert(awardWins).values(data);
  return result.insertId;
}

export async function updateAwardWin(id: number, data: Partial<InsertAwardWin>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(awardWins).set(data).where(eq(awardWins.id, id));
}

export async function deleteAwardWin(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(awardWins).where(eq(awardWins.id, id));
}

// Applicant uploads
const ABANDONED_FILE_MS = 24 * 60 * 60 * 1000;

export async function createApplicationFile(file: typeof applicationFiles.$inferInsert) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(applicationFiles).values(file);
}

export async function getApplicationFile(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(applicationFiles).where(eq(applicationFiles.token, token)).limit(1);
  return rows[0];
}

/**
 * An upload waiting to be attached to a new application on this program and question.
 * A file kept by a saved application can only be used by that saved application.
 */
export async function getUnclaimedFile(token: string, programId: number, fieldId: string, draftId?: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select({
    token: applicationFiles.token,
    originalName: applicationFiles.originalName,
    fileSize: applicationFiles.fileSize,
    draftId: applicationFiles.draftId,
  }).from(applicationFiles).where(and(
    eq(applicationFiles.token, token),
    eq(applicationFiles.programId, programId),
    eq(applicationFiles.fieldId, fieldId),
    isNull(applicationFiles.applicationId),
  )).limit(1);
  const file = rows[0];
  if (!file || (file.draftId !== null && file.draftId !== draftId)) return undefined;
  return file;
}

export async function claimApplicationFiles(tokens: string[], applicationId: number) {
  if (tokens.length === 0) return;
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(applicationFiles).set({ applicationId }).where(inArray(applicationFiles.token, tokens));
}

/** Removes uploads from forms that were never submitted. */
export async function deleteAbandonedFiles() {
  const db = await getDb();
  if (!db) return;
  await db.delete(applicationFiles).where(and(
    isNull(applicationFiles.applicationId),
    isNull(applicationFiles.draftId),
    lt(applicationFiles.createdAt, new Date(Date.now() - ABANDONED_FILE_MS)),
  ));
}

// Save and Return
const APPLICATION_DRAFT_JSON_FIELDS = ["formData"] as const;

export async function getApplicationDraftByToken(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(applicationDrafts).where(eq(applicationDrafts.token, token)).limit(1);
  return rows[0] ? hydrateJsonFields(rows[0], APPLICATION_DRAFT_JSON_FIELDS) : undefined;
}

export async function createApplicationDraft(draft: typeof applicationDrafts.$inferInsert) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.insert(applicationDrafts).values(draft);
  return result.insertId;
}

export async function updateApplicationDraft(id: number, data: Partial<ApplicationDraft>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(applicationDrafts).set(data).where(eq(applicationDrafts.id, id));
}

export async function getApplicationDrafts(programId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(applicationDrafts)
    .where(eq(applicationDrafts.programId, programId))
    .orderBy(desc(applicationDrafts.savedAt));
  return hydrateJsonRows(rows, APPLICATION_DRAFT_JSON_FIELDS);
}

/** Keeps a saved application's uploads until it is submitted or deleted. */
export async function attachFilesToDraft(tokens: string[], draftId: number) {
  if (tokens.length === 0) return;
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(applicationFiles).set({ draftId })
    .where(and(inArray(applicationFiles.token, tokens), isNull(applicationFiles.applicationId)));
}

/** Removes a saved application and any of its uploads that were never submitted. */
export async function deleteApplicationDraft(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(applicationFiles).where(and(eq(applicationFiles.draftId, id), isNull(applicationFiles.applicationId)));
  await db.delete(applicationDrafts).where(eq(applicationDrafts.id, id));
}

// Autosaved staff edits
export async function getStaffDraft(userId: number, programId: number, scope: string) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(staffEditDrafts)
    .where(and(eq(staffEditDrafts.userId, userId), eq(staffEditDrafts.programId, programId), eq(staffEditDrafts.scope, scope)))
    .limit(1);
  return rows[0] ? hydrateJsonFields(rows[0], STAFF_DRAFT_JSON_FIELDS) : null;
}

export async function saveStaffDraft(draft: { userId: number; programId: number; scope: string; payload: unknown; baseRevision: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(staffEditDrafts).values(draft).onDuplicateKeyUpdate({
    set: { payload: draft.payload, baseRevision: draft.baseRevision, updatedAt: new Date() },
  });
}

export async function deleteStaffDraft(userId: number, programId: number, scope: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(staffEditDrafts)
    .where(and(eq(staffEditDrafts.userId, userId), eq(staffEditDrafts.programId, programId), eq(staffEditDrafts.scope, scope)));
}

// Stats queries
// Extract ticket count from an application's formData
export function getTicketCountFromFormData(formData: Record<string, unknown> | null, ticketFieldId?: string): number {
  if (!formData) return 0;
  const fieldId = ticketFieldId || 'ticket_count';
  const value = formData[fieldId];
  if (!value) return 0;
  const strVal = String(value).replace('+', '');
  const num = parseInt(strVal, 10);
  return isNaN(num) ? 0 : num;
}

// Get total tickets requested across all applications for a program
export async function getTotalTicketsByProgram(programId: number, ticketFieldId?: string): Promise<{ totalTickets: number; applicationCount: number }> {
  const db = await getDb();
  if (!db) return { totalTickets: 0, applicationCount: 0 };
  const apps = hydrateJsonRows(await db.select().from(applications).where(eq(applications.programId, programId)), APPLICATION_JSON_FIELDS);
  let totalTickets = 0;
  for (const app of apps) {
    totalTickets += getTicketCountFromFormData(app.formData as Record<string, unknown> | null, ticketFieldId);
  }
  return { totalTickets, applicationCount: apps.length };
}

/**
 * Return capacity that has actually been allocated by an administrator.
 * Registration programs use accepted ticket counts; other programs use the
 * number of accepted applications. Submitted requests never consume capacity.
 */
export async function getAllocatedCapacityByProgram(
  programId: number,
  ticketFieldId?: string,
): Promise<{ allocated: number; acceptedApplications: number }> {
  const db = await getDb();
  if (!db) return { allocated: 0, acceptedApplications: 0 };

  const accepted = hydrateJsonRows(
    await db.select().from(applications)
      .where(and(eq(applications.programId, programId), eq(applications.status, 'accepted'))),
    APPLICATION_JSON_FIELDS,
  );

  let allocated = 0;
  for (const app of accepted) {
    const ticketCount = getTicketCountFromFormData(
      app.formData as Record<string, unknown> | null,
      ticketFieldId,
    );
    allocated += ticketCount > 0 ? ticketCount : 1;
  }

  return { allocated, acceptedApplications: accepted.length };
}

export async function getProgramStats(programId: number) {
  const db = await getDb();
  if (!db) return null;
  const apps = hydrateJsonRows(await db.select().from(applications).where(eq(applications.programId, programId)), APPLICATION_JSON_FIELDS);
  const totalApplications = apps.length;
  const reviewed = apps.filter(a => (a.reviewCount || 0) > 0).length;
  const pending = apps.filter(a => a.status === 'submitted').length;
  const avgScore = apps.reduce((sum, a) => sum + parseFloat(a.averageScore || '0'), 0) / (apps.length || 1);

  // Calculate total tickets for registration programs
  const program = hydrateJsonRows(await db.select().from(programs).where(eq(programs.id, programId)).limit(1), PROGRAM_JSON_FIELDS);
  let totalTickets: number | undefined;
  if (program[0]?.programType === 'registration') {
    const settings = program[0].settings as any;
    let ticketSum = 0;
    for (const app of apps) {
      ticketSum += getTicketCountFromFormData(app.formData as Record<string, unknown> | null, settings?.ticketFieldId);
    }
    totalTickets = ticketSum;
  }
  
  return { totalApplications, reviewed, pending, averageScore: avgScore.toFixed(2), totalTickets };
}

// Reviewer progress dashboard query
export async function getReviewerProgress() {
  const db = await getDb();
  if (!db) return [];
  
  // Get all reviewers with their assignment stats
  const allReviewers = await db.select().from(reviewers).where(eq(reviewers.isActive, true));
  
  const progressData = [];
  for (const reviewer of allReviewers) {
    const assignments = await db.select().from(reviewerAssignments)
      .where(eq(reviewerAssignments.reviewerId, reviewer.id));
    
    const totalAssigned = assignments.length;
    const completed = assignments.filter(a => a.status === 'completed').length;
    const pending = assignments.filter(a => a.status === 'pending').length;
    const inProgress = assignments.filter(a => a.status === 'in_progress').length;
    
    progressData.push({
      id: reviewer.id,
      name: reviewer.name,
      email: reviewer.email,
      totalAssigned,
      completed,
      pending,
      inProgress,
      completionRate: totalAssigned > 0 ? Math.round((completed / totalAssigned) * 100) : 0,
      lastAccessedAt: reviewer.lastAccessedAt,
    });
  }
  
  return progressData;
}

// Get reviewer progress by program
export async function getReviewerProgressByProgram(programId: number) {
  const db = await getDb();
  if (!db) return [];
  
  const allReviewers = await db.select().from(reviewers).where(eq(reviewers.isActive, true));
  
  const progressData = [];
  for (const reviewer of allReviewers) {
    const assignments = await db.select().from(reviewerAssignments)
      .where(and(
        eq(reviewerAssignments.reviewerId, reviewer.id),
        eq(reviewerAssignments.programId, programId)
      ));
    
    if (assignments.length === 0) continue; // Skip reviewers not assigned to this program
    
    const totalAssigned = assignments.length;
    const completed = assignments.filter(a => a.status === 'completed').length;
    const pending = assignments.filter(a => a.status === 'pending').length;
    const inProgress = assignments.filter(a => a.status === 'in_progress').length;
    
    progressData.push({
      id: reviewer.id,
      name: reviewer.name,
      email: reviewer.email,
      totalAssigned,
      completed,
      pending,
      inProgress,
      completionRate: totalAssigned > 0 ? Math.round((completed / totalAssigned) * 100) : 0,
      lastAccessedAt: reviewer.lastAccessedAt,
    });
  }
  
  return progressData;
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return withStaffAccess(db, result[0]);
}

// Application management (delete, bulk delete, reset)
export async function deleteApplication(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  // Delete related records first
  await db.delete(scores).where(eq(scores.applicationId, id));
  await db.delete(reviewerAssignments).where(eq(reviewerAssignments.applicationId, id));
  await db.delete(applicationFiles).where(eq(applicationFiles.applicationId, id));
  await db.delete(applications).where(eq(applications.id, id));
}

export async function bulkDeleteApplications(ids: number[]) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  for (const id of ids) {
    await deleteApplication(id);
  }
  return ids.length;
}

export async function resetProgramApplications(programId: number, archiveYear?: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  // Get all application IDs for this program
  const apps = await db.select({ id: applications.id }).from(applications)
    .where(eq(applications.programId, programId));
  
  // Delete all related data
  for (const app of apps) {
    await db.delete(scores).where(eq(scores.applicationId, app.id));
    await db.delete(reviewerAssignments).where(eq(reviewerAssignments.applicationId, app.id));
    await db.delete(applicationFiles).where(eq(applicationFiles.applicationId, app.id));
  }
  
  // Delete all applications for this program
  await db.delete(applications).where(eq(applications.programId, programId));
  
  // Optionally update the program year
  if (archiveYear) {
    await db.update(programs).set({ year: archiveYear }).where(eq(programs.id, programId));
  }
  
  return apps.length;
}

/**
 * Permanently removes an archived program and every program-owned record:
 * applications, scores, participant forms, check-ins, waitlist entries,
 * archives, documents, reminders, and email logs. Cross-program Applicant
 * Flags are deliberately retained. Only permitted for programs already in
 * `archived` status.
 */
export async function deleteProgramPermanently(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const program = await getProgramById(programId);
  if (!program) throw new Error("Program not found");
  if (program.status !== 'archived') {
    throw new Error("Only archived programs can be permanently deleted");
  }

  await db.delete(scores).where(eq(scores.programId, programId));
  await db.delete(reviewerAssignments).where(eq(reviewerAssignments.programId, programId));
  await db.delete(checkins).where(eq(checkins.programId, programId));
  await db.delete(waitlist).where(eq(waitlist.programId, programId));
  await db.delete(participantForms).where(eq(participantForms.programId, programId));
  await db.delete(applicationDocuments).where(eq(applicationDocuments.programId, programId));
  await db.delete(reviewerReminders).where(eq(reviewerReminders.programId, programId));
  await db.delete(emailLogs).where(eq(emailLogs.programId, programId));
  await db.delete(archives).where(eq(archives.programId, programId));
  await db.delete(staffEditDrafts).where(eq(staffEditDrafts.programId, programId));
  await db.delete(applicationDrafts).where(eq(applicationDrafts.programId, programId));
  await db.delete(applicationFiles).where(eq(applicationFiles.programId, programId));
  await db.delete(applications).where(eq(applications.programId, programId));
  await db.delete(programs).where(eq(programs.id, programId));

  return { success: true };
}

// Get application by confirmation number (for applicant portal)
export async function getApplicationByNumber(applicationNumber: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(applications)
    .where(eq(applications.applicationNumber, applicationNumber))
    .limit(1);
  return result[0] ? hydrateJsonFields(result[0], APPLICATION_JSON_FIELDS) : undefined;
}

// Get application with program info for status lookup
export async function getApplicationStatusInfo(applicationNumber: string) {
  const db = await getDb();
  if (!db) return undefined;
  
  const result = await db.select({
    id: applications.id,
    applicationNumber: applications.applicationNumber,
    status: applications.status,
    phase: applications.phase,
    applicantName: applications.applicantName,
    applicantEmail: applications.applicantEmail,
    submittedAt: applications.submittedAt,
    programId: applications.programId,
    programName: programs.name,
    programType: programs.programType,
  })
    .from(applications)
    .innerJoin(programs, eq(applications.programId, programs.id))
    .where(eq(applications.applicationNumber, applicationNumber))
    .limit(1);
  
  if (result.length === 0) return undefined;

  return result[0];
}

// Document upload queries
export async function createApplicationDocument(doc: InsertApplicationDocument) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(applicationDocuments).values(doc);
  return result[0].insertId;
}

export async function getDocumentsByApplication(applicationId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(applicationDocuments)
    .where(eq(applicationDocuments.applicationId, applicationId))
    .orderBy(desc(applicationDocuments.uploadedAt));
}

export async function deleteDocument(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(applicationDocuments).where(eq(applicationDocuments.id, id));
}

export async function getDocumentById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(applicationDocuments)
    .where(eq(applicationDocuments.id, id))
    .limit(1);
  return result[0];
}

// Reviewer reminder queries
export async function createReviewerReminder(reminder: InsertReviewerReminder) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(reviewerReminders).values(reminder);
  return result[0].insertId;
}

export async function getReviewerReminders(reviewerId: number, programId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(reviewerReminders)
    .where(and(
      eq(reviewerReminders.reviewerId, reviewerId),
      eq(reviewerReminders.programId, programId)
    ))
    .orderBy(desc(reviewerReminders.sentAt));
}

export async function getPendingReviewersForReminders(programId: number, daysThreshold: number) {
  const db = await getDb();
  if (!db) return [];
  
  // Get assignments that are still pending and were assigned more than daysThreshold ago
  const thresholdDate = new Date();
  thresholdDate.setDate(thresholdDate.getDate() - daysThreshold);
  
  const pendingAssignments = await db.select({
    assignmentId: reviewerAssignments.id,
    reviewerId: reviewerAssignments.reviewerId,
    applicationId: reviewerAssignments.applicationId,
    assignedAt: reviewerAssignments.assignedAt,
    reviewerName: reviewers.name,
    reviewerEmail: reviewers.email,
    reviewerToken: reviewers.accessToken,
  })
    .from(reviewerAssignments)
    .innerJoin(reviewers, eq(reviewerAssignments.reviewerId, reviewers.id))
    .where(and(
      eq(reviewerAssignments.programId, programId),
      eq(reviewerAssignments.status, 'pending')
    ));
  
  // Filter to only those assigned before threshold and haven't received recent reminder
  const result = [];
  for (const assignment of pendingAssignments) {
    if (assignment.assignedAt && assignment.assignedAt < thresholdDate) {
      // Check if reminder was already sent recently (within last 3 days)
      const recentReminders = await db.select().from(reviewerReminders)
        .where(and(
          eq(reviewerReminders.assignmentId, assignment.assignmentId),
          gte(reviewerReminders.sentAt, new Date(Date.now() - 3 * 24 * 60 * 60 * 1000))
        ));
      
      if (recentReminders.length === 0) {
        result.push(assignment);
      }
    }
  }
  
  return result;
}

// Delete documents when deleting application
export async function deleteApplicationWithDocuments(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  // Delete documents first
  await db.delete(applicationDocuments).where(eq(applicationDocuments.applicationId, id));
  // Then delete the rest
  await deleteApplication(id);
}

// ============ PHASE 2: Archive Functions ============

export async function archiveProgram(programId: number, archivedBy: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const program = await getProgramById(programId);
  if (!program) throw new Error("Program not found");
  
  // Gather all data for this program
  const apps = hydrateJsonRows(await db.select().from(applications).where(eq(applications.programId, programId)), APPLICATION_JSON_FIELDS);
  const allScores = hydrateJsonRows(await db.select().from(scores).where(eq(scores.programId, programId)), SCORE_JSON_FIELDS);
  const allAssignments = await db.select().from(reviewerAssignments).where(eq(reviewerAssignments.programId, programId));
  const allCheckins = await db.select().from(checkins).where(eq(checkins.programId, programId));
  const allParticipantForms = hydrateJsonRows(await db.select().from(participantForms).where(eq(participantForms.programId, programId)), PARTICIPANT_FORM_JSON_FIELDS);
  
  // Get unique reviewer IDs from assignments
  const reviewerIds = Array.from(new Set(allAssignments.map(a => a.reviewerId)));
  const allReviewers = reviewerIds.length > 0 
    ? await db.select().from(reviewers).where(inArray(reviewers.id, reviewerIds))
    : [];
  
  // Create archive record
  const [result] = await db.insert(archives).values({
    programId,
    programName: program.name,
    year: program.year,
    data: {
      applications: apps as unknown as Record<string, unknown>[],
      scores: allScores as unknown as Record<string, unknown>[],
      reviewers: allReviewers as unknown as Record<string, unknown>[],
      assignments: allAssignments as unknown as Record<string, unknown>[],
      checkins: allCheckins as unknown as Record<string, unknown>[],
      participantForms: allParticipantForms as unknown as Record<string, unknown>[],
    },
    applicationCount: apps.length,
    archivedBy,
  });

  await db.update(programs).set({ status: 'archived' }).where(eq(programs.id, programId));

  return result.insertId;
}

export async function getArchives(programId?: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const rows = programId
    ? await db.select().from(archives).where(eq(archives.programId, programId)).orderBy(desc(archives.archivedAt))
    : await db.select().from(archives).orderBy(desc(archives.archivedAt));
  return hydrateJsonRows(rows, ARCHIVE_JSON_FIELDS);
}

export async function getArchiveById(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [archive] = await db.select().from(archives).where(eq(archives.id, id));
  return archive ? hydrateJsonFields(archive, ARCHIVE_JSON_FIELDS) : null;
}

// ============ PHASE 2: Check-in Functions ============

export async function createCheckin(data: Omit<InsertCheckin, 'id'>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const [result] = await db.insert(checkins).values(data);
  return result.insertId;
}

export async function updateCheckinStatus(applicationId: number, programId: number, status: string, checkedInBy: number, notes?: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  // Check if checkin record exists
  const [existing] = await db.select().from(checkins)
    .where(and(eq(checkins.applicationId, applicationId), eq(checkins.programId, programId)));
  
  if (existing) {
    await db.update(checkins)
      .set({ 
        status: status as any, 
        checkedInAt: status === 'picked_up' ? new Date() : null,
        checkedInBy,
        notes 
      })
      .where(eq(checkins.id, existing.id));
  } else {
    await db.insert(checkins).values({
      applicationId,
      programId,
      status: status as any,
      checkedInAt: status === 'picked_up' ? new Date() : null,
      checkedInBy,
      notes,
    });
  }
}

export async function getCheckinsByProgram(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  return db.select().from(checkins).where(eq(checkins.programId, programId));
}

// ============ PHASE 2: Applicant Flags Functions ============

export async function flagApplicant(data: Omit<InsertApplicantFlag, 'id'>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const [result] = await db.insert(applicantFlags).values(data);
  return result.insertId;
}

export async function getApplicantFlags(email?: string, programId?: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const conditions = [];
  if (email) conditions.push(eq(applicantFlags.applicantEmail, email));
  if (programId) conditions.push(eq(applicantFlags.programId, programId));
  
  if (conditions.length > 0) {
    return db.select().from(applicantFlags).where(and(...conditions));
  }
  return db.select().from(applicantFlags);
}

export async function removeApplicantFlag(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  await db.delete(applicantFlags).where(eq(applicantFlags.id, id));
}

export async function isApplicantRestricted(email: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  
  const flags = await db.select().from(applicantFlags)
    .where(and(
      eq(applicantFlags.applicantEmail, email),
      eq(applicantFlags.flagType, 'restricted')
    ));
  
  return flags.length > 0;
}

// ============ PHASE 2: Waitlist Functions ============

export async function addToWaitlist(applicationId: number, programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [existingEntry] = await db.select().from(waitlist)
    .where(and(eq(waitlist.applicationId, applicationId), eq(waitlist.programId, programId)))
    .limit(1);
  if (existingEntry) {
    if (existingEntry.status !== 'waiting') {
      await db.update(waitlist)
        .set({ status: 'waiting', promotedAt: null, notifiedAt: null })
        .where(eq(waitlist.id, existingEntry.id));
    }
    await db.update(applications)
      .set({ status: 'waitlist' })
      .where(eq(applications.id, applicationId));
    return { id: existingEntry.id, position: existingEntry.position };
  }
  
  // Get the next position
  const existing = await db.select().from(waitlist)
    .where(and(eq(waitlist.programId, programId), eq(waitlist.status, 'waiting')))
    .orderBy(desc(waitlist.position));
  
  const nextPosition = existing.length > 0 ? existing[0].position + 1 : 1;
  
  const [result] = await db.insert(waitlist).values({
    applicationId,
    programId,
    position: nextPosition,
    status: 'waiting',
  });

  await db.update(applications)
    .set({ status: 'waitlist' })
    .where(eq(applications.id, applicationId));
  
  return { id: result.insertId, position: nextPosition };
}

export async function getWaitlistByProgram(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  return db.select({
    id: waitlist.id,
    applicationId: waitlist.applicationId,
    position: waitlist.position,
    status: waitlist.status,
    promotedAt: waitlist.promotedAt,
    notifiedAt: waitlist.notifiedAt,
    createdAt: waitlist.createdAt,
    applicantName: applications.applicantName,
    applicantEmail: applications.applicantEmail,
  }).from(waitlist)
    .leftJoin(applications, eq(waitlist.applicationId, applications.id))
    .where(eq(waitlist.programId, programId))
    .orderBy(waitlist.position);
}

export async function promoteFromWaitlist(waitlistId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const [entry] = await db.select().from(waitlist).where(eq(waitlist.id, waitlistId));
  if (!entry) throw new Error("Waitlist entry not found");
  
  await db.update(waitlist)
    .set({ status: 'promoted', promotedAt: new Date() })
    .where(eq(waitlist.id, waitlistId));
  
  // Update the application status to accepted
  await db.update(applications)
    .set({ status: 'accepted' })
    .where(eq(applications.id, entry.applicationId));
  
  return entry;
}

// ============ PHASE 2: Participant Forms Functions ============

export async function submitParticipantForm(data: Omit<InsertParticipantForm, 'id'>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const [result] = await db.insert(participantForms).values(data);
  return result.insertId;
}

export async function getParticipantFormsByApplication(applicationId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const rows = await db.select().from(participantForms).where(eq(participantForms.applicationId, applicationId));
  return hydrateJsonRows(rows, PARTICIPANT_FORM_JSON_FIELDS);
}

export async function getParticipantFormsByProgram(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const rows = await db.select().from(participantForms).where(eq(participantForms.programId, programId));
  return hydrateJsonRows(rows, PARTICIPANT_FORM_JSON_FIELDS);
}

export async function updateParticipantForm(id: number, data: Partial<InsertParticipantForm>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  await db.update(participantForms).set(data).where(eq(participantForms.id, id));
}

export async function deleteParticipantForm(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  await db.delete(participantForms).where(eq(participantForms.id, id));
}

// ============ PHASE 2: Score Edit Functions ============

export async function updateScore(scoreId: number, data: { criteriaScores?: any; totalScore?: string; comments?: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  await db.update(scores).set({ ...data, updatedAt: new Date() }).where(eq(scores.id, scoreId));
}

export async function getScoreById(scoreId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [score] = await db.select().from(scores).where(eq(scores.id, scoreId));
  return score ? hydrateJsonFields(score, SCORE_JSON_FIELDS) : null;
}

// T-shirt inventory summary
export async function getTshirtInventory(programId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  
  const forms = await db.select().from(participantForms).where(eq(participantForms.programId, programId));
  
  const inventory: Record<string, number> = {};
  for (const form of forms) {
    if (form.tshirtSize) {
      inventory[form.tshirtSize] = (inventory[form.tshirtSize] || 0) + 1;
    }
    if (form.plusOne && form.plusOneTshirtSize) {
      inventory[form.plusOneTshirtSize] = (inventory[form.plusOneTshirtSize] || 0) + 1;
    }
  }
  
  return { inventory, totalForms: forms.length, forms };
}
