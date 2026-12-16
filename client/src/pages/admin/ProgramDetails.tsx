import { Link, useParams } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import ProgramSubNav from "@/components/ProgramSubNav";
import RichInstructions from "@/components/RichInstructions";
import { trpc } from "@/lib/trpc";
import { normalizeOptions } from "@shared/formBuilder";
import { conditionValues } from "@shared/formLogic";
import { minScoreOf } from "@shared/reviewRubric";
import AdminLayout from "./AdminLayout";

export default function ProgramDetails() {
  const { id } = useParams<{ id: string }>();
  const { data: program, isLoading } = trpc.programs.getById.useQuery({ id: Number(id) });
  if (!program) {
    return (
      <AdminLayout currentPath="/admin/programs">
        <p>{isLoading ? "Loading program…" : "Program unavailable."}</p>
        <Link href="/admin/programs" className="underline">Back to programs</Link>
      </AdminLayout>
    );
  }

  const fields = normalizeOptions(program.formConfig?.fields ?? []);
  const scoring = program.scoringConfig;
  const rubrics = [
    { id: "default", name: "Default reviewer form", criteria: scoring?.criteria ?? [] },
    ...(scoring?.categoryRubrics ?? []),
  ].filter(rubric => rubric.criteria.length > 0);

  return (
    <AdminLayout currentPath="/admin/programs">
      <div className="space-y-6">
        <header>
          <h1 className="text-2xl font-bold">{program.name}</h1>
          <p className="text-muted-foreground">{program.year} · <span className="capitalize">{program.status}</span></p>
          {program.description && <p className="mt-3 whitespace-pre-line">{program.description}</p>}
        </header>
        <ProgramSubNav programId={program.id} programType={program.programType} activeTab="form-builder" />
        <Card>
          <CardHeader><CardTitle>Application form</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            {fields.length === 0 && <p>No additional questions are configured.</p>}
            {fields.map(field => {
              const source = field.conditionalOn && fields.find(other => other.id === field.conditionalOn?.fieldId);
              const choices = conditionValues(field).map(value =>
                source?.options?.find(option => option.value === value)?.label ?? value
              );
              return (
                <div key={field.id} className="space-y-1">
                  {field.type === "heading" || field.type === "section" ? (
                    <h3 className="border-b pb-1 font-semibold">{field.label}</h3>
                  ) : field.label && (
                    <p className="font-medium">{field.label}{field.required && <span className="ml-2 text-xs text-muted-foreground">Required</span>}</p>
                  )}
                  {source && <p className="text-xs text-muted-foreground">Shown when {source.label} is {choices.join(" or ")}</p>}
                  {field.content && <RichInstructions text={field.content} />}
                  {field.helpText && <p className="text-sm text-muted-foreground">{field.helpText}</p>}
                  {!!field.options?.length && <p className="text-sm">{field.options.map(option => option.label).join(" · ")}</p>}
                </div>
              );
            })}
          </CardContent>
        </Card>
        {rubrics.length > 0 && (
          <Card>
            <CardHeader><CardTitle>Scoring criteria</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              {rubrics.map(rubric => (
                <details key={rubric.id}>
                  <summary className="cursor-pointer font-medium">{rubric.name}</summary>
                  <ul className="mt-3 space-y-3 pl-4">
                    {rubric.criteria.map(criterion => (
                      <li key={criterion.id}>
                        <p>{criterion.name}</p>
                        <p className="text-sm text-muted-foreground">
                          {criterion.commentOnly ? "Comment only" : `Score ${minScoreOf(criterion)}–${criterion.maxScore}`}
                          {criterion.commentRequired && " · Comment required"}
                        </p>
                        {criterion.description && <p className="mt-1 text-sm">{criterion.description}</p>}
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </CardContent>
          </Card>
        )}
      </div>
    </AdminLayout>
  );
}
