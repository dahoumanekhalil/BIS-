// R-2 — restore / replication concurrency race (deterministic, real DB).
//
// Run with:
//   npm run test:backup-replication-restore-race
//
// A replication writer (worker upload, remote verify, reconcile) owns a
// BackupReplication row BY ID while it performs Drive I/O outside any
// transaction. A LOCAL restore replaces the replication rows inside its
// transaction. Without a fence, a writer that read the row before the
// restore wrote its stale result onto the re-inserted row afterwards.
//
// Everything here is REAL except Google Drive: real Postgres (a THROWAWAY
// database created and dropped on the server DATABASE_URL points at),
// real runBackupDump / verifyBackup / runRestore, the real worker tick,
// uploader, verify-remote and reconcile, and real lock waits. Drive is a
// stateful in-memory fake whose responses can be HELD at chosen points,
// so every interleaving below is forced, never timed:
//   * a "gate" holds a fake Drive response until the test releases it;
//   * a statement trigger + an advisory lock held by the test pauses the
//     restore INSIDE its destructive transaction;
//   * lock waits are observed in pg_stat_activity (condition polling, no
//     fixed sleeps).

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Prisma, PrismaClient } from "@prisma/client";

import type { HttpClient, HttpRequest, HttpResponse } from "../lib/backup/replication/http";
import type { DriveApi } from "../lib/backup/replication/uploader";
import { installTransitionMonitor, seedReplicationRow, transitionViolations } from "./test-support/replication-transition-monitor";

const DB = "bis2027_r2_race";
const PAUSE_KEY = 0x5232_5241_4345n; // "R2RACE"
const OPERATOR_ID = "c" + randomBytes(12).toString("hex");
const OPERATOR_EMAIL = "dr-operator@dr-nonprod.local";
const PASSWORD = "r2-" + randomBytes(12).toString("hex");
const FOLDER_ID = "r2FakeFolder";
const serverUrl = process.env.DATABASE_URL ?? "";
const urlFor = (name: string) => { const u = new URL(serverUrl); u.pathname = `/${name}`; return u.toString(); };

let admin: PrismaClient;   // server-level (create/drop DB)
let ctl: PrismaClient;     // test-control connections to the throwaway DB
let db: PrismaClient;      // the application's shared client (lib/db)
let tmp = "";
let restoreMod: typeof import("../lib/backup/restore");
let workerMod: typeof import("../lib/backup/replication/worker");
let verifyMod: typeof import("../lib/backup/replication/verify-remote");
let reconcileMod: typeof import("../lib/backup/replication/reconcile");
let fenceMod: typeof import("../lib/backup/replication/fence");
const actor = { id: OPERATOR_ID, role: "SUPER_ADMIN" as const };
const phrase = (id: string) => `RESTORE ${id.slice(0, 8)}`;
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

// ─── Controllable fake Google Drive ─────────────────────────────────────────

type FakeFile = { id: string; name: string; mimeType: string; parents: string[]; appProperties: Record<string, string>; size: string; md5Checksum: string; bytes: Buffer };
const drive = { files: [] as FakeFile[], sessions: new Map<string, { meta: Omit<FakeFile, "id" | "size" | "md5Checksum" | "bytes">; total: number }>(), seq: 0 };

type Gate = { match: (kind: string, backupId: string | null) => boolean; reached: Promise<void>; release: (respond?: () => HttpResponse) => void; _reached: () => void; _wait: Promise<(() => HttpResponse) | undefined> };
let gate: Gate | null = null;
function armGate(match: Gate["match"]): Gate {
  let reachedResolve!: () => void;
  let releaseResolve!: (r?: () => HttpResponse) => void;
  const g: Gate = {
    match,
    reached: new Promise<void>((r) => (reachedResolve = r)),
    _reached: () => reachedResolve(),
    _wait: new Promise((r) => (releaseResolve = r)),
    release: (respond) => releaseResolve(respond)
  };
  gate = g;
  return g;
}

