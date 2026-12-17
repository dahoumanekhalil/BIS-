// Local restore with Google Drive replication rows present (blocker B-1).
//
// Run with:
//   npm run test:backup-restore-replication-rows
//
// BackupReplication is excluded from backup content and references Backup
// with ON DELETE RESTRICT; the destructive apply used to fail (APPLY_FAILED)
// as soon as any replication row existed. This suite runs the REAL
// runBackupDump / verifyBackup / runRestore against a THROWAWAY database
// (created and dropped on the server DATABASE_URL points at — never a DR
// database, never production) and proves:
//   A  restore with no replication rows still succeeds
//   B  restore WITH replication rows succeeds
//   C  a failed restore with replication rows rolls back completely
//   D  no orphaned replication rows; FK still RESTRICT
//   E  restored data equals the snapshot exactly
//   F  local Backup status / verification semantics unchanged
//   G  audit rows (restore success meta + RestoreOperation) correct
//   H  RBAC denial unchanged, nothing touched
//   K  Google Drive is never contacted (no OAuth, no googleapis request)
// plus: a stale SHA-256 attestation is cleared, never carried forward.

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Prisma, PrismaClient } from "@prisma/client";

import type { BaselineDataset } from "./dr-dataset-validation";

const DB = "bis2027_r1_local_restore";
const OPERATOR_ID = "c" + randomBytes(12).toString("hex");
const OPERATOR_EMAIL = "dr-operator@dr-nonprod.local";
const PASSWORD = "r1-" + randomBytes(12).toString("hex");
const serverUrl = process.env.DATABASE_URL ?? "";

let admin: PrismaClient;
let tmp = "";
let db: PrismaClient;
let restoreMod: typeof import("../lib/backup/restore");
let dataset: BaselineDataset;
let b1 = "";
let b1Content = "";
const drive = { fetches: 0, oauth: 0 };

const actor = { id: OPERATOR_ID, role: "SUPER_ADMIN" as const };
const phrase = (id: string) => `RESTORE ${id.slice(0, 8)}`;
const urlFor = (name: string) => { const u = new URL(serverUrl); u.pathname = `/${name}`; return u.toString(); };

async function dumpVerified(): Promise<{ id: string; content: string }> {
  const { runBackupDump } = await import("../lib/backup/dump");
  const { verifyBackup } = await import("../lib/backup/verify");
  const d = await runBackupDump({ kind: "MANUAL", createdById: null });
  const v = await verifyBackup({ backupId: d.backupId, persist: true });
  assert.equal(v.outcome, "VERIFIED");
  const row = await db.backup.findUniqueOrThrow({ where: { id: d.backupId }, select: { contentSha256: true } });
  return { id: d.backupId, content: row.contentSha256! };
}

async function addPostSnapshotParticipant(): Promise<void> {
  const event = await db.event.findFirstOrThrow({ select: { id: true } });
  await db.participant.create({
    data: { eventId: event.id, firstName: "POST", lastName: "SNAPSHOT", email: `post-${randomBytes(4).toString("hex")}@r1.local`, organization: "X", country: "X" }
  });
}

async function replicationRow(backupId: string, over: Partial<Prisma.BackupReplicationUncheckedCreateInput> = {}) {
  return db.backupReplication.create({
    data: {
      backupId, destination: "GOOGLE_DRIVE", status: "COMPLETED",
      remoteFolderId: "r1FakeFolder", remoteBinFileId: `bin-${backupId.slice(0, 8)}`, remoteManifestFileId: `man-${backupId.slice(0, 8)}`,
      remoteBinSize: 10n, remoteManifestSize: 10n, lastVerifyLevel: "METADATA_ONLY", attemptCount: 1, errorCode: "NONE",
      uploadCompletedAt: new Date(), ...over
    }
  });
}

