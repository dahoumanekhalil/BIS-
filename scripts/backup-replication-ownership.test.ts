// R-2 / CL-1 — replication ownership: atomic claim, attempt fencing,
// heartbeat watchdog, admin retry (deterministic, real Postgres).
//
// Run with:
//   npm run test:backup-replication-ownership
//
// Real: Postgres (a THROWAWAY database created and dropped on the server
// DATABASE_URL points at), the worker tick + claim SQL, the uploader,
// verify-remote, the retry service, row locks and advisory locks. Fake:
// Google Drive — an in-memory resumable-upload server (multi-chunk, 308 +
// Range, 404 for unknown sessions) whose requests can be HELD at chosen
// points. Interleavings are forced by gates, a pause trigger + advisory
// lock, and pg_stat_activity lock-wait polling — never by sleeps.
//
// A "crash" of a worker is a tick that is held forever at a chosen point
// and later released: the worker holds no transaction or lock outside its
// claim transaction, so to the database it is indistinguishable from a
// dead process (and its late return is exactly the stale-owner case). A
// crash INSIDE the claim transaction is a real pg_terminate_backend.

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Prisma, PrismaClient } from "@prisma/client";

import type { HttpClient, HttpRequest, HttpResponse } from "../lib/backup/replication/http";
import type { DriveApi, FileReader } from "../lib/backup/replication/uploader";
import { installTransitionMonitor, seedReplicationRow, transitionViolations } from "./test-support/replication-transition-monitor";

const DB = "bis2027_r2_owner";
const PAUSE_KEY = 0x5232_4f57_4e52n; // "R2OWNR"
const OPERATOR_ID = "c" + randomBytes(12).toString("hex");
const PASSWORD = "r2o-" + randomBytes(12).toString("hex");
const FOLDER_ID = "r2OwnerFolder";
const CHUNK = 256 * 1024;
const HOUR = 3600_000;
const serverUrl = process.env.DATABASE_URL ?? "";
const urlFor = (name: string) => { const u = new URL(serverUrl); u.pathname = `/${name}`; return u.toString(); };

let admin: PrismaClient;
let ctl: PrismaClient;
let db: PrismaClient;
let tmp = "";
let workerMod: typeof import("../lib/backup/replication/worker");
let fenceMod: typeof import("../lib/backup/replication/fence");
let verifyMod: typeof import("../lib/backup/replication/verify-remote");
let reconcileMod: typeof import("../lib/backup/replication/reconcile");
let serviceMod: typeof import("../lib/backup/replication/service");
let uploaderMod: typeof import("../lib/backup/replication/uploader");
const actor = { id: OPERATOR_ID, role: "SUPER_ADMIN" as const };
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

// ─── Fake Google Drive (resumable protocol) ────────────────────────────────

type FakeFile = { id: string; name: string; mimeType: string; parents: string[]; appProperties: Record<string, string>; size: string; md5Checksum: string; bytes: Buffer };
type Session = { meta: Omit<FakeFile, "id" | "size" | "md5Checksum" | "bytes">; total: number; parts: Buffer[]; received: number; file?: FakeFile };
const drive = { files: [] as FakeFile[], sessions: new Map<string, Session>(), inits: 0, seq: 0, listTimeouts: [] as Array<number | null> };

type Gate = { match: (kind: string, backupId: string | null, req?: HttpRequest) => boolean; reached: Promise<void>; release: (respond?: () => HttpResponse) => void; _hit: () => void; _wait: Promise<(() => HttpResponse) | undefined> };
const gates: Gate[] = [];
function armGate(match: Gate["match"]): Gate {
  let hit!: () => void; let rel!: (r?: () => HttpResponse) => void;
  const g: Gate = { match, reached: new Promise<void>((r) => (hit = r)), _hit: () => hit(), _wait: new Promise((r) => (rel = r)), release: (r) => rel(r) };
  gates.push(g);
  return g;
}
async function passGates(kind: string, backupId: string | null, req?: HttpRequest): Promise<(() => HttpResponse) | undefined> {
  const i = gates.findIndex((g) => g.match(kind, backupId, req));
  if (i < 0) return undefined;
  const [g] = gates.splice(i, 1);
  g!._hit();
  return g!._wait;
}

const res = (status: number, headers: Record<string, string> = {}, body: Buffer | string = ""): HttpResponse => ({
  status, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), body: typeof body === "string" ? Buffer.from(body) : body
});
const fileJson = (f: FakeFile) => res(200, {}, JSON.stringify({ id: f.id, size: f.size, md5Checksum: f.md5Checksum }));
const rangeOf = (s: Session): Record<string, string> => (s.received > 0 ? { Range: `bytes=0-${s.received - 1}` } : {});
const isData = (req: HttpRequest) => req.method === "PUT" && !String(req.headers["Content-Range"] ?? "").startsWith("bytes */");

