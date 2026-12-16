import { describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import * as db from "./db";
import { hashPassword, verifyPassword } from "./nativeAuth";
import type { TrpcContext } from "./_core/context";

const runDatabaseAcceptance = process.env.RUN_DB_E2E === "true";

function publicContext(cookieValues: string[] = []): TrpcContext {
  return {
    user: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {
      clearCookie: () => {},
      cookie: (_name: string, value: string) => cookieValues.push(value),
    } as unknown as TrpcContext["res"],
  };
}

describe.skipIf(!runDatabaseAcceptance)("database-backed native Chamber staff accounts", () => {
  it("executes the full native account lifecycle and deletes all temporary staff records", async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error("DATABASE_URL is required for RUN_DB_E2E=true");
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const adminUsername = `e2e.admin.${suffix}`;
    const staffUsername = `e2e.staff.${suffix}`;
    const originalPassword = "OriginalNative!2027";
    const replacementPassword = "ReplacementNative!2027";
    const connection = await mysql.createConnection(databaseUrl);

    try {
      const adminId = await db.createNativeStaffUser({
        username: adminUsername,
        passwordHash: await hashPassword(originalPassword),
        name: "E2E Native Admin",
        email: `e2e-admin-${suffix}@example.com`,
        role: "admin",
        mustChangePassword: true,
      });

      const cookies: string[] = [];
      const publicCaller = appRouter.createCaller(publicContext(cookies));
      const login = await publicCaller.auth.nativeLogin({ username: adminUsername.toUpperCase(), password: originalPassword });
      expect(login).toEqual({ success: true, mustChangePassword: true });
      expect(cookies).toHaveLength(1);

      const adminUser = await db.getUserById(adminId);
      expect(adminUser?.loginMethod).toBe("native");
      const passwordChangeContext = {
        ...publicContext(),
        user: adminUser!,
      } as TrpcContext;
      const passwordChangeCaller = appRouter.createCaller(passwordChangeContext);

      await passwordChangeCaller.auth.changePassword({ currentPassword: originalPassword, newPassword: replacementPassword });
      const updatedAdmin = await db.getUserById(adminId);
      expect(updatedAdmin?.mustChangePassword).toBe(false);
      expect(await verifyPassword(replacementPassword, updatedAdmin!.passwordHash!)).toBe(true);
      const admin = appRouter.createCaller({ ...publicContext(), user: updatedAdmin! } as TrpcContext);

      const created = await admin.staffAccounts.create({
        username: staffUsername,
        name: "E2E Staff Member",
        email: `e2e-staff-${suffix}@example.com`,
      });
      expect(created.temporaryPassword).toBeTruthy();
      const staffUser = await db.getUserById(created.id);
      expect(staffUser?.mustChangePassword).toBe(true);

      const listed = await admin.staffAccounts.list();
      expect(listed.some(account => account.username === staffUsername)).toBe(true);
      expect(JSON.stringify(listed)).not.toContain("passwordHash");
      expect(listed.find(account => account.id === created.id)?.viewOnly).toBe(false);
      await expect(admin.staffAccounts.delete({ id: adminId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const profile = { id: created.id, name: "E2E Staff Member", email: staffUser!.email!, isActive: true };
      await admin.staffAccounts.update({ ...profile, viewOnly: true });
      await admin.staffAccounts.update(profile);
      expect((await admin.staffAccounts.list()).find(a => a.id === created.id)?.viewOnly).toBe(true);
      const pendingViewer = appRouter.createCaller({ ...publicContext(), user: (await db.getUserById(created.id))! });
      await expect(pendingViewer.programs.list()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      const wrongCaller = appRouter.createCaller(publicContext());
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: "WrongPassword!2027" })).rejects.toThrow("Invalid username or password");
      }
      await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: created.temporaryPassword })).rejects.toThrow("temporarily locked");
      await admin.staffAccounts.unlock({ id: created.id });
      await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: created.temporaryPassword })).resolves.toMatchObject({ success: true });

      const reset = await admin.staffAccounts.resetPassword({ id: created.id });
      expect(reset.username).toBe(staffUsername);
      await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: created.temporaryPassword })).rejects.toThrow("Invalid username or password");
      await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: reset.temporaryPassword })).resolves.toMatchObject({ success: true, mustChangePassword: true });

      const pending = appRouter.createCaller({ ...publicContext(), user: (await db.getUserById(created.id))! });
      await pending.auth.changePassword({ currentPassword: reset.temporaryPassword, newPassword: replacementPassword });
      const viewerUser = (await db.getUserById(created.id))!;
      const viewer = appRouter.createCaller({ ...publicContext(), user: viewerUser });
      expect((await viewer.auth.me())?.viewOnly).toBe(true);
      expect(await viewer.programs.list()).toBeInstanceOf(Array);
      await expect(viewer.staffAccounts.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(viewer.staffAccounts.update({ ...profile, viewOnly: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(viewer.reviewers.create({ name: "Denied", email: "denied@example.com" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      const unassigned = appRouter.createCaller({ ...publicContext(), user: { ...viewerUser, viewOnly: false } });
      await expect(unassigned.programs.list()).rejects.toMatchObject({ code: "FORBIDDEN" });

      await admin.staffAccounts.update({
        id: created.id,
        name: "E2E Staff Updated",
        email: `e2e-staff-updated-${suffix}@example.com`,
        isActive: false,
      });
      await expect(wrongCaller.auth.nativeLogin({ username: staffUsername, password: replacementPassword })).rejects.toThrow("inactive");
      await admin.staffAccounts.delete({ id: created.id });
      expect(await db.getUserByOpenId(viewerUser.openId)).toBeUndefined();
      expect(await db.getUserByUsername(staffUsername)).toBeUndefined();
    } finally {
      await connection.execute("DELETE FROM system_settings WHERE `key` IN (SELECT CONCAT('staff.viewOnly:', openId) FROM users WHERE username = ?)", [staffUsername]);
      await connection.execute("DELETE FROM users WHERE username IN (?, ?)", [adminUsername, staffUsername]);
      await connection.end();
    }
  });
});