const businessSnapshot = async () => JSON.stringify({
  participants: (await db.participant.findMany({ orderBy: { id: "asc" } })).map((p) => p.email),
  speakers: await db.speaker.count(), sessions: await db.session.count(), links: await db.sessionSpeaker.count()
});
const replicationSnapshot = async () =>
  JSON.stringify(await db.backupReplication.findMany({ orderBy: { id: "asc" } }), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
const orphanCount = async () =>
  Number((await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "BackupReplication" r LEFT JOIN "Backup" b ON b.id = r."backupId" WHERE b.id IS NULL`)[0]!.n);
const lastRestoreAudit = async () =>
  (await db.auditLog.findFirst({ where: { action: "backup.restore.success" }, orderBy: { createdAt: "desc" } }))?.meta as Record<string, unknown> | undefined;

before(async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "never in production");
  const server = new URL(serverUrl);
  assert.ok(["localhost", "127.0.0.1"].includes(server.hostname), "loopback server only");
  assert.ok(!/^\/getplus_summit_2026/.test(server.pathname), "never against a dev / DR database");

  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bis-r1-"));
  admin = new PrismaClient({ datasources: { db: { url: serverUrl } } });
  await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`;
  await admin.$executeRaw`CREATE DATABASE ${Prisma.raw(DB)}`;
  execFileSync(process.execPath, [require.resolve("prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: urlFor(DB) }, stdio: "pipe"
  });

  // This process now runs against the throwaway database; Drive is OFF.
  process.env.DATABASE_URL = urlFor(DB);
  process.env.BACKUP_STORAGE_DIR = tmp;
  process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.INTERNAL_BACKUP_TICK_SECRET = randomBytes(24).toString("base64url");
  for (const k of Object.keys(process.env)) if (k.startsWith("GOOGLE_DRIVE") || k === "DR_ENVIRONMENT_LABEL") delete process.env[k];

  // K: any Google request or OAuth client construction is counted.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (/googleapis\.com|accounts\.google\.com/.test(String(input instanceof Request ? input.url : input))) drive.fetches++;
    return realFetch(input, init);
  }) as typeof fetch;
  (await import("../lib/backup/replication/drive-client"))._setOAuth2ClientFactoryForTesting(() => {
    drive.oauth++;
    throw new Error("Drive must not be contacted by a local restore");
  });

  db = (await import("../lib/db")).prisma as unknown as PrismaClient;
  restoreMod = await import("../lib/backup/restore");
  const { hashPassword } = await import("../lib/admin/password");
  const { seedDrValidationDataset } = await import("./test-support/dr-dataset");
  dataset = await seedDrValidationDataset(db, { id: OPERATOR_ID, email: OPERATOR_EMAIL, passwordHash: hashPassword(PASSWORD) });
  ({ id: b1, content: b1Content } = await dumpVerified());
});