const fakeHttp: HttpClient = async (req: HttpRequest) => {
  let kind = "other"; let backupId: string | null = null;
  if (req.method === "POST") { kind = "init"; backupId = JSON.parse(String(req.body)).appProperties?.backupId ?? null; }
  else if (req.method === "PUT") { kind = isData(req) ? "put" : "query"; backupId = drive.sessions.get(req.url)?.meta.appProperties.backupId ?? null; }
  else if (req.method === "GET") { kind = "media"; const id = /files\/([^?]+)/.exec(req.url)?.[1]; backupId = drive.files.find((f) => f.id === id)?.appProperties.backupId ?? null; }
  const override = await passGates(kind, backupId, req);
  if (override) return override();
  if (kind === "init") {
    drive.inits++;
    const meta = JSON.parse(String(req.body));
    const uri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=r2o-${++drive.seq}`;
    drive.sessions.set(uri, { meta: { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, appProperties: meta.appProperties }, total: Number(req.headers["X-Upload-Content-Length"]), parts: [], received: 0 });
    return res(200, { Location: uri });
  }
  if (kind === "put" || kind === "query") {
    const s = drive.sessions.get(req.url);
    if (!s) return res(404);
    if (s.file) return fileJson(s.file);
    if (kind === "query") return res(308, rangeOf(s));
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers["Content-Range"]));
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""));
    if (!m || Number(m[1]) !== s.received) return res(308, rangeOf(s));
    s.parts.push(bytes); s.received += bytes.length;
    if (s.received < s.total) return res(308, rangeOf(s));
    const all = Buffer.concat(s.parts);
    const f: FakeFile = { ...s.meta, id: `r2ofile${++drive.seq}`, size: String(all.length), md5Checksum: md5(all), bytes: all };
    drive.files.push(f); s.file = f;
    return fileJson(f);
  }
  if (kind === "media") {
    const id = /files\/([^?]+)/.exec(req.url)?.[1];
    const f = drive.files.find((x) => x.id === id);
    return f ? res(200, { "Content-Length": String(f.bytes.length) }, f.bytes) : res(404);
  }
  throw new Error("unexpected fake http call");
};

const fakeDrive: DriveApi = {
  files: {
    async get(params: { fileId: string }) {
      const f = drive.files.find((x) => x.id === params.fileId);
      const override = await passGates("get", f?.appProperties.backupId ?? null);
      if (override) override();
      if (!f) throw Object.assign(new Error("Not Found"), { status: 404, response: { status: 404, data: {} } });
      const { bytes: _b, ...meta } = f;
      return { data: { ...meta, trashed: false } };
    },
    async list(params: { q: string }, options?: { timeout?: number }) {
      const bid = /key='backupId' and value='([^']+)'/.exec(params.q)?.[1];
      const art = /key='artifact' and value='([^']+)'/.exec(params.q)?.[1];
      drive.listTimeouts.push(options?.timeout ?? null);
      const override = await passGates("list", bid ?? null);
      // A list override returns a canned (possibly stale) listing.
      if (override) return override() as unknown as { data: { files: Array<Omit<FakeFile, "bytes">> } };
      const hits = drive.files.filter((f) => (!bid || f.appProperties.backupId === bid) && (!art || f.appProperties.artifact === art));
      return { data: { files: hits.map(({ bytes: _b, ...m }) => ({ ...m, trashed: false })) } };
    }
  }
} as unknown as DriveApi;

// ─── Helpers ───────────────────────────────────────────────────────────────

const tickOpts = (extra: Record<string, unknown> = {}) => ({
  client: db, actorId: OPERATOR_ID, driveFactory: () => fakeDrive, folderResolver: async () => FOLDER_ID,
  accessTokenFactory: async () => "r2o-fake-access-token", httpFactory: () => fakeHttp, httpTimeoutMsOverride: 30_000,
  chunkBytesOverride: CHUNK, storageDir: tmp, ...extra
});
const tick = (extra: Record<string, unknown> = {}) => workerMod.runReplicationWorkerTick(tickOpts(extra));
const repOf = (backupId: string) => db.backupReplication.findUniqueOrThrow({ where: { backupId_destination: { backupId, destination: "GOOGLE_DRIVE" } } });
const filesOf = (backupId: string) => drive.files.filter((f) => f.appProperties.backupId === backupId).map((f) => f.appProperties.artifact).sort();
const verifyDeps = () => ({ prisma: db, drive: fakeDrive, http: fakeHttp, accessToken: "r2o-fake-access-token", folderId: FOLDER_ID, stagingRoot: path.join(tmp, "staging"), now: () => new Date(), httpTimeoutMs: 30_000 });

/** A VERIFIED backup with real artifacts on disk (`chunks` × 256 KiB + 1 KiB). */
async function seedBackup(chunks = 1): Promise<string> {
  const id = "c" + randomBytes(12).toString("hex");
  const bin = randomBytes(chunks * CHUNK + 1024);
  const manifest = Buffer.from(JSON.stringify({ id, r2: true }));
  await fs.writeFile(path.join(tmp, "published", `${id}.bin`), bin);
  await fs.writeFile(path.join(tmp, "published", `${id}.manifest.json`), manifest);
  await db.backup.create({ data: { id, status: "VERIFIED", kind: "MANUAL", schemaSha256: sha256(Buffer.from("schema")), appVersion: "r2-owner", formatVersion: "1", encryptionVersion: "v1", sizeBytes: BigInt(bin.length), contentSha256: sha256(bin), manifestSha256: sha256(manifest), fileName: `${id}.bin` } });
  await db.backupReplication.create({ data: { backupId: id, destination: "GOOGLE_DRIVE", status: "PENDING" } });
  return id;
}

/** Tick until the tick that reaches gate `g` is parked there (wrapped). */
async function parkedTick(g: { reached: Promise<void> }, extra: Record<string, unknown> = {}) {
  const p = tick(extra);
  const first = await Promise.race([p.then((t) => ({ t })), g.reached.then(() => "parked" as const)]);
  if (first !== "parked") throw new Error(`tick finished before the gate: ${JSON.stringify(first.t)}`);
  return { done: p };
}

async function waitForLockWait(kind: "advisory" | "relation", n = 1) {
  for (let i = 0; i < 400; i++) {
    const r = await ctl.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${DB} AND wait_event_type = 'Lock' AND wait_event = ${kind}`;
    if (r[0]!.n >= n) return;
    await new Promise((x) => setTimeout(x, 25));
  }
  throw new Error(`fewer than ${n} session(s) waiting on a ${kind} lock`);
}

/** Hold an exclusive advisory lock that the r2o_pause() trigger waits on. */
async function holdPause() {
  let release!: () => void; const released = new Promise<void>((r) => (release = r));
  let held!: () => void; const isHeld = new Promise<void>((r) => (held = r));
  const holder = ctl.$transaction(async (t) => { await t.$executeRaw`SELECT pg_advisory_xact_lock(${PAUSE_KEY}::bigint)`; held(); await released; }, { timeout: 120_000, maxWait: 10_000 });
  await isHeld;
  return async () => { release(); await holder; };
}

/** Hold LOCK TABLE "BackupReplication" EXCLUSIVE (readers pass, writers queue). */
async function holdTableLock() {
  let release!: () => void; const released = new Promise<void>((r) => (release = r));
  let held!: () => void; const isHeld = new Promise<void>((r) => (held = r));
  const holder = ctl.$transaction(async (t) => { await t.$executeRaw`LOCK TABLE "BackupReplication" IN EXCLUSIVE MODE`; held(); await released; }, { timeout: 120_000, maxWait: 10_000 });
  await isHeld;
  return async () => { release(); await holder; };
}

async function assertNoPending() {
  assert.equal(await db.backupReplication.count({ where: { status: { in: ["PENDING", "UPLOADING", "VERIFYING", "RETRYABLE_FAILURE"] } } }), 0, "test starts from a quiet queue");
}

