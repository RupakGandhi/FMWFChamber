import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { EmailConfig, Program } from "../drizzle/schema";
import { awardStage, nomineeEmailFields } from "../shared/awardMail";
import {
  audienceLabels, audienceOptions, builtInMessages, confirmationKey, getMessages,
  isMilitary, validateMessage, type MailAudience, type ProgramMessage,
} from "../shared/programMail";
import { hasReceipts } from "./programDelivery";

const customId = /^custom-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const messageSchema = z.strictObject({
  id: z.string().min(1).max(50),
  name: z.string().max(100),
  subject: z.string().max(300),
  body: z.string().max(10_000),
  audience: z.enum(Object.keys(audienceLabels) as [MailAudience, ...MailAudience[]]),
  timing: z.enum(["manual", "scheduled", "automatic"]),
  sendAt: z.iso.datetime({ offset: true }).optional(),
  enabled: z.boolean(),
});

// Existing flat columns in a library request are ignored. Only the validated
// templates can update their counterparts used by older notification code.
const librarySchema = z.object({
  library: z.array(messageSchema),
  awardStage: z.enum(["auto", "application", "nomination"]).optional(),
  nomineeEmailFieldId: z.string().max(255).optional(),
});
const subject = z.string().max(300).regex(/^[^\r\n]*$/).optional();
const body = z.string().max(10_000).optional();
const legacySchema = z.strictObject({
  confirmationEnabled: z.boolean().optional(), confirmationSubject: subject, confirmationBody: body,
  reviewerNotificationEnabled: z.boolean().optional(), reviewerAssignmentSubject: subject, reviewerAssignmentBody: body,
  reviewerReminderSubject: subject, reviewerReminderBody: body,
  statusUpdateEnabled: z.boolean().optional(), statusUpdateSubject: subject, statusUpdateBody: body,
});

function invalid(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

function checkContent(message: ProgramMessage) {
  const error = validateMessage(message);
  if (error) invalid((message.name || "Untitled template") + " — " + error);
}

export async function validateMailConfig(program: Program, input: unknown): Promise<EmailConfig> {
  if (!input || typeof input !== "object" || !Object.hasOwn(input, "library")) {
    // Support older editors until the first library save. Never silently erase or
    // overwrite a newer library from a stale screen.
    if (program.emailConfig?.library) invalid("Reload Email Templates before saving these changes.");
    const flat = legacySchema.safeParse(input);
    if (!flat.success) invalid("Invalid email settings. Reload Email Templates and try again.");
    const merged = { ...program.emailConfig, ...flat.data };
    if (isMilitary(program)) merged.reviewerNotificationEnabled = false;
    getMessages({ ...program, emailConfig: merged }).forEach(checkContent);
    return merged;
  }

  const parsed = librarySchema.safeParse(input);
  if (!parsed.success) invalid("Check the template fields, recipients and delivery dates, then save again.");
  const { library, ...choices } = parsed.data;
  if (program.programType !== "awards" && (choices.awardStage !== undefined || choices.nomineeEmailFieldId !== undefined)) {
    invalid("Nomination settings are only available for awards.");
  }
  const config: EmailConfig = { ...program.emailConfig, ...choices, library };
  const next = { ...program, emailConfig: config };
  const originals = new Map(builtInMessages(next).map(m => [m.id, m]));
  const previous = new Map(getMessages(program).map(m => [m.id, m]));
  const allowed = new Set(audienceOptions(next).map(option => option.value));
  const messages = new Map<string, ProgramMessage>();
  const checkHistory: ProgramMessage[] = [];
  for (const message of library) {
    if (messages.has(message.id)) invalid("The same template appears twice. Reload Email Templates.");
    messages.set(message.id, message);
    const original = originals.get(message.id);
    if (original) {
      if (message.audience !== original.audience || (message.timing === "automatic") !== (original.timing === "automatic")) {
        invalid("Keep the original recipients and automatic trigger for " + original.name + ".");
      }
    } else if (!customId.test(message.id) || message.timing === "automatic" || !allowed.has(message.audience)) {
      invalid("Custom templates need a valid ID, recipients for this program and manual or scheduled delivery.");
    }
    checkContent(message);
    const prior = previous.get(message.id);
    if (message.timing !== "scheduled" && message.sendAt !== undefined) {
      invalid("Only scheduled messages can have a delivery time.");
    }
    if (message.sendAt && Date.parse(message.sendAt) <= Date.now() &&
        (prior?.timing !== "scheduled" || prior.sendAt !== message.sendAt || (message.enabled && !prior.enabled))) {
      invalid("Choose a future delivery time for " + message.name + ".");
    }
    if (!prior || prior.timing !== message.timing || prior.audience !== message.audience || prior.sendAt !== message.sendAt) {
      checkHistory.push(message);
    }
  }
  originals.forEach(original => {
    if (!messages.has(original.id)) invalid("Keep the built-in template “" + original.name + "”. You can disable it instead.");
  });
  if (awardStage(next) === "nomination" && library.some(message => message.audience === "nominees" && message.enabled)) {
    const emailId = config.nomineeEmailFieldId || "nominee_email";
    if (!nomineeEmailFields(next).some(field => field.id === emailId)) {
      invalid("Select a valid nominee email question or disable the nominee message.");
    }
  }
  for (const message of checkHistory) {
    if (await hasReceipts(program.id, message.id)) {
      invalid("Delivery has started for " + message.name + ". Duplicate the template to change recipients or timing.");
    }
  }

  const confirmation = messages.get(confirmationKey(next))!;
  config.confirmationEnabled = confirmation.enabled;
  config.confirmationSubject = confirmation.subject;
  config.confirmationBody = confirmation.body;
  if (isMilitary(next)) {
    config.reviewerNotificationEnabled = false;
  } else {
    const assignment = messages.get("reviewerAssignment")!;
    const reminder = messages.get("reviewerReminder")!;
    const status = messages.get("statusUpdate")!;
    config.reviewerNotificationEnabled = assignment.enabled;
    config.reviewerAssignmentSubject = assignment.subject;
    config.reviewerAssignmentBody = assignment.body;
    config.reviewerReminderSubject = reminder.subject;
    config.reviewerReminderBody = reminder.body;
    config.statusUpdateEnabled = status.enabled;
    config.statusUpdateSubject = status.subject;
    config.statusUpdateBody = status.body;
  }
  return config;
}
