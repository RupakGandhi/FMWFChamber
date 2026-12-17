import type { Program, EmailConfig } from "../drizzle/schema";
import { awardStage } from "./awardMail";
import { defaultTemplates } from "./defaultMail";
import { DEFAULT_DRAFT_REMINDER } from "./applicationDrafts";

export const audienceLabels = {
  accepted: "Accepted requests, including Chamber tickets",
  included: "Accepted with Chamber tickets",
  waitlist: "Currently waitlisted",
  requests: "Ticket requesters",
  nominators: "Nominators",
  nominees: "Nominees with a separate email address",
  applicants: "Applicants",
  nominationDrafts: "Unfinished nominations",
  applicationDrafts: "Unfinished applications",
  reviewers: "Reviewers with unfinished reviews",
  submissions: "All submitted entries",
  status: "Applicant whose status changed",
};
export type MailAudience = keyof typeof audienceLabels;
export type ProgramMessage = {
  id: string;
  name: string;
  subject: string;
  body: string;
  audience: MailAudience;
  timing: "automatic" | "manual" | "scheduled";
  enabled: boolean;
  sendAt?: string;
};

type Source = Pick<Program, "programType" | "name" | "slug" | "formConfig" | "settings" | "emailConfig">;
export function isMilitary(
  p: { programType: string; name?: string; slug?: string; id?: number } | null | undefined
) {
  return (
    p?.programType === "registration" &&
    (p.id === 3 || /military[\s-]+appreciation|\bmanar\b/i.test([p.slug, p.name].join(" ")))
  );
}

export function audienceOptions(p: Source) {
  const options: MailAudience[] = isMilitary(p)
    ? ["accepted", "included", "waitlist", "requests"]
    : p.programType === "awards"
      ? ["nominators", "nominees", "nominationDrafts", "applicants", "applicationDrafts", "reviewers"]
      : ["submissions", "applicationDrafts", "reviewers"];
  return options.map(value => ({ value, label: audienceLabels[value] }));
}

const triggers: Record<string, string> = {
  confirmation: "When an entry is submitted",
  accepted: "When a ticket request is accepted",
  included: "When accepted with Chamber tickets",
  waitlist: "When a request joins the waitlist",
  nominationConfirmation: "When a nomination is submitted",
  nomineeNotice: "When a nomination lists a separate nominee email",
  applicationConfirmation: "When an application is submitted",
  reviewerAssignment: "When a reviewer is assigned",
  statusUpdate: "When a submission’s status changes",
};
export function automaticLabel(id: string): string | undefined {
  return Object.hasOwn(triggers, id) ? triggers[id] : undefined;
}

