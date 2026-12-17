import { useMemo, useState } from "react";
import { Download, Loader2, Mail, RefreshCw, Search } from "lucide-react";
import { Link } from "wouter";
import { toast } from "sonner";
import type { Application, Program } from "../../../../drizzle/schema";
import { getMessages } from "@shared/programMail";
import { getTicketCountFromFormData } from "@shared/ticketRequests";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useStaffViewOnly } from "@/hooks/useStaffViewOnly";
import { trpc } from "@/lib/trpc";

type Registration = Pick<Application, "id" | "applicationNumber" | "applicantName" | "applicantEmail" |
  "formData" | "submittedAt" | "status" | "eligibilityStatus">;
type Decision = "accepted" | "included" | "waitlist";
type Status = Registration["status"] | "included";

const labels: Record<Status, string> = {
  submitted: "Submitted", under_review: "Under review", interview: "Interview",
  accepted: "Accepted", included: "Accepted · Chamber", waitlist: "Waitlisted", rejected: "Rejected",
};
const actions: Record<Decision, string> = {
  accepted: "Accept", included: "Accept with Chamber tickets", waitlist: "Waitlist",
};
const batchLimit = 500;
const selectClass = "h-9 min-w-0 rounded-md border border-input bg-background px-2 text-sm";
const fieldText = (value: unknown) => typeof value === "string" ? value.trim() : "";

function ticketRow(app: Registration, included: Set<number>, fieldId?: string) {
  const status: Status = app.status === "accepted" && included.has(app.id) ? "included" : app.status;
  return {
    id: app.id, number: app.applicationNumber, status,
    name: app.applicantName || fieldText(app.formData?.registrant_name) || "Name unavailable",
    email: app.applicantEmail || fieldText(app.formData?.registrant_email),
    submitted: new Date(app.submittedAt),
    tickets: getTicketCountFromFormData(app.formData, fieldId),
    ineligible: app.eligibilityStatus === "ineligible",
  };
}
type Row = ReturnType<typeof ticketRow>;
const sum = (rows: Row[]) => rows.reduce((n, row) => n + row.tickets, 0);
const allocated = (row: Row) => row.status === "accepted" ? row.tickets || 1 : 0;
const requests = (rows: Row[]) => `${rows.length} request${rows.length === 1 ? "" : "s"}`;
const statusClass = (status: Status) => {
  if (status === "included") return "bg-sky-100 text-sky-900";
  if (status === "accepted") return "bg-emerald-100 text-emerald-900";
  if (status === "waitlist") return "bg-amber-100 text-amber-900";
  return "bg-muted text-muted-foreground";
};