const res = (status: number, headers: Record<string, string> = {}, body: Buffer | string = ""): HttpResponse => ({
  status, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), body: typeof body === "string" ? Buffer.from(body) : body
});

const fakeHttp: HttpClient = async (req: HttpRequest) => {
  let kind = "other";
  let backupId: string | null = null;
  if (req.method === "POST") {
    kind = "init";
    backupId = JSON.parse(String(req.body)).appProperties?.backupId ?? null;
  } else if (req.method === "PUT") {
    kind = "put";
    backupId = drive.sessions.get(req.url)?.meta.appProperties.backupId ?? null;
  } else if (req.method === "GET") {
    kind = "media";
    const id = /files\/([^?]+)/.exec(req.url)?.[1];
    backupId = drive.files.find((f) => f.id === id)?.appProperties.backupId ?? null;
  }
  if (gate && gate.match(kind, backupId)) {
    const g = gate;
    gate = null;
    g._reached();
    const override = await g._wait;
    if (override) return override();
  }
  if (kind === "init") {
    const meta = JSON.parse(String(req.body));
    const uri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=r2-${++drive.seq}`;
    drive.sessions.set(uri, { meta: { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, appProperties: meta.appProperties }, total: Number(req.headers["X-Upload-Content-Length"]) });
    return res(200, { Location: uri });
  }
  if (kind === "put") {
    const s = drive.sessions.get(req.url)!;
    const range = req.headers["Content-Range"] ?? "";
    if (range.startsWith("bytes */")) return res(308);
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""));
    const f: FakeFile = { ...s.meta, id: `r2file${++drive.seq}`, size: String(bytes.length), md5Checksum: md5(bytes), bytes };
    drive.files.push(f);
    drive.sessions.delete(req.url);
    return res(200, {}, JSON.stringify({ id: f.id, size: f.size, md5Checksum: f.md5Checksum }));
  }
  if (kind === "media") {
    const id = /files\/([^?]+)/.exec(req.url)?.[1];
    const f = drive.files.find((x) => x.id === id);
    return f ? res(200, { "Content-Length": String(f.bytes.length) }, f.bytes) : res(404);
  }
  throw new Error("unexpected fake http call");
};

let gateGet: { reached: Promise<void>; release: () => void; armed: boolean; _r?: () => void; _w?: Promise<void> } | null = null;
function armGetGate() {
  let r!: () => void; let w!: () => void;
  gateGet = { armed: true, reached: new Promise<void>((x) => (r = x)), release: () => w(), _r: undefined, _w: new Promise<void>((x) => (w = x)) };
  gateGet._r = r;
  return gateGet;
}
const fakeDrive: DriveApi = {
  files: {
    async get(params: { fileId: string }) {
      if (gateGet?.armed) { const g = gateGet; g.armed = false; g._r!(); await g._w; }
      const f = drive.files.find((x) => x.id === params.fileId);
      if (!f) throw Object.assign(new Error("Not Found"), { status: 404, response: { status: 404, data: {} } });
      const { bytes: _b, ...meta } = f;
      return { data: { ...meta, trashed: false } };
    },
    async list(params: { q: string }) {
      const bid = /key='backupId' and value='([^']+)'/.exec(params.q)?.[1];
      const art = /key='artifact' and value='([^']+)'/.exec(params.q)?.[1];
      const hits = drive.files.filter((f) => (!bid || f.appProperties.backupId === bid) && (!art || f.appProperties.artifact === art));
      return { data: { files: hits.map(({ bytes: _b, ...m }) => ({ ...m, trashed: false })) } };
    }
  }
} as unknown as DriveApi;

const tickOpts = (extra: Record<string, unknown> = {}) => ({
  client: db, actorId: OPERATOR_ID, driveFactory: () => fakeDrive, folderResolver: async () => FOLDER_ID,
  accessTokenFactory: async () => "r2-fake-access-token", httpFactory: () => fakeHttp, httpTimeoutMsOverride: 30_000, ...extra
});
const verifyDeps = () => ({ prisma: db, drive: fakeDrive, http: fakeHttp, accessToken: "r2-fake-access-token", folderId: FOLDER_ID, stagingRoot: path.join(tmp, "staging"), now: () => new Date(), httpTimeoutMs: 30_000 });

// ─── Helpers ───────────────────────────────────────────────────────────────

async function dumpVerified(): Promise<string> {
  const { runBackupDump } = await import("../lib/backup/dump");
  const { verifyBackup } = await import("../lib/backup/verify");
  const d = await runBackupDump({ kind: "MANUAL", createdById: null });
  assert.equal((await verifyBackup({ backupId: d.backupId, persist: true })).outcome, "VERIFIED");
  return d.backupId;
}
const restore = (backupId: string) => restoreMod.runRestore({ actor, backupId, confirmationPhrase: phrase(backupId), adminPassword: PASSWORD });
const repOf = (backupId: string) => db.backupReplication.findUniqueOrThrow({ where: { backupId_destination: { backupId, destination: "GOOGLE_DRIVE" } } });
const filesOf = (backupId: string) => drive.files.filter((f) => f.appProperties.backupId === backupId).map((f) => f.appProperties.artifact).sort();

/** Tick until no work, never pausing (gate must be disarmed). */
async function drain(extra: Record<string, unknown> = {}) {
  for (let i = 0; i < 30; i++) {
    const t = await workerMod.runReplicationWorkerTick(tickOpts(extra));
    if (t.outcome === "SKIPPED_NO_WORK") return;
    assert.notEqual(t.outcome, "INTERNAL");
  }
  throw new Error("drain did not converge");
}

/**
 * Tick until the tick that processes the gated backup is parked at the
 * gate. Returns the pending tick WRAPPED (returning the bare promise from
 * an async function would make the caller await the parked tick).
 */
async function tickUntilPaused(g: Gate): Promise<{ done: ReturnType<typeof workerMod.runReplicationWorkerTick> }> {
  for (let i = 0; i < 30; i++) {
    const p = workerMod.runReplicationWorkerTick(tickOpts());
    const first = await Promise.race([p.then(() => "done" as const), g.reached.then(() => "paused" as const)]);
    if (first === "paused") return { done: p };
  }
  throw new Error("worker never reached the gate");
}

/** Wait (condition polling) until a session in the throwaway DB waits on a lock of `kind`. */
async function waitForLockWait(kind: "advisory" | "relation", queryLike: string) {
  for (let i = 0; i < 400; i++) {
    const r = await ctl.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${DB} AND wait_event_type = 'Lock' AND wait_event = ${kind} AND query ILIKE ${"%" + queryLike + "%"}`;
    if (r[0]!.n > 0) return;
    await new Promise((x) => setTimeout(x, 25));
  }
  throw new Error(`no session waiting on ${kind} lock (${queryLike})`);
}

