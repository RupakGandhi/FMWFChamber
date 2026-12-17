import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { applications, programs, systemSettings, waitlist } from "../drizzle/schema";
import type { TrpcContext } from "./_core/context";
import * as db from "./db";
import { adminProcedure, staffReadProcedure } from "./routers";
import {
  addMilitaryWaitlist, includedTicketIds, isIncluded, militaryCapacity, promoteMilitaryWaitlist, ticketDecisionRouter,
  updateMilitaryStatus, type TicketNotice,
} from "./ticketDecisions";

function staff(viewOnly = false): TrpcContext {
  return {
    user: { id: 33, role: viewOnly ? "user" : "admin", viewOnly, isActive: true, loginMethod: "native" },
    req: { protocol: "https", headers: {} }, res: {},
  } as TrpcContext;
}

function selection(programId: number, appIds: number[], decision: "accepted" | "included" | "waitlist", status = "submitted") {
  return { programId, applicationIds: appIds, expectedStatuses: appIds.map(id => ({ id, status })), decision };
}

describe("Military ticket decisions", () => {
  it("rejects missing, repeated or mismatched selections and staff without administrative access", async () => {
    const router = ticketDecisionRouter(adminProcedure, staffReadProcedure, vi.fn());
    const admin = router.createCaller(staff());
    const viewer = router.createCaller(staff(true));
    const input = selection(1, [2], "accepted");
    await expect(admin.decide(selection(1, [], "accepted"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.decide(selection(1, [2, 2], "accepted"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(admin.decide({ ...input, applicationIds: [3] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(viewer.decide(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(router.createCaller({ ...staff(), user: null }).decide(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe.skipIf(process.env.RUN_DB_E2E !== "true")("Military decision transactions", () => {
  it("locks capacity, distinguishes Chamber coverage, updates waitlists and sends only after commit", async () => {
    const database = await db.getDb();
    if (!database) throw new Error("Database required for ticket tests");
    const suffix = randomUUID();
    const ids: number[] = [];
    const appIds: number[] = [];
    const settings = { maxCapacity: 6, waitlistEnabled: true, ticketFieldId: "tickets", participantFormEnabled: true };
    const delivered: string[] = [];
    const notify: TicketNotice = async ({ application, decision }) => {
      const saved = await db.getApplicationById(application.id);
      if (saved?.status !== application.status || await isIncluded(application.id) !== (decision === "included")) {
        throw new Error("Delivery attempted before the decision was committed");
      }
      delivered.push(`${application.id}:${decision}`);
      return "sent";
    };
    const router = ticketDecisionRouter(adminProcedure, staffReadProcedure, notify);
    const admin = router.createCaller(staff());
    const viewer = router.createCaller(staff(true));
    const makeRequest = async (programId: number, tickets: string) => {
      const app = await db.createApplication({
        programId, applicantName: "Sample Request", applicantEmail: "tickets@example.test", formData: { tickets },
      });
      appIds.push(app.id);
      return app;
    };
    try {
      const programId = await db.createProgram({
        name: "Military Appreciation Night 2099", slug: `military-appreciation-night-${suffix}`,
        year: 2099, programType: "registration", status: "closed", settings,
      });
      ids.push(programId);
      const other = await db.createProgram({
        name: "Unrelated award", slug: `unrelated-${suffix}`, year: 2099, programType: "awards",
      });
      ids.push(other);
      const a = await makeRequest(programId, "6+");
      const b = await makeRequest(programId, "2");
      const c = await makeRequest(programId, "7_tickets");
      const d = await makeRequest(programId, "");
      const unrelated = await makeRequest(other, "3");
      await expect(admin.decide(selection(programId, [a.id, unrelated.id], "accepted"))).rejects.toThrow(/belong/);
      await expect(admin.decide(selection(other, [unrelated.id], "accepted"))).rejects.toThrow(/Military/);
      await expect(admin.decide(selection(programId, [a.id, d.id], "included"))).rejects.toThrow(/quantity/);
      await expect(admin.decide(selection(programId, [a.id, b.id], "accepted"))).rejects.toThrow(/capacity/);
      expect((await db.getApplicationById(a.id))?.status).toBe("submitted");
      expect(delivered).toHaveLength(0);

      const first = selection(programId, [a.id], "accepted");
      const responses = await Promise.all([admin.decide(first), admin.decide(first)]);
      expect(responses.map(r => r.sent).sort()).toEqual([0, 1]);
      expect(delivered).toEqual([`${a.id}:accepted`]);
      expect((await militaryCapacity(programId, "tickets")).allocated).toBe(6);
      await expect(admin.decide(selection(programId, [b.id], "accepted"))).rejects.toThrow(/capacity/);
      await expect(admin.decide(selection(programId, [a.id, b.id], "included"))).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await viewer.includedIds({ programId })).toEqual([]);

      const covered = selection(programId, [c.id], "included");
      expect(await admin.decide(covered)).toMatchObject({ changed: 1, sent: 1 });
      expect(await admin.decide(covered)).toMatchObject({ changed: 0, sent: 0 });
      expect((await db.getApplicationById(c.id))?.participantAccessToken).toEqual(c.participantAccessToken);
      expect(await viewer.includedIds({ programId })).toEqual([c.id]);
      expect(await includedTicketIds(programId, new Date("2020-01-01T00:00:00Z"))).toEqual([]);
      expect((await militaryCapacity(programId, "tickets")).allocated).toBe(6);
      await expect(admin.decide(selection(programId, [c.id], "accepted", "included"))).rejects.toThrow(/capacity/);
      expect(await updateMilitaryStatus(programId, c.id, "accepted", notify)).toMatchObject({ changed: 0 });
      expect(await isIncluded(c.id)).toBe(true);

      const wait = selection(programId, [b.id], "waitlist");
      await Promise.all([admin.decide(wait), admin.decide(wait)]);
      const row = await addMilitaryWaitlist(programId, b.id, notify);
      expect(await db.getWaitlistByProgram(programId)).toHaveLength(1);
      expect(delivered.filter(m => m === `${b.id}:waitlist`)).toHaveLength(1);
      await expect(promoteMilitaryWaitlist(row.id, notify)).rejects.toThrow(/capacity/);
      await updateMilitaryStatus(programId, a.id, "submitted", notify);
      expect((await db.getApplicationById(b.id))?.status).toBe("waitlist");
      await promoteMilitaryWaitlist(row.id, notify);
      await expect(promoteMilitaryWaitlist(row.id, notify)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await db.getWaitlistByProgram(programId))[0].status).toBe("promoted");
      expect(delivered.filter(m => m === `${b.id}:accepted`)).toHaveLength(1);
      await updateMilitaryStatus(programId, c.id, "submitted", notify);
      expect(await isIncluded(c.id)).toBe(false);

      const fail = vi.fn(async () => { throw new Error("Fixture delivery unavailable"); });
      const failed = await updateMilitaryStatus(programId, b.id, "waitlist", fail);
      expect(failed).toMatchObject({ changed: 1, sent: 0, failed: 1 });
      await updateMilitaryStatus(programId, b.id, "waitlist", fail);
      expect(fail).toHaveBeenCalledTimes(1);
      expect(await admin.decide(selection(programId, [b.id], "included", "waitlist"))).toMatchObject({ changed: 1, sent: 1 });
      expect((await db.getWaitlistByProgram(programId)).some(w => w.status === "waiting")).toBe(false);
      expect((await militaryCapacity(programId, "tickets")).allocated).toBe(0);
      await admin.decide(selection(programId, [b.id], "accepted", "included"));
      expect((await militaryCapacity(programId, "tickets")).allocated).toBe(2);
      await admin.decide(selection(programId, [a.id], "waitlist"));
      await db.updateProgram(programId, { settings: { ...settings, autoWaitlistPromotionEnabled: true } });
      await updateMilitaryStatus(programId, b.id, "rejected", notify);
      expect((await db.getApplicationById(a.id))?.status).toBe("accepted");
      expect((await db.getApplicationById(unrelated.id))?.status).toBe("submitted");

      // Simultaneous staff decisions for distinct requests must not oversell the last seats.
      await db.updateProgram(programId, { settings });
      await updateMilitaryStatus(programId, a.id, "submitted", notify);
      const rival = await makeRequest(programId, "6");
      const before = delivered.length;
      const race = await Promise.allSettled([a.id, rival.id].map(id => admin.decide(selection(programId, [id], "accepted"))));
      expect(race.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(delivered).toHaveLength(before + 1);
      expect((await militaryCapacity(programId, "tickets")).allocated).toBe(6);
      await db.updateProgram(programId, { status: "archived" });
      await expect(admin.decide(selection(programId, [c.id], "included"))).rejects.toThrow(/Archived/);
    } finally {
      if (appIds.length) {
        await database.delete(systemSettings).where(inArray(systemSettings.key, appIds.map(id => `ticket.included:${id}`)));
        await database.delete(waitlist).where(inArray(waitlist.applicationId, appIds));
        await database.delete(applications).where(inArray(applications.id, appIds));
      }
      if (ids.length) await database.delete(programs).where(inArray(programs.id, ids));
    }
  }, 30000);
});
