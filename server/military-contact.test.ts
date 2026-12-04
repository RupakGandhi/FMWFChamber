import { describe, expect, it } from "vitest";
import type { FormField } from "../drizzle/schema";
import { militaryContactFields, registrationContact, restoreContactAnswers } from "../client/src/lib/militaryContact";

const slug = "military-appreciation-night-2027";
const fields: FormField[] = [
  { id: "contact", type: "heading", label: "Contact Information" },
  { id: "registrant_name", type: "text", label: "Your First and Last Name", required: true },
  { id: "registrant_email", type: "email", label: "Email Address", required: true },
  { id: "registrant_phone", type: "phone", label: "Phone Number", required: true },
  { id: "military", type: "heading", label: "Military Service Information" },
];
const previousContact = { name: "First Last", email: "first@example.com", phone: "701-555-0100", organization: "Unit" };
const answers = {
  registrant_name: " Current Name ",
  registrant_email: "current@example.com",
  registrant_phone: "701-555-0101",
  service_branch: "Army",
};

describe("Military Appreciation Night contact section", () => {
  it("links the first section's contact fields even when Chamber staff rename them", () => {
    const renamed = fields.map(field => ({ ...field, label: "New label" }));
    expect(militaryContactFields(slug, renamed)).toEqual({
      name: "registrant_name", email: "registrant_email", phone: "registrant_phone",
    });
  });

  it("retains the standard contact step for other programs and when the configured section cannot supply all contacts", () => {
    expect(militaryContactFields("leadership-fmwf", fields)).toBeUndefined();
    expect(militaryContactFields(slug, [fields[4]])).toBeUndefined();
    expect(militaryContactFields(slug, fields, true)).toBeUndefined();
    expect(militaryContactFields(slug, [fields[0], fields[1], fields[4], ...fields.slice(2, 4)])).toBeUndefined();
    expect(militaryContactFields(slug, fields.map(field => field.type === "email" ? {
      ...field, conditionalOn: { fieldId: "type", value: "x" },
    } : field))).toBeUndefined();
    expect(registrationContact(previousContact, undefined, answers)).toEqual(previousContact);
  });

  it("uses the current answers for both the registration contact and saved-draft recipient", () => {
    const ids = militaryContactFields(slug, fields);
    expect(registrationContact(previousContact, ids, answers)).toEqual({
      name: "Current Name", email: "current@example.com", phone: "701-555-0101", organization: "Unit",
    });
    expect(registrationContact(previousContact, ids, { ...answers, registrant_email: "" }).email).toBe("");
  });

  it("fills missing legacy answers, preserves the retained section's edits, and round-trips without losing other answers", () => {
    const ids = militaryContactFields(slug, fields);
    const restored = restoreContactAnswers(previousContact, ids, { service_branch: "Army", registrant_name: "Updated Name" });
    expect(restored).toEqual({
      service_branch: "Army", registrant_name: "Updated Name", registrant_email: previousContact.email,
      registrant_phone: previousContact.phone,
    });
    expect(restoreContactAnswers(registrationContact(previousContact, ids, restored), ids, restored)).toEqual(restored);
    expect(restoreContactAnswers(previousContact, undefined, answers)).toBe(answers);
  });
});
