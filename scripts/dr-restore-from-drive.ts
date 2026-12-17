// W.2 driver — Restore-from-Drive into the dedicated DR-RESTORE target.
//
// Calls the real `restoreFromDriveService` (the same entry point as the
// admin action): two-key RBAC, phrase + password re-auth, restore-target
// guard, Drive discovery, download to staging, verification, then the
// existing `runRestore` engine. Nothing is bypassed.
//
//   node --env-file=C:/bis-dr-restore/.env.dr-restore --conditions=react-server --import tsx \
//     scripts/dr-restore-from-drive.ts --backup-id <id> --confirm "RESTORE <first 8 chars>"
//
// The confirmation phrase must be typed by the operator (it is not
// derived here). The operator password is read from the protected file
// (never argv, never printed). Output: categorical outcome + ids only.

import { promises as fs } from "node:fs";

import { prisma } from "../lib/db";
import { restoreFromDriveService } from "../lib/backup/replication/service";
import { assertDrRestoreTarget, safeErrorLabel } from "./dr-restore-guard";

assertDrRestoreTarget();

const BASELINE_PATH = process.env.DR_VALIDATION_BASELINE ?? "C:\\bis-dr-nonprod\\dr-validation-baseline.json";
const PASSWORD_FILE = process.env.DR_RESTORE_OPERATOR_PASSWORD_FILE ?? "C:\\bis-dr-restore\\dr-restore-operator-password";

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

async function main(): Promise<void> {
  await assertDrRestoreTarget(prisma);
  const backupId = arg("--backup-id");
  const confirmationPhrase = arg("--confirm");
  if (!/^c[a-z0-9]{24}$/.test(backupId)) throw new Error("backup id is malformed");

  const baseline = JSON.parse(await fs.readFile(BASELINE_PATH, "utf8")) as {
    operator: { createdOrUpdatedAdminId: string };
  };
  const actorRow = await prisma.adminUser.findUnique({
    where: { id: baseline.operator.createdOrUpdatedAdminId },
    select: { id: true, role: true, status: true }
  });
  if (!actorRow || actorRow.status !== "ACTIVE") throw new Error("DR operator account missing or inactive");
  const adminPassword = (await fs.readFile(PASSWORD_FILE, "utf8")).trim();

  const r = await restoreFromDriveService({
    actor: { id: actorRow.id, role: actorRow.role },
    backupId,
    confirmationPhrase,
    adminPassword
  });
  process.stdout.write(
    JSON.stringify(
      r.ok
        ? {
            ok: true,
            outcome: r.outcome,
            operationId: r.operationId,
            restoreOperationId: r.restoreOperationId ?? null,
            targetMarkerCleared: r.targetMarkerCleared ?? null
          }
        : { ok: false, code: r.code, operationId: r.operationId }
    ) + "\n"
  );
  if (!r.ok || r.outcome !== "OK") process.exitCode = 2;
  else if (r.targetMarkerCleared !== true) {
    process.stderr.write(
      "WARNING: the restore-target marker could not be removed — clear it before this database goes into service.\n"
    );
    process.exitCode = 3;
  }
}

main()
  .catch((err) => {
    process.stderr.write("DR restore-from-Drive failed: " + safeErrorLabel(err) + "\n");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
