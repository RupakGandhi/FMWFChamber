import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { AlertCircle, Check, Clock3, Loader2, Mail, Plus, Save, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EditConflictDialog, StaffDraftRestored, StaffDraftStatusLabel } from "@/components/StaffDraftBar";
import ProgramLevelNav from "@/components/ProgramLevelNav";
import MailTemplateEditor, { scheduleLabel, selectStyle } from "@/components/MailTemplateEditor";
import { useStaffDraft } from "@/hooks/useStaffDraft";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { awardStage, nomineeEmailFields } from "@shared/awardMail";
import {
  audienceLabels, audienceOptions, builtInMessages, getMessages, isMilitary,
  previewText, toCentralInput, validateMessage, type MailAudience, type ProgramMessage,
} from "@shared/programMail";
import type { Program, EmailConfig } from "../../../../drizzle/schema";
import AdminLayout from "./AdminLayout";

type Library = Pick<EmailConfig, "awardStage" | "nomineeEmailFieldId"> & { library: ProgramMessage[] };

// MariaDB and the API may return identical JSON with different property order.
// A slow autosave can also finish after a successful publish. Treat an equivalent
// draft as clean and retain the current live revision for the next edit.
function canonicalMessage(item: ProgramMessage) {
  return JSON.stringify([item.id, item.name, item.subject, item.body, item.audience,
    item.timing, item.enabled, item.sendAt ?? null]);
}

function sameLibrary(a: Library, b: Library) {
  return a.awardStage === b.awardStage && a.nomineeEmailFieldId === b.nomineeEmailFieldId &&
    a.library.length === b.library.length &&
    a.library.every((item, i) => canonicalMessage(item) === canonicalMessage(b.library[i]));
}

function loadLibrary(source: Program): Library {
  return {
    library: getMessages(source),
    ...(source.programType === "awards" && {
      awardStage: source.emailConfig?.awardStage ?? "auto",
      nomineeEmailFieldId: source.emailConfig?.nomineeEmailFieldId ?? "",
    }),
  };
}

function audienceNote(program: Program, audience: MailAudience) {
  if (program.programType === "awards") {
    const stage = awardStage(program);
    if (stage === "nomination" && ["applicants", "applicationDrafts"].includes(audience))
      return "This program takes nominations. This template is only used for applications.";
    if (stage === "application" && ["nominators", "nominees", "nominationDrafts"].includes(audience))
      return "This program takes applications. This template is only used for nominations.";
    if (audience === "nominees" && !nomineeEmailFields(program).some(field =>
      field.id === (program.emailConfig?.nomineeEmailFieldId || "nominee_email")))
      return "Choose a nominee email field in the award settings above to reach nominees.";
  }
  if (["nominationDrafts", "applicationDrafts"].includes(audience)) {
    if (!program.settings?.saveAndReturnEnabled)
      return "Turn on Save and Return in program settings to collect unfinished entries.";
    const deadline = program.settings.applicationDeadline?.slice(0, 10);
    if (program.status !== "open" || (deadline && deadline < toCentralInput(new Date().toISOString()).slice(0, 10)))
      return "You can send unfinished reminders only while the program is open and the deadline has not passed.";
  }
}

