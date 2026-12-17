// Admin CRM data rules: registrant update / delete and application review.
//   npm run test:crm            (needs a THROWAWAY database)

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ApplicationStatus, ApplicationType, PrismaClient, RegistrationStatus } from "@prisma/client";
import {
  APPLICATION_TRANSITIONS,
  deleteRegistrantRecord,
  isAllowedTransition,
  reviewApplicationRecord,
  updateRegistrantRecord,
  type RegistrantPatch
} from "../lib/admin/crm/service";
import { issueBadgeCredential } from "../lib/badge";
import { hashPassword } from "../lib/admin/password";

process.env.EMAIL_MODE = "off";
process.env.BADGE_QR_TOKEN_SECRET ??= "test-only-badge-qr-secret-0123456789abcdef0123456789abcdef";

const prisma = new PrismaClient();
const dbName = (() => {
  try { return new URL(process.env.DATABASE_URL ?? "").pathname.replace("/", ""); } catch { return ""; }
})();
const tag = `crm${Date.now()}`;
let eventId: string;
let adminId: string;

before(async () => {
  assert.ok(dbName.includes("test"), `refusing to run on "${dbName}" (needs a throwaway *test* database)`);
  const ev = await prisma.event.findFirst({ orderBy: { startsAt: "asc" } });
  assert.ok(ev, "run the seed or create an event first");
  eventId = ev.id;
  const admin = await prisma.adminUser.create({
    data: { email: `${tag}-admin@example.test`, name: "CRM Tester", passwordHash: hashPassword("x-test-only"), role: "SUPER_ADMIN" }
  });
  adminId = admin.id;
});

after(async () => {
  await prisma.application.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.participant.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.accountUser.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.auditLog.deleteMany({ where: { userId: adminId } });
  await prisma.adminUser.delete({ where: { id: adminId } }).catch(() => undefined);
  await prisma.$disconnect();
});

const patchOf = (email: string, over: Partial<RegistrantPatch> = {}): RegistrantPatch => ({
  firstName: "Cri", lastName: "Em", email, phone: null, organization: null, jobTitle: null,
  country: "Algérie", tier: null, gate: null, status: RegistrationStatus.CONFIRMED,
  ticketCode: null, registrationType: "ATTENDEE", ...over
});

async function registrant(name: string, opts: { account?: boolean } = {}) {
  const email = `${tag}-${name}@example.test`;
  let accountUserId: string | null = null;
  if (opts.account) {
    const a = await prisma.accountUser.create({
      data: { email, firstName: "Cri", lastName: "Em", passwordHash: hashPassword("x-test-only"), emailVerifiedAt: new Date() }
    });
    accountUserId = a.id;
  }
  return prisma.participant.create({
    data: { eventId, accountUserId, firstName: "Cri", lastName: "Em", email, phone: null, status: RegistrationStatus.REGISTERED }
  });
}

describe("registrant update", () => {
  test("a registrant WITHOUT a phone can be edited (phone stays optional) and the audit row is written", async () => {
    const p = await registrant("upd1");
    const r = await updateRegistrantRecord({ id: p.id, adminId, patch: patchOf(p.email, { status: RegistrationStatus.CONFIRMED }) });
    assert.deepEqual(r, { ok: true });
    const row = await prisma.participant.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(row.status, "CONFIRMED");
    assert.equal(row.phone, null);
    const log = await prisma.auditLog.findFirst({ where: { entityId: p.id, action: "registrant.update" } });
    assert.ok(log, "audit row committed with the change");
    assert.ok((log.meta as { changes: Record<string, unknown> }).changes.status);
  });

  test("an account-linked registrant keeps the account's email; other fields still editable", async () => {
    const p = await registrant("upd2", { account: true });
    const bad = await updateRegistrantRecord({ id: p.id, adminId, patch: patchOf(`${tag}-other@example.test`) });
    assert.deepEqual(bad, { ok: false, code: "EMAIL_LINKED" });
    assert.equal((await prisma.participant.findUniqueOrThrow({ where: { id: p.id } })).email, p.email);
    const ok = await updateRegistrantRecord({ id: p.id, adminId, patch: patchOf(p.email, { organization: "Axis" }) });
    assert.deepEqual(ok, { ok: true });
  });

  test("duplicate email / ticket code / unknown id map to clean codes and change nothing", async () => {
    const a = await registrant("upd3a");
    const b = await registrant("upd3b");
    assert.deepEqual(await updateRegistrantRecord({ id: b.id, adminId, patch: patchOf(a.email) }), { ok: false, code: "EMAIL_TAKEN" });
    await updateRegistrantRecord({ id: a.id, adminId, patch: patchOf(a.email, { ticketCode: `${tag}-T1` }) });
    assert.deepEqual(
      await updateRegistrantRecord({ id: b.id, adminId, patch: patchOf(b.email, { ticketCode: `${tag}-T1` }) }),
      { ok: false, code: "TICKET_TAKEN" }
    );
    assert.deepEqual(await updateRegistrantRecord({ id: "nope", adminId, patch: patchOf("x@example.test") }), { ok: false, code: "NOT_FOUND" });
  });
});

