// Unit tests — remote backup discovery (`lib/backup/replication/remote-discovery.ts`).
//
// Run with:
//   npm run test:backup-drive-remote-discovery
//
// No database. Drive is the file-backed fake from
// `scripts/test-support/fake-drive.ts`; artifacts are tagged exactly as
// the uploader tags them. Proves: exactly-one matching per artifact,
// folder identity (marker + configured name), scoping to the app folder,
// read-only behaviour (never creates anything), and unsafe-input refusal
// before any Drive request.

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverRemoteBackup } from "../lib/backup/replication/remote-discovery";
import { GoogleDriveOperationError } from "../lib/backup/replication/errors";
import {
  APP_PROPERTY_ARTIFACT,
  APP_PROPERTY_BACKUP_ID,
  BIN_MIME_TYPE,
  MANIFEST_MIME_TYPE,
  remoteBinFileName,
  remoteManifestFileName
} from "../lib/backup/replication/uploader";
import { FakeDriveStore, FAKE_FOLDER_MIME } from "./test-support/fake-drive";

const NAME = "BIS 2027 — DR Non-Production — Encrypted Backups";
const MARKER = "bis2027-backup-folder-v1";
const BACKUP_ID = "cdiscoverytest0000000001x";
const BEARER = "discovery-fake-bearer";

let dir = "";
let store: FakeDriveStore;
let folderId = "";
let binId = "";
let manifestId = "";

function addArtifact(artifact: "bin" | "manifest", over: Partial<{ backupId: string; parents: string[]; name: string; mimeType: string }> = {}): string {
  const s = store.load();
  const id = store.newId();
  const backupId = over.backupId ?? BACKUP_ID;
  s.files.push({
    id,
    name: over.name ?? (artifact === "bin" ? remoteBinFileName(backupId) : remoteManifestFileName(backupId)),
    mimeType: over.mimeType ?? (artifact === "bin" ? BIN_MIME_TYPE : MANIFEST_MIME_TYPE),
    parents: over.parents ?? [folderId],
    appProperties: { [APP_PROPERTY_BACKUP_ID]: backupId, [APP_PROPERTY_ARTIFACT]: artifact },
    trashed: false,
    size: 10,
    md5Checksum: "0".repeat(32)
  });
  store.save(s);
  store.writeBlob(id, Buffer.alloc(10));
  return id;
}

const input = (over: Partial<Parameters<typeof discoverRemoteBackup>[0]> = {}) => ({
  drive: store.driveApi(),
  folderIdFromEnv: null,
  dbFolderId: null,
  folderMarker: MARKER,
  expectedFolderName: NAME,
  ...over
});

async function expectConfigError(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (e: unknown) => e instanceof GoogleDriveOperationError && e.code === "CONFIGURATION_ERROR" && re.test(e.message));
}

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bis-discovery-"));
  store = new FakeDriveStore(dir, BEARER);
  folderId = store.addFolder(NAME, MARKER);
  binId = addArtifact("bin");
  manifestId = addArtifact("manifest");
});
after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("discoverRemoteBackup — happy path", () => {
  test("finds exactly one ciphertext + one manifest in the marker folder (marker discovery)", async () => {
    const r = await discoverRemoteBackup(input(), BACKUP_ID);
    assert.equal(r.outcome, "FOUND");
    if (r.outcome !== "FOUND") return;
    assert.deepEqual(r.backup, {
      backupId: BACKUP_ID,
      folderId,
      folderSource: "marker",
      remoteBinFileId: binId,
      remoteManifestFileId: manifestId
    });
  });

  test("adopts a DB-configured folder id only after the marker + name recheck", async () => {
    const r = await discoverRemoteBackup(input({ dbFolderId: folderId }), BACKUP_ID);
    assert.equal(r.outcome, "FOUND");
    if (r.outcome === "FOUND") assert.equal(r.backup.folderSource, "db");
  });

  test("is read-only: never uploads or creates a file/folder", async () => {
    const before = store.load().files.length;
    store.resetCounters();
    await discoverRemoteBackup(input(), BACKUP_ID);
    assert.equal(store.counters.upload, 0);
    assert.equal(store.counters.media, 0);
    assert.equal(store.load().files.length, before);
  });
});

