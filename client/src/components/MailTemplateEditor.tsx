import { useRef, useState } from "react";
import { Copy, Eye, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  audienceLabels, automaticLabel, fromCentralInput, previewText, toCentralInput,
  validateMessage, variablesFor, type MailAudience, type ProgramMessage,
} from "@shared/programMail";

export const selectStyle = "h-9 w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-sm shadow-xs focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70";

export function scheduleLabel(iso?: string) {
  if (!iso || Number.isNaN(Date.parse(iso))) return "Choose a date and time";
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
}

type TemplateEditorProps = {
  message: ProgramMessage;
  original?: ProgramMessage;
  options: { value: MailAudience; label: string }[];
  locked: boolean;
  stageNote?: string;
  participantLink?: boolean;
  onChange: (changes: Partial<ProgramMessage>) => void;
  onDuplicate: () => void;
  onDelete: () => void;
};

export default function MailTemplateEditor({
  message, original, options, locked, stageNote,
  participantLink, onChange, onDuplicate, onDelete,
}: TemplateEditorProps) {
  const [dialog, setDialog] = useState<"preview" | "reset" | "delete" | null>(null);
  const field = useRef<"subject" | "body">("body");
  const subject = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const trigger = automaticLabel(message.id);
  const error = validateMessage(message);
  const recipients = message.id === "accepted"
    ? "Accepted requests for new tickets only"
    : message.id === "reviewerAssignment"
      ? "Newly assigned reviewers"
      : audienceLabels[message.audience];
  const canCopy = options.some(option => option.value === message.audience);
  const showFormLink = participantLink && !message.body.includes("{{participant_form_link}}");
  function insert(key: string) {
    const target = field.current;
    const element = target === "subject" ? subject.current : body.current;
    if (!element) return;
    const text = message[target];
    const start = element.selectionStart ?? text.length;
    const end = element.selectionEnd ?? start;
    const token = "{{" + key + "}}";
    if (text.length - (end - start) + token.length > element.maxLength) {
      element.focus();
      return;
    }
    onChange({ [target]: text.slice(0, start) + token + text.slice(end) });
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(start + token.length, start + token.length);
    });
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" onClick={() => setDialog("preview")}><Eye />Preview</Button>
          {canCopy && <Button size="sm" variant="ghost" onClick={onDuplicate}><Copy />Duplicate</Button>}
          {original ? (
            <Button size="sm" variant="ghost" onClick={() => setDialog("reset")}><RotateCcw />Reset text</Button>
          ) : (
            <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDialog("delete")}><Trash2 />Remove</Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="mail-enabled">{message.enabled ? "Enabled" : "Disabled"}</Label>
          <Switch id="mail-enabled" checked={message.enabled} onCheckedChange={enabled => onChange({ enabled })} />
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor="mail-name">Template name</Label>
        <Input id="mail-name" maxLength={100} value={message.name} autoComplete="off"
          placeholder="Give this template a name" onChange={e => onChange({ name: e.target.value })} />
      </div>
      <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <Label htmlFor="mail-audience">Recipients</Label>
            {original ? <p id="mail-audience" className="text-sm">{recipients}</p> : (
              <select id="mail-audience" value={message.audience} disabled={locked} className={selectStyle}
                onChange={e => onChange({ audience: e.target.value as MailAudience })}>
                {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            )}
          </div>
          <div className="min-w-0 space-y-2">
            <Label htmlFor="mail-timing">When to send</Label>
            {trigger ? <p className="text-sm" id="mail-timing">{trigger}</p> : (
              <select id="mail-timing" className={selectStyle} value={message.timing} disabled={locked}
                onChange={e => onChange({ timing: e.target.value as "manual" | "scheduled", sendAt: undefined })}>
                <option value="manual">Manually</option>
                <option value="scheduled">Schedule for a date and time</option>
              </select>
            )}
          </div>
        </div>
        {message.timing === "scheduled" && (
          <div className="space-y-2 pt-2">
            <Label htmlFor="mail-time">Date and time (Central)</Label>
            <Input id="mail-time" type="datetime-local" disabled={locked} min={toCentralInput(new Date().toISOString())}
              value={toCentralInput(message.sendAt)} onChange={e => onChange({ sendAt: fromCentralInput(e.target.value) || undefined })} />
            <p className="text-xs text-muted-foreground">
              {message.sendAt && new Date(message.sendAt).getTime() <= Date.now()
                ? "The scheduled time has passed. Check the delivery counts below."
                : "Enable and save to schedule. If the portal is offline or email is off, delivery can start up to 24 hours late. Follow up separately on failures."}
            </p>
          </div>
        )}
        {!original && <p className="text-xs text-muted-foreground xl:hidden">{recipients}</p>}
        {stageNote && <p className="text-sm text-amber-800 dark:text-amber-300">{stageNote}</p>}
        {message.timing !== "automatic" && (
          <p className="text-xs text-muted-foreground">
            {locked ? "Delivery has started. Duplicate this template to change timing or recipients." :
              "Each eligible record can receive this message once. Duplicate it for another update."}
          </p>
        )}
      </div>
      <div className="space-y-2">
        <Label htmlFor="mail-subject">Subject line</Label>
        <Input ref={subject} id="mail-subject" value={message.subject} maxLength={300}
          autoComplete="off" onFocus={() => { field.current = "subject"; }}
          onChange={e => onChange({ subject: e.target.value })} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="mail-body">Email body</Label>
        <Textarea ref={body} id="mail-body" value={message.body}
          className="max-h-[45vh] min-h-44 resize-y leading-relaxed"
          maxLength={10000} onFocus={() => { field.current = "body"; }}
          onChange={e => onChange({ body: e.target.value })} />
        {showFormLink && <p className="text-sm text-muted-foreground">The participant form link will be added at the end.</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">Place your cursor in the subject or body, then choose a field to insert.</p>
        <div className="flex flex-wrap gap-1.5">
          {variablesFor(message.audience).map(key => (
            <button type="button" key={key}
              className="rounded-md border bg-muted/50 px-2 py-1 font-mono text-xs hover:bg-accent"
              onClick={() => insert(key)}>{"{{" + key + "}}"}</button>
          ))}
        </div>
      </div>
      <Dialog open={dialog === "preview"} onOpenChange={open => { if (!open) setDialog(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Email preview</DialogTitle>
            <DialogDescription>Sample data for {recipients.toLowerCase()}. No email will be sent.</DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
            <p className="border-b pb-3 font-semibold">{previewText(message.subject)}</p>
            <p className="whitespace-pre-wrap text-sm leading-relaxed">
              {previewText(message.body + (showFormLink ? "\n\n{{participant_form_link}}" : ""))}
            </p>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog open={dialog === "reset" || dialog === "delete"} onOpenChange={open => { if (!open) setDialog(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{dialog === "reset" ? "Restore the original wording?" : "Remove this template?"}</AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {dialog === "reset" ? "This replaces your current subject and body. Recipients and timing stay the same."
                : "This removes “" + (message.name || "Untitled template") + "” from the program once you save. Previous emails will not be recalled."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              if (dialog === "reset" && original) onChange({ subject: original.subject, body: original.body });
              else if (dialog === "delete") onDelete();
            }}>{dialog === "reset" ? "Reset text" : "Remove template"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
