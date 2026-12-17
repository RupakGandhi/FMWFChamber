import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { describe, expect, it } from "vitest";
import { reviewerAssignments, systemSettings, type Application, type Program } from "../drizzle/schema";
import * as db from "./db";
import { applicationRecipient, audienceFor, recheckRecipient } from "./mailAudience";

const military = {
  id: 3, name: "Military Appreciation Night", programType: "registration",
  settings: { ticketFieldId: "requested" },
} as Program;
const request = {
  id: 9, programId: 3, applicantEmail: "applicant@example.test", applicantName: "Taylor",
  applicationNumber: "T-9", formData: { requested: "6+" }, status: "accepted", participantAccessToken: "token",
} as unknown as Application;

describe("isolated recipient values", () => {
  it("limits the participant link to approved military requests with participant forms enabled", () => {
    const values = applicationRecipient(military, request)!.values;
    expect(values.ticket_count).toBe("6");
    expect(values.participant_form_link).toMatch(/\/participant-form\/token$/);
    expect(applicationRecipient(military, { ...request, status: "waitlist" })!.values.participant_form_link).toBe("");
    expect(applicationRecipient({ ...military, settings: { participantFormEnabled: false } }, request)!.values.participant_form_link).toBe("");
    expect(applicationRecipient({ ...military, programType: "leadership" }, request)!.values.participant_form_link).toBe("");
    expect(applicationRecipient(military, { ...request, programId: 4 })).toBeNull();
    expect(applicationRecipient(military, { ...request, applicantEmail: "one@example.test, two@example.test" })).toBeNull();
  });

  it("never gives a nominee a submitter's information or access link", () => {
    const program = {
      ...military, programType: "awards" as const, formConfig: { fields: [
        { type: "text" as const, id: "nominee_name", label: "Name" },
        { type: "email" as const, id: "nominee_email", label: "Email" },
      ] },
    };
    const entry = { ...request, formData: { nominee_name: "Dana", nominee_email: "dana@example.test" } };
    const target = applicationRecipient(program, entry, true)!;
    expect(target.email).toBe("dana@example.test");
    expect(target.values).toEqual({ program_name: program.name, nominee_name: "Dana" });
  });

  it("rejects incompatible audiences before selecting any recipients", async () => {
    expect(await audienceFor(military, "reviewers")).toEqual([]);
    expect(await audienceFor(military, "status")).toEqual([]);
    expect(await audienceFor({ ...military, programType: "awards" }, "accepted")).toEqual([]);
    expect(await audienceFor({ ...military, programType: "awards" }, "nominationDrafts")).toEqual([]);
  });
});

describe.skipIf(process.env.RUN_DB_E2E !== "true")("stored audience checks", () => {
  it("keeps requests and pending reviewer counts scoped, rechecking address, draft, and status changes", async () => {
    const connection = (await db.getDb())!;
    const suffix = nanoid();
    const programs: number[] = [];
    const reviewers: number[] = [];
    let key: string | undefined;
    const cutoff = new Date(Date.now() + 60_000);
    const future = new Date(Date.now() + 120_000);
    try {
      const ticketId = await db.createProgram({ name: military.name, slug: "tickets-" + suffix, programType: "registration", status: "closed", year: 2027 });
      programs.push(ticketId);
      const awardId = await db.createProgram({ name: "Awards", slug: "awards-" + suffix, programType: "awards", status: "open", year: 2027,
        settings: { saveAndReturnEnabled: true }, formConfig: { fields: [], submitButtonText: "Submit Nomination" } });
      programs.push(awardId);
      const ticket = (await db.getProgramById(ticketId))!;
      const award = (await db.getProgramById(awardId))!;
      const app = (programId: number, status: Application["status"] = "submitted") =>
        db.createApplication({ programId, status, applicantName: "Taylor", applicantEmail: "taylor@example.test" });
      const accepted = await app(ticketId, "accepted");
      const included = await app(ticketId, "accepted");
      key = "ticket.included:" + included.id;
      await connection.insert(systemSettings).values({ key, value: true });
      const waiting = await app(ticketId, "waitlist");
      expect(await audienceFor(ticket, "accepted", cutoff)).toHaveLength(2);
      expect((await audienceFor(ticket, "included", cutoff)).map(r => r.id)).toEqual([included.id]);
      expect(await audienceFor(ticket, "requests", cutoff)).toHaveLength(3);
      const [prior] = await audienceFor(ticket, "waitlist", cutoff);
      expect(prior.id).toBe(waiting.id);
      await db.updateApplication(waiting.id, { status: "accepted", updatedAt: future });
      expect(await recheckRecipient(ticket, "waitlist", prior)).toBeNull();
      expect(await audienceFor(ticket, "accepted", cutoff)).toHaveLength(2);
      const draft = { programId: awardId, applicantName: "Pat", applicantEmail: "pat@example.test", token: nanoid() };
      const draftId = await db.createApplicationDraft(draft);
      await db.createApplicationDraft({ ...draft, token: nanoid(), createdAt: future });
      expect(await audienceFor(award, "applicationDrafts")).toEqual([]);
      const drafts = await audienceFor(award, "nominationDrafts", cutoff);
      expect(drafts.map(d => d.id)).toEqual([draftId]);
      expect(drafts[0].values.resume_link).toContain("?resume=" + draft.token);
      expect(await audienceFor({ ...award, status: "closed" }, "nominationDrafts")).toEqual([]);
      expect(await audienceFor({ ...award, settings: { ...award.settings, applicationDeadline: "2020-01-01" } }, "nominationDrafts")).toEqual([]);
      await db.updateApplicationDraft(draftId, { applicantEmail: "changed@example.test" });
      expect(await recheckRecipient(award, "nominationDrafts", drafts[0])).toBeNull();
      await db.deleteApplicationDraft(draftId);
      expect(await audienceFor(award, "nominationDrafts", cutoff)).toEqual([]);
      const reviewer = await db.createReviewer({ name: "Robin", email: "reviewer-" + suffix + "@example.test" });
      reviewers.push(reviewer.id);
      const inactive = await db.createReviewer({ name: "Off", email: "off-" + suffix + "@example.test", isActive: false });
      reviewers.push(inactive.id);
      const first = await app(awardId);
      const second = await app(awardId);
      const third = await app(awardId);
      const fourth = await app(awardId);
      await connection.insert(reviewerAssignments).values([
        { reviewerId: reviewer.id, programId: awardId, applicationId: first.id },
        { reviewerId: reviewer.id, programId: awardId, applicationId: second.id, status: "in_progress" },
        { reviewerId: reviewer.id, programId: awardId, applicationId: third.id, status: "completed" },
        { reviewerId: reviewer.id, programId: awardId, applicationId: fourth.id, assignedAt: future },
        { reviewerId: inactive.id, programId: awardId, applicationId: first.id },
        { reviewerId: reviewer.id, programId: ticketId, applicationId: accepted.id },
      ]);
      const pending = await audienceFor(award, "reviewers", cutoff);
      expect(pending).toHaveLength(1);
      expect(pending[0].values.pending_count).toBe("2");
      expect((await audienceFor(award, "reviewers"))[0].values.pending_count).toBe("3");
      await db.updateReviewer(reviewer.id, { isActive: false });
      expect(await recheckRecipient(award, "reviewers", pending[0])).toBeNull();
    } finally {
      if (key) await connection.delete(systemSettings).where(eq(systemSettings.key, key));
      for (const id of reviewers) await db.deleteReviewer(id);
      for (const id of programs) {
        await db.updateProgram(id, { status: "archived" });
        await db.deleteProgramPermanently(id);
      }
    }
  });
});
