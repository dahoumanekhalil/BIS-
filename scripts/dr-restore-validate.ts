// Post-restore validation of the DR-RESTORE target against
// DR_VALIDATION_V1 (`dr-validation-baseline.json`): exact counts, exact
// identities, relationships and the operator account; plus staging
// emptiness and the restore audit chain. Read-only; prints booleans,
// counts and ids only.
//
//   node --env-file=C:/bis-dr-restore/.env.dr-restore --conditions=react-server --import tsx \
//     scripts/dr-restore-validate.ts [--backup-id <id>]

import { promises as fs } from "node:fs";
import path from "node:path";

import { prisma } from "../lib/db";
import { loadBackupStorageDir } from "../lib/backup/config";
import { validateDeterministicDataset, type BaselineDataset } from "./dr-dataset-validation";
import { assertDrRestoreTarget, assertDrRestoreTargetReadOnly, safeErrorLabel } from "./dr-restore-guard";

assertDrRestoreTarget();

const BASELINE_PATH = process.env.DR_VALIDATION_BASELINE ?? "C:\\bis-dr-nonprod\\dr-validation-baseline.json";

async function main(): Promise<void> {
  // Read-only: runs on a RECOVERED target, whose single-use marker the
  // successful restore has already cleared.
  await assertDrRestoreTargetReadOnly(prisma);
  const baseline = JSON.parse(await fs.readFile(BASELINE_PATH, "utf8")) as {
    dataset: BaselineDataset;
    operator: { email: string; role: string; createdOrUpdatedAdminId: string };
  };
  const dataset = await validateDeterministicDataset(prisma, baseline.dataset, {
    id: baseline.operator.createdOrUpdatedAdminId,
    email: baseline.operator.email,
    role: baseline.operator.role
  });

  const staging = await fs.readdir(path.join(loadBackupStorageDir(), "staging")).catch(() => null);

  const i = process.argv.indexOf("--backup-id");
  const backupId = i >= 0 ? process.argv[i + 1] : undefined;
  let restoreChain: Record<string, unknown> | null = null;
  if (backupId && /^c[a-z0-9]{24}$/.test(backupId)) {
    const local = await prisma.backup.findUnique({
      where: { id: backupId },
      select: { status: true, contentSha256: true }
    });
    const op = await prisma.restoreOperation.findFirst({
      where: { backupId },
      orderBy: { startedAt: "desc" },
      select: { id: true, status: true }
    });
    restoreChain = {
      localBackupStatus: local?.status ?? null,
      contentSha256Prefix: local?.contentSha256?.slice(0, 16) ?? null,
      restoreOperation: op
    };
  }

  const ok = dataset.ok && staging !== null && staging.length === 0;
  process.stdout.write(
    JSON.stringify({ ok, dataset, stagingEntries: staging?.length ?? null, restoreChain }, null, 1) + "\n"
  );
  if (!ok) process.exitCode = 2;
}

main()
  .catch((err) => {
    process.stderr.write("DR restore validation failed: " + safeErrorLabel(err) + "\n");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
