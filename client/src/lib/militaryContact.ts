import type { FormField } from "../../../drizzle/schema";

type Contact = { name: string; email: string; phone: string; organization: string };
type ContactFields = { name: string; email: string; phone: string };
type Answers = Record<string, unknown>;

// The 2027 registration's first configured section collects the same contact
// used for drafts, registration records and notifications.
export function militaryContactFields(
  slug: string | undefined,
  fields: FormField[],
  requireOrganization = false,
): ContactFields | undefined {
  if (slug !== "military-appreciation-night-2027" || requireOrganization) return;
  const [heading, ...rest] = fields;
  if (heading?.type !== "heading" || heading.conditionalOn) return;
  const nextHeading = rest.findIndex(field => field.type === "heading");
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  const name = section.find(field => field.id === "registrant_name" && field.type === "text");
  const email = section.find(field => field.id === "registrant_email" && field.type === "email");
  const phone = section.find(field => field.id === "registrant_phone" && field.type === "phone");
  if (!name || !email || !phone || name.conditionalOn || email.conditionalOn || phone.conditionalOn) return;
  return { name: name.id, email: email.id, phone: phone.id };
}

export function registrationContact(contact: Contact, fields: ContactFields | undefined, answers: Answers): Contact {
  if (!fields) return contact;
  const textAnswer = (id: string) => typeof answers[id] === "string" ? answers[id].trim() : "";
  return { name: textAnswer(fields.name), email: textAnswer(fields.email), phone: textAnswer(fields.phone), organization: contact.organization };
}

export function restoreContactAnswers(contact: Contact, fields: ContactFields | undefined, answers: Answers): Answers {
  if (!fields) return answers;
  const restored = { ...answers };
  for (const key of ["name", "email", "phone"] as const) {
    const id = fields[key];
    if (typeof restored[id] !== "string" || !restored[id].trim()) restored[id] = contact[key];
  }
  return restored;
}