after(async () => {
  await db?.$disconnect().catch(() => undefined);
  if (admin) {
    await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`.catch(() => undefined);
    await admin.$disconnect();
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

async function expectDataset() {
  const { validateDeterministicDataset } = await import("./dr-dataset-validation");
  const v = await validateDeterministicDataset(db, dataset, { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "SUPER_ADMIN" });
  assert.ok(v.ok, JSON.stringify(v.checks));
}

describe("A — local restore without replication rows (unchanged behaviour)", () => {
  test("restores the snapshot; no replication rows appear", async () => {
    await addPostSnapshotParticipant();
    const r = await restoreMod.runRestore({ actor, backupId: b1, confirmationPhrase: phrase(b1), adminPassword: PASSWORD });
    assert.equal(r.code, "OK", JSON.stringify(r));
    await expectDataset();
    assert.equal(await db.backupReplication.count(), 0);
    const meta = await lastRestoreAudit();
    assert.equal(meta?.replicationRowsPreserved, 0);
    assert.equal(meta?.replicationRowsDropped, 0);
    assert.deepEqual(meta?.replicationDroppedBackupIds, []);
  });
});

describe("with replication rows present (production after enabling Drive)", () => {
  let b3 = "";
  let r1Id = "";
  let earlierSafetyId = "";

  test("setup: post-snapshot data, a later backup, and replication rows for B1 / B3 / an earlier safety backup", async () => {
    await addPostSnapshotParticipant();
    b3 = (await dumpVerified()).id;
    const earlierSafety = await db.backup.findFirstOrThrow({ where: { kind: "SAFETY" }, select: { id: true } });
    earlierSafetyId = earlierSafety.id;
    r1Id = (await replicationRow(b1, { lastVerifyLevel: "FULL_SHA256", attestedContentSha256: b1Content, lastVerifiedAt: new Date() })).id;
    await replicationRow(b3);
    await replicationRow(earlierSafety.id, { status: "PENDING", remoteBinFileId: null, remoteManifestFileId: null, uploadCompletedAt: null });
    assert.equal(await db.backupReplication.count(), 3);
  });

  test("H — RBAC denial: VIEWER → UNAUTHORIZED; data and replication rows untouched", async () => {
    const [data, reps] = [await businessSnapshot(), await replicationSnapshot()];
    const r = await restoreMod.runRestore({ actor: { id: OPERATOR_ID, role: "VIEWER" }, backupId: b1, confirmationPhrase: phrase(b1), adminPassword: PASSWORD });
    assert.equal(r.code, "UNAUTHORIZED");
    assert.equal(await businessSnapshot(), data);
    assert.equal(await replicationSnapshot(), reps);
  });

  test("C — a failure inside the apply rolls back EVERYTHING, replication rows included", async () => {
    const [data, reps] = [await businessSnapshot(), await replicationSnapshot()];
    // Fail mid-apply, after the replication rows and Backup rows were deleted.
    await db.$executeRaw`CREATE OR REPLACE FUNCTION r1_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'r1 injected failure'; END $$ LANGUAGE plpgsql`;
    await db.$executeRaw`CREATE TRIGGER r1_fail BEFORE INSERT ON "SessionSpeaker" FOR EACH ROW EXECUTE FUNCTION r1_fail()`;
    try {
      const r = await restoreMod.runRestore({ actor, backupId: b1, confirmationPhrase: phrase(b1), adminPassword: PASSWORD });
      assert.equal(r.code, "APPLY_FAILED");
    } finally {
      await db.$executeRaw`DROP TRIGGER IF EXISTS r1_fail ON "SessionSpeaker"`;
      await db.$executeRaw`DROP FUNCTION IF EXISTS r1_fail()`;
    }
    assert.equal(await businessSnapshot(), data, "business data unchanged");
    assert.equal(await replicationSnapshot(), reps, "replication rows unchanged (same ids, same state)");
    const op = await db.restoreOperation.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
    assert.equal(op.status, "FAILED");
    assert.equal(op.errorMessage, "APPLY_FAILED");
  });

  test("B/D/E/F/G — restore succeeds; surviving rows preserved verbatim, others dropped, no orphans, FK still RESTRICT", async () => {
    const before = await db.backupReplication.findUniqueOrThrow({ where: { id: r1Id } });
    const r = await restoreMod.runRestore({ actor, backupId: b1, confirmationPhrase: phrase(b1), adminPassword: PASSWORD });
    assert.equal(r.code, "OK", JSON.stringify(r));

    // E — data equals the snapshot exactly (post-snapshot participants gone).
    await expectDataset();
    // D — no orphans; FK unchanged.
    assert.equal(await orphanCount(), 0);
    const fk = await db.$queryRaw<Array<{ t: string }>>`SELECT confdeltype::text AS t FROM pg_constraint WHERE conname = 'BackupReplication_backupId_fkey'`;
    assert.equal(fk[0]?.t, "r", "FK stays ON DELETE RESTRICT");
    // B — B1's row preserved verbatim; B3 + earlier-safety rows dropped with their Backups.
    const after = await db.backupReplication.findMany();
    assert.equal(after.length, 1);
    assert.deepEqual(
      { ...after[0], id: null, updatedAt: null },
      { ...before, id: null, updatedAt: null },
      "B1 replication row preserved field-for-field"
    );
    // R-2: re-keyed, so any writer holding the pre-restore id is fenced off.
    assert.notEqual(after[0]!.id, before.id, "re-inserted under a new id");
    r1Id = after[0]!.id;
    assert.equal(await db.backup.findUnique({ where: { id: b3 } }), null, "B3 is not in the snapshot");
    // The worker's self-heal predicate (worker.ts) must not see B1 again → no
    // duplicate enqueue; only VERIFIED backups that genuinely lack a row.
    const selfHeal = await db.backup.findMany({
      where: { status: "VERIFIED", replications: { none: { destination: "GOOGLE_DRIVE" } } }, select: { id: true }
    });
    assert.ok(!selfHeal.some((b) => b.id === b1), "preserved row is not re-enqueued");
    // F — the restored source Backup keeps its current, verified state.
    const src = await db.backup.findUniqueOrThrow({ where: { id: b1 }, select: { status: true, verifyResult: true, contentSha256: true } });
    assert.deepEqual(src, { status: "VERIFIED", verifyResult: "OK", contentSha256: b1Content });
    const safety = await db.backup.findUniqueOrThrow({ where: { id: r.safetyBackupId! }, select: { status: true } });
    assert.equal(safety.status, "VERIFIED");
    // G — audit + restore operation.
    const meta = await lastRestoreAudit();
    assert.equal(meta?.replicationRowsPreserved, 1);
    assert.equal(meta?.replicationRowsDropped, 2);
    assert.equal(meta?.replicationAttestationsCleared, 0);
    assert.deepEqual(
      [...(meta?.replicationDroppedBackupIds as string[])].sort(),
      [b3, earlierSafetyId].sort(),
      "audit names the dropped rows' backup ids (ids only)"
    );
    const op = await db.restoreOperation.findUniqueOrThrow({ where: { id: r.restoreOperationId! } });
    assert.equal(op.status, "COMPLETED");
  });

  test("a SHA-256 attestation that no longer matches the restored Backup is cleared, never carried forward", async () => {
    await db.backupReplication.update({ where: { id: r1Id }, data: { attestedContentSha256: "f".repeat(64) } });
    const r = await restoreMod.runRestore({ actor, backupId: b1, confirmationPhrase: phrase(b1), adminPassword: PASSWORD });
    assert.equal(r.code, "OK", JSON.stringify(r));
    const row = await db.backupReplication.findUniqueOrThrow({ where: { backupId_destination: { backupId: b1, destination: "GOOGLE_DRIVE" } } });
    assert.equal(row.status, "COMPLETED", "remote copy state kept");
    assert.equal(row.attestedContentSha256, null);
    assert.equal(row.lastVerifyLevel, "NONE");
    assert.equal(row.lastVerifiedAt, null);
    assert.equal((await lastRestoreAudit())?.replicationAttestationsCleared, 1);
  });
});

describe("K — local restore never contacts Google Drive", () => {
  test("zero OAuth client constructions and zero googleapis requests across every restore above", () => {
    assert.equal(drive.oauth, 0);
    assert.equal(drive.fetches, 0);
  });
});
