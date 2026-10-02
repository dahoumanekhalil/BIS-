// TEST SUPPORT ONLY — SOURCE phase of the remote-restore integration test
// (`scripts/backup-drive-remote-restore-integration.test.ts`).
//
// Runs as its own process so the app's shared Prisma client points at
// the throwaway SOURCE database. Seeds the DR_VALIDATION_V1-shaped
// dataset, then uses the REAL pipeline — `runBackupDump`, `verifyBackup`
// (persisted), `replicateBackupToDrive` — against the file-backed fake
// Drive. Produces:
//   B1 — the backup to recover;
//   B2 — a second genuine backup (for identity-swap scenarios);
//   B3 — a genuine backup dumped against a different schema text.
// Prints one JSON line of non-secret identifiers on stdout.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { prisma } from "../../lib/db";
import { runBackupDump } from "../../lib/backup/dump";
import { verifyBackup } from "../../lib/backup/verify";
import { defaultFileReader, replicateBackupToDrive } from "../../lib/backup/replication/uploader";
import { FakeDriveStore } from "./fake-drive";
import { seedDrValidationDataset } from "./dr-dataset";

const SOURCE_DB = "bis2027_rrit_src";

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

async function main(): Promise<void> {
  // Refuse anything but the throwaway source database on a non-DR port.
  const url = new URL(env("DATABASE_URL"));
  if (url.pathname !== `/${SOURCE_DB}` || url.port === "5433" ||
      !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("refusing: not the integration-test source database");
  }
  const [row] = await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
  if (row?.db !== SOURCE_DB) throw new Error("refusing: server reports a different database");

  const store = new FakeDriveStore(env("FAKE_DRIVE_DIR"), env("FAKE_DRIVE_BEARER"));
  const dataset = await seedDrValidationDataset(prisma, {
    id: env("RRIT_OPERATOR_ID"),
    email: env("RRIT_OPERATOR_EMAIL"),
    passwordHash: env("RRIT_OPERATOR_HASH")
  });

  const folderName = env("RRIT_FOLDER_NAME");
  const folderMarker = env("RRIT_FOLDER_MARKER");
  const folderId = store.addFolder(folderName, folderMarker);
  await prisma.backupReplicationConfig.upsert({
    where: { id: "google_drive" },
    create: { id: "google_drive", folderName, folderMarker, folderId, bootstrappedAt: new Date() },
    update: { folderName, folderMarker, folderId, bootstrappedAt: new Date() }
  });

  const storageDir = env("BACKUP_STORAGE_DIR");
  const makeBackup = async () => {
    const dump = await runBackupDump({ kind: "MANUAL", createdById: null, client: prisma });
    const v = await verifyBackup({ backupId: dump.backupId, client: prisma, persist: true });
    if (v.outcome !== "VERIFIED") throw new Error(`source verify failed: ${v.code}`);
    const rep = await replicateBackupToDrive(dump.backupId, {
      prisma,
      drive: store.driveApi(),
      http: store.http(),
      accessToken: env("FAKE_DRIVE_BEARER"),
      folderId,
      storageDir,
      files: defaultFileReader(),
      now: () => new Date(),
      chunkBytes: 256 * 1024,
      httpTimeoutMs: 30_000
    });
    if (rep.outcome !== "COMPLETED") throw new Error(`replication outcome ${rep.outcome}`);
    const row = await prisma.backup.findUniqueOrThrow({
      where: { id: dump.backupId },
      select: { status: true, contentSha256: true, manifestSha256: true }
    });
    return {
      id: dump.backupId,
      status: row.status,
      schemaCompatible: v.schemaCompatible === true,
      contentSha256: row.contentSha256,
      manifestSha256: row.manifestSha256,
      remoteBinFileId: rep.remoteBinFileId,
      remoteManifestFileId: rep.remoteManifestFileId
    };
  };

  const b1 = await makeBackup();
  const b2 = await makeBackup();

  // B3: dump while `<cwd>/prisma/schema.prisma` is a modified copy.
  const realCwd = process.cwd();
  const foreignCwd = await fs.mkdtemp(path.join(os.tmpdir(), "bis-rrit-foreign-"));
  await fs.mkdir(path.join(foreignCwd, "prisma"));
  const schema = await fs.readFile(path.join(realCwd, "prisma", "schema.prisma"), "utf8");
  await fs.writeFile(path.join(foreignCwd, "prisma", "schema.prisma"), schema + "\n// foreign-schema fixture\n");
  let b3;
  process.chdir(foreignCwd);
  try {
    const dump = await runBackupDump({ kind: "MANUAL", createdById: null, client: prisma });
    process.chdir(realCwd);
    const v = await verifyBackup({ backupId: dump.backupId, client: prisma, persist: true });
    if (v.outcome !== "VERIFIED" || v.schemaCompatible !== false) {
      throw new Error("B3 must verify yet be schema-incompatible");
    }
    const rep = await replicateBackupToDrive(dump.backupId, {
      prisma, drive: store.driveApi(), http: store.http(), accessToken: env("FAKE_DRIVE_BEARER"),
      folderId, storageDir, files: defaultFileReader(), now: () => new Date(),
      chunkBytes: 256 * 1024, httpTimeoutMs: 30_000
    });
    if (rep.outcome !== "COMPLETED") throw new Error(`B3 replication outcome ${rep.outcome}`);
    b3 = { id: dump.backupId, remoteBinFileId: rep.remoteBinFileId, remoteManifestFileId: rep.remoteManifestFileId };
  } finally {
    process.chdir(realCwd);
    await fs.rm(foreignCwd, { recursive: true, force: true });
  }

  const replications = await prisma.backupReplication.findMany({ select: { backupId: true, status: true } });
  process.stdout.write(
    JSON.stringify({ dataset, folderId, b1, b2, b3, replications }) + "\n"
  );
}

main()
  .catch((err) => {
    process.stderr.write("source phase failed: " + (err instanceof Error ? err.message : "unknown") + "\n");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
