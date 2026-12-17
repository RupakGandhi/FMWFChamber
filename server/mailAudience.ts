import { and, countDistinct, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import {
  applications, applicationDrafts, reviewers, reviewerAssignments,
  type Application, type Program,
} from "../drizzle/schema";
import { awardStage, getNominee } from "../shared/awardMail";
import { audienceOptions, isMilitary, type MailAudience } from "../shared/programMail";
import { getTicketCountFromFormData } from "../shared/ticketRequests";
import { getDb, getApplicationById, getApplicationsByProgram } from "./db";
import { includedTicketIds } from "./ticketDecisions";

export type MailRecipient = {
  kind: "application" | "nominee" | "draft" | "reviewer";
  id: number;
  email: string;
  name: string;
  values: Record<string, string>;
};

const address = z.string().trim().max(320).email();
const base = () => (process.env.PUBLIC_APP_URL || process.env.VITE_APP_URL || "https://applications.fmwfchamber.com").replace(/\/+$/, "");
const statuses: Record<Application["status"], string> = {
  submitted: "Submitted", under_review: "Under Review", interview: "Interview",
  accepted: "Accepted", waitlist: "Waitlisted", rejected: "Not Selected",
};

export function applicationRecipient(program: Program, app: Application, nominee = false): MailRecipient | null {
  if (app.programId !== program.id) return null;
  if (nominee) {
    const person = getNominee(program, app);
    return person && { kind: "nominee", id: app.id, ...person,
      values: { program_name: program.name, nominee_name: person.name } };
  }
  const email = address.safeParse(app.applicantEmail);
  if (!email.success) return null;
  const name = app.applicantName?.trim() || "Applicant";
  const values: Record<string, string> = {
    program_name: program.name, applicant_name: name, applicant_email: email.data,
    application_number: app.applicationNumber, application_status: statuses[app.status],
    participant_form_link: "",
  };
  if (isMilitary(program)) {
    values.ticket_count = String(getTicketCountFromFormData(app.formData, program.settings?.ticketFieldId));
    if (app.status === "accepted" && program.settings?.participantFormEnabled !== false && app.participantAccessToken) {
      values.participant_form_link = base() + "/participant-form/" + encodeURIComponent(app.participantAccessToken);
    }
  }
  return { kind: "application", id: app.id, name, email: email.data, values };
}

async function selectRecipients(program: Program, audience: MailAudience, cutoff?: Date, onlyId?: number): Promise<MailRecipient[]> {
  if (!audienceOptions(program).some(option => option.value === audience)) return [];
  const nomination = awardStage(program) === "nomination";
  if (["nominators", "nominees", "nominationDrafts"].includes(audience) && !nomination) return [];
  if (["applicants", "applicationDrafts"].includes(audience) && nomination) return [];
  const db = await getDb();
  if (!db) throw new Error("Database unavailable.");
  const targets: MailRecipient[] = [];

  if (audience === "reviewers") {
    const rows = await db.select({
      id: reviewers.id, name: reviewers.name, email: reviewers.email, token: reviewers.accessToken,
      count: countDistinct(reviewerAssignments.applicationId),
    }).from(reviewerAssignments)
      .innerJoin(reviewers, eq(reviewers.id, reviewerAssignments.reviewerId))
      .innerJoin(applications, eq(applications.id, reviewerAssignments.applicationId))
      .where(and(
        eq(reviewers.isActive, true), eq(reviewerAssignments.programId, program.id), eq(applications.programId, program.id),
        inArray(reviewerAssignments.status, ["pending", "in_progress"]),
        onlyId === undefined ? undefined : eq(reviewers.id, onlyId),
        cutoff ? lte(reviewerAssignments.assignedAt, cutoff) : undefined,
      )).groupBy(reviewers.id, reviewers.name, reviewers.email, reviewers.accessToken);
    for (const row of rows) {
      const email = address.safeParse(row.email);
      if (!email.success || !row.token) continue;
      targets.push({ kind: "reviewer", id: row.id, email: email.data, name: row.name, values: {
        program_name: program.name, reviewer_name: row.name, pending_count: String(row.count),
        reviewer_link: base() + "/review/" + encodeURIComponent(row.token),
      } });
    }
    return targets;
  }

  if (audience === "nominationDrafts" || audience === "applicationDrafts") {
    const deadline = program.settings?.applicationDeadline?.slice(0, 10);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
    if (program.status !== "open" || !program.settings?.saveAndReturnEnabled || (deadline && today > deadline)) return [];
    // Successful submission removes that draft. A contact can have other, separate unfinished entries.
    const rows = await db.select({
      id: applicationDrafts.id, name: applicationDrafts.applicantName, email: applicationDrafts.applicantEmail,
      token: applicationDrafts.token,
    }).from(applicationDrafts).where(and(
      eq(applicationDrafts.programId, program.id),
      onlyId === undefined ? undefined : eq(applicationDrafts.id, onlyId),
      cutoff ? lte(applicationDrafts.createdAt, cutoff) : undefined,
    ));
    for (const row of rows) {
      const email = address.safeParse(row.email);
      if (!email.success || !row.token) continue;
      targets.push({ kind: "draft", id: row.id, email: email.data, name: row.name, values: {
        program_name: program.name, applicant_name: row.name,
        resume_link: base() + "/apply/" + encodeURIComponent(program.slug) + "?resume=" + encodeURIComponent(row.token),
        deadline_line: deadline ? "\nThe " + (nomination ? "nomination" : "application") + " deadline is " + deadline + ".\n" : "",
      } });
    }
    return targets;
  }

  const included = audience === "included" ? new Set(await includedTicketIds(program.id, cutoff)) : null;
  const rows = onlyId === undefined ? await getApplicationsByProgram(program.id) : [await getApplicationById(onlyId)];
  for (const app of rows) {
    if (!app || app.programId !== program.id) continue;
    // There is no separate status timestamp. Exclude any application changed after the scheduled time.
    if (cutoff && (app.submittedAt > cutoff || app.updatedAt > cutoff)) continue;
    if ((audience === "accepted" || audience === "included") && app.status !== "accepted") continue;
    if (included && !included.has(app.id)) continue;
    if (audience === "waitlist" && app.status !== "waitlist") continue;
    if (audience === "requests" && !["submitted", "accepted", "waitlist"].includes(app.status)) continue;
    const recipient = applicationRecipient(program, app, audience === "nominees");
    if (recipient) targets.push(recipient);
  }
  return targets;
}

export async function audienceFor(program: Program, audience: MailAudience, cutoff?: Date): Promise<MailRecipient[]> {
  return selectRecipients(program, audience, cutoff);
}

/** Recheck live eligibility without forwarding a saved message to a new address. */
export async function recheckRecipient(
  program: Program, audience: MailAudience, recipient: MailRecipient, cutoff?: Date,
): Promise<MailRecipient | null> {
  const [current] = await selectRecipients(program, audience, cutoff, recipient.id);
  return current?.kind === recipient.kind && current.email.toLowerCase() === recipient.email.toLowerCase() ? current : null;
}