/** Pause the NEXT restore inside its destructive tx (after the replication + Backup wipe). */
async function holdRestoreMidApply() {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held!: () => void;
  const isHeld = new Promise<void>((r) => (held = r));
  const holder = ctl.$transaction(async (t) => {
    await t.$executeRaw`SELECT pg_advisory_xact_lock(${PAUSE_KEY}::bigint)`;
    held();
    await released;
  }, { timeout: 120_000, maxWait: 10_000 });
  await isHeld;
  await ctl.$executeRaw`CREATE TRIGGER r2_pause BEFORE INSERT ON "SessionSpeaker" FOR EACH STATEMENT EXECUTE FUNCTION r2_pause()`;
  return {
    release: async () => { release(); await holder; await ctl.$executeRaw`DROP TRIGGER IF EXISTS r2_pause ON "SessionSpeaker"`; }
  };
}

/** Global post-condition: no orphan, ≤1 row per backup, no false success / attestation. */
async function assertReplicationInvariants() {
  const orph = await ctl.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM "BackupReplication" r LEFT JOIN "Backup" b ON b.id = r."backupId" WHERE b.id IS NULL`;
  assert.equal(orph[0]!.n, 0, "no orphaned replication rows");
  const rows = await db.backupReplication.findMany({ include: { backup: { select: { contentSha256: true } } } });
  assert.equal(new Set(rows.map((r) => r.backupId)).size, rows.length, "at most one row per backup");
  for (const r of rows) {
    if (r.lastVerifyLevel === "FULL_SHA256" || r.attestedContentSha256 !== null) {
      assert.equal(r.attestedContentSha256, r.backup.contentSha256, "no false FULL_SHA256 attestation");
      const f = drive.files.find((x) => x.id === r.remoteBinFileId);
      assert.ok(f && sha256(f.bytes) === r.attestedContentSha256, "attestation matches the remote bytes");
    }
    if (r.status === "COMPLETED") {
      assert.ok(drive.files.some((f) => f.id === r.remoteBinFileId) && drive.files.some((f) => f.id === r.remoteManifestFileId), "COMPLETED points at existing remote files");
    }
  }
  const fk = await ctl.$queryRaw<Array<{ t: string }>>`SELECT confdeltype::text AS t FROM pg_constraint WHERE conname = 'BackupReplication_backupId_fkey'`;
  assert.equal(fk[0]?.t, "r", "FK stays RESTRICT");
  assert.deepEqual(await transitionViolations(ctl), [], "every BackupReplication UPDATE followed the ownership state machine");
}

// ─── Setup / teardown ──────────────────────────────────────────────────────

before(async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "never in production");
  const server = new URL(serverUrl);
  assert.ok(["localhost", "127.0.0.1"].includes(server.hostname), "loopback server only");
  assert.ok(!/^\/getplus_summit_2026/.test(server.pathname), "never against a dev / DR database");

  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bis-r2-"));
  admin = new PrismaClient({ datasources: { db: { url: serverUrl } } });
  await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`;
  await admin.$executeRaw`CREATE DATABASE ${Prisma.raw(DB)}`;
  execFileSync(process.execPath, [require.resolve("prisma/build/index.js"), "db", "push", "--skip-generate"], { env: { ...process.env, DATABASE_URL: urlFor(DB) }, stdio: "pipe" });
  ctl = new PrismaClient({ datasources: { db: { url: urlFor(DB) } } });
  await ctl.$executeRaw`CREATE FUNCTION r2_pause() RETURNS trigger AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${Prisma.raw(String(PAUSE_KEY))}::bigint); RETURN NULL; END $$ LANGUAGE plpgsql`;
  await installTransitionMonitor(ctl);

  process.env.DATABASE_URL = urlFor(DB);
  process.env.BACKUP_STORAGE_DIR = tmp;
  process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.INTERNAL_BACKUP_TICK_SECRET = randomBytes(24).toString("base64url");
  for (const k of Object.keys(process.env)) if (k.startsWith("GOOGLE_DRIVE") || k === "DR_ENVIRONMENT_LABEL") delete process.env[k];
  // Fake, non-secret Drive configuration so the worker's fail-closed gates pass.
  process.env.GOOGLE_DRIVE_BACKUP_ENABLED = "true";
  process.env.GOOGLE_DRIVE_CLIENT_ID = "r2-race-test-client-id.apps.googleusercontent.com";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "r2-race-test-client-secret";
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "r2-race-test-refresh-token-value";

  db = (await import("../lib/db")).prisma as unknown as PrismaClient;
  (await import("../lib/backup/replication/config"))._resetGoogleDriveConfigCache();
  restoreMod = await import("../lib/backup/restore");
  workerMod = await import("../lib/backup/replication/worker");
  verifyMod = await import("../lib/backup/replication/verify-remote");
  reconcileMod = await import("../lib/backup/replication/reconcile");
  fenceMod = await import("../lib/backup/replication/fence");
  await db.backupReplicationConfig.create({ data: { id: "google_drive", folderId: FOLDER_ID } });
  const { hashPassword } = await import("../lib/admin/password");
  const { seedDrValidationDataset } = await import("./test-support/dr-dataset");
  await seedDrValidationDataset(db, { id: OPERATOR_ID, email: OPERATOR_EMAIL, passwordHash: hashPassword(PASSWORD) });
});