describe("discoverRemoteBackup — artifact refusals", () => {
  test("missing ciphertext / manifest → NOT_FOUND naming the artifact", async () => {
    for (const [id, artifact] of [[binId, "bin"], [manifestId, "manifest"]] as const) {
      store.update(id, { trashed: true });
      try {
        assert.deepEqual(await discoverRemoteBackup(input(), BACKUP_ID), { outcome: "NOT_FOUND", artifact });
      } finally {
        store.update(id, { trashed: false });
      }
    }
  });

  test("duplicate ciphertext / manifest → AMBIGUOUS", async () => {
    for (const [id, artifact] of [[binId, "bin"], [manifestId, "manifest"]] as const) {
      const dup = store.duplicate(id);
      try {
        assert.deepEqual(await discoverRemoteBackup(input(), BACKUP_ID), { outcome: "AMBIGUOUS", artifact });
      } finally {
        store.remove(dup);
      }
    }
  });

  test("wrong name or MIME type on a tagged file → IDENTITY_MISMATCH", async () => {
    const b = store.update(binId, { name: remoteBinFileName("cotherbackup00000000000x1") });
    try {
      assert.deepEqual(await discoverRemoteBackup(input(), BACKUP_ID), { outcome: "IDENTITY_MISMATCH", artifact: "bin" });
    } finally {
      store.update(binId, { name: b.name });
    }
    const m = store.update(manifestId, { mimeType: "application/octet-stream" });
    try {
      assert.deepEqual(await discoverRemoteBackup(input(), BACKUP_ID), { outcome: "IDENTITY_MISMATCH", artifact: "manifest" });
    } finally {
      store.update(manifestId, { mimeType: m.mimeType });
    }
  });

  test("artifacts of ANOTHER backup id are never matched", async () => {
    const other = "cotherbackup00000000000x2";
    addArtifact("bin", { backupId: other });
    addArtifact("manifest", { backupId: other });
    const r = await discoverRemoteBackup(input(), BACKUP_ID);
    assert.equal(r.outcome, "FOUND");
    if (r.outcome === "FOUND") assert.deepEqual([r.backup.remoteBinFileId, r.backup.remoteManifestFileId], [binId, manifestId]);
  });

  test("tagged files outside the app folder are invisible (scoped search)", async () => {
    const elsewhere = store.addFolder("elsewhere", null);
    const b = store.update(binId, { parents: [elsewhere] });
    try {
      assert.deepEqual(await discoverRemoteBackup(input(), BACKUP_ID), { outcome: "NOT_FOUND", artifact: "bin" });
    } finally {
      store.update(binId, { parents: b.parents });
      store.remove(elsewhere);
    }
  });
});

describe("discoverRemoteBackup — folder identity refusals", () => {
  test("no marked folder → CONFIGURATION_ERROR (NOT_BOOTSTRAPPED), nothing created", async () => {
    const f = store.update(folderId, { appProperties: {} });
    try {
      const before = store.load().files.length;
      await expectConfigError(discoverRemoteBackup(input(), BACKUP_ID), /NOT_BOOTSTRAPPED/);
      assert.equal(store.load().files.length, before);
    } finally {
      store.update(folderId, { appProperties: f.appProperties });
    }
  });

  test("two marked folders → CONFIGURATION_ERROR (DUPLICATE_FOLDER_DETECTED)", async () => {
    const dup = store.addFolder(NAME, MARKER);
    try {
      await expectConfigError(discoverRemoteBackup(input(), BACKUP_ID), /DUPLICATE_FOLDER_DETECTED/);
    } finally {
      store.remove(dup);
    }
  });

  test("marked folder with a different name (e.g. production) → FOLDER_IDENTITY_MISMATCH", async () => {
    await expectConfigError(
      discoverRemoteBackup(input({ expectedFolderName: "BIS 2027 — Encrypted Backups (managed by application)" }), BACKUP_ID),
      /FOLDER_IDENTITY_MISMATCH/
    );
  });

  test("env / DB folder id pointing at an unmarked or non-folder object → refused", async () => {
    const stray = store.addFolder(NAME, null);
    try {
      await expectConfigError(discoverRemoteBackup(input({ folderIdFromEnv: stray }), BACKUP_ID), /adoption refused/);
      await expectConfigError(discoverRemoteBackup(input({ dbFolderId: binId }), BACKUP_ID), /non-folder/);
    } finally {
      store.remove(stray);
    }
    assert.equal(FAKE_FOLDER_MIME, "application/vnd.google-apps.folder");
  });
});

describe("discoverRemoteBackup — input safety + transport errors", () => {
  test("unsafe backupId (Drive q-injection) or missing folderName → refused before any Drive request", async () => {
    store.resetCounters();
    await expectConfigError(discoverRemoteBackup(input(), "x' or name contains '"), /defensive slug check/);
    await expectConfigError(discoverRemoteBackup(input({ expectedFolderName: "" }), BACKUP_ID), /folderName/);
    assert.equal(store.counters.list + store.counters.get, 0);
  });

  test("Drive 503 → classified, retryable GoogleDriveOperationError (no raw response bytes)", async () => {
    store.setFault("list", 503);
    try {
      await assert.rejects(discoverRemoteBackup(input(), BACKUP_ID), (e: unknown) =>
        e instanceof GoogleDriveOperationError && e.code !== "CONFIGURATION_ERROR" && !/fake drive/.test(e.message));
    } finally {
      store.setFault("list", null);
    }
  });
});
