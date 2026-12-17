import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  applications, programs, systemSettings, waitlist,
  type Application, type Program,
} from "../drizzle/schema";
import { isMilitary } from "@shared/programMail";
import { getTicketCountFromFormData } from "@shared/ticketRequests";
import { router } from "./_core/trpc";
import { getDb, getProgramById } from "./db";
import type { adminProcedure, staffReadProcedure } from "./routers";

type Decision = Application["status"] | "included";
type Notice = { program: Program; application: Application; decision: Decision };
export type TicketNotice = (notice: Notice) => Promise<"sent" | "disabled" | "skipped" | "failed">;
type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const id = z.number().int().positive();
const batchInput = z.object({
  programId: id,
  applicationIds: z.array(id).min(1).max(500),
  expectedStatuses: z.array(z.object({ id, status: z.string().max(32) })).min(1).max(500),
  decision: z.enum(["accepted", "included", "waitlist"]),
});

function invalid(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

function conflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "A ticket decision changed. Refresh the list and check your selection again.",
  });
}

async function database() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable." });
  return db;
}

// Hostinger's MariaDB driver can return JSON columns as raw strings.
function decoded<T>(value: T): T {
  return typeof value === "string" ? JSON.parse(value) : value;
}

// Keep the normal accepted status and participant token for all approvals.
// This marker only distinguishes tickets already in the Chamber's allocation.
const includedKey = (applicationId: number) => `ticket.included:${applicationId}`;
const markerJoin = eq(systemSettings.key, sql`CONCAT('ticket.included:', ${applications.id})`);

export async function isIncluded(applicationId: number): Promise<boolean> {
  const db = await database();
  const [row] = await db.select({ id: applications.id }).from(applications)
    .innerJoin(systemSettings, markerJoin)
    .where(and(eq(applications.id, applicationId), eq(applications.status, "accepted")));
  return !!row;
}

export async function includedTicketIds(programId: number, cutoff?: Date): Promise<number[]> {
  const db = await database();
  const rows = await db.select({ id: applications.id }).from(applications)
    .innerJoin(systemSettings, markerJoin)
    .where(and(eq(applications.programId, programId), eq(applications.status, "accepted"),
      cutoff ? lte(systemSettings.updatedAt, cutoff) : undefined));
  return rows.map(row => row.id);
}

async function allocatedCapacity(db: Db | Transaction, programId: number, ticketFieldId?: string) {
  const rows = await db.select({ answers: applications.formData }).from(applications)
    .leftJoin(systemSettings, markerJoin)
    .where(and(eq(applications.programId, programId), eq(applications.status, "accepted"), isNull(systemSettings.id)));
  // Some older accepted requests have no ticket field. Retain their existing seat.
  const allocated = rows.reduce((n, row) => n + (getTicketCountFromFormData(decoded(row.answers), ticketFieldId) || 1), 0);
  return { allocated, acceptedApplications: rows.length };
}

export async function militaryCapacity(programId: number, ticketFieldId?: string) {
  return allocatedCapacity(await database(), programId, ticketFieldId);
}

type DecisionInput = {
  programId: number;
  applicationIds: number[];
  decision: Decision;
  expected?: Map<number, string>;
  promotionId?: number;
};

