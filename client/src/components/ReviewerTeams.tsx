import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { X } from "lucide-react";

type TeamMember = { teams?: readonly string[] | null };
type Reviewer = TeamMember & { id: number; name: string; email: string };

export function reviewerTeamNames(reviewers: readonly TeamMember[] = []) {
  const names = new Map<string, string>();
  for (const reviewer of reviewers) {
    for (const team of reviewer.teams ?? []) {
      const name = team.trim().replace(/\s+/g, " ");
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  }
  return Array.from(names.values()).sort((a, b) => a.localeCompare(b));
}

export function belongsToTeam(reviewer: TeamMember, team: string) {
  return !team || (reviewer.teams ?? []).some(name => name.trim().replace(/\s+/g, " ").toLowerCase() === team.toLowerCase());
}

export function ReviewerTeamsInput({ teams, onChange, options }: {
  teams: string[];
  onChange: (teams: string[]) => void;
  options: string[];
}) {
  const id = useId();
  const rows = teams.length ? teams : [""];
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">Teams (optional)</legend>
      <p className="text-xs text-muted-foreground">Choose an existing team or type a new name.</p>
      <datalist id={id}>{options.map(name => <option key={name} value={name} />)}</datalist>
      {rows.map((name, i) => (
        <div key={i} className="flex items-center gap-1">
          <Input aria-label={`Team ${i + 1}`} list={id} value={name} maxLength={100} placeholder="Team name"
            onChange={event => onChange(rows.map((value, index) => index === i ? event.target.value : value))} />
          {teams.length > 0 && <Button type="button" size="icon" variant="ghost" aria-label={`Remove team ${i + 1}`}
            onClick={() => onChange(rows.filter((_, index) => index !== i))}><X className="size-4" /></Button>}
        </div>
      ))}
      <Button type="button" size="sm" variant="outline" disabled={rows.length >= 100 || rows.some(name => !name.trim())}
        onClick={() => onChange([...rows, ""])}>Add another team</Button>
    </fieldset>
  );
}

export function TeamFilter({ options, value, onChange }: {
  options: string[]; value: string; onChange: (value: string) => void;
}) {
  const id = useId();
  if (!options.length) return null;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Filter by team</Label>
      <select id={id} className="h-9 w-full rounded-md border bg-background px-2 text-sm"
        value={value} onChange={e => onChange(e.target.value)}>
        <option value="">All reviewers</option>
        {options.map(name => <option key={name} value={name}>{name}</option>)}
      </select>
    </div>
  );
}

// Changing the filter never changes the pending selection. Reviewers outside the
// filter remain individually visible and removable before staff confirm.
export function ReviewerPicker({ reviewers, selected, onChange, allowSelectAll = true }: {
  reviewers: Reviewer[];
  selected: number[];
  onChange: (ids: number[]) => void;
  allowSelectAll?: boolean;
}) {
  const [requestedTeam, setTeam] = useState("");
  const teams = reviewerTeamNames(reviewers);
  const team = teams.includes(requestedTeam) ? requestedTeam : "";
  const matches = reviewers.filter(reviewer => belongsToTeam(reviewer, team));
  const outside = reviewers.filter(reviewer => selected.includes(reviewer.id) && !belongsToTeam(reviewer, team));
  const allSelected = matches.length > 0 && matches.every(reviewer => selected.includes(reviewer.id));
  const toggleGroup = () => {
    const visibleIds = matches.map(reviewer => reviewer.id);
    onChange(allSelected ? selected.filter(id => !visibleIds.includes(id)) : Array.from(new Set([...selected, ...visibleIds])));
  };
  const row = (reviewer: Reviewer) => (
    <label key={reviewer.id} className="flex items-start gap-3 rounded p-2 text-sm hover:bg-muted">
      <input type="checkbox" checked={selected.includes(reviewer.id)} className="mt-1"
        onChange={event => onChange(event.target.checked ? [...selected, reviewer.id] : selected.filter(id => id !== reviewer.id))} />
      <span className="min-w-0">
        <span className="block font-medium">{reviewer.name}</span>
        <span className="block break-all text-xs text-muted-foreground">{reviewer.email}</span>
        {!!reviewer.teams?.length && <span className="block text-xs text-muted-foreground">{reviewer.teams.join(" · ")}</span>}
      </span>
    </label>
  );
  return (
    <div className="space-y-2">
      <TeamFilter options={teams} value={team} onChange={setTeam} />
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{selected.length} selected</span>
        {allowSelectAll && matches.length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={toggleGroup}>
            {allSelected ? (team ? "Deselect team" : "Deselect all") : (team ? "Select team" : "Select all")}
          </Button>
        )}
      </div>
      <div className="max-h-56 overflow-auto rounded-md border p-1">
        {matches.map(row)}
        {!matches.length && <p className="p-2 text-sm text-muted-foreground">No reviewers available.</p>}
        {!!outside.length && <div className="border-t">
          <p className="px-2 pt-2 text-xs font-medium">Also selected from other teams</p>
          {outside.map(row)}
        </div>}
      </div>
    </div>
  );
}

export function SingleReviewerPicker({ reviewers, label, selected, onChange, excludeId }: {
  reviewers: Reviewer[]; label: string; selected: number | null; onChange: (id: number | null) => void; excludeId?: number | null;
}) {
  const [requestedTeam, setTeam] = useState("");
  const id = useId();
  const candidates = reviewers.filter(reviewer => reviewer.id !== excludeId);
  const teams = reviewerTeamNames(candidates);
  const team = teams.includes(requestedTeam) ? requestedTeam : "";
  return (
    <div className="space-y-2">
      <TeamFilter options={teams} value={team} onChange={setTeam} />
      <Label htmlFor={id}>{label}</Label>
      <select id={id} className="h-9 w-full rounded-md border bg-background px-2 text-sm"
        value={selected ?? ""} onChange={event => onChange(event.target.value ? Number(event.target.value) : null)}>
        <option value="">Select a reviewer…</option>
        {candidates.filter(reviewer => reviewer.id === selected || belongsToTeam(reviewer, team)).map(reviewer => (
          <option key={reviewer.id} value={reviewer.id}>
            {reviewer.name} ({reviewer.email}){!belongsToTeam(reviewer, team) ? " — selected from another team" : ""}
          </option>
        ))}
      </select>
    </div>
  );
}
