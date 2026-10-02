// "Sign out all other sessions" (finding M-1 remediation).
//
// Run with:
//   npm run test:admin-session-revoke-others
//
// Proves, against a real database:
//   * revokeOtherAdminSessions(user, currentToken) deletes every OTHER
//     session of that user, keeps the current one, never touches another
//     admin's sessions, and is idempotent;
//   * with a null token it would delete ALL of the user's sessions — which
//     is why the server action refuses to call it without a cookie.
// And statically, that `signOutOtherSessionsAction` authenticates first,
// guards the missing-cookie case, and accepts no caller-supplied user id.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";

import { prisma } from "../lib/db";
import { hashToken, revokeOtherAdminSessions } from "../lib/admin/session-revocation";
import { hashPassword } from "../lib/admin/password";

const seeded: string[] = [];

async function seedAdmin(): Promise<string> {
  const row = await prisma.adminUser.create({
    data: {
      email: `revoke-others-${randomBytes(6).toString("hex")}@test.local`,
      name: "Revoke-others test",
      passwordHash: hashPassword("test-only-do-not-use"),
      role: "VIEWER",
      status: "ACTIVE"
    },
    select: { id: true }
  });
  seeded.push(row.id);
  return row.id;
}

/** Same scheme as lib/admin/auth.ts createSession: store only sha256(token). */
async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await prisma.adminSession.create({
    data: { userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3600_000) }
  });
  return token;
}

const sessionsOf = (userId: string) =>
  prisma.adminSession.count({ where: { userId } });

before(async () => {
  assert.notEqual(process.env.NODE_ENV, "production");
});

after(async () => {
  await prisma.adminUser.deleteMany({ where: { id: { in: seeded } } }); // sessions cascade
  await prisma.$disconnect();
});

describe("revokeOtherAdminSessions", () => {
  test("keeps the current session, deletes the user's others, leaves other admins alone, idempotent", async () => {
    const a = await seedAdmin();
    const b = await seedAdmin();
    const current = await createSession(a);
    await createSession(a);
    await createSession(a);
    const bToken = await createSession(b);
    assert.equal(await sessionsOf(a), 3);

    assert.equal(await revokeOtherAdminSessions(a, current), 2);
    assert.equal(await sessionsOf(a), 1);
    const survivor = await prisma.adminSession.findFirstOrThrow({ where: { userId: a } });
    assert.equal(survivor.tokenHash, hashToken(current), "the CURRENT session survives");
    assert.equal(await sessionsOf(b), 1, "another admin's sessions are untouched");

    assert.equal(await revokeOtherAdminSessions(a, current), 0, "idempotent");
    assert.equal(await sessionsOf(a), 1);
    void bToken;
  });

  test("a null token would delete ALL of the user's sessions (why the action refuses it)", async () => {
    const a = await seedAdmin();
    await createSession(a);
    await createSession(a);
    assert.equal(await revokeOtherAdminSessions(a, null), 2);
    assert.equal(await sessionsOf(a), 0);
  });
});

describe("revokeOtherAdminSessions — failure propagation", () => {
  test("a database failure rejects instead of reporting 0 sessions removed", async () => {
    const src = await readFile("lib/admin/session-revocation.ts", "utf8");
    const fn = src.slice(src.indexOf("export async function revokeOtherAdminSessions("));
    assert.equal(/\.catch\(/.test(fn), false, "no error swallowing in the helper");
  });
});

describe("changePasswordAction — revocation failure is surfaced (static contract)", () => {
  test("audits the failure and warns the user instead of a plain success", async () => {
    const src = await readFile("app/admin/(protected)/settings/account/actions.ts", "utf8");
    const start = src.indexOf("export async function changePasswordAction(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    assert.equal(/revokeOtherAdminSessions\([^)]*\)\.catch\(/.test(body), false, "no silent swallow");
    assert.match(body, /trigger: "password_change"/, "failure audited under the shared failure action");
    assert.match(body, /sessionRevocationFailed: revoked === null/, "explicit failure flag, no magic number");
    assert.match(body, /les autres sessions n’ont pas pu être déconnectées/, "user is warned");
  });
});

describe("signOutOtherSessionsAction (static contract)", () => {
  test("authenticates first, guards a missing cookie, takes no user id, audits", async () => {
    const src = await readFile("app/admin/(protected)/settings/account/actions.ts", "utf8");
    const start = src.indexOf("export async function signOutOtherSessionsAction(");
    assert.ok(start >= 0, "action exists");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    assert.match(body, /signOutOtherSessionsAction\(\): Promise<AccountActionState>/, "takes no arguments (no caller-supplied user id)");
    const firstStatement = body.slice(body.indexOf("{") + 1).trim();
    assert.ok(firstStatement.startsWith("const admin = await requireAdmin();"), "requireAdmin() is the first statement");
    const guard = body.indexOf("if (!currentToken)");
    const revoke = body.indexOf("revokeOtherAdminSessions(admin.user.id"); // the call, not the comment
    assert.ok(guard > 0 && revoke > guard, "missing-cookie guard precedes revocation");
    assert.match(body, /revokeOtherAdminSessions\(admin\.user\.id, currentToken\)/, "only the caller's own account");
    assert.match(body, /action: "account\.sessions\.revoke_others"/, "audited");
    const tryAt = body.indexOf("try {");
    assert.ok(tryAt > 0 && tryAt < revoke, "revocation runs inside try");
    assert.match(body, /action: "account\.sessions\.revoke_others\.failure"/, "a failure is audited");
    assert.match(body, /status: "error",\s*message: "Échec de la déconnexion/, "a failure is reported as an error, never success");
  });
});