async function saveDecisions(input: DecisionInput, notify: TicketNotice) {
  const { programId, applicationIds, decision, expected, promotionId } = input;
  const status = decision === "included" ? "accepted" : decision;
  const db = await database();
  const result = await db.transaction(async tx => {
    // All ticket actions for this event take the same row lock first, so two
    // parallel confirmations cannot spend the same capacity or send twice.
    const [program] = await tx.select().from(programs).where(eq(programs.id, programId)).for("update");
    if (!program || !isMilitary(program)) invalid("Select a Military Appreciation program.");
    if (program.status === "archived") invalid("Archived requests cannot be changed.");
    program.settings = decoded(program.settings);
    program.emailConfig = decoded(program.emailConfig);
    program.formConfig = decoded(program.formConfig);
    const { maxCapacity = 0, ticketFieldId, waitlistEnabled, autoWaitlistPromotionEnabled } = program.settings ?? {};
    const selected = await tx.select().from(applications)
      .where(and(eq(applications.programId, programId), inArray(applications.id, applicationIds)))
      .orderBy(asc(applications.id)).for("update");
    if (selected.length !== applicationIds.length) invalid("All selected requests must belong to this event.");
    const markers = await tx.select({ key: systemSettings.key }).from(systemSettings)
      .where(inArray(systemSettings.key, applicationIds.map(includedKey)));
    const included = new Set(markers.map(row => row.key));
    const queue = await tx.select().from(waitlist)
      .where(eq(waitlist.programId, programId)).orderBy(asc(waitlist.position), asc(waitlist.id)).for("update");
    const promotion = promotionId ? queue.find(w => w.id === promotionId) : undefined;
    if (promotionId && (!promotion || promotion.applicationId !== selected[0].id ||
        promotion.status !== "waiting" || selected[0].status !== "waitlist")) conflict();

    const notices: Notice[] = [];
    const changes: number[] = [];
    let ticketDelta = 0;
    for (const application of selected) {
      application.formData = decoded(application.formData);
      const current = application.status === "accepted" && included.has(includedKey(application.id))
        ? "included" : application.status;
      // A repeated confirmation is safe, including a retry with the original
      // snapshot. The old single-status control cannot change a ticket subtype.
      if (current === decision || (!expected && current === "included" && decision === "accepted")) continue;
      if (expected) {
        if (expected.get(application.id) !== current) conflict();
        if (current === "rejected" || (status === "waitlist" && application.status === "accepted")) {
          invalid("Change a prior approval or rejection on the individual request first.");
        }
      }
      const count = getTicketCountFromFormData(application.formData, ticketFieldId);
      if (status === "accepted") {
        if (application.eligibilityStatus === "ineligible") invalid("An ineligible request cannot be accepted.");
        if (!count) invalid("A selected request has no valid ticket quantity. Check it before accepting.");
      }
      if (current === "accepted") ticketDelta -= count || 1;
      if (decision === "accepted") ticketDelta += count;
      changes.push(application.id);
      notices.push({ program, application: { ...application, status }, decision });
    }
    const promoteNext = !expected && ticketDelta < 0 && status !== "accepted" && waitlistEnabled && autoWaitlistPromotionEnabled;
    let allocated = 0;
    if (maxCapacity > 0 && (ticketDelta > 0 || promoteNext)) {
      allocated = (await allocatedCapacity(tx, programId, ticketFieldId)).allocated;
      if (ticketDelta > 0 && allocated + ticketDelta > maxCapacity) {
        invalid(`This would exceed capacity. Only ${Math.max(0, maxCapacity - allocated)} additional tickets are available.`);
      }
    }

    if (changes.length) {
      await tx.update(applications).set({ status }).where(inArray(applications.id, changes));
      if (decision === "included") {
        await tx.insert(systemSettings).values(changes.map(appId => ({ key: includedKey(appId), value: true })))
          .onDuplicateKeyUpdate({ set: { value: true } });
      } else {
        await tx.delete(systemSettings).where(inArray(systemSettings.key, changes.map(includedKey)));
      }
    }

    // Keep the existing Waitlist screen consistent, including legacy rows.
    const selectedIds = new Set(applicationIds);
    const waiting = new Map<number, { id: number; position: number }>();
    const closeIds: number[] = [];
    let lastPosition = 0;
    for (const row of queue) {
      if (row.status !== "waiting") continue;
      lastPosition = Math.max(lastPosition, row.position);
      if (!selectedIds.has(row.applicationId)) continue;
      if (status === "waitlist" && !waiting.has(row.applicationId)) waiting.set(row.applicationId, row);
      else closeIds.push(row.id);
    }
    if (closeIds.length) {
      await tx.update(waitlist).set(status === "accepted"
        ? { status: "promoted", promotedAt: new Date() }
        : { status: "declined", promotedAt: null }).where(inArray(waitlist.id, closeIds));
    }
    if (status === "waitlist") {
      for (const application of selected) {
        if (waiting.has(application.id)) continue;
        const position = ++lastPosition;
        const [row] = await tx.insert(waitlist).values({ applicationId: application.id, programId, position });
        waiting.set(application.id, { id: row.insertId, position });
      }
    }

    // Optional promotion applies only when a standard approval frees seats.
    // Never promote the request that was just moved to the waitlist.
    if (promoteNext) {
      const next = queue.find(row => row.status === "waiting" && !selectedIds.has(row.applicationId));
      if (next) {
        const [app] = await tx.select().from(applications)
          .where(and(eq(applications.programId, programId), eq(applications.id, next.applicationId))).for("update");
        if (app?.status === "waitlist" && app.eligibilityStatus !== "ineligible") {
          app.formData = decoded(app.formData);
          const count = getTicketCountFromFormData(app.formData, ticketFieldId);
          if (count && (maxCapacity <= 0 || allocated + ticketDelta + count <= maxCapacity)) {
            await tx.update(applications).set({ status: "accepted" }).where(eq(applications.id, app.id));
            await tx.delete(systemSettings).where(eq(systemSettings.key, includedKey(app.id)));
            await tx.update(waitlist).set({ status: "promoted", promotedAt: new Date() })
              .where(and(eq(waitlist.programId, programId), eq(waitlist.applicationId, app.id), eq(waitlist.status, "waiting")));
            notices.push({ program, application: { ...app, status: "accepted" }, decision: "accepted" });
          }
        }
      }
    }
    return { notices, changed: changes.length, promotion, waiting: waiting.get(applicationIds[0]) };
  }, { isolationLevel: "read committed" });

  // Network activity is always outside the transaction. A failed or disabled
  // transport must not roll back a decision or cause retransmission on retry.
  const counts = {
    changed: result.changed, unchanged: applicationIds.length - result.changed,
    sent: 0, disabled: 0, skipped: 0, failed: 0,
  };
  for (let i = 0; i < result.notices.length; i += 4) {
    await Promise.all(result.notices.slice(i, i + 4).map(async notice => {
      try {
        if (!notice.application.applicantEmail) counts.skipped++;
        else {
          const outcome = await notify(notice);
          counts[outcome]++;
        }
      } catch {
        counts.failed++;
      }
    }));
  }
  return { counts, promotion: result.promotion, waiting: result.waiting };
}

