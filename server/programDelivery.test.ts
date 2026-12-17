import { describe, expect, it } from "vitest";
import type { Program } from "../drizzle/schema";
import {
  copyMailConfig,
  fromCentralInput,
  getMessages,
  toCentralInput,
  validateMessage,
} from "../shared/programMail";
import { renderMail } from "./programDelivery";

const military = {
  id: 3,
  programType: "registration",
  name: "Military Appreciation Night",
  slug: "military-appreciation-night-2027",
  emailConfig: {
    confirmationSubject: "Edited subject",
    confirmationBody: "Saved ticket information",
    confirmationEnabled: true,
  },
} as Program;
const messages = getMessages(military);
const template = (id: string) => messages.find(m => m.id === id)!;

describe("Military ticket communications", () => {
  it("uses the existing text without starting new automations", () => {
    expect(messages.map(m => m.id)).toEqual([
      "confirmation",
      "accepted",
      "included",
      "waitlist",
      "waitlistFinal",
      "eventInfo",
      "pickupInfo",
    ]);
    expect(messages.filter(m => m.enabled)).toEqual([
      expect.objectContaining({ subject: "Edited subject", body: "Saved ticket information" }),
    ]);
    expect(messages.every(m => !validateMessage(m))).toBe(true);
    for (const id of ["eventInfo", "pickupInfo"])
      expect(validateMessage({ ...template(id), enabled: true })).toContain("brackets");
  });
  it.each(["accepted", "included"])(
    "keeps one participant link for %s and renders user input as plain text",
    id => {
      const link = "https://example.com/participant/private";
      const recipient = {
        kind: "application" as const,
        id: 2,
        name: "Name",
        email: "sample@example.com",
        values: { participant_form_link: link, applicant_name: "<b>Name</b>\r\nBcc: test" },
      };
      for (const suffix of ["", " {{participant_form_link}}"]) {
        const result = renderMail(
          { ...template(id), subject: "For {{applicant_name}}", body: "Dear {{applicant_name}}" + suffix },
          recipient
        );
        expect(result.subject).not.toMatch(/[\r\n]/);
        expect(result.text.split(link)).toHaveLength(2);
        expect(result.html).toContain("&lt;b&gt;");
        expect(result.html).not.toContain("<b>");
        expect(result.html.match(/<a href=/g)).toHaveLength(1);
      }
    }
  );
});

describe("Scheduled program email", () => {
  it.each([
    ["2027-01-10T10:00", "2027-01-10T16:00:00.000Z"],
    ["2027-07-10T10:00", "2027-07-10T15:00:00.000Z"],
  ])("round trips %s in Central time", (input, iso) => {
    expect(fromCentralInput(input)).toBe(iso);
    expect(toCentralInput(iso)).toBe(input);
  });
  it.each(["2027-03-14T02:30", "2027-11-07T01:30", "2027-02-29T14:15"])(
    "does not guess an instant for %s",
    value => {
      expect(fromCentralInput(value)).toBe("");
    }
  );
  it("resets copied schedules without touching the original", () => {
    const schedule = {
      ...template("waitlistFinal"),
      timing: "scheduled" as const,
      enabled: true,
      sendAt: "2027-01-10T16:00:00.000Z",
    };
    const result = copyMailConfig({ library: [template("confirmation"), schedule] });
    expect(result?.library?.[0]).toEqual(template("confirmation"));
    expect(result?.library?.[1]).toMatchObject({ enabled: false, sendAt: undefined });
    expect(schedule.enabled).toBe(true);
  });
});
