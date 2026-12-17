import { createHash } from "node:crypto";
import { and, eq, like, sql, inArray, isNotNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { applicationDrafts, programs, systemSettings, type Application, type Program } from "../drizzle/schema";
import { awardStage } from "../shared/awardMail";
import {
  confirmationKey,
  getMessages,
  isMilitary,
  validateMessage,
  type ProgramMessage,
  type MailAudience,
} from "../shared/programMail";
import { getDb, getProgramById, getApplicationById, logEmail } from "./db";
import { applicationRecipient, audienceFor, recheckRecipient, type MailRecipient } from "./mailAudience";
import { isSmtpEnabled, sendEmail } from "./smtpService";
import { router } from "./_core/trpc";
import type { adminProcedure } from "./routers";

type Delivery = "sent" | "failed" | "skipped" | "disabled";
type State = "sent" | "failed" | "pending" | "done";
const invalid = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message });
};
const conflict = (): never => {
  throw new TRPCError({
    code: "CONFLICT",
    message: "The program or recipient list changed. Refresh and review before sending.",
  });
};
async function database() {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable.");
  return db;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const prefix = (programId: number, id: string) => "mail:" + programId + ":" + hash(id) + ":";
const keyFor = (programId: number, id: string, r: MailRecipient) => prefix(programId, id) + r.kind + ":" + r.id;
const runKey = (programId: number, m: ProgramMessage) =>
  prefix(programId, m.id) + "run:" + hash(m.sendAt || "");
const allowedStatus = (p: Program) => p.status === "open" || p.status === "closed";

// A unique receipt blocks concurrent retries, including on another process.
// Store the delivery state alone. No private links, addresses or bodies.
async function claim(key: string, retry: boolean): Promise<boolean> {
  const db = await database();
  const [insert] = await db.insert(systemSettings).ignore().values({ key, value: "pending" });
  if (insert.affectedRows === 1) return true;
  if (!retry) return false;
  const [result] = await db
    .update(systemSettings)
    .set({ value: "pending" })
    .where(and(eq(systemSettings.key, key), sql`JSON_UNQUOTE(${systemSettings.value}) = 'failed'`));
  return result.affectedRows === 1;
}
async function mark(key: string, state: State) {
  await (await database()).update(systemSettings).set({ value: state }).where(eq(systemSettings.key, key));
}
async function ledger(programId: number, id?: string) {
  const rows = await (
    await database()
  )
    .select({ key: systemSettings.key, value: systemSettings.value })
    .from(systemSettings)
    .where(like(systemSettings.key, (id ? prefix(programId, id) : "mail:" + programId + ":") + "%"));
  return new Map(rows.map(row => [row.key, String(row.value).replace(/^"|"$/g, "") as State]));
}
export async function hasReceipts(programId: number, id: string) {
  return Array.from((await ledger(programId, id)).values()).some(v => v !== "failed");
}

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function renderMail(m: ProgramMessage, r: MailRecipient) {
  const fill = (value: string) =>
    value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => (Object.hasOwn(r.values, key) ? r.values[key] : ""));
  const subject = fill(m.subject)
    .replace(/[\r\n]+/g, " ")
    .slice(0, 500);
  let text = fill(m.body).trim();
  const link = r.values.participant_form_link;
  if (link && ["included", "accepted"].includes(m.id) && !m.body.includes("{{participant_form_link}}"))
    text += "\n\nParticipant form\n" + link;
  let html = escape(text).replace(/\n/g, "<br>");
  for (const key of ["participant_form_link", "reviewer_link", "resume_link"]) {
    const url = r.values[key];
    if (url && /^https?:\/\//.test(url))
      html = html.split(escape(url)).join('<a href="' + escape(url) + '">' + escape(url) + "</a>");
  }
  return {
    subject,
    text,
    html: '<div style="font-family:Arial,sans-serif;line-height:1.5">' + html + "</div>",
  };
}

async function deliver(p: Program, m: ProgramMessage, r: MailRecipient, retry = false): Promise<Delivery> {
  if (!allowedStatus(p) || !m.enabled || validateMessage(m) || !(await isSmtpEnabled())) return "disabled";
  const key = keyFor(p.id, m.id, r);
  if (!(await claim(key, retry))) return "skipped";
  const content = renderMail(m, r);
  const result = await sendEmail({ to: r.email, ...content }).catch(() => ({ success: false }));
  const state = result.success ? "sent" : "failed";
  await mark(key, state);
  try {
    await logEmail({
      programId: p.id,
      subject: content.subject,
      recipientEmail: r.email,
      recipientName: r.name.slice(0, 255),
      applicationId: r.kind === "application" || r.kind === "nominee" ? r.id : undefined,
      reviewerId: r.kind === "reviewer" ? r.id : undefined,
      emailType:
        m.id === confirmationKey(p)
          ? "application_confirmation"
          : m.timing === "automatic"
            ? "status_update"
            : "reminder",
      status: state,
      sentAt: result.success ? new Date() : null,
    });
    if (r.kind === "draft") {
      await (
        await database()
      )
        .update(applicationDrafts)
        .set({
          lastReminderAt: new Date(),
          lastReminderStatus: state,
          lastReminderError: result.success ? null : "Delivery failed",
          reminderCount: sql`${applicationDrafts.reminderCount} + ${result.success ? 1 : 0}`,
        })
        .where(and(eq(applicationDrafts.id, r.id), eq(applicationDrafts.programId, p.id)));
    }
  } catch {
    console.warn("Could not update secondary email history.");
  }
  return state;
}

export async function sendDecisionEmail(p: Program, app: Application, included: boolean): Promise<Delivery> {
  const id =
    app.status === "accepted"
      ? included
        ? "included"
        : "accepted"
      : app.status === "waitlist"
        ? "waitlist"
        : null;
  if (!id || !isMilitary(p) || app.programId !== p.id) return "skipped";
  const message = getMessages(p).find(m => m.id === id);
  if (!message?.enabled) return "disabled";
  const recipient = applicationRecipient(p, app);
  if (!recipient) return "skipped";
  return deliver(p, message, recipient);
}

export async function sendSubmissionMessages(p: Program, applicationId: number) {
  const app = await getApplicationById(applicationId);
  if (!app || app.programId !== p.id) return;
  const messages = getMessages(p);
  const ids: string[] = [confirmationKey(p)];
  if (p.programType === "awards" && awardStage(p) === "nomination") ids.push("nomineeNotice");
  if (isMilitary(p) && app.status === "waitlist") ids.push("waitlist");
  for (const id of ids) {
    const message = messages.find(m => m.id === id);
    const recipient = applicationRecipient(p, app, id === "nomineeNotice");
    if (message?.enabled && recipient) await deliver(p, message, recipient);
  }
}

const canSend = (state: State | undefined, manual: boolean) => !state || (manual && state === "failed");
async function programOrThrow(id: number) {
  const program = await getProgramById(id);
  if (!program) throw new TRPCError({ code: "NOT_FOUND", message: "Program unavailable." });
  return program;
}
async function deliverList(p: Program, m: ProgramMessage, list: MailRecipient[], cutoff?: Date) {
  const counts = { sent: 0, failed: 0, skipped: 0 };
  for (let i = 0; i < list.length; i += 4) {
    const current = await programOrThrow(p.id);
    if (
      !allowedStatus(current) ||
      (current.revision !== p.revision &&
        JSON.stringify(getMessages(current).find(item => item.id === m.id)) !== JSON.stringify(m))
    ) {
      counts.skipped += list.length - i;
      break;
    }
    await Promise.all(
      list.slice(i, i + 4).map(async target => {
        const fresh = await recheckRecipient(current, m.audience, target, cutoff);
        if (!fresh) {
          counts.skipped++;
          return;
        }
        const state = await deliver(current, m, fresh, !cutoff);
        if (state === "sent") counts.sent++;
        else if (state === "failed") counts.failed++;
        else counts.skipped++;
      })
    );
  }
  return counts;
}
export function programMailRouter(admin: typeof adminProcedure) {
  return router({
    summary: admin.input(z.object({ programId: z.number().int().positive() })).query(async ({ input }) => {
      const p = await programOrThrow(input.programId);
      const receipts = await ledger(p.id);
      const groups = new Map<MailAudience, Promise<MailRecipient[]>>();
      const items = await Promise.all(
        getMessages(p).map(async m => {
          const key = prefix(p.id, m.id);
          const counts = { sent: 0, pending: 0, failed: 0 };
          for (const [name, state] of Array.from(receipts))
            if (name.startsWith(key) && !name.startsWith(key + "run:") && state !== "done") counts[state]++;
          let eligible = 0;
          if (allowedStatus(p) && m.timing !== "automatic" && receipts.get(runKey(p.id, m)) !== "done") {
            if (!groups.has(m.audience)) groups.set(m.audience, audienceFor(p, m.audience));
            const candidates = await groups.get(m.audience)!;
            eligible = candidates.filter(r =>
              canSend(receipts.get(keyFor(p.id, m.id, r)), m.timing === "manual")
            ).length;
          }
          return { id: m.id, ...counts, eligible, locked: receipts.has(runKey(p.id, m)) };
        })
      );
      return { items, smtpEnabled: await isSmtpEnabled() };
    }),
    send: admin
      .input(
        z.object({
          programId: z.number().int().positive(),
          templateId: z.string().max(70),
          expectedRevision: z.number().int(),
          expectedCount: z.number().int().positive(),
        })
      )
      .mutation(async ({ input }) => {
        const p = await programOrThrow(input.programId);
        if (p.revision !== input.expectedRevision) conflict();
        const m = getMessages(p).find(item => item.id === input.templateId);
        if (!m?.enabled || m.timing !== "manual" || !allowedStatus(p) || validateMessage(m))
          return invalid("Choose a saved and enabled manual template for an open or closed program.");
        if (!(await isSmtpEnabled())) invalid("Configure and enable email delivery first.");
        const receipts = await ledger(p.id, m.id);
        const targets = (await audienceFor(p, m.audience)).filter(r =>
          canSend(receipts.get(keyFor(p.id, m.id, r)), true)
        );
        if (targets.length !== input.expectedCount) conflict();
        return deliverList(p, m, targets);
      }),
  });
}

// Pending schedules live in program settings. Do not replay stale messages after
// an extended outage. Only saved, enabled schedules can reach this worker.
export async function processScheduledMail(now = new Date()) {
  if (!(await isSmtpEnabled())) return;
  const db = await database();
  const rows = await db
    .select({ id: programs.id })
    .from(programs)
    .where(and(inArray(programs.status, ["open", "closed"]), isNotNull(programs.emailConfig)));
  for (const row of rows) {
    const p = await programOrThrow(row.id);
    if (!allowedStatus(p) || !p.emailConfig?.library) continue;
    for (const m of getMessages(p)) {
      if (m.timing !== "scheduled" || !m.enabled || !m.sendAt || validateMessage(m)) continue;
      const when = new Date(m.sendAt);
      const delay = now.getTime() - when.getTime();
      if (!Number.isFinite(delay) || delay < 0 || delay >= 86400000) continue;
      const key = runKey(p.id, m);
      if (!(await claim(key, false))) continue;
      try {
        await deliverList(p, m, await audienceFor(p, m.audience, when), when);
        await mark(key, "done");
      } catch {
        await mark(key, "failed");
        console.warn("A scheduled mailing could not be completed. Review delivery history.");
      }
    }
  }
}
export function startMailScheduler() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processScheduledMail();
    } catch {
      console.warn("Unable to check scheduled program mail.");
    } finally {
      running = false;
    }
  };
  setInterval(tick, 60000).unref();
  void tick();
}
