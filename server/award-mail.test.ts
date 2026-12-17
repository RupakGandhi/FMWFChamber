import { describe, expect, it } from "vitest";
import type { FormField, Program } from "../drizzle/schema";
import { awardStage, getNominee, nomineeEmailFields } from "../shared/awardMail";

const contactStep = { title: "Nominator Information", emailLabel: "Nominator Email Address" };
const field = (id: string, type: FormField["type"] = "text"): FormField => ({ id, type, label: id });
const individual = {
  programType: "awards" as const,
  settings: { nomineeFieldId: "nominee_name" },
  formConfig: {
    contactStep, submitButtonText: "Submit Nomination",
    fields: [field("nominee_name"), field("nominee_email", "email")],
  },
  emailConfig: { statusUpdateEnabled: false },
} satisfies Pick<Program, "programType" | "settings" | "formConfig" | "emailConfig">;
const business = {
  ...individual,
  settings: { nomineeFieldId: "organization_name" },
  formConfig: { contactStep, submitButtonText: "Submit Application", fields: [field("organization_name")] },
};
const entry = {
  applicantEmail: "writer@example.test",
  formData: { nominee_name: " Dana Example ", nominee_email: " nominee@example.test " },
};

describe("award emails", () => {
  it("distinguishes the live award form layouts even though both contacts are nominators", () => {
    expect(awardStage(individual)).toBe("nomination");
    expect(awardStage(business)).toBe("application");
    expect(getNominee(individual, entry)).toEqual({ name: "Dana Example", email: "nominee@example.test" });
    expect(getNominee(business, entry)).toBeNull();
    expect(nomineeEmailFields(business)).toEqual([]);
  });

  it("honors staff choices and uses the form for automatic mode", () => {
    const application = { ...individual, emailConfig: { awardStage: "application" as const } };
    expect(awardStage(application)).toBe("application");
    expect(getNominee(application, entry)).toBeNull();
    expect(awardStage({ ...business, emailConfig: { awardStage: "nomination" } })).toBe("nomination");
    expect(awardStage({ ...individual, emailConfig: { awardStage: "auto" } })).toBe("nomination");
    expect(awardStage({ ...individual, formConfig: { ...individual.formConfig, submitButtonText: "Send" } })).toBe("nomination");
    expect(awardStage({ ...individual, formConfig: { ...individual.formConfig, submitButtonText: "Apply now" } })).toBe("application");
    expect(getNominee({ ...individual, programType: "leadership" }, entry)).toBeNull();
    expect(awardStage({ ...individual, programType: "registration" })).toBe("application");
  });

  it("uses explicit field mappings and never substitutes a different address for a removed mapping", () => {
    const program = {
      ...individual,
      settings: { nomineeFieldId: "contact_name" },
      emailConfig: { nomineeEmailFieldId: "contact_email" },
      formConfig: {
        ...individual.formConfig,
        fields: [...individual.formConfig.fields, field("nominator_email", "email"), field("contact_email", "email"), field("contact_name")],
      },
    };
    expect(nomineeEmailFields(program).map(f => f.id)).toEqual(["nominee_email", "contact_email"]);
    expect(getNominee(program, {
      ...entry, formData: { ...entry.formData, contact_email: "new@example.test", contact_name: "Alex" },
    })).toEqual({ email: "new@example.test", name: "Alex" });
    expect(getNominee(program, entry)).toBeNull();
    expect(getNominee({ ...individual, emailConfig: program.emailConfig }, entry)).toBeNull();
  });

  it("does not send to self-nominations, missing contacts, malformed addresses, or multiple recipients", () => {
    for (const bad of [" WRITER@example.test ", "", "abc", null, "bad@example.test, next@example.test",
      "bad@example.test\r\nBcc: other@example.test", ["mail@example.test"], { value: "mail@example.test" }]) {
      expect(getNominee(individual, { ...entry, formData: { nominee_email: bad } })).toBeNull();
    }
    expect(getNominee(individual, { ...entry, applicantEmail: null })).toBeNull();
    expect(getNominee(individual, { ...entry, formData: null })).toBeNull();
  });

  it("does not send to hidden, unknown, ambiguous, or non-email fields", () => {
    const email = field("nominee_email", "email");
    const condition = { fieldId: "kind", value: "peer" };
    for (const fields of [
      [], [field("nominee_email")], [email, email], [{ ...email, conditionalOn: condition }],
      [{ ...field("contact", "heading"), conditionalOn: condition }, email],
    ]) {
      expect(getNominee({ ...individual, formConfig: { ...individual.formConfig, fields } }, entry)).toBeNull();
    }
  });
});
