import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Program } from "../drizzle/schema";
import { getMessages, type ProgramMessage } from "../shared/programMail";
import { hasReceipts } from "./programDelivery";
import { validateMailConfig } from "./validateMail";

vi.mock("./programDelivery", () => ({ hasReceipts: vi.fn() }));

const military = {
  id: 3, programType: "registration", name: "Military Appreciation Night", slug: "manar",
  emailConfig: { confirmationSubject: "Kolbie's edited confirmation", reviewerNotificationEnabled: true },
} as Program;
const awards = {
  id: 17, programType: "awards", name: "Awards", slug: "awards",
  formConfig: { submitButtonText: "Submit Nomination", fields: [{ type: "email", id: "nominee_email", label: "Nominee" }] },
} as Program;
const future = () => new Date(Date.now() + 86_400_000).toISOString();
const past = new Date(0).toISOString();
function edit(program: Program, id: string, changes: Partial<ProgramMessage>) {
  return getMessages(program).map(m => m.id === id ? { ...m, ...changes } : m);
}
const extra: ProgramMessage = {
  id: "custom-" + randomUUID(), name: "Added", subject: "An update",
  body: "Hello {{applicant_name}}", audience: "accepted", timing: "manual", enabled: false,
};

describe("template library validation", () => {
  beforeEach(() => { vi.mocked(hasReceipts).mockReset().mockResolvedValue(false); });

  it("preserves prior wording, disables military reviewer assignments and syncs active templates", async () => {
    const library = [...getMessages(military), extra];
    const saved = await validateMailConfig(military, { library, confirmationSubject: "Stale flat setting" });
    expect(saved.confirmationSubject).toBe(military.emailConfig!.confirmationSubject);
    expect(saved.reviewerNotificationEnabled).toBe(false);
    expect(saved.library).toHaveLength(library.length);
    const active = edit(awards, "statusUpdate", { enabled: true, subject: "Changed" });
    const next = await validateMailConfig(awards, { library: active, awardStage: "application" });
    expect(next.confirmationSubject).toBe(active.find(m => m.id === "applicationConfirmation")!.subject);
    expect(next.statusUpdateEnabled).toBe(true);
    expect(next.statusUpdateSubject).toBe("Changed");
    expect(next.reviewerAssignmentBody).toContain("{{reviewer_link}}");
  });

  it("keeps old flat updates available until a template library is saved", async () => {
    const legacy = await validateMailConfig(military, { confirmationEnabled: false });
    expect(legacy).toMatchObject({ confirmationEnabled: false, confirmationSubject: military.emailConfig!.confirmationSubject });
    const current = { ...military, emailConfig: { library: getMessages(military) } };
    await expect(validateMailConfig(current, { confirmationEnabled: true })).rejects.toThrow(/Reload/);
  });

  it("rejects forged IDs, illegal recipient changes, automatic triggers, omissions and duplicate IDs", async () => {
    const original = getMessages(military);
    for (const library of [
      [...original, { ...extra, id: "custom-forged" }],
      [...original, { ...extra, id: "reviewerReminder" }],
      [...original, { ...extra, timing: "automatic" }],
      [...original, { ...extra, audience: "reviewers" }],
      [...original, extra, extra], original.slice(1),
      edit(military, "accepted", { audience: "waitlist" }),
      edit(military, "accepted", { timing: "manual" }),
      edit(military, "eventInfo", { timing: "automatic" }),
      edit(military, "confirmation", { body: "{{reviewer_link}}" }),
      edit(military, "pickupInfo", { enabled: true }),
    ]) {
      await expect(validateMailConfig(military, { library })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("guards active nomination recipients without blocking an inactive or disabled template", async () => {
    const library = edit(awards, "nomineeNotice", { enabled: true });
    await expect(validateMailConfig(awards, { library })).resolves.toBeDefined();
    const stale = { library, nomineeEmailFieldId: "removed" };
    await expect(validateMailConfig(awards, stale)).rejects.toThrow(/nominee email/);
    await expect(validateMailConfig(awards, { ...stale, awardStage: "application" })).resolves.toBeDefined();
    await expect(validateMailConfig(awards, { ...stale, library: getMessages(awards) })).resolves.toBeDefined();
  });

  it("accepts future schedules, rejects invalid dates and prevents retroactive activation", async () => {
    const schedule = { timing: "scheduled" as const, enabled: true };
    const save = (changes: Partial<ProgramMessage>) => validateMailConfig(military, {
      library: edit(military, "waitlistFinal", changes),
    });
    await expect(save({ ...schedule, sendAt: future() })).resolves.toBeDefined();
    await expect(save({ timing: "scheduled", enabled: false })).resolves.toBeDefined();
    await expect(save({ timing: "manual", sendAt: future() })).rejects.toThrow();
    for (const sendAt of [undefined, past, "invalid date", "2029-02-29T16:00:00.000Z"]) {
      await expect(save({ ...schedule, sendAt })).rejects.toThrow();
    }
    const library = edit(military, "waitlistFinal", { ...schedule, sendAt: past });
    await expect(validateMailConfig({ ...military, emailConfig: { library } }, { library })).resolves.toBeDefined();
    const disabled = edit(military, "waitlistFinal", { ...schedule, sendAt: past, enabled: false });
    await expect(validateMailConfig({ ...military, emailConfig: { library: disabled } }, { library })).rejects.toThrow();
  });

  it("locks timing, recipients and ID reuse after delivery but permits wording changes", async () => {
    vi.mocked(hasReceipts).mockResolvedValue(true);
    const stored = { ...military, emailConfig: { library: [...getMessages(military), extra] } };
    const incoming = (changes: Partial<ProgramMessage>) => ({ library: edit(stored, extra.id, changes) });
    await expect(validateMailConfig(stored, incoming({ audience: "waitlist" }))).rejects.toThrow(/Delivery/);
    await expect(validateMailConfig(stored, incoming({ timing: "scheduled", sendAt: future() }))).rejects.toThrow(/Delivery/);
    await expect(validateMailConfig(military, incoming({}))).rejects.toThrow(/Delivery/);
    await expect(validateMailConfig(stored, incoming({ subject: "New subject" }))).resolves.toBeDefined();
  });
});
