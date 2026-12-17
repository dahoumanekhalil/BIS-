// DR-RESTORE target provisioning (application level).
//
// Prepares the dedicated restore database for a Restore-from-Drive drill.
// Infrastructure (database, role, `COMMENT ON DATABASE` marker, schema
// via `prisma db push` + prisma/sql deltas) is created beforehand by the
// operator; this script only seeds what the application needs:
//
//   1. The `BackupReplicationConfig` singleton pointing at the DR folder
//      NAME + marker (folderId stays unset — discovery resolves it
//      read-only; the bootstrap script must NOT be run here because it
//      can create folders).
//   2. The DR operator account with the SAME id + e-mail as in the
//      backup (actor binding: the restore engine refuses an actor absent
//      from the source), role SUPER_ADMIN, and a fresh CSPRNG password
//      written once to a protected file. Never printed.
//   3. The storage root's `published/` + `staging/` directories.
//
// Idempotent. Never writes a Backup row. Never contacts Google Drive.
// Run (restore environment only):
//   node --env-file=C:/bis-dr-restore/.env.dr-restore --conditions=react-server --import tsx scripts/dr-restore-provision.ts

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { prisma } from "../lib/db";
import { hashPassword } from "../lib/admin/password";
import { loadBackupStorageDir } from "../lib/backup/config";
import { assertDrRestoreTarget, assertProtectedDirectory, safeErrorLabel } from "./dr-restore-guard";

assertDrRestoreTarget();

const FOLDER_NAME = process.env.DR_RESTORE_FOLDER_NAME ?? "BIS 2027 — DR Non-Production — Encrypted Backups";
const FOLDER_MARKER = "bis2027-backup-folder-v1";
const BASELINE_PATH = process.env.DR_VALIDATION_BASELINE ?? "C:\\bis-dr-nonprod\\dr-validation-baseline.json";
const PASSWORD_FILE = process.env.DR_RESTORE_OPERATOR_PASSWORD_FILE ?? "C:\\bis-dr-restore\\dr-restore-operator-password";

async function main(): Promise<void> {
  await assertDrRestoreTarget(prisma);

  const baseline = JSON.parse(await fs.readFile(BASELINE_PATH, "utf8")) as {
    operator: { email: string; role: string; createdOrUpdatedAdminId: string };
  };
  const op = baseline.operator;
  if (!/^c[a-z0-9]{24}$/.test(op.createdOrUpdatedAdminId) || op.role !== "SUPER_ADMIN") {
    throw new Error("baseline operator identity is malformed");
  }

  // 1. Replication config singleton (DR folder identity).
  await prisma.backupReplicationConfig.upsert({
    where: { id: "google_drive" },
    create: { id: "google_drive", folderName: FOLDER_NAME, folderMarker: FOLDER_MARKER },
    update: { folderName: FOLDER_NAME, folderMarker: FOLDER_MARKER }
  });

  // 2. Operator account (fixed id for actor binding).
  const existing = await prisma.adminUser.findUnique({
    where: { id: op.createdOrUpdatedAdminId },
    select: { email: true, role: true, status: true }
  });
  let created = false;
  if (!existing) {
    assertProtectedDirectory(path.dirname(PASSWORD_FILE));
    const password = randomBytes(24).toString("base64url");
    // File FIRST (exclusive create — never overwrites), account second:
    // a failure can never leave a SUPER_ADMIN whose password nobody has.
    // `mode` is ignored on Windows; protection comes from the directory
    // ACL verified above, which the file inherits.
    try {
      await fs.writeFile(PASSWORD_FILE, password + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("operator password file already exists; refusing to overwrite it");
      }
      throw err;
    }
    try {
      await prisma.adminUser.create({
        data: {
          id: op.createdOrUpdatedAdminId,
          email: op.email,
          name: "DR_RESTORE_OPERATOR",
          passwordHash: hashPassword(password),
          role: "SUPER_ADMIN",
          status: "ACTIVE"
        }
      });
    } catch (err) {
      await fs.unlink(PASSWORD_FILE).catch(() => undefined);
      throw err;
    }
    created = true;
  } else if (existing.email !== op.email || existing.role !== "SUPER_ADMIN" || existing.status !== "ACTIVE") {
    throw new Error("existing operator row does not match the baseline identity");
  }

  // 3. Storage directories.
  const storage = loadBackupStorageDir();
  for (const sub of ["published", "staging"]) {
    await fs.mkdir(path.join(storage, sub), { recursive: true, mode: 0o700 });
  }

  const counts = {
    backup: await prisma.backup.count(),
    backupReplication: await prisma.backupReplication.count(),
    adminUser: await prisma.adminUser.count(),
    event: await prisma.event.count()
  };
  process.stdout.write(
    JSON.stringify({ ok: true, operatorCreated: created, operatorId: op.createdOrUpdatedAdminId, counts }) + "\n"
  );
}

main()
  .catch((err) => {
    process.stderr.write("DR restore provisioning failed: " + safeErrorLabel(err) + "\n");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