export function ticketDecisionRouter(
  admin: typeof adminProcedure,
  staffRead: typeof staffReadProcedure,
  notify: TicketNotice,
) {
  return router({
    includedIds: staffRead.input(z.object({ programId: id })).query(async ({ input }) => {
      const program = await getProgramById(input.programId);
      if (!program || !isMilitary(program)) invalid("Select a Military Appreciation program.");
      return includedTicketIds(input.programId);
    }),
    decide: admin.input(batchInput).mutation(async ({ input }) => {
      const expected = new Map(input.expectedStatuses.map(row => [row.id, row.status]));
      const selected = new Set(input.applicationIds);
      if (expected.size !== input.expectedStatuses.length || selected.size !== input.applicationIds.length ||
          expected.size !== selected.size || !input.applicationIds.every(id => expected.has(id))) {
        invalid("Select each request once and check its current status.");
      }
      const result = await saveDecisions({ ...input, expected }, notify);
      return result.counts;
    }),
  });
}

export async function updateMilitaryStatus(
  programId: number, applicationId: number, status: Application["status"], notify: TicketNotice,
) {
  const { counts } = await saveDecisions({ programId, applicationIds: [applicationId], decision: status }, notify);
  return { success: true, ...counts };
}

export async function addMilitaryWaitlist(programId: number, applicationId: number, notify: TicketNotice) {
  const { waiting } = await saveDecisions({ programId, applicationIds: [applicationId], decision: "waitlist" }, notify);
  if (!waiting) conflict();
  return { id: waiting.id, position: waiting.position };
}

export async function promoteMilitaryWaitlist(waitlistId: number, notify: TicketNotice) {
  const db = await database();
  const [entry] = await db.select().from(waitlist).where(eq(waitlist.id, waitlistId));
  if (!entry) throw new TRPCError({ code: "NOT_FOUND", message: "Waitlist entry not found." });
  const [application] = await db.select({ programId: applications.programId }).from(applications)
    .where(eq(applications.id, entry.applicationId));
  if (!application || application.programId !== entry.programId) invalid("This waitlist entry does not match its program.");
  const program = await getProgramById(entry.programId);
  if (!program || !isMilitary(program)) return null;
  await saveDecisions({
    programId: entry.programId, applicationIds: [entry.applicationId], decision: "accepted", promotionId: waitlistId,
  }, notify);
  return { success: true, entry };
}