function msg(
  id: string,
  name: string,
  audience: MailAudience,
  subject: string,
  body: string,
  enabled = false
): ProgramMessage {
  return { id, name, audience, subject, body, timing: automaticLabel(id) ? "automatic" : "manual", enabled };
}
function note(
  id: string,
  name: string,
  audience: MailAudience,
  subject: string,
  body: string,
  enabled = false
) {
  return msg(
    id,
    name,
    audience,
    subject,
    "Hello {{applicant_name}},\n\n" + body + "\n\nThank you,\nFMWF Chamber of Commerce",
    enabled
  );
}
export function builtInMessages(p: Source): ProgramMessage[] {
  const existing = (
    id: keyof typeof defaultTemplates,
    name: string,
    audience: MailAudience,
    enabled: boolean
  ) => msg(id, name, audience, defaultTemplates[id].subject, defaultTemplates[id].body, enabled);
  if (isMilitary(p))
    return [
      note(
        "confirmation",
        "MANAR Ticket Request Confirmation",
        "requests",
        "Ticket request received for {{program_name}}",
        "We received your request for {{ticket_count}} ticket(s). We’ll follow up to let you know whether we can provide the tickets or need to place you on the waitlist. Your request number is {{application_number}}.",
        true
      ),
      note(
        "accepted",
        "MANAR Ticket Accepted",
        "accepted",
        "Your ticket request for {{program_name}} is accepted",
        "We’ve accepted your request for {{ticket_count}} ticket(s). We’ll send event and ticket pickup details separately.\n\n{{participant_form_link}}"
      ),
      note(
        "included",
        "MANAR Accepted with Chamber Tickets",
        "included",
        "Your tickets for {{program_name}} are included",
        "We’ve accepted your ticket request. The tickets you requested are included in the tickets the Chamber is providing for your participation in the event. You won’t need a second set of tickets.\n\n{{participant_form_link}}"
      ),
      note(
        "waitlist",
        "MANAR Ticket Waitlisted",
        "waitlist",
        "Waitlist update for {{program_name}}",
        "We’ve placed your request for {{ticket_count}} ticket(s) on the waitlist. We’ll let you know if tickets become available."
      ),
      note(
        "waitlistFinal",
        "MANAR Final Waitlist Update",
        "waitlist",
        "An update on your ticket request for {{program_name}}",
        "Thank you for your patience. We weren’t able to move your request off the waitlist this year. We appreciate your interest and hope you’ll join us at a future event."
      ),
      note(
        "eventInfo",
        "MANAR Event Information",
        "accepted",
        "Event information for {{program_name}}",
        "We look forward to seeing you at {{program_name}}!\n\n[Add the event date, time, location and arrival instructions.]"
      ),
      note(
        "pickupInfo",
        "MANAR Ticket Pick Up Information",
        "accepted",
        "Ticket pickup for {{program_name}}",
        "Your tickets are confirmed.\n\n[Add the pickup location, times, identification requirements and contact information.]"
      ),
    ];
  const awards = p.programType === "awards";
  const list: ProgramMessage[] = awards
    ? [
        note(
          "nominationConfirmation",
          "Awards Nomination Confirmation",
          "nominators",
          "Nomination received for {{program_name}}",
          "Thank you for submitting a nomination for {{program_name}}. Your confirmation number is {{application_number}}.",
          true
        ),
        note(
          "nominationReminder",
          "Awards Unfinished Nomination Reminder",
          "nominationDrafts",
          "Finish your nomination for {{program_name}}",
          "Your nomination has been saved but hasn’t been submitted. Use your private link to finish it.\n\n{{resume_link}}\n{{deadline_line}}"
        ),
        msg(
          "nomineeNotice",
          "Awards You’ve Been Nominated",
          "nominees",
          "You’ve been nominated for {{program_name}}",
          "Hello {{nominee_name}},\n\nCongratulations! You’ve been nominated for {{program_name}}. The Chamber will follow up with any next steps.\n\nFMWF Chamber of Commerce"
        ),
        note(
          "applicationConfirmation",
          "Awards Application Confirmation",
          "applicants",
          "Application received for {{program_name}}",
          "Thank you for applying for {{program_name}}. Your confirmation number is {{application_number}}.",
          true
        ),
        msg(
          "applicationReminder",
          "Awards Unfinished Application Reminder",
          "applicationDrafts",
          DEFAULT_DRAFT_REMINDER.subject,
          DEFAULT_DRAFT_REMINDER.body
        ),
      ]
    : [existing("confirmation", "Application Confirmation", "submissions", true)];
  return [
    ...list,
    existing("reviewerReminder", awards ? "Awards Review Reminder" : "Reviewer Reminder", "reviewers", false),
    existing("reviewerAssignment", "Reviewer Assignment", "reviewers", true),
    existing("statusUpdate", "Status Update", "status", false),
  ];
}
export function confirmationKey(p: Source) {
  return p.programType !== "awards"
    ? "confirmation"
    : awardStage(p) === "nomination"
      ? "nominationConfirmation"
      : "applicationConfirmation";
}

export function getMessages(p: Source): ProgramMessage[] {
  const c = p.emailConfig ?? {};
  const stored = Array.isArray(c.library) ? c.library : [];
  const result = builtInMessages(p).map(m => {
    const saved = stored.find(item => item.id === m.id);
    if (saved) return { ...saved, audience: m.audience };
    if (m.id === confirmationKey(p)) {
      m.subject = c.confirmationSubject || m.subject;
      m.body = c.confirmationBody || m.body;
      m.enabled = c.confirmationEnabled ?? true;
    }
    if (m.id === "reviewerAssignment") {
      m.subject = c.reviewerAssignmentSubject || m.subject;
      m.body = c.reviewerAssignmentBody || m.body;
      m.enabled = c.reviewerNotificationEnabled ?? true;
    }
    if (m.id === "reviewerReminder") {
      m.subject = c.reviewerReminderSubject || m.subject;
      m.body = c.reviewerReminderBody || m.body;
    }
    if (m.id === "statusUpdate") {
      m.subject = c.statusUpdateSubject || m.subject;
      m.body = c.statusUpdateBody || m.body;
      m.enabled = c.statusUpdateEnabled ?? false;
    }
    return m;
  });
  return [...result, ...stored.filter(m => m.id.startsWith("custom-"))];
}