async function assertInvariants() {
  const orph = await ctl.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM "BackupReplication" r LEFT JOIN "Backup" b ON b.id = r."backupId" WHERE b.id IS NULL`;
  assert.equal(orph[0]!.n, 0, "no orphaned replication rows");
  const rows = await db.backupReplication.findMany({ include: { backup: { select: { contentSha256: true } } } });
  assert.equal(new Set(rows.map((r) => r.backupId)).size, rows.length, "at most one row per backup");
  for (const r of rows) {
    if (r.lastVerifyLevel === "FULL_SHA256" || r.attestedContentSha256 !== null) {
      assert.equal(r.attestedContentSha256, r.backup.contentSha256, "no false FULL_SHA256 attestation");
    }
    if (r.status === "COMPLETED") {
      assert.ok(drive.files.some((f) => f.id === r.remoteBinFileId) && drive.files.some((f) => f.id === r.remoteManifestFileId), "COMPLETED points at existing remote files");
    }
  }
  for (const b of new Set(drive.files.map((f) => f.appProperties.backupId))) {
    assert.deepEqual(filesOf(b!), ["bin", "manifest"], `exactly one .bin + one manifest on Drive for ${b}`);
  }
  assert.deepEqual(await transitionViolations(ctl), [], "every BackupReplication UPDATE followed the ownership state machine");
}

/** Resolves "settled" if `p` finishes, "blocked" if a session of the test DB waits on a row / relation lock first. */
async function settledOrLockBlocked(p: Promise<unknown>): Promise<"settled" | "blocked"> {
  let settled = false;
  p.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < 400; i++) {
    if (settled) return "settled";
    const r = await ctl.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${DB} AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`;
    if (r[0]!.n > 0) return "blocked";
    await new Promise((x) => setTimeout(x, 25));
  }
  throw new Error("neither settled nor lock-blocked");
}

/** A FileReader that counts every local artifact access. */
function countingFiles(): { files: FileReader; reads: () => number } {
  const base = uploaderMod.defaultFileReader();
  let n = 0;
  const files: FileReader = {
    stat: (p) => { n++; return base.stat(p); },
    sha256: (p) => { n++; return base.sha256(p); },
    readChunk: (p, s, l) => { n++; return base.readChunk(p, s, l); },
    readAll: (p) => { n++; return base.readAll(p); }
  };
  return { files, reads: () => n };
}

// ─── Setup / teardown ──────────────────────────────────────────────────────

before(async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "never in production");
  const server = new URL(serverUrl);
  assert.ok(["localhost", "127.0.0.1"].includes(server.hostname), "loopback server only");
  assert.ok(!/^\/getplus_summit_2026/.test(server.pathname), "never against a dev / DR database");

  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bis-r2o-"));
  await fs.mkdir(path.join(tmp, "published"), { recursive: true });
  await fs.mkdir(path.join(tmp, "staging"), { recursive: true });
  admin = new PrismaClient({ datasources: { db: { url: serverUrl } } });
  await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`;
  await admin.$executeRaw`CREATE DATABASE ${Prisma.raw(DB)}`;
  execFileSync(process.execPath, [require.resolve("prisma/build/index.js"), "db", "push", "--skip-generate"], { env: { ...process.env, DATABASE_URL: urlFor(DB) }, stdio: "pipe" });
  ctl = new PrismaClient({ datasources: { db: { url: urlFor(DB) } } });
  await ctl.$executeRaw`CREATE FUNCTION r2o_pause() RETURNS trigger AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${Prisma.raw(String(PAUSE_KEY))}::bigint); RETURN NULL; END $$ LANGUAGE plpgsql`;
  await installTransitionMonitor(ctl);

  process.env.DATABASE_URL = urlFor(DB);
  process.env.BACKUP_STORAGE_DIR = tmp;
  process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.INTERNAL_BACKUP_TICK_SECRET = randomBytes(24).toString("base64url");
  for (const k of Object.keys(process.env)) if (k.startsWith("GOOGLE_DRIVE") || k === "DR_ENVIRONMENT_LABEL") delete process.env[k];
  // Fake, non-secret Drive configuration so the fail-closed gates pass.
  process.env.GOOGLE_DRIVE_BACKUP_ENABLED = "true";
  process.env.GOOGLE_DRIVE_CLIENT_ID = "r2-owner-test-client-id.apps.googleusercontent.com";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "r2-owner-test-client-secret";
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "r2-owner-test-refresh-token-value";

  db = (await import("../lib/db")).prisma as unknown as PrismaClient;
  (await import("../lib/backup/replication/config"))._resetGoogleDriveConfigCache();
  workerMod = await import("../lib/backup/replication/worker");
  fenceMod = await import("../lib/backup/replication/fence");
  verifyMod = await import("../lib/backup/replication/verify-remote");
  reconcileMod = await import("../lib/backup/replication/reconcile");
  serviceMod = await import("../lib/backup/replication/service");
  uploaderMod = await import("../lib/backup/replication/uploader");
  await db.backupReplicationConfig.create({ data: { id: "google_drive", folderId: FOLDER_ID } });
  const { hashPassword } = await import("../lib/admin/password");
  await db.adminUser.create({ data: { id: OPERATOR_ID, email: "r2-owner@test.local", name: "R2 Owner", passwordHash: hashPassword(PASSWORD), role: "SUPER_ADMIN", status: "ACTIVE" } });
});

after(async () => {
  for (const g of gates.splice(0)) g.release();
  await db?.$disconnect().catch(() => undefined);
  await ctl?.$disconnect().catch(() => undefined);
  if (admin) {
    await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(DB)} WITH (FORCE)`.catch(() => undefined);
    await admin.$disconnect();
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

// ─── Scenarios (sequential; one throwaway DB) ──────────────────────────────

