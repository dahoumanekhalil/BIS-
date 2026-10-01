// Tests for lib/admin/password-reset.ts — admin-initiated password reset
// must revoke the target's sessions atomically. Run with:
//   npm run test:admin-password-reset
// Uses the real Prisma client against the dev DB; every row it creates is
// removed in `after`.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { AdminRole, AdminStatus, PrismaClient } from "@prisma/client";
import { hashPassword, verifyPassword } from "../lib/admin/password";
import { updateAdminUserRevokingSessions } from "../lib/admin/password-reset";

const prisma = new PrismaClient();
const createdUserIds: string[] = [];
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

async function seedUserWithSessions(n: number) {
  const user = await prisma.adminUser.create({
    data: {
      email: `pw-reset-${randomBytes(4).toString("hex")}@bis.dz`,
      name: "Password Reset Test",
      passwordHash: hashPassword("old-password-123"),
      role: AdminRole.VIEWER,
      status: AdminStatus.ACTIVE
    },
    select: { id: true }
  });
  createdUserIds.push(user.id);
  const tokens: string[] = [];
  for (let i = 0; i < n; i++) {
    const token = randomBytes(32).toString("base64url");
    tokens.push(token);
    await prisma.adminSession.create({
      data: { userId: user.id, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + 3600_000) }
    });
  }
  return { id: user.id, tokens };
}

after(async () => {
  await prisma.adminSession.deleteMany({ where: { userId: { in: createdUserIds } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: createdUserIds } } });
  await prisma.$disconnect();
});

describe("updateAdminUserRevokingSessions", () => {
  test("resetting ANOTHER admin's password revokes all of their sessions", async () => {
    const target = await seedUserWithSessions(3);
    const actor = await seedUserWithSessions(1);
    const revoked = await updateAdminUserRevokingSessions(
      target.id,
      { passwordHash: hashPassword("new-password-456") },
      actor.tokens[0]!
    );
    assert.equal(revoked, 3);
    assert.equal(await prisma.adminSession.count({ where: { userId: target.id } }), 0);
    assert.equal(await prisma.adminSession.count({ where: { userId: actor.id } }), 1, "actor untouched");
    const row = await prisma.adminUser.findUniqueOrThrow({ where: { id: target.id }, select: { passwordHash: true } });
    assert.equal(verifyPassword("new-password-456", row.passwordHash), true);
  });

  test("editing your OWN row keeps only the current session", async () => {
    const self = await seedUserWithSessions(3);
    const revoked = await updateAdminUserRevokingSessions(
      self.id,
      { passwordHash: hashPassword("self-new-password") },
      self.tokens[1]!
    );
    assert.equal(revoked, 2);
    const remaining = await prisma.adminSession.findMany({ where: { userId: self.id }, select: { tokenHash: true } });
    assert.deepEqual(remaining.map((r) => r.tokenHash), [sha256Hex(self.tokens[1]!)]);
  });

  test("atomic: if the update fails, no session is revoked and nothing reports success", async () => {
    const target = await seedUserWithSessions(2);
    const other = await seedUserWithSessions(0);
    const taken = await prisma.adminUser.findUniqueOrThrow({ where: { id: other.id }, select: { email: true } });
    // Unique-email violation makes the update fail inside the transaction.
    await assert.rejects(
      updateAdminUserRevokingSessions(target.id, { email: taken.email, passwordHash: hashPassword("x-123456") }, null)
    );
    assert.equal(await prisma.adminSession.count({ where: { userId: target.id } }), 2, "rolled back");
    const row = await prisma.adminUser.findUniqueOrThrow({ where: { id: target.id }, select: { passwordHash: true } });
    assert.equal(verifyPassword("old-password-123", row.passwordHash), true, "password unchanged");
  });
});