describe("registrant delete", () => {
  test("needs a written reason", async () => {
    const p = await registrant("del1");
    for (const reason of ["", "    ", "abc", "x".repeat(501)]) {
      assert.deepEqual(await deleteRegistrantRecord({ id: p.id, adminId, reason }), { ok: false, code: "BAD_REASON" });
    }
    assert.ok(await prisma.participant.findUnique({ where: { id: p.id } }));
  });

  test("refused once the person has a check-in (history stays attributable)", async () => {
    const p = await registrant("del2");
    await prisma.checkIn.create({ data: { participantId: p.id, ticketCode: "", gate: "main", result: "VALID" } });
    assert.deepEqual(await deleteRegistrantRecord({ id: p.id, adminId, reason: "demande du participant" }), { ok: false, code: "HAS_CHECKINS" });
    assert.ok(await prisma.participant.findUnique({ where: { id: p.id } }));
    await prisma.checkIn.deleteMany({ where: { participantId: p.id } });
  });

  test("deletes, and the audit row (same transaction) records reason, snapshot and the removed credential ids", async () => {
    const p = await registrant("del3", { account: true });
    const cred = await issueBadgeCredential(p.id);
    const r = await deleteRegistrantRecord({ id: p.id, adminId, reason: "doublon confirmé par email" });
    assert.deepEqual(r, { ok: true });
    assert.equal(await prisma.participant.findUnique({ where: { id: p.id } }), null);
    const log = await prisma.auditLog.findFirst({ where: { entityId: p.id, action: "registrant.delete" } });
    assert.ok(log);
    const meta = log.meta as { reason: string; accountLinked: boolean; credentials: Array<{ id: string }>; snapshot: { email: string } };
    assert.equal(meta.reason, "doublon confirmé par email");
    assert.equal(meta.accountLinked, true);
    assert.equal(meta.credentials[0]?.id, cred.credentialId);
    assert.equal(meta.snapshot.email, p.email);
    // the public account itself is not touched by an admin deletion
    assert.ok(await prisma.accountUser.findUnique({ where: { email: p.email } }));
    assert.deepEqual(await deleteRegistrantRecord({ id: p.id, adminId, reason: "deuxième tentative" }), { ok: false, code: "NOT_FOUND" });
  });
});

describe("application review", () => {
  async function application(name: string, status: ApplicationStatus = "RECEIVED") {
    const email = `${tag}-${name}@example.test`;
    return prisma.application.create({
      data: {
        eventId, type: ApplicationType.SPONSOR, status, firstName: "Ap", lastName: "Pli",
        email, phone: "0555000111", details: {}
      }
    });
  }

  test("transition table: a decision can only be re-opened", () => {
    assert.equal(isAllowedTransition("RECEIVED", "APPROVED"), true);
    assert.equal(isAllowedTransition("APPROVED", "REJECTED"), false);
    assert.equal(isAllowedTransition("REJECTED", "RECEIVED"), false);
    assert.equal(isAllowedTransition("APPROVED", "UNDER_REVIEW"), true);
    assert.equal(isAllowedTransition("CONTACTED", "CONTACTED"), true);
    for (const from of Object.keys(APPLICATION_TRANSITIONS) as ApplicationStatus[]) {
      assert.equal(APPLICATION_TRANSITIONS[from].includes(from), false, "no self entry needed");
    }
  });

  test("a valid review moves the status, stores notes and audits before/after notes atomically", async () => {
    const a = await application("rev1");
    const first = await reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "RECEIVED", nextStatus: "UNDER_REVIEW", notes: "premier contact" });
    assert.deepEqual(first, { ok: true, type: "SPONSOR" });
    const second = await reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "UNDER_REVIEW", nextStatus: "APPROVED", notes: "dossier validé" });
    assert.equal(second.ok, true);
    const row = await prisma.application.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(row.status, "APPROVED");
    assert.equal(row.reviewNotes, "dossier validé");
    assert.equal(row.reviewedById, adminId);
    const logs = await prisma.auditLog.findMany({ where: { entityId: a.id, action: "application.update" }, orderBy: { createdAt: "asc" } });
    assert.equal(logs.length, 2);
    assert.equal((logs[1].meta as { notesBefore: string }).notesBefore, "premier contact");
  });

  test("illegal moves are refused and change nothing", async () => {
    const a = await application("rev2", "APPROVED");
    const r = await reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "APPROVED", nextStatus: "REJECTED", notes: null });
    assert.deepEqual(r, { ok: false, code: "BAD_TRANSITION" });
    assert.equal((await prisma.application.findUniqueOrThrow({ where: { id: a.id } })).status, "APPROVED");
    assert.deepEqual(
      await reviewApplicationRecord({ applicationId: "nope", adminId, expectedStatus: "RECEIVED", nextStatus: "CONTACTED", notes: null }),
      { ok: false, code: "NOT_FOUND" }
    );
  });

  test("a stale form (someone decided meanwhile) is a CONFLICT, nothing overwritten, no audit row", async () => {
    const a = await application("rev3");
    await reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "RECEIVED", nextStatus: "REJECTED", notes: "refusé par A" });
    const stale = await reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "RECEIVED", nextStatus: "APPROVED", notes: "approuvé par B" });
    assert.deepEqual(stale, { ok: false, code: "CONFLICT" });
    const row = await prisma.application.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(row.status, "REJECTED");
    assert.equal(row.reviewNotes, "refusé par A");
    assert.equal(await prisma.auditLog.count({ where: { entityId: a.id, action: "application.update" } }), 1);
  });

  test("two reviewers at the same time: exactly one wins", async () => {
    const a = await application("rev4");
    const results = await Promise.all([
      reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "RECEIVED", nextStatus: "APPROVED", notes: "A" }),
      reviewApplicationRecord({ applicationId: a.id, adminId, expectedStatus: "RECEIVED", nextStatus: "REJECTED", notes: "B" })
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok && r.code === "CONFLICT").length, 1);
    assert.equal(await prisma.auditLog.count({ where: { entityId: a.id, action: "application.update" } }), 1);
  });
});
