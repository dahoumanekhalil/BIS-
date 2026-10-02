// Remote restore — integration test of the repaired DR architecture.
//
// Run with:
//   npm run test:backup-drive-remote-restore-integration
//   (needs DATABASE_URL = the DEV database; never a DR database)
//
// AUTOMATED INTEGRATION EVIDENCE — NOT real DR evidence. Google Drive is
// replaced by the file-backed fake in `scripts/test-support/fake-drive.ts`
// (the Drive transport only: `files.get` / `files.list`, resumable upload,
// media download). Everything else is the real code path:
//
//   SOURCE  — throwaway DB `bis2027_rrit_src` (own process): DR_VALIDATION
//             dataset → runBackupDump → verifyBackup(persist) → VERIFIED →
//             replicateBackupToDrive → COMPLETED replication row.
//   DRIVE   — encrypted `.bin` + signed manifest, tagged by the uploader.
//   RESTORE — throwaway DB `bis2027_rrit_dst` (this process): marked as a
//             DR restore target, holding only the operator account and
//             the replication config — NO Backup row for the backup.
//
// Then `restoreFromDriveService` (via its Drive-transport test seam):
// discover → download to staging → verify → restore → validate the
// deterministic dataset → staging empty. Plus every refusal path, each
// proven to make zero Drive requests (or zero downloads) as appropriate
// and to leave the destination unmutated.

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Prisma, PrismaClient, type AdminRole } from "@prisma/client";

import { FakeDriveStore } from "./test-support/fake-drive";
import type { BaselineDataset } from "./dr-dataset-validation";

// ─── Fixed identities ─────────────────────────────────────────────────────

const SRC_DB = "bis2027_rrit_src";
const DST_DB = "bis2027_rrit_dst";
const RESTORE_MARKER = "bis2027-dr-restore-target-v1";
const FOLDER_NAME = "BIS 2027 — DR Non-Production — Encrypted Backups";
const FOLDER_MARKER = "bis2027-backup-folder-v1";
const PROD_DEFAULT_FOLDER_NAME = "BIS 2027 — Encrypted Backups (managed by application)";
const OPERATOR_ID = "c" + randomBytes(12).toString("hex");
const OPERATOR_EMAIL = "dr-operator@dr-nonprod.local";
const OPERATOR_PASSWORD = "rrit-" + randomBytes(12).toString("hex");
const BEARER = "rrit-fake-access-" + randomBytes(8).toString("hex");
const CANARY_CLIENT_SECRET = "rrit-canary-secret-" + randomBytes(8).toString("hex");
const CANARY_REFRESH_TOKEN = "rrit-canary-refresh-" + randomBytes(12).toString("hex");
const ENCRYPTION_KEY = randomBytes(32).toString("base64url");

// ─── Shared state ─────────────────────────────────────────────────────────

const devUrl = process.env.DATABASE_URL ?? "";
let tmp = "";
let admin: PrismaClient; // dev-server connection used only for CREATE/DROP/COMMENT DATABASE
let srcClient: PrismaClient;
let store: FakeDriveStore;
let source: {
  dataset: BaselineDataset;
  folderId: string;
  b1: { id: string; status: string; contentSha256: string; manifestSha256: string; remoteBinFileId: string; remoteManifestFileId: string };
  b2: { id: string; remoteBinFileId: string; remoteManifestFileId: string };
  b3: { id: string; remoteBinFileId: string; remoteManifestFileId: string };
  replications: Array<{ backupId: string; status: string }>;
};
let svc: typeof import("../lib/backup/replication/service");
let db: PrismaClient; // the app's shared client → restore target
let factoryCalls = 0;

const dbUrl = (name: string) => {
  const u = new URL(devUrl);
  u.pathname = `/${name}`;
  return u.toString();
};
const stagingDir = () => path.join(tmp, "dst-storage", "staging");
const publishedDir = () => path.join(tmp, "dst-storage", "published");

function driveDeps() {
  return async () => {
    factoryCalls++;
    return {
      drive: store.driveApi(),
      http: store.http(),
      accessToken: BEARER,
      folderIdFromEnv: null,
      httpTimeoutMs: 30_000
    };
  };
}