function AwardControls({ program, onChange }: {
  program: Program;
  onChange: (changes: Partial<Library>) => void;
}) {
  const options = nomineeEmailFields(program);
  const stage = awardStage(program);
  const automatic = awardStage({ ...program, emailConfig: { ...program.emailConfig, awardStage: "auto" } });
  return (
    <div className="flex flex-wrap items-start gap-3 rounded-lg border p-3 text-sm">
      <div className="min-w-0 flex-1 basis-56 space-y-1.5">
        <Label htmlFor="award-stage">This form collects</Label>
        <select className={selectStyle} id="award-stage" value={program.emailConfig?.awardStage ?? "auto"}
          onChange={event => onChange({ awardStage: event.target.value as Library["awardStage"] })}>
          <option value="auto">Auto ({automatic === "nomination" ? "nominations" : "applications"})</option>
          <option value="nomination">Nominations</option>
          <option value="application">Applications</option>
        </select>
      </div>
      {stage === "nomination" && options.length > 0 && (
        <div className="min-w-0 flex-1 basis-52 space-y-1.5">
          <Label htmlFor="nominee-email">Nominee email field</Label>
          <select className={selectStyle} id="nominee-email" value={program.emailConfig?.nomineeEmailFieldId ?? ""}
            onChange={event => onChange({ nomineeEmailFieldId: event.target.value })}>
            <option value="">Auto ({options.find(field => field.id === "nominee_email")?.label ?? "no match"})</option>
            {options.map(field => <option key={field.id} value={field.id}>{field.label}</option>)}
          </select>
        </div>
      )}
      <p className="min-w-0 flex-1 basis-64 self-center text-sm text-muted-foreground">
        {stage === "nomination"
          ? "The nominator gets the confirmation. The nominee notice requires a separate, valid nominee email."
          : "The applicant gets the confirmation. Nomination emails stay inactive for this form."}
      </p>
    </div>
  );
}

function description(message: ProgramMessage, inactive: boolean) {
  if (inactive) return "Inactive for this form";
  if (!message.enabled) return "Disabled";
  if (message.timing === "automatic") return "Automatic";
  if (message.timing === "manual") return "Manual";
  return scheduleLabel(message.sendAt);
}

export default function EmailTemplates() {
  const { id } = useParams<{ id: string }>();
  return (
    <AdminLayout currentPath="/admin/programs">
      <TemplateLibrary key={id} programId={Number(id)} />
    </AdminLayout>
  );
}

