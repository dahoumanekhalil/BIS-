// Test-only dynamic guard for the BackupReplication ownership state machine
// (R-2 / CL-1). Installed into a THROWAWAY test database: an AFTER UPDATE
// trigger records every row UPDATE that is not a legal transition of
// lib/backup/replication/fence.ts's model into `r2_transition_violation`.
// Suites assert the table is empty after each scenario, so ANY production
// write path exercised by a test — fenced or not, Prisma or raw SQL — that
// moves a row illegally is detected, not only the call sites the static
// guard (scripts/check-replication-invariants.ts) knows about.
//
// Legal UPDATE transitions (old → new; a = attemptCount):
//   PENDING / RETRYABLE_FAILURE → UPLOADING   a + 1          (claim)
//   UPLOADING → PENDING                       a or a − 1     (watchdog / hand-back)
//   VERIFYING → PENDING                       a              (watchdog)
//   UPLOADING → UPLOADING | VERIFYING         a              (heartbeat / upload done)
//   VERIFYING → VERIFYING | COMPLETED         a
//   UPLOADING | VERIFYING → RETRYABLE_FAILURE | FAILED   a   (owner's failure)
//   RETRYABLE_FAILURE → PENDING               a              (rehydrate / admin retry)
//   COMPLETED → COMPLETED                     a, same remote file ids (verify / reconcile)
// Everything else (FAILED → *, COMPLETED → other, VERIFYING → UPLOADING,
// UPLOADING → COMPLETED, id / backupId change, …) is a violation. Also:
// a COMPLETED row must name both remote files, and a FULL_SHA256 level /
// attestation must equal the Backup's contentSha256. Re-keys (restore,
// FAILED retry) are DELETE + INSERT and are not UPDATEs.
//
// Deliberate test seeding goes through `seedReplicationRow`, which marks
// its own transaction exempt (`r2.seed`); nothing in production sets it.

import type { Prisma, PrismaClient } from "@prisma/client";

export async function installTransitionMonitor(ctl: PrismaClient): Promise<void> {
  await ctl.$executeRaw`CREATE TABLE r2_transition_violation (seq serial PRIMARY KEY, detail text NOT NULL)`;
  await ctl.$executeRaw`
    CREATE FUNCTION r2_transition_check() RETURNS trigger AS $$
    DECLARE
      o text := OLD.status::text;
      n text := NEW.status::text;
      oa int := OLD."attemptCount";
      na int := NEW."attemptCount";
      ok boolean := false;
      why text := NULL;
    BEGIN
      IF current_setting('r2.seed', true) = 'on' THEN RETURN NULL; END IF;
      IF NEW.id <> OLD.id OR NEW."backupId" <> OLD."backupId" OR NEW.destination <> OLD.destination THEN
        ok := false;
      ELSIF o IN ('PENDING', 'RETRYABLE_FAILURE') AND n = 'UPLOADING' THEN
        ok := na = oa + 1;
      ELSIF o = 'UPLOADING' AND n = 'PENDING' THEN
        -- Same attempt: watchdog reclaim. attempt - 1: ONLY the worker's
        -- exact hand-back, which also restores the pre-claim heartbeat
        -- (older or NULL). A decrement that leaves the heartbeat alone
        -- (e.g. a regressed watchdog re-issuing an old token) is flagged.
        ok := na = oa OR (
          na = oa - 1
          AND NEW."lastAttemptAt" IS DISTINCT FROM OLD."lastAttemptAt"
          AND (NEW."lastAttemptAt" IS NULL OR NEW."lastAttemptAt" < OLD."lastAttemptAt")
        );
      ELSIF o = 'VERIFYING' AND n = 'PENDING' THEN
        ok := na = oa;
      ELSIF o = 'UPLOADING' AND n IN ('UPLOADING', 'VERIFYING') THEN
        ok := na = oa;
      ELSIF o = 'VERIFYING' AND n IN ('VERIFYING', 'COMPLETED') THEN
        ok := na = oa;
      ELSIF o IN ('UPLOADING', 'VERIFYING') AND n IN ('RETRYABLE_FAILURE', 'FAILED') THEN
        ok := na = oa;
      ELSIF o = 'RETRYABLE_FAILURE' AND n = 'PENDING' THEN
        ok := na = oa;
      ELSIF o = 'COMPLETED' AND n = 'COMPLETED' THEN
        ok := na = oa
          AND NEW."remoteBinFileId" IS NOT DISTINCT FROM OLD."remoteBinFileId"
          AND NEW."remoteManifestFileId" IS NOT DISTINCT FROM OLD."remoteManifestFileId";
      END IF;
      IF NOT ok THEN
        why := 'illegal transition';
      ELSIF n = 'COMPLETED' AND (NEW."remoteBinFileId" IS NULL OR NEW."remoteManifestFileId" IS NULL) THEN
        why := 'COMPLETED without remote file ids';
      ELSIF (NEW."lastVerifyLevel"::text = 'FULL_SHA256' OR NEW."attestedContentSha256" IS NOT NULL)
        AND NEW."attestedContentSha256" IS DISTINCT FROM (SELECT b."contentSha256" FROM "Backup" b WHERE b.id = NEW."backupId") THEN
        why := 'false FULL_SHA256 attestation';
      END IF;
      IF why IS NOT NULL THEN
        INSERT INTO r2_transition_violation (detail)
        VALUES (why || ': ' || o || '(' || oa || ') -> ' || n || '(' || na || ')');
      END IF;
      RETURN NULL;
    END $$ LANGUAGE plpgsql`;
  await ctl.$executeRaw`CREATE TRIGGER r2_transition_monitor AFTER UPDATE ON "BackupReplication" FOR EACH ROW EXECUTE FUNCTION r2_transition_check()`;
}

/** Deliberate test seeding of a row state (exempt from the monitor). */
export async function seedReplicationRow(
  ctl: PrismaClient,
  id: string,
  data: Prisma.BackupReplicationUpdateInput
): Promise<void> {
  await ctl.$transaction(async (t) => {
    await t.$queryRaw`SELECT set_config('r2.seed', 'on', true)`;
    await t.backupReplication.update({ where: { id }, data });
  });
}

/** Every illegal UPDATE recorded so far (empty = state machine held). */
export async function transitionViolations(ctl: PrismaClient): Promise<string[]> {
  const rows = await ctl.$queryRaw<Array<{ detail: string }>>`SELECT detail FROM r2_transition_violation ORDER BY seq`;
  return rows.map((r) => r.detail);
}
