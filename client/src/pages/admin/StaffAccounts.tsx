import { useMemo, useState } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import AdminLayout from "./AdminLayout";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import { Check, Clipboard, KeyRound, Loader2, LockOpen, Plus, ShieldCheck, Trash2, UserCog } from "lucide-react";

type CredentialResult = { username: string | null; temporaryPassword: string } | null;
const newStaffAccount = { username: "", name: "", email: "", temporaryPassword: "", viewOnly: true };
const staffRole = (viewOnly: boolean) => viewOnly ? "Chamber Staff (view only)" : "Administrator";

function AccountRole({ id, viewOnly, onChange, disabled = false }: {
  id: string;
  viewOnly: boolean;
  onChange: (viewOnly: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Role</Label>
      <select
        id={id}
        aria-describedby={`${id}-description`}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm disabled:opacity-60"
        value={viewOnly ? "view" : "admin"}
        disabled={disabled}
        onChange={event => onChange(event.target.value === "view")}
      >
        <option value="admin">{staffRole(false)}</option>
        <option value="view">{staffRole(true)}</option>
      </select>
      <p id={`${id}-description`} className="text-xs text-muted-foreground">
        {viewOnly ? "Can view program information and applications. Editing and account management require administrator access."
          : "Can manage programs, applications, reviewer assignments, and staff accounts."}
      </p>
    </div>
  );
}

export default function StaffAccounts() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const { data: accounts = [], isLoading } = trpc.staffAccounts.list.useQuery();
  const [createOpen, setCreateOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [credentials, setCredentials] = useState<CredentialResult>(null);
  const [createForm, setCreateForm] = useState(newStaffAccount);
  const [deleteId, setDeleteId] = useState<number | null>(null);

  const selected = useMemo(() => accounts.find(account => account.id === editId), [accounts, editId]);
  const [editForm, setEditForm] = useState({ name: "", email: "", isActive: true, viewOnly: false });
  const deleteTarget = accounts.find(account => account.id === deleteId);
  const canEditAccess = !!user && !!selected && user.id !== selected.id;

  const createAccount = trpc.staffAccounts.create.useMutation({
    onSuccess: async result => {
      setCredentials({ username: result.username, temporaryPassword: result.temporaryPassword });
      setCreateOpen(false);
      setCreateForm(newStaffAccount);
      await utils.staffAccounts.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const updateAccount = trpc.staffAccounts.update.useMutation({
    onSuccess: async () => {
      toast.success("Staff account updated");
      setEditId(null);
      await utils.staffAccounts.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const resetPassword = trpc.staffAccounts.resetPassword.useMutation({
    onSuccess: async result => {
      setCredentials({ username: result.username, temporaryPassword: result.temporaryPassword });
      await utils.staffAccounts.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const deleteAccount = trpc.staffAccounts.delete.useMutation({
    onSuccess: async () => {
      setDeleteId(null);
      toast.success("Staff account deleted");
      await utils.staffAccounts.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });
  const unlock = trpc.staffAccounts.unlock.useMutation({
    onSuccess: async () => {
      toast.success("Account unlocked");
      await utils.staffAccounts.list.invalidate();
    },
    onError: error => toast.error(error.message),
  });

  const openEdit = (account: (typeof accounts)[number]) => {
    setEditForm({ name: account.name || "", email: account.email || "", isActive: account.isActive, viewOnly: !!account.viewOnly });
    setEditId(account.id);
  };

  return (
    <AdminLayout currentPath="/admin/staff-accounts">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Staff Accounts</h1>
            <p className="text-muted-foreground mt-1">Create and manage Chamber staff access without external account registration.</p>
          </div>
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild><Button><Plus className="h-4 w-4 mr-2" />Add Staff Account</Button></DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>Add Staff Account</DialogTitle><DialogDescription>Staff sign in with their username and temporary password, then choose a new password.</DialogDescription></DialogHeader>
              <div className="grid gap-4 py-2">
                <div className="space-y-2"><Label htmlFor="new-staff-name">Full Name</Label><Input id="new-staff-name" value={createForm.name} onChange={event => setCreateForm({ ...createForm, name: event.target.value })} /></div>
                <div className="space-y-2"><Label htmlFor="new-staff-email">Email</Label><Input id="new-staff-email" type="email" value={createForm.email} onChange={event => setCreateForm({ ...createForm, email: event.target.value })} /></div>
                <div className="space-y-2"><Label htmlFor="new-staff-username">Username</Label><Input id="new-staff-username" autoCapitalize="none" value={createForm.username} onChange={event => setCreateForm({ ...createForm, username: event.target.value })} /><p className="text-xs text-muted-foreground">3-64 letters, numbers, periods, underscores, or hyphens.</p></div>
                <AccountRole id="new-staff-role" viewOnly={createForm.viewOnly} onChange={viewOnly => setCreateForm({ ...createForm, viewOnly })} />
                <div className="space-y-2"><Label htmlFor="new-staff-password">Temporary Password <span className="text-muted-foreground font-normal">(optional)</span></Label><Input id="new-staff-password" type="password" autoComplete="new-password" value={createForm.temporaryPassword} onChange={event => setCreateForm({ ...createForm, temporaryPassword: event.target.value })} /><p className="text-xs text-muted-foreground">Leave blank to generate a strong password automatically.</p></div>
              </div>
              <DialogFooter><Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button><Button disabled={createAccount.isPending} onClick={() => createAccount.mutate({ ...createForm, temporaryPassword: createForm.temporaryPassword || undefined })}>{createAccount.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Create Account</Button></DialogFooter>
            </DialogContent>
          </Dialog>
        </div>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5" />Chamber-Managed Access</CardTitle><CardDescription>Staff sign in with the role shown below. Reviewers use their individual assignment links.</CardDescription></CardHeader>
          <CardContent className="p-0">
            {isLoading ? <div className="p-8 flex justify-center"><Loader2 className="h-6 w-6 animate-spin" /></div> : accounts.length === 0 ? <div className="p-8 text-center text-muted-foreground">No Chamber-managed staff accounts have been created yet.</div> : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Staff Member</TableHead><TableHead>Username</TableHead><TableHead>Role</TableHead><TableHead>Status</TableHead><TableHead>Last Sign-In</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
                  <TableBody>{accounts.map(account => {
                    const locked = Boolean(account.lockedUntil && new Date(account.lockedUntil).getTime() > Date.now());
                    return <TableRow key={account.id}>
                      <TableCell><div className="font-medium">{account.name}</div><div className="text-xs text-muted-foreground">{account.email}</div></TableCell>
                      <TableCell className="font-mono text-sm">{account.username}</TableCell>
                      <TableCell><Badge variant={account.viewOnly ? "secondary" : "default"}>{staffRole(!!account.viewOnly)}</Badge></TableCell>
                      <TableCell><div className="flex flex-wrap gap-1">{account.isActive ? <Badge className="bg-emerald-100 text-emerald-800">Active</Badge> : <Badge variant="destructive">Inactive</Badge>}{account.mustChangePassword && <Badge variant="outline">Password change required</Badge>}{locked && <Badge className="bg-amber-100 text-amber-900">Locked</Badge>}</div></TableCell>
                      <TableCell className="text-sm text-muted-foreground">{account.lastSignedIn && new Date(account.lastSignedIn).getFullYear() > 2000 ? new Date(account.lastSignedIn).toLocaleString() : "Never"}</TableCell>
                      <TableCell><div className="flex flex-wrap justify-end gap-2">
                        <Button variant="outline" size="sm" onClick={() => openEdit(account)}><UserCog className="h-4 w-4 mr-1" />Edit</Button>
                        <Button variant="outline" size="sm" onClick={() => resetPassword.mutate({ id: account.id })}><KeyRound className="h-4 w-4 mr-1" />Reset</Button>
                        {locked && <Button variant="outline" size="sm" onClick={() => unlock.mutate({ id: account.id })}><LockOpen className="h-4 w-4 mr-1" />Unlock</Button>}
                        <Button variant="outline" size="sm" className="text-destructive" disabled={!user || user.id === account.id} onClick={() => setDeleteId(account.id)}>
                          <Trash2 className="h-4 w-4 mr-1" />Delete
                        </Button>
                      </div></TableCell>
                    </TableRow>;
                  })}</TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={Boolean(editId)} onOpenChange={open => !open && setEditId(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit Staff Account</DialogTitle><DialogDescription>After a name or email change, this staff member still signs in as <strong>{selected?.username}</strong>.</DialogDescription></DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2"><Label htmlFor="edit-staff-name">Full Name</Label><Input id="edit-staff-name" value={editForm.name} onChange={event => setEditForm({ ...editForm, name: event.target.value })} /></div>
            <div className="space-y-2"><Label htmlFor="edit-staff-email">Email</Label><Input id="edit-staff-email" type="email" value={editForm.email} onChange={event => setEditForm({ ...editForm, email: event.target.value })} /></div>
            <AccountRole id="edit-staff-role" viewOnly={editForm.viewOnly} disabled={!canEditAccess} onChange={viewOnly => setEditForm({ ...editForm, viewOnly })} />
            <div className="flex items-center justify-between rounded-lg border p-3">
              <div><Label htmlFor="edit-staff-active">Active Account</Label><p className="text-xs text-muted-foreground">Inactive accounts cannot sign in.</p></div>
              <Switch id="edit-staff-active" disabled={!canEditAccess} checked={editForm.isActive} onCheckedChange={isActive => setEditForm({ ...editForm, isActive })} />
            </div>
            {selected && selected.id === user?.id && <p className="text-sm text-muted-foreground">Another administrator must change your role or account status.</p>}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setEditId(null)}>Cancel</Button><Button disabled={!selected || updateAccount.isPending} onClick={() => selected && updateAccount.mutate({ id: selected.id, ...editForm })}>{updateAccount.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save Changes</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleteTarget} onOpenChange={open => { if (!open && !deleteAccount.isPending) setDeleteId(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the staff account for {deleteTarget?.name || deleteTarget?.username}?</AlertDialogTitle>
            <AlertDialogDescription>
              Deleting {deleteTarget?.username} removes their access. The Chamber keeps the history of their work.
              To temporarily suspend access, cancel and turn off Active Account instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteAccount.isPending}>Cancel</AlertDialogCancel>
            <Button variant="destructive" disabled={!user || !deleteTarget || user.id === deleteTarget.id || deleteAccount.isPending}
              onClick={() => { if (user && deleteTarget && user.id !== deleteTarget.id) deleteAccount.mutate({ id: deleteTarget.id }); }}>
              {deleteAccount.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Delete Account
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={Boolean(credentials)} onOpenChange={open => !open && setCredentials(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Temporary Sign-In Created</DialogTitle><DialogDescription>Copy this now. For security, the temporary password will not be shown again.</DialogDescription></DialogHeader>
          <div className="rounded-lg border bg-slate-50 p-4 space-y-3">
            <div><p className="text-xs font-medium text-muted-foreground">Username</p><p className="font-mono break-all">{credentials?.username}</p></div>
            <div><p className="text-xs font-medium text-muted-foreground">Temporary Password</p><p className="font-mono break-all">{credentials?.temporaryPassword}</p></div>
          </div>
          <DialogFooter><Button variant="outline" onClick={async () => { if (!credentials) return; await navigator.clipboard.writeText(`Username: ${credentials.username}\nTemporary password: ${credentials.temporaryPassword}\nSign in: ${window.location.origin}/staff-login`); toast.success("Credentials copied"); }}><Clipboard className="h-4 w-4 mr-2" />Copy Credentials</Button><Button onClick={() => setCredentials(null)}><Check className="h-4 w-4 mr-2" />Done</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </AdminLayout>
  );
}