after(async () => {
  gate?.release();
  await db?.$disconnect().catch(() => undefined);
  await ctl?.$disconnect().catch(() => undefined);
  if (admin) {
    await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`.catch(() => undefined);
    await admin.$disconnect();
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

// ─── Scenarios (sequential; one throwaway DB) ──────────────────────────────

describe("R-2 restore / replication race", () => {
  test("A — replication that finishes BEFORE the restore is carried over intact (new id, same remote state)", async () => {
    const x = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    const before = await repOf(x);
    assert.equal(before.status, "COMPLETED");
    const r = await restore(snap);
    assert.equal(r.code, "OK", JSON.stringify(r));
    const after = await repOf(x);
    assert.notEqual(after.id, before.id, "re-keyed: pre-restore identity revoked");
    assert.deepEqual(
      { ...after, id: null, updatedAt: null },
      { ...before, id: null, updatedAt: null },
      "remote state carried field-for-field"
    );
    assert.deepEqual(filesOf(x), ["bin", "manifest"]);
    await assertReplicationInvariants();
  });

  test("B — worker writes DURING the restore transaction: it waits on the lock, then its stale write is rejected", async () => {
    const y = await dumpVerified();
    const snap = await dumpVerified();
    const g = armGate((k, b) => k === "put" && b === y);
    const { done: tick } = await tickUntilPaused(g);                      // 1. worker holds its pre-restore identity, mid-upload
    const claimed = await repOf(y);
    assert.equal(claimed.status, "UPLOADING");
    const pause = await holdRestoreMidApply();
    const restoring = restore(snap);                            // 2. restore runs …
    await waitForLockWait("advisory", "SessionSpeaker");        //    … and is parked INSIDE its tx (rows already replaced)
    g.release();                                                // 3. worker resumes: Drive upload completes
    await waitForLockWait("relation", "BackupReplication");     //    its DB write blocks on the restore's table lock
    await pause.release();                                      //    restore commits
    const [rr, t] = await Promise.all([restoring, tick]);
    assert.equal(rr.code, "OK", JSON.stringify(rr));
    assert.equal(t.outcome, "SKIPPED_STALE");                   // 4. stale write rejected
    const after = await repOf(y);                               // 5. post-restore state = what the restore saw
    assert.notEqual(after.id, claimed.id);
    assert.equal(after.status, "UPLOADING");
    assert.equal(after.remoteBinFileId, null);
    assert.equal(after.lastVerifyLevel, "NONE");
    assert.equal(after.attestedContentSha256, null);
    await assertReplicationInvariants();                        // 6/7. no orphan, no false success / attestation
    const meta = (await db.auditLog.findFirst({ where: { action: "backup.restore.success" }, orderBy: { createdAt: "desc" } }))!.meta as Record<string, unknown>;
    assert.equal(meta.replicationInFlightClaimsRevoked, 1);
    const stale = await db.auditLog.findFirst({ where: { action: "backup.replication.worker.stale", entityId: claimed.id } });
    assert.ok(stale, "N — the rejected stale write is audited against the OLD row id");
  });

  test("C/G — Drive upload completes AFTER the restore committed; worker's update is rejected; the watchdog then completes it with no duplicate", async () => {
    const z = await dumpVerified();
    const snap = await dumpVerified();
    const g = armGate((k, b) => k === "put" && b === z);
    const { done: tick } = await tickUntilPaused(g);
    const claimed = await repOf(z);
    const r = await restore(snap);                              // restore fully commits first
    assert.equal(r.code, "OK", JSON.stringify(r));
    g.release();                                                // Drive accepts the .bin bytes; the stale worker
    const t = await tick;                                       // stops at its next (heartbeat) write, before the manifest
    assert.equal(t.outcome, "SKIPPED_STALE");
    assert.deepEqual(filesOf(z), ["bin"], "the remote .bin exists but the DB never claimed success for it");
    const after = await repOf(z);
    assert.notEqual(after.id, claimed.id);
    assert.equal(after.status, "UPLOADING");
    assert.equal(after.remoteBinFileId, null);
    await assertReplicationInvariants();

    // G — crash/watchdog path after the restore: reclaim (heartbeat stale),
    // reuse the orphaned remote .bin (idempotency by appProperties), upload
    // the manifest.
    await drain({ now: new Date(Date.now() + workerMod.STUCK_UPLOAD_TIMEOUT_MS + 60_000) });
    const healed = await repOf(z);
    assert.equal(healed.status, "COMPLETED");
    assert.equal(healed.lastVerifyLevel, "METADATA_ONLY", "never claims more than it verified");
    assert.equal(healed.attestedContentSha256, null);
    assert.deepEqual(filesOf(z), ["bin", "manifest"], "exactly one .bin + one manifest — reused, no duplicate");
    assert.equal(healed.remoteBinFileId, drive.files.find((f) => f.appProperties.backupId === z && f.appProperties.artifact === "bin")!.id);
    await assertReplicationInvariants();
  });

  test("F — a stale worker whose Drive call FAILS after the restore cannot write RETRYABLE/FAILED onto the new row", async () => {
    const w = await dumpVerified();
    const snap = await dumpVerified();
    const g = armGate((k, b) => k === "put" && b === w);
    const { done: tick } = await tickUntilPaused(g);
    const r = await restore(snap);
    assert.equal(r.code, "OK");
    const carried = await repOf(w);
    g.release(() => res(503));                                  // Drive error → retry bookkeeping path
    assert.equal((await tick).outcome, "SKIPPED_STALE");
    const after = await repOf(w);
    assert.deepEqual(after, carried, "row untouched: no RETRYABLE_FAILURE, attemptCount unchanged");
    await drain({ now: new Date(Date.now() + workerMod.STUCK_UPLOAD_TIMEOUT_MS + 60_000) });
    assert.equal((await repOf(w)).status, "COMPLETED");
    await assertReplicationInvariants();
  });

  test("D/L — a stale FULL_SHA256 verify finishing after a restore cannot attest the re-inserted row", async () => {
    const v = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    const before = await repOf(v);
    assert.equal(before.lastVerifyLevel, "METADATA_ONLY");
    const g = armGate((k, b) => k === "media" && b === v);
    const verifying = verifyMod.verifyRemoteFullSha256(before.id, verifyDeps()).then(() => "returned", (e) => e);
    await g.reached;                                            // verify read row + Backup sha, now downloading
    assert.equal((await restore(snap)).code, "OK");
    g.release();
    const outcome = await verifying;
    assert.ok(outcome instanceof fenceMod.StaleReplicationRowError, "attestation write rejected as stale");
    const after = await repOf(v);
    assert.equal(after.lastVerifyLevel, "METADATA_ONLY", "no false FULL_SHA256");
    assert.equal(after.attestedContentSha256, null);
    // An honest FULL_SHA256 against the CURRENT row still works.
    const ok = await verifyMod.verifyRemoteFullSha256(after.id, verifyDeps());
    assert.equal(ok.outcome, "OK");
    assert.equal((await repOf(v)).lastVerifyLevel, "FULL_SHA256");
    await assertReplicationInvariants();
  });

  test("D — a stale reconcile finishing after a restore cannot touch the re-inserted row", async () => {
    const u = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    const before = await repOf(u);
    const g = armGetGate();
    const reconciling = reconcileMod.reconcileReplicationRemote(before.id, { prisma: db, drive: fakeDrive, now: () => new Date() }).then(() => "returned", (e) => e);
    await g.reached;
    assert.equal((await restore(snap)).code, "OK");
    const carried = await repOf(u);
    g.release();
    assert.ok((await reconciling) instanceof fenceMod.StaleReplicationRowError);
    assert.deepEqual(await repOf(u), carried);
    await assertReplicationInvariants();
  });

  test("restore keeps a VERIFYING row (owner now fenced); the heartbeat watchdog reclaims it and it then completes", async () => {
    const q = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000);
    await seedReplicationRow(ctl, (await repOf(q)).id, { status: "VERIFYING", lastAttemptAt: fiveHoursAgo });
    assert.equal((await restore(snap)).code, "OK");
    const after = await repOf(q);
    assert.equal(after.status, "VERIFYING", "carried verbatim under a new id");
    assert.equal(after.lastAttemptAt?.getTime(), fiveHoursAgo.getTime());
    await drain();
    assert.equal((await repOf(q)).status, "COMPLETED");
    assert.deepEqual(filesOf(q), ["bin", "manifest"]);
    await assertReplicationInvariants();
  });

  test("lock-before-snapshot — a replication write that commits while the restore waits is seen, not a serialization failure", async () => {
    const p = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    const target = await repOf(p);
    const marker = new Date(Date.UTC(2031, 0, 1));
    let commit!: () => void;
    const go = new Promise<void>((r) => (commit = r));
    const writer = ctl.$transaction(async (t) => {
      await t.backupReplication.update({ where: { id: target.id }, data: { lastVerifiedAt: marker } });
      await go;
    }, { timeout: 60_000 });
    const restoring = restore(snap);
    await waitForLockWait("relation", "LOCK TABLE");          // restore waits for the in-flight write
    commit();
    await writer;
    const r = await restoring;
    assert.equal(r.code, "OK", JSON.stringify(r));
    assert.equal((await repOf(p)).lastVerifiedAt?.getTime(), marker.getTime(), "committed write carried over");
    await assertReplicationInvariants();
  });

  test("H — two unrelated backups replicate concurrently (after the earlier restores)", async () => {
    const a = await dumpVerified();
    const b = await dumpVerified();
    const g = armGate((k, id) => k === "put" && id === a);
    const { done: tickA } = await tickUntilPaused(g);                    // worker 1 parked mid-upload of A
    let tickB = await workerMod.runReplicationWorkerTick(tickOpts()); // worker 2 runs meanwhile
    while (tickB.backupId !== b && tickB.outcome !== "SKIPPED_NO_WORK") tickB = await workerMod.runReplicationWorkerTick(tickOpts());
    assert.equal(tickB.outcome, "COMPLETED");
    assert.equal((await repOf(b)).status, "COMPLETED");
    assert.equal((await repOf(a)).status, "UPLOADING");
    g.release();
    assert.equal((await tickA).outcome, "COMPLETED");
    await drain();
    for (const id of [a, b]) {
      assert.equal((await repOf(id)).status, "COMPLETED");
      assert.deepEqual(filesOf(id), ["bin", "manifest"]);
    }
    await assertReplicationInvariants();
  });

  test("E — a backup created AFTER a restore is enqueued and replicated normally", async () => {
    const snap = await dumpVerified();
    await drain();
    assert.equal((await restore(snap)).code, "OK");
    const fresh = await dumpVerified();                           // post-restore backup, no row yet
    assert.equal(await db.backupReplication.count({ where: { backupId: fresh } }), 0);
    await drain();                                                // self-heal enqueue → claim → upload
    const row = await repOf(fresh);
    assert.equal(row.status, "COMPLETED");
    assert.equal(row.lastVerifyLevel, "METADATA_ONLY");
    assert.equal(row.attestedContentSha256, null);
    assert.deepEqual(filesOf(fresh), ["bin", "manifest"]);
    await assertReplicationInvariants();
  });

  test("F — an admin retry that read the row before a restore cannot reset the re-inserted row", async () => {
    const f = await dumpVerified();
    const snap = await dumpVerified();
    await drain();
    await seedReplicationRow(ctl, (await repOf(f)).id, { status: "FAILED", errorCode: "SERVER_ERROR", errorMessage: "SERVER_ERROR: r2 seeded", attemptCount: 5 });
    const { retryReplicationService } = await import("../lib/backup/replication/service");
    const pause = await holdRestoreMidApply();
    const restoring = restore(snap);
    await waitForLockWait("advisory", "SessionSpeaker");          // restore parked inside its tx, holding the table lock
    const retrying = retryReplicationService({ actor, backupId: f }); // reads the PRE-restore row (restore uncommitted) …
    await waitForLockWait("relation", "BackupReplication");       // … and its write waits on the restore's lock
    await pause.release();
    const [rr, rt] = await Promise.all([restoring, retrying]);
    assert.equal(rr.code, "OK", JSON.stringify(rr));
    assert.equal(rt.ok, false);
    assert.equal(!rt.ok && rt.code, "STATE_CONFLICT", "stale retry refused, not applied");
    const after = await repOf(f);
    assert.equal(after.status, "FAILED", "re-inserted row not resurrected to PENDING by the stale retry");
    assert.equal(after.attemptCount, 5);
    // A retry issued against the CURRENT row works as before.
    const ok = await retryReplicationService({ actor, backupId: f });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal((await repOf(f)).status, "PENDING");
    await drain();
    assert.equal((await repOf(f)).status, "COMPLETED");
    await assertReplicationInvariants();
  });

  test("claimed identity — an uploader handed a pre-restore row id writes nothing and calls no Drive API", async () => {
    const k = await dumpVerified();
    await drain();
    const live = await repOf(k);
    const { replicateBackupToDrive } = await import("../lib/backup/replication/uploader");
    const filesBefore = drive.files.length;
    const seqBefore = drive.seq;
    await assert.rejects(
      replicateBackupToDrive(k, {
        prisma: db, drive: fakeDrive, http: fakeHttp, accessToken: "r2-fake-access-token", folderId: FOLDER_ID,
        storageDir: tmp, files: (await import("../lib/backup/replication/uploader")).defaultFileReader(),
        now: () => new Date(), chunkBytes: 256 * 1024, httpTimeoutMs: 30_000,
        claim: { replicationId: "c" + randomBytes(12).toString("hex"), attemptCount: 1 } // a token a restore has revoked
      }),
      fenceMod.StaleReplicationRowError
    );
    assert.deepEqual(await repOf(k), live, "current row untouched");
    assert.equal(drive.files.length, filesBefore);
    assert.equal(drive.seq, seqBefore, "no Drive request issued");
  });

  test("J — a failed restore with an in-flight worker rolls back completely; the worker then finishes normally", async () => {
    const c = await dumpVerified();
    const snap = await dumpVerified();
    const g = armGate((k, b) => k === "put" && b === c);
    const { done: tick } = await tickUntilPaused(g);
    const before = await repOf(c);
    await ctl.$executeRaw`CREATE OR REPLACE FUNCTION r2_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'r2 injected failure'; END $$ LANGUAGE plpgsql`;
    await ctl.$executeRaw`CREATE TRIGGER r2_fail BEFORE INSERT ON "SessionSpeaker" FOR EACH STATEMENT EXECUTE FUNCTION r2_fail()`;
    try {
      assert.equal((await restore(snap)).code, "APPLY_FAILED");
    } finally {
      await ctl.$executeRaw`DROP TRIGGER IF EXISTS r2_fail ON "SessionSpeaker"`;
    }
    assert.deepEqual(await repOf(c), before, "rolled back: same id, same state");
    g.release();
    assert.equal((await tick).outcome, "COMPLETED", "ownership was never revoked, so the worker finishes");
    await assertReplicationInvariants();
  });
});