describe("CL-1 — atomic claim", () => {
  test("A/B — the claim moves PENDING → UPLOADING inside its tx; a concurrent claimant skips it, and after commit nobody can claim it", async () => {
    await assertNoPending();
    const x = await seedBackup();
    let signal!: (c: unknown) => void; const claimed = new Promise((r) => (signal = r));
    let commit!: () => void; const go = new Promise<void>((r) => (commit = r));
    const tx1 = db.$transaction(async (t) => { const c = await workerMod.claimNextReplicationRow(t, new Date()); signal(c); await go; return c; }, { timeout: 60_000 });
    const c1 = (await claimed) as { id: string; attemptCount: number } | null;
    assert.ok(c1, "first claimant got the row");
    assert.equal(c1.attemptCount, 1);
    assert.equal((await ctl.backupReplication.findUniqueOrThrow({ where: { id: c1.id } })).status, "PENDING", "not yet visible: the tx is open");
    // A second claimant that BYPASSES the advisory lock: the locked row is skipped.
    assert.equal(await db.$transaction((t) => workerMod.claimNextReplicationRow(t, new Date())), null, "concurrent claim skips the row");
    commit();
    await tx1;
    const row = await repOf(x);
    assert.equal(row.status, "UPLOADING");
    assert.equal(row.attemptCount, 1);
    assert.equal(await db.$transaction((t) => workerMod.claimNextReplicationRow(t, new Date())), null, "after commit the row is no longer PENDING");
    // A worker tick cannot take it either; the watchdog later recovers it.
    assert.equal((await tick()).outcome, "SKIPPED_NO_WORK");
    const done = await tick({ now: new Date(Date.now() + workerMod.STUCK_UPLOAD_TIMEOUT_MS + 60_000) });
    assert.equal(done.outcome, "COMPLETED");
    assert.equal((await repOf(x)).attemptCount, 2, "the abandoned token was not reused");
    await assertInvariants();
  });

  test("B — worker tick paused INSIDE its claim tx: a second tick is locked out; killing the paused backend rolls the claim back", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const initsBefore = drive.inits;
    await ctl.$executeRaw`CREATE TRIGGER r2o_claim_pause AFTER UPDATE ON "BackupReplication" FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status = 'UPLOADING') EXECUTE FUNCTION r2o_pause()`;
    const releasePause = await holdPause();
    try {
      const t1 = tick();
      await waitForLockWait("advisory");                         // t1 parked after its claim UPDATE, before commit
      assert.equal((await ctl.backupReplication.findUniqueOrThrow({ where: { id: (await repOf(x)).id } })).status, "PENDING");
      assert.equal((await tick()).outcome, "SKIPPED_LOCKED", "second tick refused by the claim lock");
      assert.equal(await db.$transaction((t) => workerMod.claimNextReplicationRow(t, new Date())), null, "even bypassing the advisory lock the row is skipped");
      // Crash the paused claim transaction for real.
      const victims = await ctl.$queryRaw<Array<{ pid: number }>>`SELECT pid FROM pg_stat_activity WHERE datname = ${DB} AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND query ILIKE '%UPDATE "BackupReplication" t%'`;
      assert.equal(victims.length, 1);
      await ctl.$queryRaw`SELECT pg_terminate_backend(${victims[0]!.pid}::int)`;
      assert.equal((await t1).outcome, "INTERNAL");
    } finally {
      await ctl.$executeRaw`DROP TRIGGER IF EXISTS r2o_claim_pause ON "BackupReplication"`;
      await releasePause();
    }
    const rolledBack = await repOf(x);
    assert.equal(rolledBack.status, "PENDING", "S — crashed claim rolled back");
    assert.equal(rolledBack.attemptCount, 0);
    assert.equal(drive.inits, initsBefore, "no Drive I/O from the crashed claim");
    assert.equal((await tick()).outcome, "COMPLETED", "a fresh tick claims and completes it");
    await assertInvariants();
  });

  test("C — worker A owns the row: tick B finds no work and a direct upload cannot take it (no Drive call)", async () => {
    await assertNoPending();
    const x = await seedBackup();
    let resolveFolder!: () => void; const folder = new Promise<void>((r) => (resolveFolder = r));
    let reachedFolder!: () => void; const atFolder = new Promise<void>((r) => (reachedFolder = r));
    const a = tick({ folderResolver: async () => { reachedFolder(); await folder; return FOLDER_ID; } });
    await atFolder;                                                // A claimed (committed), now resolving deps
    assert.equal((await repOf(x)).status, "UPLOADING");
    assert.equal((await tick()).outcome, "SKIPPED_NO_WORK", "B cannot claim A's row");
    const initsBefore = drive.inits;
    await assert.rejects(
      uploaderMod.replicateBackupToDrive(x, { prisma: db, drive: fakeDrive, http: fakeHttp, accessToken: "t", folderId: FOLDER_ID, storageDir: tmp, files: uploaderMod.defaultFileReader(), now: () => new Date(), chunkBytes: CHUNK, httpTimeoutMs: 30_000 }),
      fenceMod.StaleReplicationRowError, "an owned row is never taken over"
    );
    assert.equal(drive.inits, initsBefore, "no Drive request");
    resolveFolder();
    assert.equal((await a).outcome, "COMPLETED");
    assert.equal((await repOf(x)).attemptCount, 1);
    await assertInvariants();
  });

  test("C2 — a superseded token (row re-claimed at a newer attempt, still UPLOADING) does no local or remote work at all", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const t0 = Date.now();
    const counted = countingFiles();
    let resolveOld!: () => void; const oldFolder = new Promise<void>((r) => (resolveOld = r));
    let reachedOld!: () => void; const atOld = new Promise<void>((r) => (reachedOld = r));
    const old = tick({ now: new Date(t0), files: counted.files, folderResolver: async () => { reachedOld(); await oldFolder; return FOLDER_ID; } });
    await atOld;                                                   // token (id, 1), stalled before the uploader
    const gNew = armGate((k, b) => k === "put" && b === x);
    const fresh = await parkedTick(gNew, { now: new Date(t0 + 5 * HOUR) }); // watchdog → PENDING → claim (id, 2), mid-upload
    const row = await repOf(x);
    assert.equal(row.status, "UPLOADING");
    assert.equal(row.attemptCount, 2);
    const initsBefore = drive.inits;
    resolveOld();                                                  // the old holder enters the uploader with (id, 1)
    assert.equal((await old).outcome, "SKIPPED_STALE");
    assert.equal(counted.reads(), 0, "no local artifact read / hash for a superseded token");
    assert.equal(drive.inits, initsBefore, "no Drive request");
    assert.deepEqual({ ...(await repOf(x)), updatedAt: null }, { ...row, updatedAt: null }, "the live attempt is untouched");
    gNew.release();
    assert.equal((await fresh.done).outcome, "COMPLETED");
    await assertInvariants();
  });

  test("C3 — in production the claim-less (test-support) uploader path is refused before any read or write", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const before = await repOf(x);
    const counted = countingFiles();
    const initsBefore = drive.inits;
    const env = process.env as Record<string, string | undefined>;
    const prev = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      await assert.rejects(
        uploaderMod.replicateBackupToDrive(x, { prisma: db, drive: fakeDrive, http: fakeHttp, accessToken: "t", folderId: FOLDER_ID, storageDir: tmp, files: counted.files, now: () => new Date(), chunkBytes: CHUNK, httpTimeoutMs: 30_000 }),
        (e: unknown) => e instanceof Error && (e as { code?: string }).code === "CONFIGURATION_ERROR",
        "a visible CONFIGURATION_ERROR, not a harmless-looking stale skip"
      );
    } finally {
      env.NODE_ENV = prev;
    }
    assert.equal(counted.reads(), 0);
    assert.equal(drive.inits, initsBefore);
    assert.deepEqual(await repOf(x), before, "row untouched (still PENDING, attempt 0)");
    assert.equal((await tick()).outcome, "COMPLETED", "the worker path still works");
    await assertInvariants();
  });

  test("dependency failure before any Drive I/O hands the claim back exactly (no attempt burned)", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const before = await repOf(x);
    const t = await tick({ accessTokenFactory: async () => { throw Object.assign(new Error("invalid_grant"), { response: { status: 400, data: { error: "invalid_grant" } } }); } });
    assert.notEqual(t.outcome, "COMPLETED");
    const after = await repOf(x);
    assert.deepEqual({ ...after, updatedAt: null }, { ...before, updatedAt: null }, "row exactly as before the claim");
    assert.equal((await tick()).outcome, "COMPLETED");
    await assertInvariants();
  });
});

