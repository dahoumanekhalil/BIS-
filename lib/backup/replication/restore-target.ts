import "server-only";

// Remote-restore target isolation.
//
// A restore from Google Drive is a disaster-recovery operation: it
// rebuilds a FRESH, dedicated database from the off-site artifacts. It
// must never run against the database a backup was taken from, the
// development database, or production. This module decides — from the
// database server itself, not just from a connection-string name —
// whether the current `DATABASE_URL` is an explicitly designated
// restore target.
//
// A target is accepted only when ALL of the following hold:
//   1. `DR_ENVIRONMENT_LABEL` is exactly `DR-RESTORE` (the same label
//      mechanism the DR-NONPROD scripts use, with a distinct value).
//   2. The connected database carries the server-side identity marker
//      `COMMENT ON DATABASE <db> IS 'bis2027-dr-restore-target-v1'`.
//      Setting it requires the database owner, so it is a deliberate
//      provisioning act; a mis-pointed URL lands on a database without it.
//   3. `current_database()` is not one of the known non-target databases
//      (belt-and-braces: even a mistakenly marked source/dev DB refuses).
//
// The marker is single-use: after a successful restore the service calls
// `clearRemoteRestoreTargetMarker`, so a recovered database that is then
// promoted to live service does NOT stay a restore target. Every further
// Restore-from-Drive needs a deliberate re-mark.
//
// Threat model: the marker guards against misconfiguration (a URL that
// points at the wrong database), not against a compromised application —
// the database owner, typically the app's own role, can set it.
//
// `checkRemoteRestoreTarget` performs no Drive I/O and no writes. Callers
// fail closed on anything but `ok`. Results never carry a credential or a
// connection-string fragment.

import type { PrismaClient } from "@prisma/client";

export const DR_RESTORE_ENVIRONMENT_LABEL = "DR-RESTORE";
export const DR_RESTORE_TARGET_MARKER = "bis2027-dr-restore-target-v1";

/**
 * Databases that are never a restore target, even if marked. Add the
 * production database name here once production is provisioned.
 */
const NEVER_RESTORE_TARGETS = new Set([
  "getplus_summit_2026", // development
  "getplus_summit_2026_dr" // DR-NONPROD source
]);

export type RestoreTargetRefusal =
  | "LABEL_MISMATCH"
  | "MARKER_MISSING"
  | "DENYLISTED_DATABASE"
  | "IDENTITY_UNREADABLE";

export type RestoreTargetCheck =
  | { ok: true; database: string }
  | { ok: false; reason: RestoreTargetRefusal };

export async function checkRemoteRestoreTarget(
  client: Pick<PrismaClient, "$queryRaw">
): Promise<RestoreTargetCheck> {
  if (process.env.DR_ENVIRONMENT_LABEL !== DR_RESTORE_ENVIRONMENT_LABEL) {
    return { ok: false, reason: "LABEL_MISMATCH" };
  }
  let rows: Array<{ db: string; marker: string | null }>;
  try {
    rows = await client.$queryRaw<Array<{ db: string; marker: string | null }>>`
      SELECT current_database() AS db,
             shobj_description(d.oid, 'pg_database') AS marker
      FROM pg_database d
      WHERE d.datname = current_database()`;
  } catch {
    return { ok: false, reason: "IDENTITY_UNREADABLE" };
  }
  const row = rows[0];
  if (!row || typeof row.db !== "string") {
    return { ok: false, reason: "IDENTITY_UNREADABLE" };
  }
  if (NEVER_RESTORE_TARGETS.has(row.db)) {
    return { ok: false, reason: "DENYLISTED_DATABASE" };
  }
  if (row.marker !== DR_RESTORE_TARGET_MARKER) {
    return { ok: false, reason: "MARKER_MISSING" };
  }
  return { ok: true, database: row.db };
}

/**
 * Remove the restore-target marker from the CURRENT database (single-use
 * marker). Constant SQL — the identifier comes from `current_database()`
 * and is quoted by `format('%I')`; no caller input is involved.
 * Returns false (never throws) if the role lacks the privilege, so the
 * caller can surface it.
 */
export async function clearRemoteRestoreTargetMarker(
  client: Pick<PrismaClient, "$executeRaw" | "$queryRaw">
): Promise<boolean> {
  try {
    await client.$executeRaw`
      DO $$ BEGIN
        EXECUTE format('COMMENT ON DATABASE %I IS NULL', current_database());
      END $$`;
    const rows = await client.$queryRaw<Array<{ marker: string | null }>>`
      SELECT shobj_description(d.oid, 'pg_database') AS marker
      FROM pg_database d
      WHERE d.datname = current_database()`;
    return rows.length === 1 && rows[0]!.marker !== DR_RESTORE_TARGET_MARKER;
  } catch {
    return false;
  }
}