export function variablesFor(a: MailAudience): string[] {
  if (a === "nominees") return ["program_name", "nominee_name"];
  if (a === "reviewers") return ["program_name", "reviewer_name", "reviewer_link", "pending_count"];
  if (a === "applicationDrafts" || a === "nominationDrafts")
    return ["program_name", "applicant_name", "resume_link", "deadline_line"];
  const keys = [
    "program_name",
    "applicant_name",
    "applicant_email",
    "application_number",
    "application_status",
  ];
  if (["accepted", "included", "waitlist", "requests"].includes(a)) keys.push("ticket_count");
  if (["accepted", "included", "status"].includes(a)) keys.push("participant_form_link");
  return keys;
}

const samples: Record<string, string> = {
  program_name: "Sample Chamber Program",
  applicant_name: "Sam Taylor",
  applicant_email: "sam@example.com",
  nominee_name: "Alex River",
  application_number: "2027-0042",
  ticket_count: "4",
  application_status: "Accepted",
  reviewer_name: "Jamie Lee",
  reviewer_link: "[Secure review link]",
  pending_count: "3",
  resume_link: "[Private resume link]",
  participant_form_link: "[Participant form link]",
  deadline_line: "The deadline is May 15.",
};
export function previewText(value: string) {
  return value.replace(/\{\{(\w+)\}\}/g, (all, key) => (Object.hasOwn(samples, key) ? samples[key] : all));
}
export function validateMessage(m: ProgramMessage): string | undefined {
  if (!m.name.trim() || m.name.length > 100) return "Enter a template name of up to 100 characters.";
  if (!m.subject.trim() || m.subject.length > 300 || /[\r\n]/.test(m.subject))
    return "Enter a one-line subject of up to 300 characters.";
  if (!m.body.trim() || m.body.length > 10000) return "Enter a message of up to 10,000 characters.";
  const allowed = variablesFor(m.audience);
  const raw = m.subject + "\n" + m.body;
  for (const [, token] of Array.from(raw.matchAll(/\{\{([^{}]+)\}\}/g)))
    if (!allowed.includes(token)) return "This audience cannot use {{" + token + "}}.";
  if (/\{\{|\}\}/.test(raw.replace(/\{\{\w+\}\}/g, "")))
    return "Check the double braces around your variables.";
  if (/\{\{(?:reviewer_link|resume_link|participant_form_link)\}\}/.test(m.subject))
    return "Put private links in the message body only.";
  if (m.audience.endsWith("Drafts") && !m.body.includes("{{resume_link}}"))
    return "Add {{resume_link}} to the message.";
  if (m.enabled && /\[Add (?:the event date|the pickup location)/i.test(m.body))
    return "Replace the instructions in brackets before enabling this message.";
  if (m.timing === "scheduled" && m.enabled && (!m.sendAt || !Number.isFinite(Date.parse(m.sendAt))))
    return "Choose a delivery date and time.";
}

// Accept local wall time only if it maps to exactly one Central instant, including DST changes.
const central = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export function toCentralInput(iso?: string) {
  return iso && Number.isFinite(Date.parse(iso)) ? central.format(new Date(iso)).replace(" ", "T") : "";
}
export function fromCentralInput(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return "";
  const t = Date.parse(value + "Z");
  if (!Number.isFinite(t)) return "";
  const candidates = [5, 6]
    .map(h => new Date(t + h * 3600000).toISOString())
    .filter(iso => toCentralInput(iso) === value);
  return candidates.length === 1 ? candidates[0] : "";
}

export function copyMailConfig(c: EmailConfig | null) {
  if (!c?.library) return c;
  return {
    ...c,
    library: c.library.map(m => (m.timing === "scheduled" ? { ...m, sendAt: undefined, enabled: false } : m)),
  };
}