describe("heartbeat watchdog", () => {
  test("D — a live upload older than the ceiling keeps its ownership while its heartbeat is fresh", async () => {
    await assertNoPending();
    const x = await seedBackup(3);                                 // 4 chunks
    const t0 = Date.now();
    let clock = new Date(t0);
    const g1 = armGate((k, b) => k === "put" && b === x);
    const owner = await parkedTick(g1, { clock: () => clock });
    const claimed = await repOf(x);
    assert.equal(claimed.lastAttemptAt?.getTime(), t0);
    clock = new Date(t0 + 3 * HOUR);                               // chunk 1 is acknowledged three hours later
    const g2 = armGate((k, b) => k === "put" && b === x);
    g1.release();
    await g2.reached;
    assert.equal((await repOf(x)).lastAttemptAt?.getTime(), t0 + 3 * HOUR, "heartbeat refreshed by the chunk write");
    // Watchdog five hours after the claim (> 4 h ceiling) but two after the heartbeat.
    const w = await tick({ now: new Date(t0 + 5 * HOUR) });
    assert.equal(w.watchdog.reconciled, 0, "active upload not reclaimed");
    const still = await repOf(x);
    assert.equal(still.status, "UPLOADING");
    assert.equal(still.attemptCount, claimed.attemptCount);
    clock = new Date(t0 + 5 * HOUR);
    g2.release();
    assert.equal((await owner.done).outcome, "COMPLETED", "the long upload finishes as the owner");
    assert.equal(drive.files.filter((f) => f.appProperties.backupId === x).length, 2);
    await assertInvariants();
  });

  test("D2 — the watchdog skips a row whose heartbeat is being written right now, and does not reclaim it once that heartbeat commits", async () => {
    await assertNoPending();
    const x = await seedBackup(3);
    const t0 = Date.now();
    let clock = new Date(t0);
    const g1 = armGate((k, b) => k === "put" && b === x);
    const owner = await parkedTick(g1, { clock: () => clock });
    const claimed = await repOf(x);
    assert.equal(claimed.lastAttemptAt?.getTime(), t0);
    // Park the owner's next heartbeat INSIDE its UPDATE: row locked, value not yet committed.
    await ctl.$executeRaw`CREATE TRIGGER r2o_heartbeat_pause AFTER UPDATE ON "BackupReplication" FOR EACH ROW WHEN (OLD.status = 'UPLOADING' AND NEW.status = 'UPLOADING' AND OLD."lastAttemptAt" IS DISTINCT FROM NEW."lastAttemptAt") EXECUTE FUNCTION r2o_pause()`;
    const releasePause = await holdPause();
    let g2: ReturnType<typeof armGate> | null = null;
    let first: "settled" | "blocked";
    let w1: Awaited<ReturnType<typeof tick>>;
    try {
      clock = new Date(t0 + 3 * HOUR);
      g2 = armGate((k, b) => k === "put" && b === x);
      g1.release();                                                // chunk 1 acknowledged → heartbeat UPDATE parks
      await waitForLockWait("advisory");
      // The committed heartbeat (t0) is 5 h old at the watchdog's clock: stale by value, but being refreshed.
      const watchdog = tick({ now: new Date(t0 + 5 * HOUR) });
      first = await settledOrLockBlocked(watchdog);
      await releasePause();                                        // the heartbeat commits (t0 + 3 h)
      w1 = await watchdog;
    } finally {
      // Release BEFORE dropping: DROP TRIGGER needs the table lock the parked heartbeat holds.
      await releasePause().catch(() => undefined);
      await ctl.$executeRaw`DROP TRIGGER IF EXISTS r2o_heartbeat_pause ON "BackupReplication"`;
    }
    assert.equal(first, "settled", "the watchdog skipped the locked row instead of waiting to overwrite it");
    assert.equal(w1.watchdog.reconciled, 0, "a row with an in-flight heartbeat is not reclaimed");
    await g2!.reached;
    const live = await repOf(x);
    assert.equal(live.lastAttemptAt?.getTime(), t0 + 3 * HOUR, "the heartbeat landed");
    assert.equal(live.status, "UPLOADING");
    assert.equal(live.attemptCount, claimed.attemptCount);
    const w2 = await tick({ now: new Date(t0 + 5 * HOUR) });      // committed heartbeat is 2 h old → still owned
    assert.equal(w2.watchdog.reconciled, 0);
    assert.equal((await repOf(x)).attemptCount, claimed.attemptCount);
    clock = new Date(t0 + 5 * HOUR);
    g2!.release();
    assert.equal((await owner.done).outcome, "COMPLETED", "the owner finishes under its original token");
    await assertInvariants();
  });

  test("D3 — a hung Drive metadata call is cut off at the HTTP timeout, so the heartbeat gap stays bounded; no Drive object is created", { timeout: 30_000 }, async () => {
    await assertNoPending();
    const x = await seedBackup();
    const hung = armGate((k, b) => k === "list" && b === x);       // never released by Drive
    const initsBefore = drive.inits;
    drive.listTimeouts.length = 0;
    const t = await tick({ httpTimeoutMsOverride: 250 });
    assert.equal(t.outcome, "RETRYABLE");
    assert.equal(t.errorCode, "TIMEOUT");
    assert.ok(drive.listTimeouts.length > 0 && drive.listTimeouts.every((ms) => ms === 250), "per-request timeout passed to the Drive client");
    const row = await repOf(x);
    assert.equal(row.status, "RETRYABLE_FAILURE", "the owner recorded its own failure (still the owner)");
    assert.equal(row.errorCode, "TIMEOUT");
    assert.equal(drive.inits, initsBefore, "no upload session opened after the hung lookup");
    hung.release();
    assert.equal((await tick({ now: new Date(Date.now() + 2 * HOUR) })).outcome, "COMPLETED");
    await assertInvariants();
  });

  test("D5 — a hung OAuth token refresh is cut at the deadline; the claim is handed back exactly (no Drive I/O, no attempt burned)", { timeout: 30_000 }, async () => {
    await assertNoPending();
    const x = await seedBackup();
    const before = await repOf(x);
    const initsBefore = drive.inits;
    const t = await tick({ httpTimeoutMsOverride: 250, accessTokenFactory: () => new Promise<string>(() => undefined) });
    assert.equal(t.outcome, "RETRYABLE");
    assert.equal(t.errorCode, "TIMEOUT");
    assert.deepEqual({ ...(await repOf(x)), updatedAt: null }, { ...before, updatedAt: null }, "row exactly as before the claim");
    assert.equal(drive.inits, initsBefore);
    assert.equal((await tick()).outcome, "COMPLETED");
    await assertInvariants();
  });

  for (const [which, nth] of [["bin", 1], ["manifest", 2]] as const) {
    test(`D4 — an owner reclaimed while its ${which} lookup ran gets a stale "none" back and still creates no Drive object (fenced heartbeat before create)`, { timeout: 30_000 }, async () => {
      await assertNoPending();
      const x = await seedBackup();
      const t0 = Date.now();
      let n = 0;
      const g = armGate((k, b) => k === "list" && b === x && ++n === nth);
      const old = await parkedTick(g, { now: new Date(t0) });       // lookup in flight
      const w = await tick({ now: new Date(t0 + 5 * HOUR) });       // reclaimed; the new attempt completes
      assert.equal(w.watchdog.reconciled, 1);
      assert.equal(w.outcome, "COMPLETED");
      const done = await repOf(x);
      const initsBefore = drive.inits;
      g.release((() => ({ data: { files: [] } })) as unknown as () => HttpResponse); // stale "none"
      assert.equal((await old.done).outcome, "SKIPPED_STALE");
      assert.equal(drive.inits, initsBefore, "no upload session / object created by the reclaimed owner");
      assert.deepEqual(await repOf(x), done);
      await assertInvariants();                                     // exactly one .bin + one manifest
    });
  }

  test("E/F/H/T — a truly stale upload is reclaimed; the new attempt completes and is FULL_SHA256-verified; the old owner returns and is fenced", async () => {
    await assertNoPending();
    const x = await seedBackup(1);
    const t0 = Date.now();
    const gOld = armGate((k, b) => k === "put" && b === x);
    const old = await parkedTick(gOld, { now: new Date(t0) });    // T — owner stalls during Drive I/O
    const oldToken = await repOf(x);
    const w = await tick({ now: new Date(t0 + 5 * HOUR) });       // E — watchdog reclaims, new attempt claims + completes
    assert.equal(w.watchdog.reconciled, 1);
    assert.equal(w.outcome, "COMPLETED");
    const fresh = await repOf(x);
    assert.equal(fresh.id, oldToken.id);
    assert.equal(fresh.attemptCount, oldToken.attemptCount + 1, "new attempt token");
    const v = await verifyMod.verifyRemoteFullSha256(fresh.id, verifyDeps()); // H — verified
    assert.equal(v.outcome, "OK");
    const verified = await repOf(x);
    assert.equal(verified.lastVerifyLevel, "FULL_SHA256");
    const filesBefore = drive.files.length;
    gOld.release();                                                // F — the old owner returns
    assert.equal((await old.done).outcome, "SKIPPED_STALE");
    assert.deepEqual(await repOf(x), verified, "N — no COMPLETED / VERIFYING / failure write from the stale attempt; FULL_SHA256 intact");
    assert.equal(drive.files.length, filesBefore, "its late bytes created no duplicate object");
    await assertInvariants();
  });

  test("F — the old owner returns WHILE the new attempt is still uploading (same id, same status): only the attempt number fences it", async () => {
    await assertNoPending();
    const x = await seedBackup(1);
    const t0 = Date.now();
    const gOld = armGate((k, b) => k === "put" && b === x);
    const old = await parkedTick(gOld, { now: new Date(t0) });
    const oldRow = await repOf(x);
    const gNew = armGate((k, b) => k === "put" && b === x);
    const fresh = await parkedTick(gNew, { now: new Date(t0 + 5 * HOUR) }); // watchdog + new claim, parked mid-upload
    const newRow = await repOf(x);
    assert.equal(newRow.id, oldRow.id);
    assert.equal(newRow.status, "UPLOADING");
    assert.equal(newRow.attemptCount, oldRow.attemptCount + 1);
    gOld.release();                                                // old owner's bytes land; its next write is fenced
    assert.equal((await old.done).outcome, "SKIPPED_STALE");
    assert.deepEqual({ ...(await repOf(x)), updatedAt: null }, { ...newRow, updatedAt: null }, "the in-flight attempt is untouched");
    gNew.release();
    assert.equal((await fresh.done).outcome, "COMPLETED");
    await assertInvariants();
  });

  test("S/V — a worker that dies after its claim (before any Drive I/O) is recovered by the watchdog; its late return writes nothing", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const t0 = Date.now();
    let fail!: (e: Error) => void; const folder = new Promise<string>((_r, j) => (fail = j));
    let reached!: () => void; const atFolder = new Promise<void>((r) => (reached = r));
    const dead = tick({ now: new Date(t0), folderResolver: async () => { reached(); return folder; } });
    await atFolder;
    assert.equal((await repOf(x)).status, "UPLOADING");
    const w = await tick({ now: new Date(t0 + 5 * HOUR) });
    assert.equal(w.outcome, "COMPLETED");
    const healed = await repOf(x);
    fail(new Error("late dependency failure"));                    // the "dead" worker returns: its hand-back is fenced
    await dead;
    assert.deepEqual(await repOf(x), healed, "the stale hand-back wrote nothing");
    await assertInvariants();
  });

  test("U/V — a worker that dies after its Drive upload but before COMPLETED: the watchdog reclaims VERIFYING and the new attempt reuses the objects", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const t0 = Date.now();
    const g = armGate((k, b) => k === "get" && b === x);           // held at metadata verification
    const dead = await parkedTick(g, { now: new Date(t0) });
    const mid = await repOf(x);
    assert.equal(mid.status, "VERIFYING");
    assert.ok(mid.remoteBinFileId);
    const initsBefore = drive.inits;
    const w = await tick({ now: new Date(t0 + 5 * HOUR) });
    assert.equal(w.watchdog.reconciled, 1);
    assert.equal(w.outcome, "COMPLETED");
    assert.equal(drive.inits, initsBefore, "O — existing objects reused, no new upload session");
    const done = await repOf(x);
    assert.equal(done.remoteBinFileId, mid.remoteBinFileId);
    g.release();
    assert.equal((await dead.done).outcome, "SKIPPED_STALE");
    assert.deepEqual(await repOf(x), done);
    await assertInvariants();
  });
});