function restore(over: Partial<{ actor: { id: string; role: AdminRole }; backupId: string; phrase: string; password: string }> = {}) {
  const backupId = over.backupId ?? source.b1.id;
  return svc._restoreFromDriveServiceWithDriveDepsForTesting(
    {
      actor: over.actor ?? { id: OPERATOR_ID, role: "SUPER_ADMIN" },
      backupId,
      confirmationPhrase: over.phrase ?? `RESTORE ${backupId.slice(0, 8)}`,
      adminPassword: over.password ?? OPERATOR_PASSWORD
    },
    driveDeps()
  );
}

/** Destination state that a refused / failed remote restore must not change. */
async function destinationSnapshot() {
  return JSON.stringify({
    event: await db.event.count(),
    participant: await db.participant.count(),
    speaker: await db.speaker.count(),
    session: await db.session.count(),
    sessionSpeaker: await db.sessionSpeaker.count(),
    adminUser: await db.adminUser.count(),
    backups: (await db.backup.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((b) => b.id),
    restoreOps: await db.restoreOperation.count(),
    published: (await fs.readdir(publishedDir())).sort()
  });
}

async function assertStagingEmpty(label: string) {
  assert.deepEqual(await fs.readdir(stagingDir()), [], `${label}: staging must be empty`);
}

/** Run a refusal scenario: zero Backup materialization, staging clean. */
async function expectRefusal(
  label: string,
  call: () => ReturnType<typeof restore>,
  expect: { code?: string; outcome?: string; driveTransport?: "none" | "no-download" }
) {
  const before = await destinationSnapshot();
  factoryCalls = 0;
  store.resetCounters();
  const r = await call();
  if (expect.code) {
    assert.equal(r.ok, false, `${label}: must fail`);
    if (!r.ok) assert.equal(r.code, expect.code, label);
  } else {
    assert.equal(r.ok, true, `${label}: returns an outcome`);
    if (r.ok) assert.equal(r.outcome, expect.outcome, label);
  }
  if (expect.driveTransport === "none") {
    assert.equal(factoryCalls, 0, `${label}: no OAuth token / Drive client built`);
    assert.equal(store.counters.list + store.counters.get + store.counters.media, 0, `${label}: zero Drive requests`);
  }
  if (expect.driveTransport === "no-download") {
    assert.equal(store.counters.media, 0, `${label}: nothing downloaded`);
  }
  assert.equal(store.counters.upload, 0, `${label}: restore never uploads`);
  assert.equal(await destinationSnapshot(), before, `${label}: destination unchanged`);
  await assertStagingEmpty(label);
  return r;
}

// ─── Setup / teardown ─────────────────────────────────────────────────────

before(async () => {
  // Safety: only ever create throwaway databases on the dev server.
  const dev = new URL(devUrl);
  assert.notEqual(process.env.NODE_ENV, "production", "never in production");
  assert.ok(["localhost", "127.0.0.1"].includes(dev.hostname), "dev DB must be loopback");
  assert.notEqual(dev.port, "5433", "never run against the DR server");
  assert.equal(dev.pathname, "/getplus_summit_2026", "DATABASE_URL must be the development database");

  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bis-rrit-"));
  for (const d of ["src-storage/published", "src-storage/staging", "dst-storage/published", "dst-storage/staging", "drive"]) {
    await fs.mkdir(path.join(tmp, d), { recursive: true });
  }

  admin = new PrismaClient({ datasources: { db: { url: devUrl } } });
  for (const name of [SRC_DB, DST_DB]) {
    await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(name)} WITH (FORCE)`;
    await admin.$executeRaw`CREATE DATABASE ${Prisma.raw(name)}`;
  }
  await admin.$executeRaw`COMMENT ON DATABASE ${Prisma.raw(DST_DB)} IS ${Prisma.raw(`'${RESTORE_MARKER}'`)}`;

  // Schema: the project convention (`prisma db push`), per database.
  const prismaCli = require.resolve("prisma/build/index.js");
  for (const name of [SRC_DB, DST_DB]) {
    execFileSync(process.execPath, [prismaCli, "db", "push", "--skip-generate"], {
      env: { ...process.env, DATABASE_URL: dbUrl(name) },
      stdio: "pipe"
    });
  }

  // SOURCE phase in its own process (own shared Prisma client).
  const { hashPassword } = await import("../lib/admin/password");
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(childEnv)) if (k.startsWith("GOOGLE_DRIVE") || k === "DR_ENVIRONMENT_LABEL") delete childEnv[k];
  const out = execFileSync(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", "scripts/test-support/remote-restore-it-source.ts"],
    {
      env: {
        ...childEnv,
        DATABASE_URL: dbUrl(SRC_DB),
        BACKUP_STORAGE_DIR: path.join(tmp, "src-storage"),
        BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
        FAKE_DRIVE_DIR: path.join(tmp, "drive"),
        FAKE_DRIVE_BEARER: BEARER,
        RRIT_OPERATOR_ID: OPERATOR_ID,
        RRIT_OPERATOR_EMAIL: OPERATOR_EMAIL,
        RRIT_OPERATOR_HASH: hashPassword(OPERATOR_PASSWORD),
        RRIT_FOLDER_NAME: FOLDER_NAME,
        RRIT_FOLDER_MARKER: FOLDER_MARKER
      },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024
    }
  ).toString("utf-8");
  source = JSON.parse(out.trim().split("\n").pop()!);
  store = new FakeDriveStore(path.join(tmp, "drive"), BEARER);
  srcClient = new PrismaClient({ datasources: { db: { url: dbUrl(SRC_DB) } } });

  // RESTORE environment for THIS process, set before the app's modules load.
  process.env.DATABASE_URL = dbUrl(DST_DB);
  process.env.BACKUP_STORAGE_DIR = path.join(tmp, "dst-storage");
  process.env.BACKUP_ENCRYPTION_KEY = ENCRYPTION_KEY;
  process.env.DR_ENVIRONMENT_LABEL = "DR-RESTORE";
  process.env.GOOGLE_DRIVE_BACKUP_ENABLED = "true";
  process.env.GOOGLE_DRIVE_AUTH_MODE = "oauth_refresh_token";
  process.env.GOOGLE_DRIVE_CLIENT_ID = "rrit-fake-client-id.apps.example";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = CANARY_CLIENT_SECRET;
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = CANARY_REFRESH_TOKEN;
  delete process.env.GOOGLE_DRIVE_FOLDER_ID;

  svc = await import("../lib/backup/replication/service");
  (await import("../lib/backup/replication/config"))._resetGoogleDriveConfigCache();
  db = (await import("../lib/db")).prisma as unknown as PrismaClient;

  // Restore target holds only what an operator provisions: the operator
  // account (actor binding / re-auth) and the replication config row.
  await db.adminUser.create({
    data: {
      id: OPERATOR_ID,
      email: OPERATOR_EMAIL,
      name: "DR_VALIDATION_OPERATOR",
      passwordHash: hashPassword(OPERATOR_PASSWORD),
      role: "SUPER_ADMIN",
      status: "ACTIVE"
    }
  });
  await db.backupReplicationConfig.create({
    data: { id: "google_drive", folderName: FOLDER_NAME, folderMarker: FOLDER_MARKER }
  });
});

after(async () => {
  await db?.$disconnect().catch(() => undefined);
  await srcClient?.$disconnect().catch(() => undefined);
  if (admin) {
    for (const name of [SRC_DB, DST_DB]) {
      await admin.$executeRaw`DROP DATABASE IF EXISTS ${Prisma.raw(name)} WITH (FORCE)`.catch(() => undefined);
    }
    await admin.$disconnect();
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

// ─── Preconditions ────────────────────────────────────────────────────────

describe("preconditions — the real W.2 shape", () => {
  test("source holds a VERIFIED backup + COMPLETED replication; Drive holds .bin + manifest", async () => {
    assert.equal(source.b1.status, "VERIFIED");
    assert.ok(source.replications.every((r) => r.status === "COMPLETED"));
    const files = store.load().files.filter((f) => f.appProperties.backupId === source.b1.id);
    assert.deepEqual(files.map((f) => f.appProperties.artifact).sort(), ["bin", "manifest"]);
  });

  test("restore target holds NO Backup / BackupReplication row and no business data", async () => {
    assert.equal(await db.backup.count(), 0);
    assert.equal(await db.backupReplication.count(), 0);
    assert.equal(await db.event.count(), 0);
    assert.equal((await db.backupReplicationConfig.findUniqueOrThrow({ where: { id: "google_drive" } })).folderId, null);
  });
});

// ─── I. Target isolation ──────────────────────────────────────────────────

describe("I — restore-target isolation (refused before any Drive request)", () => {
  test("wrong environment label → RESTORE_TARGET_REFUSED", async () => {
    process.env.DR_ENVIRONMENT_LABEL = "DR-NONPROD";
    try {
      await expectRefusal("label", () => restore(), { code: "RESTORE_TARGET_REFUSED", driveTransport: "none" });
    } finally {
      process.env.DR_ENVIRONMENT_LABEL = "DR-RESTORE";
    }
  });

  test("database without the server-side restore-target marker → RESTORE_TARGET_REFUSED", async () => {
    await admin.$executeRaw`COMMENT ON DATABASE ${Prisma.raw(DST_DB)} IS NULL`;
    try {
      await expectRefusal("marker", () => restore(), { code: "RESTORE_TARGET_REFUSED", driveTransport: "none" });
    } finally {
      await admin.$executeRaw`COMMENT ON DATABASE ${Prisma.raw(DST_DB)} IS ${Prisma.raw(`'${RESTORE_MARKER}'`)}`;
    }
  });

  test("development / source databases are refused even with the label set", async () => {
    const { checkRemoteRestoreTarget } = await import("../lib/backup/replication/restore-target");
    assert.deepEqual(await checkRemoteRestoreTarget(admin), { ok: false, reason: "DENYLISTED_DATABASE" });
    assert.deepEqual(await checkRemoteRestoreTarget(srcClient), { ok: false, reason: "MARKER_MISSING" });
    assert.deepEqual(await checkRemoteRestoreTarget(db), { ok: true, database: DST_DB });
  });
});

// ─── J / K / L / P. Authorization chain ───────────────────────────────────

describe("J/K/L/P — two-key RBAC, re-auth and actor binding precede Drive I/O", () => {
  test("J: missing backup.replication.restore (ADMIN) → UNAUTHORIZED, zero Drive requests", async () => {
    await expectRefusal("J", () => restore({ actor: { id: OPERATOR_ID, role: "ADMIN" } }), {
      code: "UNAUTHORIZED",
      driveTransport: "none"
    });
  });

  test("K: replication.restore granted but backup.restore missing → UNAUTHORIZED, zero Drive requests", async () => {
    await db.rolePermissionOverride.create({
      data: { role: "ADMIN", permission: "backup.replication.restore", granted: true }
    });
    try {
      await expectRefusal("K", () => restore({ actor: { id: OPERATOR_ID, role: "ADMIN" } }), {
        code: "UNAUTHORIZED",
        driveTransport: "none"
      });
    } finally {
      await db.rolePermissionOverride.deleteMany({ where: { role: "ADMIN" } });
    }
  });

  test("L: wrong password / wrong phrase → CONFIRMATION_INVALID, zero Drive requests", async () => {
    await expectRefusal("L-password", () => restore({ password: "not-the-password" }), {
      code: "CONFIRMATION_INVALID",
      driveTransport: "none"
    });
    await expectRefusal("L-phrase", () => restore({ phrase: "RESTORE wrong123" }), {
      code: "CONFIRMATION_INVALID",
      driveTransport: "none"
    });
  });

  test("L: re-auth failures on a target are throttled per actor (5) and audited; then RATE_LIMITED even with the right password", async () => {
    const { adminReauthKey, reset } = await import("../lib/rate-limit");
    reset(adminReauthKey(OPERATOR_ID)); // the previous test left 2 failures in the shared bucket
    try {
      for (let i = 0; i < 5; i++) {
        const r = await expectRefusal(`throttle-${i}`, () => restore({ password: "wrong-" + i }), {
          code: "CONFIRMATION_INVALID",
          driveTransport: "none"
        });
        const rows = await db.auditLog.findMany({ where: { action: "backup.replication.restore.reauth_failed" } });
        assert.ok(rows.some((a) => (a.meta as { operationId?: string }).operationId === r.operationId));
      }
      await expectRefusal("throttle-blocked", () => restore(), { code: "RATE_LIMITED", driveTransport: "none" });
    } finally {
      reset(adminReauthKey(OPERATOR_ID));
    }
  });

  test("P: an actor id that is not an active admin of the target → UNAUTHORIZED, zero Drive requests", async () => {
    await expectRefusal("P-unknown", () => restore({ actor: { id: "c" + randomBytes(12).toString("hex"), role: "SUPER_ADMIN" } }), {
      code: "UNAUTHORIZED",
      driveTransport: "none"
    });
  });
});

// ─── C–H. Discovery ───────────────────────────────────────────────────────

describe("C–H — remote discovery fails closed", () => {
  test("C/D: missing ciphertext or manifest → REMOTE_NOT_FOUND, nothing downloaded", async () => {
    for (const fileId of [source.b1.remoteBinFileId, source.b1.remoteManifestFileId]) {
      store.update(fileId, { trashed: true });
      try {
        await expectRefusal(`missing ${fileId}`, () => restore(), { outcome: "REMOTE_NOT_FOUND", driveTransport: "no-download" });
      } finally {
        store.update(fileId, { trashed: false });
      }
    }
  });

  test("E/F: duplicate ciphertext or manifest → REMOTE_AMBIGUOUS, nothing downloaded", async () => {
    for (const fileId of [source.b1.remoteBinFileId, source.b1.remoteManifestFileId]) {
      const dup = store.duplicate(fileId);
      try {
        await expectRefusal(`duplicate ${fileId}`, () => restore(), { outcome: "REMOTE_AMBIGUOUS", driveTransport: "no-download" });
      } finally {
        store.remove(dup);
      }
    }
  });

  test("G: artifact identity mismatch (name / MIME) → REMOTE_IDENTITY_MISMATCH, nothing downloaded", async () => {
    const before = store.update(source.b1.remoteBinFileId, { name: "renamed.bin" });
    try {
      await expectRefusal("G-name", () => restore(), { outcome: "REMOTE_IDENTITY_MISMATCH", driveTransport: "no-download" });
    } finally {
      store.update(source.b1.remoteBinFileId, { name: before.name });
    }
    const m = store.update(source.b1.remoteManifestFileId, { mimeType: "text/plain" });
    try {
      await expectRefusal("G-mime", () => restore(), { outcome: "REMOTE_IDENTITY_MISMATCH", driveTransport: "no-download" });
    } finally {
      store.update(source.b1.remoteManifestFileId, { mimeType: m.mimeType });
    }
  });

  test("G: ciphertext / manifest belonging to another backup → VERIFY_FAILED (cryptographic id binding)", async () => {
    for (const [mine, theirs] of [
      [source.b1.remoteManifestFileId, source.b2.remoteManifestFileId],
      [source.b1.remoteBinFileId, source.b2.remoteBinFileId]
    ] as const) {
      const original = store.readBlob(mine);
      store.writeBlob(mine, store.readBlob(theirs));
      try {
        await expectRefusal(`swap ${mine}`, () => restore(), { outcome: "VERIFY_FAILED" });
      } finally {
        store.writeBlob(mine, original);
      }
    }
  });

  test("H: artifacts outside the app folder → REMOTE_NOT_FOUND", async () => {
    const elsewhere = store.addFolder("unrelated", null);
    const before = store.update(source.b1.remoteBinFileId, { parents: [elsewhere] });
    try {
      await expectRefusal("H-parent", () => restore(), { outcome: "REMOTE_NOT_FOUND", driveTransport: "no-download" });
    } finally {
      store.update(source.b1.remoteBinFileId, { parents: before.parents });
      store.remove(elsewhere);
    }
  });

  test("H: marked folder whose name is not the target's configured folder (e.g. production) → CONFIGURATION_ERROR", async () => {
    await db.backupReplicationConfig.update({ where: { id: "google_drive" }, data: { folderName: PROD_DEFAULT_FOLDER_NAME } });
    try {
      await expectRefusal("H-name", () => restore(), { code: "CONFIGURATION_ERROR", driveTransport: "no-download" });
    } finally {
      await db.backupReplicationConfig.update({ where: { id: "google_drive" }, data: { folderName: FOLDER_NAME } });
    }
  });

  test("H: two marked folders → CONFIGURATION_ERROR (never guesses)", async () => {
    const dup = store.addFolder(FOLDER_NAME, FOLDER_MARKER);
    try {
      await expectRefusal("H-dup", () => restore(), { code: "CONFIGURATION_ERROR", driveTransport: "no-download" });
    } finally {
      store.remove(dup);
    }
  });

  test("H: configured folder id that lacks the app marker → CONFIGURATION_ERROR", async () => {
    const stray = store.addFolder(FOLDER_NAME, null);
    await db.backupReplicationConfig.update({ where: { id: "google_drive" }, data: { folderId: stray } });
    try {
      await expectRefusal("H-unmarked", () => restore(), { code: "CONFIGURATION_ERROR", driveTransport: "no-download" });
    } finally {
      await db.backupReplicationConfig.update({ where: { id: "google_drive" }, data: { folderId: null } });
      store.remove(stray);
    }
  });
});

// ─── M / N / Q. Verification + transport failures ─────────────────────────

describe("M/N/Q — verification and Drive failures never mutate the destination", () => {
  test("M: tampered ciphertext → VERIFY_FAILED, no Backup row, staging clean", async () => {
    const original = store.readBlob(source.b1.remoteBinFileId);
    const tampered = Buffer.from(original);
    tampered[Math.floor(tampered.length / 2)] ^= 0x01;
    store.writeBlob(source.b1.remoteBinFileId, tampered);
    try {
      await expectRefusal("M", () => restore(), { outcome: "VERIFY_FAILED" });
    } finally {
      store.writeBlob(source.b1.remoteBinFileId, original);
    }
  });

  test("N: genuine backup for a different schema → SCHEMA_INCOMPATIBLE, nothing materialized", async () => {
    await expectRefusal("N", () => restore({ backupId: source.b3.id }), { outcome: "SCHEMA_INCOMPATIBLE" });
  });

  test("Q: Drive API failure during discovery → REPLICATION_ERROR; during download → DOWNLOAD_FAILED", async () => {
    store.setFault("list", 503);
    try {
      await expectRefusal("Q-list", () => restore(), { code: "REPLICATION_ERROR", driveTransport: "no-download" });
    } finally {
      store.setFault("list", null);
    }
    store.setFault("media", 503);
    try {
      await expectRefusal("Q-media", () => restore(), { outcome: "DOWNLOAD_FAILED" });
    } finally {
      store.setFault("media", null);
    }
  });
});

// ─── Concurrency ──────────────────────────────────────────────────────────

describe("single-flight — one remote restore at a time per process", () => {
  test("a second request while one is in its Drive phase → STATE_CONFLICT", async () => {
    store.update(source.b1.remoteBinFileId, { trashed: true }); // first call ends at REMOTE_NOT_FOUND
    store.listLatencyMs = 400;
    try {
      const [a, b] = await Promise.all([restore(), new Promise((r) => setTimeout(r, 50)).then(() => restore())]);
      const results = [a, b].map((r) => (r.ok ? r.outcome : r.code)).sort();
      assert.deepEqual(results, ["REMOTE_NOT_FOUND", "STATE_CONFLICT"]);
      const second = await restore();
      assert.equal(second.ok && second.outcome, "REMOTE_NOT_FOUND", "the in-flight flag is released");
    } finally {
      store.listLatencyMs = 0;
      store.update(source.b1.remoteBinFileId, { trashed: false });
    }
    await assertStagingEmpty("single-flight");
  });
});

// ─── P. A different actor cannot complete the restore ─────────────────────

describe("P — actor binding through the restore engine", () => {
  test("a valid admin of the target who is absent from the source backup cannot complete it", async () => {
    const { hashPassword } = await import("../lib/admin/password");
    const otherPassword = "rrit-other-" + randomBytes(8).toString("hex");
    const other = await db.adminUser.create({
      data: {
        email: `rrit-other-${randomBytes(4).toString("hex")}@dr-restore.local`,
        name: "RRIT other admin",
        passwordHash: hashPassword(otherPassword),
        role: "SUPER_ADMIN",
        status: "ACTIVE"
      }
    });
    const businessBefore = [await db.event.count(), await db.participant.count(), await db.speaker.count()];
    const r = await restore({ actor: { id: other.id, role: "SUPER_ADMIN" }, password: otherPassword });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.outcome, "RESTORE_FAILED", "runRestore refuses ACTOR_NOT_IN_SOURCE");
    assert.deepEqual([await db.event.count(), await db.participant.count(), await db.speaker.count()], businessBefore, "no data applied");
    const op = await db.restoreOperation.findFirstOrThrow({ where: { backupId: source.b1.id } });
    assert.equal(op.status, "FAILED");
    await assertStagingEmpty("P-other");
    const { checkRemoteRestoreTarget } = await import("../lib/backup/replication/restore-target");
    assert.equal((await checkRemoteRestoreTarget(db)).ok, true, "a FAILED restore keeps the target marker");

    // Reset the target to "fresh" for the success scenario: drop the
    // verified local copy + safety backup that the failed attempt left.
    const leftovers = await db.backup.findMany({ select: { id: true } });
    await db.restoreOperation.deleteMany({});
    await db.backup.deleteMany({});
    for (const name of await fs.readdir(publishedDir())) await fs.rm(path.join(publishedDir(), name));
    assert.ok(leftovers.some((b) => b.id === source.b1.id), "the verified copy had been materialized");
    await db.adminUser.delete({ where: { id: other.id } });
  });
});

// ─── A / R / O / B. Success ───────────────────────────────────────────────

describe("A/R/O/B — fresh target restores from Drive artifacts alone", () => {
  test("A+R: no local Backup row → restore succeeds; deterministic dataset matches exactly; staging empty", async () => {
    assert.equal(await db.backup.count(), 0, "precondition: no local Backup row");
    factoryCalls = 0;
    store.resetCounters();
    const r = await restore();
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.outcome, "OK");
    assert.ok(r.restoreOperationId);
    assert.equal(r.targetMarkerCleared, true, "result tells the operator the marker was cleared");
    assert.equal(factoryCalls, 1);
    assert.equal(store.counters.media, 2, "exactly the .bin + manifest downloaded");
    assert.equal(store.counters.upload, 0);
    await assertStagingEmpty("success");

    const { validateDeterministicDataset } = await import("./dr-dataset-validation");
    const v = await validateDeterministicDataset(db, source.dataset, { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "SUPER_ADMIN" });
    assert.ok(v.ok, JSON.stringify(v.checks));

    const op = await db.restoreOperation.findUniqueOrThrow({ where: { id: r.restoreOperationId! } });
    assert.equal(op.status, "COMPLETED");
    assert.equal(op.backupId, source.b1.id);
    const local = await db.backup.findUniqueOrThrow({ where: { id: source.b1.id } });
    assert.equal(local.contentSha256, source.b1.contentSha256, "materialized from the authenticated manifest");
    assert.equal(local.manifestSha256, source.b1.manifestSha256);
    const success = await db.auditLog.findFirstOrThrow({ where: { action: "backup.replication.restore.success" } });
    assert.equal((success.meta as { targetMarkerCleared?: string }).targetMarkerCleared, "yes");
    const { checkRemoteRestoreTarget } = await import("../lib/backup/replication/restore-target");
    assert.deepEqual(await checkRemoteRestoreTarget(db), { ok: false, reason: "MARKER_MISSING" }, "single-use marker cleared");
  });

  test("source is untouched: its Backup stays VERIFIED and its replication COMPLETED", async () => {
    const b = await srcClient.backup.findUniqueOrThrow({ where: { id: source.b1.id } });
    assert.equal(b.status, "VERIFIED");
    assert.equal(b.contentSha256, source.b1.contentSha256);
    const rep = await srcClient.backupReplication.findFirstOrThrow({ where: { backupId: source.b1.id } });
    assert.equal(rep.status, "COMPLETED");
    assert.equal(await srcClient.participant.count(), 7);
  });

  test("after success the recovered DB is no longer a restore target → RESTORE_TARGET_REFUSED, zero Drive requests", async () => {
    await expectRefusal("post-success", () => restore(), { code: "RESTORE_TARGET_REFUSED", driveTransport: "none" });
  });

  test("B: deliberately re-marked, but the local Backup row exists → REFUSED_LOCAL_ALREADY_PRESENT, zero Drive requests", async () => {
    await admin.$executeRaw`COMMENT ON DATABASE ${Prisma.raw(DST_DB)} IS ${Prisma.raw(`'${RESTORE_MARKER}'`)}`;
    await expectRefusal("B", () => restore(), { outcome: "REFUSED_LOCAL_ALREADY_PRESENT", driveTransport: "none" });
  });

  test("hygiene: no credential canary in any audit row of the restore target", async () => {
    const blob = JSON.stringify(await db.auditLog.findMany({ select: { action: true, meta: true, entityId: true } }));
    for (const needle of [CANARY_CLIENT_SECRET, CANARY_REFRESH_TOKEN, BEARER, ENCRYPTION_KEY, OPERATOR_PASSWORD, "Bearer "]) {
      assert.ok(!blob.includes(needle), "audit rows must not contain a credential");
    }
  });
});
