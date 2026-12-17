import { z } from "zod";
import type { Application, FormField, Program } from "../drizzle/schema";
import { visibleFields } from "./formLogic";

type AwardProgram = Pick<Program, "programType"> & Partial<Pick<Program, "formConfig" | "settings" | "emailConfig">>;
type Entry = Partial<Pick<Application, "applicantEmail" | "formData">>;
const address = z.string().trim().max(320).email();

/** The mapping is always to an email question on the chosen program. */
export function nomineeEmailFields(program: AwardProgram): FormField[] {
  if (program.programType !== "awards") return [];
  const fields = program.formConfig?.fields ?? [];
  const ids = new Map<string, number>();
  for (const { id } of fields) ids.set(id, (ids.get(id) ?? 0) + 1);
  return fields.filter(field =>
    field.type === "email" && field.id && ids.get(field.id) === 1 &&
    !["applicant_email", "nominator_email"].includes(field.id)
  );
}

/** Both Chamber awards forms call the contact a nominator. The submission step differs. */
export function awardStage(program: AwardProgram): "nomination" | "application" {
  if (program.programType !== "awards") return "application";
  const override = program.emailConfig?.awardStage;
  if (override === "nomination" || override === "application") return override;
  const submit = program.formConfig?.submitButtonText ?? "";
  if (/\b(nominate|nomination)\b/i.test(submit)) return "nomination";
  if (/\b(apply|application)\b/i.test(submit)) return "application";
  const mappedId = program.emailConfig?.nomineeEmailFieldId || "nominee_email";
  const hasNominee = nomineeEmailFields(program).some(field => field.id === mappedId)
    || program.formConfig?.fields?.some(field => field.id === "nominee_name" && field.type === "text");
  return hasNominee ? "nomination" : "application";
}

/** A separate nominee never receives the submitter's confirmation or private draft link. */
export function getNominee(program: AwardProgram, application: Entry): { name: string; email: string } | null {
  if (awardStage(program) !== "nomination") return null;
  const fieldId = program.emailConfig?.nomineeEmailFieldId || "nominee_email";
  if (!nomineeEmailFields(program).some(field => field.id === fieldId)) return null;
  const answers = application.formData ?? {};
  const visible = visibleFields(program.formConfig?.fields ?? [], answers);
  if (!visible.some(field => field.id === fieldId)) return null;
  const nominee = address.safeParse(answers[fieldId]);
  const submitter = address.safeParse(application.applicantEmail);
  if (!nominee.success || !submitter.success || nominee.data.toLowerCase() === submitter.data.toLowerCase()) return null;
  const nameIds = program.settings?.nomineeFieldId
    ? [program.settings.nomineeFieldId]
    : ["nominee_name", "nominee_contact", "nominee_business"];
  const nameId = nameIds.find(id => visible.some(field => field.id === id && field.type === "text"));
  const name = nameId ? answers[nameId] : undefined;
  return {
    name: (typeof name === "string" && name.trim().replace(/\s+/g, " ").slice(0, 255)) || "Nominee",
    email: nominee.data,
  };
}