describe("verify / reconcile on one COMPLETED row", () => {
  test("L/M — first writer wins: a slow FULL_SHA256 verify cannot clear a REMOTE_MISSING that a reconcile recorded meanwhile", async () => {
    await assertNoPending();
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    const row = await repOf(x);
    const recDeps = { prisma: db, drive: fakeDrive, now: () => new Date() };
    const g = armGate((k, b) => k === "media" && b === x);
    const verifying = verifyMod.verifyRemoteFullSha256(row.id, verifyDeps()).then(() => "returned", (e: unknown) => e);
    await g.reached;                                               // verify has read the row; download held
    const bin = drive.files.find((f) => f.id === row.remoteBinFileId)!;
    drive.files.splice(drive.files.indexOf(bin), 1);               // the .bin vanishes from Drive …
    assert.equal((await reconcileMod.reconcileReplicationRemote(row.id, recDeps)).outcome, "REMOTE_MISSING");
    drive.files.push(bin);                                         // … (and is back for the held download)
    g.release();
    assert.ok((await verifying) instanceof fenceMod.StaleReplicationRowError, "the slower writer wrote nothing");
    const after = await repOf(x);
    assert.equal(after.errorCode, "REMOTE_MISSING", "the alert is not hidden by the stale verify");
    assert.equal(after.lastVerifyLevel, "METADATA_ONLY", "no FULL_SHA256 from the stale verify");
    assert.equal(after.attestedContentSha256, null);
    // Runs against the CURRENT state proceed normally.
    assert.equal((await reconcileMod.reconcileReplicationRemote(row.id, recDeps)).outcome, "OK");
    assert.equal((await repOf(x)).errorCode, "NONE");
    assert.equal((await verifyMod.verifyRemoteFullSha256(row.id, verifyDeps())).outcome, "OK");
    assert.equal((await repOf(x)).lastVerifyLevel, "FULL_SHA256");
    await assertInvariants();
  });
});