function TemplateLibrary({ programId }: { programId: number }) {
  const programQuery = trpc.programs.getById.useQuery({ id: programId });
  const program = programQuery.data;
  const summary = trpc.programMail.summary.useQuery({ programId }, {
    enabled: Boolean(program), refetchInterval: 60_000,
  });
  const utils = trpc.useUtils();
  const [edits, setEdits] = useState<Library>({ library: [] });
  const [baseline, setBaseline] = useState<Library | null>(null);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState("");
  const [conflict, setConflict] = useState(false);
  const [confirmation, setConfirmation] = useState<{ id: string; revision: number; count: number } | null>(null);
  const confirmCount = confirmation?.count;
  const [checking, setChecking] = useState(false);
  const dirty = baseline !== null && !sameLibrary(edits, baseline);
  const unsaved = useRef(dirty);
  unsaved.current = dirty;
  function load(source: Program) {
    const next = loadLibrary(source);
    setEdits(next);
    setBaseline(next);
    setRevision(source.revision);
    setSelected(prev => next.library.some(item => item.id === prev) ? prev :
      next.library.find(item => !audienceNote(source, item.audience))?.id ?? "");
  }
  useEffect(() => {
    if (program && !unsaved.current) load(program);
  }, [program]);

  const draft = useStaffDraft<Library>({
    programId, scope: "email-templates", value: edits, dirty, ready: baseline !== null,
    baseRevision: revision,
    onRestore: (payload, baseRevision) => {
      if (!program) return;
      // Before the template library, drafts used the flat email configuration.
      const next = Array.isArray(payload.library) ? payload : loadLibrary({ ...program, emailConfig: payload });
      const live = loadLibrary(program);
      if (sameLibrary(next, live)) {
        load(program);
        return;
      }
      setEdits(next);
      setRevision(baseRevision);
      const changed = next.library.find(item => {
        const previous = live.library.find(saved => saved.id === item.id);
        return !previous || canonicalMessage(item) !== canonicalMessage(previous);
      });
      if (changed) setSelected(changed.id);
    },
    onDiscard: () => { if (program) load(program); },
  });

  useEffect(() => {
    if (draft.isProtected) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft.isProtected]);

  const save = trpc.programs.update.useMutation({
    async onSuccess() {
      const fresh = await programQuery.refetch();
      if (fresh.isError || !fresh.data) {
        toast.warning("Templates saved. Reload the page to verify them before sending.");
        return;
      }
      load(fresh.data);
      void utils.programs.list.invalidate();
      void utils.applicationDrafts.list.invalidate({ programId });
      await summary.refetch();
      toast.success("Email templates saved");
    },
    onError(error) {
      if (error.data?.code === "CONFLICT") setConflict(true);
      else toast.error(error.message);
    },
  });

  const send = trpc.programMail.send.useMutation({
    async onSuccess(result) {
      const totals = `${result.sent} sent · ${result.skipped} skipped · ${result.failed} failed`;
      if (result.failed) toast.warning(totals);
      else toast.success(totals);
      void utils.applicationDrafts.list.invalidate({ programId });
      await summary.refetch();
    },
    onError(error) {
      toast.error(error.message);
      void summary.refetch();
    },
    onSettled() { setConfirmation(null); },
  });

  if (programQuery.isLoading || (program && !baseline))
    return <div className="flex h-56 items-center justify-center"><Loader2 className="size-7 animate-spin" aria-label="Loading templates" /></div>;
  if (!program) return <p className="py-12 text-center">This program could not be loaded.</p>;

  const current = { ...program, emailConfig: { ...program.emailConfig, ...edits } };
  const messages = edits.library;
  const active = messages.find(message => message.id === selected) ?? messages[0];
  if (!active) return <p>No email templates were found.</p>;
  const original = builtInMessages(current).find(template => template.id === active.id);
  const options = audienceOptions(current);
  const info = summary.data?.items.find(item => item.id === active.id);
  const smtp = summary.data?.smtpEnabled;
  const note = audienceNote(current, active.audience);
  const lockDelivery = !!info && (info.sent > 0 || info.pending > 0 || ("locked" in info && info.locked === true));
  const changedDuringConfirmation = !!confirmation &&
    (confirmation.revision !== revision || confirmation.id !== active.id || confirmCount !== info?.eligible);
  const busy = save.isPending || send.isPending || checking;
  const canSend = !busy && !dirty && !note && !summary.isError && smtp === true &&
    ["open", "closed"].includes(program.status) && active.enabled && active.timing === "manual" && (info?.eligible ?? 0) > 0;
  const update = (changes: Partial<Library>) => setEdits(prev => ({ ...prev, ...changes }));
  function patch(changes: Partial<ProgramMessage>) {
    update({ library: messages.map(item => item.id === active.id ? { ...item, ...changes } : item) });
  }
  function add(copy?: ProgramMessage) {
    const message: ProgramMessage = {
      id: "custom-" + crypto.randomUUID(),
      audience: copy?.audience ?? options.find(option => !audienceNote(current, option.value))?.value ?? options[0].value,
      timing: "manual", enabled: false,
      name: copy ? ("Copy of " + copy.name).slice(0, 100) : "",
      subject: copy?.subject ?? "", body: copy?.body ?? "",
    };
    update({ library: [...messages, message] });
    setSelected(message.id);
    requestAnimationFrame(() => document.getElementById("mail-name")?.focus());
  }
  function remove() {
    const remaining = messages.filter(item => item.id !== active.id);
    update({ library: remaining });
    setSelected(remaining[0].id);
  }
  function saveAll(expectedRevision = revision) {
    for (const message of messages) {
      let error = validateMessage(message);
      if (message.timing === "scheduled" && message.sendAt && Date.parse(message.sendAt) <= Date.now()) {
        const previous = baseline?.library.find(item => item.id === message.id);
        if (previous?.timing !== "scheduled" || previous.sendAt !== message.sendAt || (message.enabled && !previous.enabled)) {
          error = "Choose a future date and time for this message.";
        }
      }
      if (error) {
        setSelected(message.id);
        toast.error(`${message.name || "Untitled template"} — ${error}`);
        return;
      }
    }
    save.mutate({ id: programId, emailConfig: current.emailConfig, expectedRevision });
  }
  async function resolveConflict(overwrite: boolean) {
    const fresh = await programQuery.refetch();
    if (fresh.isError || !fresh.data) return toast.error("Please reload the program and try again.");
    setConflict(false);
    if (overwrite) saveAll(fresh.data.revision);
    else load(fresh.data);
  }
  async function confirmRecipients() {
    if (!canSend) return;
    setChecking(true);
    const fresh = await summary.refetch();
    setChecking(false);
    const freshCount = fresh.data?.items.find(item => item.id === active.id)?.eligible;
    if (fresh.isError || !fresh.data?.smtpEnabled) toast.error("Could not verify email delivery. Please check your settings.");
    else if (!freshCount) toast.info("No eligible recipients remain.");
    else setConfirmation({ id: active.id, revision, count: freshCount });
  }

  return (
    <div className="mx-auto w-full max-w-[min(86rem,calc(100vw-2rem))] space-y-4 lg:max-w-[min(86rem,calc(100vw-19rem))]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Mail className="size-6" />Email Templates</h1>
          <p className="text-muted-foreground [overflow-wrap:anywhere]">{program.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => add()} disabled={busy}><Plus />Add Template</Button>
          <Button onClick={() => saveAll()} disabled={busy || !dirty}>
            {save.isPending ? <Loader2 className="animate-spin" /> : <Save />}Save Templates
          </Button>
        </div>
      </div>
      <ProgramLevelNav programId={programId} activeTab="email-templates" />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="text-muted-foreground">Edits autosave privately. Choose <strong>Save Templates</strong> to apply changes to this program.</p>
        <StaffDraftStatusLabel status={draft.status} savedAt={draft.savedAt} />
      </div>
      {draft.restoredFrom && (
        <StaffDraftRestored updatedAt={draft.restoredFrom.updatedAt}
          outdated={draft.restoredFrom.outdated} saveLabel="Save Templates" onDiscard={draft.discard} />
      )}
      <EditConflictDialog open={conflict} onKeepEditing={() => setConflict(false)}
        onOverwrite={() => resolveConflict(true)} onLoadLatest={() => resolveConflict(false)} />
      {(smtp === false || summary.isError) && (
        <div role="status" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <div>{summary.isError ? "Delivery status is unavailable." : "Email delivery is off. You can still prepare and save templates."}{" "}
            <Link className="font-medium underline" href="/admin/smtp-settings">Email Configuration</Link>
          </div>
        </div>
      )}
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        {program.programType === "awards" && <AwardControls program={current} onChange={update} />}
        {isMilitary(program) && (
          <p className="text-sm text-muted-foreground">
            Make ticket decisions in <Link href={`/admin/programs/${programId}/applications`} className="font-medium text-primary underline">Ticket requests</Link>. Use separate templates for event details and pickup instructions.
          </p>
        )}
        <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(13rem,30%)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2 md:hidden">
            <Label htmlFor="choose-template">Templates ({messages.length})</Label>
            <select id="choose-template" className={selectStyle} value={active.id} onChange={e => setSelected(e.target.value)}>
              {messages.map(message => <option value={message.id} key={message.id}>
                {message.name || "Untitled template"}
              </option>)}
            </select>
          </div>
          <Card className="hidden min-w-0 gap-0 overflow-hidden py-0 md:block">
            <h2 className="flex items-center justify-between border-b px-4 py-3 text-sm font-semibold">
              Templates <span className="text-xs text-muted-foreground">{messages.length}</span>
            </h2>
            <nav aria-label="Templates" className="max-h-[74vh] space-y-1 overflow-y-auto p-2">
              {messages.map(message => {
                const inactive = Boolean(audienceNote(current, message.audience));
                const saved = baseline?.library.find(item => item.id === message.id);
                const changed = !saved || canonicalMessage(message) !== canonicalMessage(saved);
                return (
                  <button key={message.id} type="button" aria-pressed={message.id === active.id}
                    onClick={() => setSelected(message.id)}
                    className={cn("block w-full rounded-lg border border-transparent px-3 py-2 text-left hover:bg-muted",
                      message.id === active.id && "border-primary/30 bg-primary/5 text-primary hover:bg-primary/10")}>
                    <span className="block text-sm font-medium [overflow-wrap:anywhere]">
                      {message.name || "Untitled template"}
                      {changed && <span aria-label="Unsaved" className="ml-1 text-amber-600">•</span>}
                    </span>
                    <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                      {!inactive && message.enabled && (message.timing === "scheduled"
                        ? <Clock3 className="size-3.5 shrink-0" /> : <Check className="size-3.5 shrink-0 text-emerald-700" />)}
                      {description(message, inactive)}
                    </span>
                  </button>
                );
              })}
            </nav>
          </Card>
          <Card className="min-w-0 gap-4 p-4 lg:p-5">
            <MailTemplateEditor key={active.id} message={active} original={original} options={options}
              locked={lockDelivery} stageNote={note} onChange={patch} onDelete={remove}
              participantLink={isMilitary(program) && program.settings?.participantFormEnabled !== false
                && (active.id === "accepted" || active.id === "included")}
              onDuplicate={() => add(active)} />
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
              <div className="space-y-1 text-sm">
                {info && (active.timing !== "automatic" || info.sent + info.failed + info.pending > 0) &&
                  <p className="font-medium">{info.sent} sent · {info.failed} failed · {info.pending} pending</p>}
                {!!info?.failed && <p className="text-amber-800 dark:text-amber-300">
                  {active.timing === "manual"
                    ? "Check delivery settings. Send Now includes failed deliveries and skips successful ones."
                    : "Check delivery settings and follow up on failed messages. They will not retry automatically."}
                </p>}
                {active.timing === "automatic" ? (
                  <p className="text-muted-foreground">Automatic messages apply to future actions only.</p>
                ) : (
                  <p className="text-muted-foreground">{dirty ? "Save changes to refresh the recipient count."
                      : !active.enabled ? "Enable this template and save before sending."
                      : !["open", "closed"].includes(program.status) ? "Sending is unavailable for draft or archived programs."
                      : info && !note ? `${info.eligible} eligible now` : ""}</p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {active.timing === "manual" && (
                  <Button variant="outline" disabled={!canSend} onClick={confirmRecipients}>
                    {checking || send.isPending ? <Loader2 className="animate-spin" /> : <Send />}Send Now
                  </Button>
                )}
                {dirty && <Button disabled={busy} onClick={() => saveAll()}><Save />Save Changes</Button>}
              </div>
            </div>
          </Card>
        </div>
      </fieldset>
      <Dialog open={!!confirmation} onOpenChange={open => { if (!open && !send.isPending) setConfirmation(null); }}>
        <DialogContent className="max-h-[85vh] overflow-auto" showCloseButton={!send.isPending}>
          <DialogHeader>
            <DialogTitle>Send {confirmCount} email{confirmCount === 1 ? "" : "s"} now?</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">
              {program.name} · {audienceLabels[active.audience]}. Delivery starts immediately and cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="min-w-0 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
            <p className="mb-2 text-xs text-muted-foreground">Preview with sample data</p>
            <p className="font-semibold">{previewText(active.subject)}</p>
            <p className="mt-2 whitespace-pre-wrap">{previewText(active.body)}</p>
          </div>
          {changedDuringConfirmation &&
            <p role="alert" className="text-sm text-destructive">The template or recipient count changed. Cancel and review the updated message before sending.</p>}
          <DialogFooter>
            <Button variant="outline" disabled={send.isPending} onClick={() => setConfirmation(null)}>Cancel</Button>
            <Button disabled={!canSend || !confirmCount || changedDuringConfirmation}
              onClick={() => {
                if (!confirmation || !canSend || changedDuringConfirmation) return;
                send.mutate({ programId, expectedCount: confirmation.count, templateId: confirmation.id, expectedRevision: confirmation.revision });
              }}>
              {send.isPending ? <Loader2 className="animate-spin" /> : <Send />}Confirm and send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