function downloadReport(programId: number, rows: Row[]) {
  const csv = [
    ["Request number", "Name", "Email", "Submitted (UTC)", "Tickets requested", "Status",
      "New tickets allocated", "Tickets already included by Chamber", "Tickets waitlisted"],
    ...rows.map(row => [
      row.number, row.name, row.email, row.submitted.toISOString(), row.tickets || "", labels[row.status],
      allocated(row), row.status === "included" ? row.tickets : 0, row.status === "waitlist" ? row.tickets : 0,
    ]),
  ].map(values => values.map(value => {
    // Escape spreadsheet formulas even when user-entered text begins with whitespace.
    const text = String(value).replace(/[\r\n\t]/g, " ");
    const safe = /^[\s\u0000-\u001f]*[=+@\-＝＋－＠]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8;" }));
  link.download = `ticket-requests-${programId}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export default function TicketRequests({ program, applications, loading, error }: {
  program: Program;
  applications: Registration[];
  loading: boolean;
  error: boolean;
}) {
  const programId = program.id;
  const viewOnly = useStaffViewOnly();
  const canDecide = !viewOnly && program.status !== "archived";
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("newest");
  const [picked, setPicked] = useState<number[]>([]);
  const [review, setReview] = useState<{ rows: Row[]; decision: Decision } | null>(null);
  const [receipt, setReceipt] = useState("");
  const utils = trpc.useUtils();
  const included = trpc.ticketDecisions.includedIds.useQuery({ programId });
  const smtp = trpc.smtp.getConfig.useQuery(undefined, { enabled: canDecide && !!review });
  const refresh = () => Promise.all([
    utils.ticketDecisions.includedIds.invalidate({ programId }),
    utils.applications.list.invalidate({ programId }),
    utils.applications.getById.invalidate(),
    utils.waitlist.getByProgram.invalidate({ programId }),
    utils.programs.getStats.invalidate({ id: programId }),
    utils.applications.exportData.invalidate({ programId }),
  ]);
  const decide = trpc.ticketDecisions.decide.useMutation({
    onSuccess: async result => {
      setPicked([]);
      setReview(null);
      setReceipt(`${result.changed} updated · ${result.unchanged} unchanged. Emails sent: ${result.sent}. Disabled: ${result.disabled}. Skipped: ${result.skipped}. Failed: ${result.failed}.`);
      if (result.failed) toast.warning("Saved decisions. Some emails failed. Check your delivery settings.");
      else toast.success("Ticket decisions saved.");
      await refresh();
    },
    onError: async err => {
      setReview(null);
      setPicked([]);
      setReceipt("");
      toast.error(err.message || "Refresh the list and check each status before trying again.");
      await refresh();
    },
  });

  const fieldId = program.settings?.ticketFieldId;
  const rows = useMemo(() => {
    const ids = new Set(included.data);
    return applications.map(app => ticketRow(app, ids, fieldId));
  }, [applications, included.data, fieldId]);
  const visible = useMemo(() => {
    const searchWords = search.toLowerCase().trim().split(/\s+/);
    return rows.filter(row => {
      const haystack = [row.name, row.email, row.number].join(" ").toLowerCase();
      return (filter === "all" || row.status === filter ||
        (filter === "allAccepted" && (row.status === "accepted" || row.status === "included"))) &&
        searchWords.every(word => haystack.includes(word));
    }).sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name);
      if (sort === "most") return b.tickets - a.tickets;
      if (sort === "fewest") return a.tickets - b.tickets;
      if (sort === "oldest") return +a.submitted - +b.submitted;
      return +b.submitted - +a.submitted;
    });
  }, [rows, filter, sort, search]);

  if (error || included.isError) return <div role="alert" className="rounded-lg border p-4">
    The ticket list could not be loaded. <Button size="sm" variant="outline" onClick={() => refresh()}>Try again</Button>
  </div>;
  if (loading || included.isLoading) return <p role="status" className="flex gap-2 p-5"><Loader2 className="size-5 animate-spin" /> Loading ticket requests…</p>;

  const accepted = rows.filter(row => row.status === "accepted");
  const covered = rows.filter(row => row.status === "included");
  const waiting = rows.filter(row => row.status === "waitlist");
  const used = accepted.reduce((n, row) => n + allocated(row), 0);
  const capacity = program.settings?.maxCapacity ?? 0;
  const threshold = program.settings?.ticketCapacityThreshold ?? 0;
  const metrics = [
    { title: "Tickets requested", group: rows, count: sum(rows) },
    { title: "Accepted · new tickets", group: accepted, count: used },
    { title: "Included by Chamber", group: covered, count: sum(covered) },
    { title: "Waitlisted tickets", group: waiting, count: sum(waiting) },
  ];
  const selectable = visible.filter(row => row.status !== "rejected");
  const selectedIds = new Set(picked);
  const selected = selectable.filter(row => selectedIds.has(row.id));
  const allChecked = selected.length > 0 && selected.length === selectable.length;
  const canAccept = !selected.some(row => !row.tickets || row.ineligible);
  const canWaitlist = !selected.some(row => row.status === "accepted" || row.status === "included");
  const changes = review?.rows.filter(row => row.status !== review.decision) ?? [];
  const projected = used + changes.reduce((n, row) =>
    n + (review?.decision === "accepted" ? row.tickets : 0) - allocated(row), 0);
  const overLimit = capacity > 0 && projected > used && projected > capacity;
  const message = review && getMessages(program).find(item => item.id === review.decision);
  const templatePath = `/admin/programs/${programId}/email-templates`;

  return <section className="space-y-3" aria-label="Ticket requests">
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
      {metrics.map(({ title, group, count }) => <div key={title} className="rounded-xl border bg-card p-3 shadow-sm">
        <p className="text-xs font-medium text-muted-foreground">{title}</p>
        <p className="mt-1 text-2xl font-semibold tabular-nums">{count.toLocaleString()}</p>
        <p className="text-xs text-muted-foreground">{requests(group)}</p>
      </div>)}
    </div>
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>{capacity > 0 && <strong className="text-foreground">{used.toLocaleString()} of {capacity.toLocaleString()} tickets allocated. </strong>}
        Requests covered by the Chamber are accepted without using additional tickets.</p>
      {threshold > 0 && sum(rows) >= threshold && <p className="text-amber-800 dark:text-amber-300">The request threshold of {threshold.toLocaleString()} tickets has been reached.</p>}
      {rows.some(row => !row.tickets) && <p className="text-amber-800 dark:text-amber-300">
        Missing ticket counts appear as — and are excluded from request totals. Accepted requests with a missing count reserve one ticket.
      </p>}
    </div>

    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-0 grow basis-52">
        <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input type="search" value={search} aria-label="Search ticket requests" placeholder="Name, email or request number"
          className="pl-9" onChange={e => {setSearch(e.target.value); setPicked([]);}} />
      </div>
      <select className={selectClass} aria-label="Filter ticket requests" value={filter}
        onChange={e => {setFilter(e.target.value); setPicked([]);}}>
        <option value="all">All statuses</option><option value="allAccepted">Accepted list</option>
        <option value="accepted">Accepted · new tickets</option><option value="included">Accepted · Chamber</option>
        <option value="waitlist">Waitlisted</option><option value="submitted">Submitted</option>
        {(["under_review", "interview", "rejected"] as const).map(status =>
          rows.some(row => row.status === status) && <option key={status} value={status}>{labels[status]}</option>)}
      </select>
      <select className={selectClass} aria-label="Sort ticket requests" value={sort} onChange={e => setSort(e.target.value)}>
        <option value="newest">Newest first</option><option value="oldest">Oldest first</option>
        <option value="name">Name A–Z</option><option value="most">Most tickets</option><option value="fewest">Fewest tickets</option>
      </select>
      <Button size="icon" variant="outline" aria-label="Refresh ticket requests" disabled={decide.isPending} onClick={() => refresh()}><RefreshCw /></Button>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <p className="text-sm" aria-live="polite">{requests(visible)} · {sum(visible)} tickets shown</p>
      {!viewOnly && <div className="flex flex-wrap items-center gap-2">
        <Link className="flex items-center gap-1 text-sm font-medium text-primary hover:underline" href={templatePath}><Mail className="size-4" />Email templates</Link>
        <Button variant="outline" size="sm" disabled={!visible.length} onClick={() => downloadReport(programId, visible)}>
          <Download />Download CSV
        </Button>
      </div>}
    </div>
    {!viewOnly && receipt && <p role="status" className="rounded-lg border bg-muted/40 p-3 text-sm">{receipt}</p>}
    {canDecide && selected.length > 0 && <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm font-semibold">{selected.length} selected · {sum(selected)} tickets</span>
        <Button variant="ghost" size="sm" onClick={() => setPicked([])}>Clear</Button>
        {(["accepted", "included", "waitlist"] as const).map(decision =>
          <Button key={decision} variant={decision === "accepted" ? "default" : "outline"} size="sm"
            disabled={decide.isPending || selected.every(row => row.status === decision) || (decision === "waitlist" ? !canWaitlist : !canAccept)}
            onClick={() => setReview({rows: selected, decision})}>{actions[decision]}</Button>)}
      </div>
      {!canAccept && <p className="text-sm">Check missing ticket counts or eligibility before accepting these requests.</p>}
      {!canWaitlist && <p className="text-sm">Open the individual request to move an accepted person to the waitlist.</p>}
    </div>}
    {canDecide && selectable.length > batchLimit && <p className="text-sm text-muted-foreground">Select up to {batchLimit} requests per decision. Narrow the list with the filters above.</p>}

    <div className="max-h-[62vh] overflow-auto rounded-xl border">
      <table className="w-full table-fixed text-left text-sm">
        <caption className="sr-only">Ticket requests and decisions</caption>
        <thead className="sticky top-0 z-10 bg-muted text-xs text-muted-foreground">
          <tr>
            {canDecide && <th className="w-8 px-2 py-3">
              <Checkbox aria-label="Select all visible ticket requests"
                disabled={!selectable.length || selectable.length > batchLimit || decide.isPending}
                checked={allChecked || (selected.length ? "indeterminate" : false)}
                onCheckedChange={checked => setPicked(checked ? selectable.map(row => row.id) : [])} />
            </th>}
            <th className="px-2 py-3">Requester</th>
            <th className="hidden w-36 px-2 py-3 md:table-cell">Submitted</th>
            <th className="w-16 px-2 py-3 text-right sm:w-24">Tickets</th>
            <th className="hidden w-44 px-2 py-3 sm:table-cell">Status</th>
            <th className="w-14 px-2 py-3"><span className="sr-only">View details</span></th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {visible.map(row => {
            const href = `/admin/programs/${programId}/applications/${row.id}`;
            const badge = <span className={`inline-block rounded-md px-2 py-1 text-xs font-medium ${statusClass(row.status)}`}>{labels[row.status]}</span>;
            return <tr key={row.id} className={selectedIds.has(row.id) ? "bg-primary/5" : "hover:bg-muted/40"}>
              {canDecide && <td className="p-2">
                <Checkbox aria-label={`Select ${row.name} ${row.number}`} checked={selectedIds.has(row.id)}
                  disabled={row.status === "rejected" || decide.isPending || (!selectedIds.has(row.id) && selected.length >= batchLimit)}
                  onCheckedChange={checked => setPicked(current => checked ? [...current, row.id] : current.filter(id => id !== row.id))} />
              </td>}
              <td className="p-2 [overflow-wrap:anywhere]">
                <Link href={href} className="font-semibold hover:underline">{row.name}</Link>
                <p className="text-xs text-muted-foreground">{row.email} · {row.number}</p>
                <div className="mt-1 sm:hidden">{badge}</div>
              </td>
              <td className="hidden p-2 text-xs text-muted-foreground md:table-cell">{row.submitted.toLocaleDateString()}</td>
              <td className="p-2 text-right font-semibold tabular-nums">{row.tickets || "—"}</td>
              <td className="hidden p-2 sm:table-cell">{badge}</td>
              <td className="p-2"><Link href={href} aria-label={`View request ${row.number}`} className="font-medium text-primary hover:underline">View</Link></td>
            </tr>;
          })}
        </tbody>
      </table>
      {!visible.length && <p className="p-6 text-center text-sm text-muted-foreground">
        {rows.length ? "No requests match these filters." : "Ticket requests will appear here when registrations arrive."}
      </p>}
    </div>

    <Dialog open={canDecide && !!review} onOpenChange={open => { if (!open && !decide.isPending) setReview(null); }}>
      {review && <DialogContent showCloseButton={!decide.isPending} className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{actions[review.decision]} · {requests(changes)}</DialogTitle>
          <DialogDescription>
            {review.decision === "included" ? "These requests will be accepted using tickets the Chamber has already provided."
              : review.decision === "accepted" ? "These requests will be accepted and assigned new tickets."
              : "These requests will be placed on the waitlist."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p className="font-semibold">{sum(changes)} tickets requested · New tickets allocated will change from {used} to {projected}{capacity ? ` of ${capacity}` : ""}.</p>
          {overLimit && <p role="alert" className="text-destructive">This exceeds capacity. Select fewer requests.</p>}
          <ul className="max-h-48 divide-y overflow-auto rounded-lg border">
            {changes.map(row => <li key={row.id} className="flex justify-between gap-2 px-3 py-2">
              <div className="min-w-0 [overflow-wrap:anywhere]">{row.name} · {row.number}<p className="text-xs text-muted-foreground">{row.email} · {labels[row.status]}</p></div>
              <strong>{row.tickets || "—"}</strong>
            </li>)}
          </ul>
          {review.rows.length > changes.length && <p>{review.rows.length - changes.length} already have this status and will be skipped.</p>}
          <div className="rounded-lg bg-muted p-3">
            <p className="font-medium">{message?.name || "Decision email"}</p>
            {!message?.enabled || message.timing !== "automatic"
              ? <p>Automatic email is off for this template. Saving updates the list without sending the decision email.</p>
              : smtp.isLoading ? <p>Checking email delivery…</p>
              : smtp.isError ? <p>Could not check email delivery. Confirming may still send the decision email.</p>
              : !smtp.data?.enabled ? <p>Email delivery is off. Saving updates the list without sending the decision email.</p>
              : <p>Confirming sends the decision email to changed requests with an email address.</p>}
            <p className="mt-1 text-xs text-muted-foreground">Scheduled messages use the list as it stands at send time.</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={decide.isPending} onClick={() => setReview(null)}>Cancel</Button>
          <Button disabled={overLimit || !changes.length || decide.isPending || smtp.isLoading} onClick={() => decide.mutate({
            programId, decision: review.decision, applicationIds: review.rows.map(row => row.id),
            expectedStatuses: review.rows.map(row => ({ id: row.id, status: row.status })),
          })}>{decide.isPending ? "Saving…" : "Confirm decision"}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </section>;
}