describe("admin retry", () => {
  async function failedRow(status: "FAILED" | "RETRYABLE_FAILURE") {
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    const r = await repOf(x);
    await seedReplicationRow(ctl, r.id, { status, errorCode: "SERVER_ERROR", errorMessage: "SERVER_ERROR: r2o seeded", attemptCount: 3, nextRetryAt: status === "RETRYABLE_FAILURE" ? new Date(Date.now() + HOUR) : null });
    return x;
  }

  for (const status of ["FAILED", "RETRYABLE_FAILURE"] as const) {
    test(`I — two concurrent retries of a ${status} row: exactly one succeeds`, async () => {
      await assertNoPending();
      const x = await failedRow(status);
      const before = await repOf(x);
      const release = await holdTableLock();
      const r1 = serviceMod.retryReplicationService({ actor, backupId: x });
      const r2 = serviceMod.retryReplicationService({ actor, backupId: x });
      await waitForLockWait("relation", 2);                        // both read the row, both writes queued
      await release();
      const out = await Promise.all([r1, r2]);
      assert.equal(out.filter((o) => o.ok).length, 1, JSON.stringify(out));
      assert.equal(out.filter((o) => !o.ok && o.code === "STATE_CONFLICT").length, 1);
      const after = await repOf(x);
      assert.equal(after.status, "PENDING");
      if (status === "FAILED") {
        assert.notEqual(after.id, before.id, "FAILED retry re-keys the row");
        assert.equal(after.attemptCount, 0);
      } else {
        assert.equal(after.id, before.id);
        assert.equal(after.attemptCount, 3, "RETRYABLE retry keeps the attempt counter");
      }
      assert.equal((await tick()).outcome, "COMPLETED");
      await assertInvariants();
    });
  }

  test("J — retry of a row that is not FAILED / RETRYABLE_FAILURE is STATE_CONFLICT and writes nothing", async () => {
    await assertNoPending();
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    for (const status of ["COMPLETED", "PENDING", "UPLOADING", "VERIFYING"] as const) {
      await seedReplicationRow(ctl, (await repOf(x)).id, { status });
      const before = await repOf(x);
      const r = await serviceMod.retryReplicationService({ actor, backupId: x });
      assert.equal(!r.ok && r.code, "STATE_CONFLICT", status);
      assert.deepEqual(await repOf(x), before, `${status} row untouched`);
    }
    await seedReplicationRow(ctl, (await repOf(x)).id, { status: "COMPLETED" });
    await assertInvariants();
  });

  test("ABA — after a FAILED retry resets the counter, a pre-retry owner holding the same attempt number is still fenced", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const t0 = Date.now();
    const gOld = armGate((k, b) => k === "put" && b === x);
    const old = await parkedTick(gOld, { now: new Date(t0) });    // token (id₀, 1)
    const oldRow = await repOf(x);
    assert.equal(oldRow.attemptCount, 1);
    // The watchdog reclaims it; attempt 2 then fails permanently.
    await tick({ now: new Date(t0 + 5 * HOUR), folderResolver: async () => { throw new Error("stop after watchdog"); } });
    await seedReplicationRow(ctl, oldRow.id, { status: "FAILED", attemptCount: 2, errorCode: "SERVER_ERROR" });
    const retried = await serviceMod.retryReplicationService({ actor, backupId: x });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    const gNew = armGate((k, b) => k === "put" && b === x);
    const fresh = await parkedTick(gNew);                          // token (id₁, 1) — same attempt number
    const freshRow = await repOf(x);
    assert.equal(freshRow.attemptCount, 1);
    assert.notEqual(freshRow.id, oldRow.id);
    gOld.release();
    assert.equal((await old.done).outcome, "SKIPPED_STALE", "pre-retry owner fenced although its attempt number matches");
    assert.deepEqual({ ...(await repOf(x)), updatedAt: null }, { ...freshRow, updatedAt: null }, "new attempt untouched");
    gNew.release();
    assert.equal((await fresh.done).outcome, "COMPLETED");
    await assertInvariants();
  });

  test("O — a legitimate retry after a late failure reuses the objects already on Drive (no duplicate, no new session)", async () => {
    await assertNoPending();
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    await seedReplicationRow(ctl, (await repOf(x)).id, { status: "FAILED", errorCode: "SERVER_ERROR", remoteBinFileId: null, remoteManifestFileId: null });
    const initsBefore = drive.inits;
    assert.equal((await serviceMod.retryReplicationService({ actor, backupId: x })).ok, true);
    assert.equal((await tick()).outcome, "COMPLETED");
    assert.equal(drive.inits, initsBefore, "no new upload session");
    assert.deepEqual(filesOf(x), ["bin", "manifest"]);
    await assertInvariants();
  });
});

describe("dynamic transition monitor (self-check)", () => {
  test("an unfenced write that breaks the state machine IS recorded (the monitor is not vacuous)", async () => {
    await assertNoPending();
    const x = await seedBackup();
    const id = (await repOf(x)).id;
    await db.backupReplication.updateMany({ where: { id }, data: { status: "UPLOADING" } });              // claim without attempt + 1
    await seedReplicationRow(ctl, id, { status: "PENDING", attemptCount: 0 });
    assert.equal((await tick()).outcome, "COMPLETED");
    await db.backupReplication.updateMany({ where: { id }, data: { status: "PENDING" } });                // COMPLETED → PENDING
    await db.backupReplication.updateMany({ where: { id }, data: { status: "COMPLETED", lastVerifyLevel: "FULL_SHA256", attestedContentSha256: "0".repeat(64) } });
    await db.backupReplication.updateMany({ where: { id }, data: { lastVerifiedAt: new Date() } });       // legal shape, false attestation
    const seen = await transitionViolations(ctl);
    assert.deepEqual(seen, [
      "illegal transition: PENDING(0) -> UPLOADING(0)",
      "illegal transition: COMPLETED(1) -> PENDING(1)",
      "illegal transition: PENDING(1) -> COMPLETED(1)",
      "false FULL_SHA256 attestation: COMPLETED(1) -> COMPLETED(1)"
    ]);
    // Reset for later scenarios: a legal COMPLETED row, and an empty violation log.
    await seedReplicationRow(ctl, id, { status: "COMPLETED", lastVerifyLevel: "METADATA_ONLY", attestedContentSha256: null });
    await ctl.$executeRaw`DELETE FROM r2_transition_violation`;
    await assertInvariants();
  });
});

describe("fence primitives refuse stale reads (contract, defense in depth)", () => {
  test("re-key / CAS / direct claim each write nothing when the row no longer matches what the caller read", async () => {
    await assertNoPending();
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    const completed = await repOf(x);
    // A FAILED-retry re-key driven by a stale read (the row is COMPLETED now).
    await assert.rejects(fenceMod.rekeyFailedReplicationRowForRetry(db, { id: completed.id, attemptCount: completed.attemptCount }), fenceMod.StaleReplicationRowError);
    assert.deepEqual(await repOf(x), completed, "stale re-key wrote nothing");
    // A re-key whose read attempt number is out of date (FAILED, but re-attempted since).
    await seedReplicationRow(ctl, completed.id, { status: "FAILED", errorCode: "SERVER_ERROR", attemptCount: 4 });
    const failed = await repOf(x);
    await assert.rejects(fenceMod.rekeyFailedReplicationRowForRetry(db, { id: failed.id, attemptCount: 3 }), fenceMod.StaleReplicationRowError);
    assert.deepEqual(await repOf(x), failed, "attempt-mismatched re-key wrote nothing");
    // CAS with a wrong attempt / wrong status.
    await assert.rejects(fenceMod.updateReplicationRowFenced(db, { id: failed.id, status: "FAILED", attemptCount: 3 }, { status: "PENDING" }), fenceMod.StaleReplicationRowError);
    await assert.rejects(fenceMod.updateReplicationRowFenced(db, { id: failed.id, status: "RETRYABLE_FAILURE", attemptCount: 4 }, { status: "PENDING" }), fenceMod.StaleReplicationRowError);
    // The direct claim never takes an owned / terminal row, and fails on a moved read.
    await assert.rejects(fenceMod.claimReplicationRow(db, { id: failed.id, status: "UPLOADING", attemptCount: 4, uploadStartedAt: null }, new Date()), fenceMod.StaleReplicationRowError);
    await assert.rejects(fenceMod.claimReplicationRow(db, { id: failed.id, status: "PENDING", attemptCount: 4, uploadStartedAt: null }, new Date()), fenceMod.StaleReplicationRowError);
    assert.deepEqual(await repOf(x), failed, "nothing written by any stale primitive");
    // The matching read still works (re-key → new id, PENDING, attempt 0).
    const newId = await fenceMod.rekeyFailedReplicationRowForRetry(db, { id: failed.id, attemptCount: 4 });
    const rekeyed = await repOf(x);
    assert.equal(rekeyed.id, newId);
    assert.notEqual(newId, failed.id);
    assert.equal(rekeyed.status, "PENDING");
    assert.equal(rekeyed.attemptCount, 0);
    assert.equal((await tick()).outcome, "COMPLETED");
    await assertInvariants();
  });

  test("verify / reconcile first-writer-wins holds even when both writers stamp the SAME lastVerifiedAt", async () => {
    await assertNoPending();
    const x = await seedBackup();
    assert.equal((await tick()).outcome, "COMPLETED");
    // A completed upload already carries a lastVerifiedAt T (its own verify).
    const read = await repOf(x);
    assert.ok(read.lastVerifiedAt instanceof Date, "completed row has a lastVerifiedAt");
    const T = read.lastVerifiedAt as Date;
    // Two concurrent writers read the same row; both clocks yield exactly T
    // (same millisecond / clock step-back). Only the first may write.
    // Both writes have the reconcile "nothing changed" shape (only
    // lastVerifiedAt, as in reconcile.ts) so errorCode cannot be what
    // rejects the second one — only the strict lastVerifiedAt advance can.
    const expect = fenceMod.completedExpectation(read);
    await fenceMod.updateReplicationRowFenced(db, expect, { lastVerifiedAt: T });
    const afterFirst = await repOf(x);
    assert.equal(afterFirst.lastVerifiedAt?.getTime(), T.getTime() + 1, "first write moved lastVerifiedAt to read + 1 ms");
    assert.equal(afterFirst.errorCode, read.errorCode, "errorCode untouched by both writes");
    await assert.rejects(
      fenceMod.updateReplicationRowFenced(db, expect, { lastVerifiedAt: T }),
      fenceMod.StaleReplicationRowError,
      "the second writer must not match the fence"
    );
    assert.equal((await repOf(x)).lastVerifiedAt?.getTime(), T.getTime() + 1, "second write wrote nothing");
    await assertInvariants();
  });
});
