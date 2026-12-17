import "server-only";

// Layer P.2 — Google Drive replication service layer.
//
// Companion to docs/BACKUP_GOOGLE_DRIVE_IMPLEMENTATION_PLAN.md §P.2 + §P.3.
//
// This is the ONE server-side surface through which admin server actions
// invoke replication mutations. Every function:
//
//   1. Re-checks the required permission (defence in depth over the
//      server-action-layer `requirePermission` redirect).
//   2. Refuses if `GOOGLE_DRIVE_BACKUP_ENABLED != "true"` OR the config
//      status is not fully OK (§Q.3 fail-closed).
//   3. Validates every input via Zod / assertSafeId.
//   4. Delegates to the existing Layer G / H / I / J services — never
//      re-implements their state machine.
//   5. Emits sanitized audit events (§P.3) on success AND failure.
//   6. Returns a discriminated `ServiceResult` — never a raw exception.
//
// SECURITY INVARIANTS PRESERVED (Layers L / M / R):
//   * Backup.status is never written by any code path in this file (or
//     anything under lib/backup/replication/ per §M.2).
//   * Drive I/O never runs inside a Prisma transaction.
//   * OAuth access token / refresh token / session URI never appear in
//     an audit row, service result, or thrown Error.
//   * The two-key restore gate (`backup.replication.restore` AND
//     `backup.restore`) is enforced by the CALLER — this module trusts
//     that the server action performed both `requireReplicationPermission`
//     calls before invoking `restoreFromDriveService`. The service also
//     re-checks BOTH permissions defensively.
//   * The existing Phase 7 `runRestore` is the sole destructive engine —
//     `restoreFromDriveService` never invents a second destructive path.

import { randomUUID } from "crypto";
import { AdminRole } from "@prisma/client";
import { z } from "zod";

import path from "node:path";
import { promises as fs } from "node:fs";

import { prisma } from "@/lib/db";
import { canWithOverrides, type Permission } from "@/lib/admin/rbac";
import { audit } from "@/lib/admin/audit";
import { MAX_ADMIN_PASSWORD_LEN, verifyPassword } from "@/lib/admin/password";
import { isBlocked, record, reset } from "@/lib/rate-limit";
import { loadBackupStorageDir } from "@/lib/backup/config";
import { timingSafeStringEquals } from "@/lib/backup/crypto";

import {
  assertGoogleDriveEnabled,
  googleDriveConfigStatus,
  isGoogleDriveConfigReady,
  loadGoogleDriveConfig,
  GoogleDriveConfigError
} from "./config";
import {
  getGoogleDriveAccessToken,
  getGoogleDriveClient,
  getResolvedGoogleDriveHttpTimeoutMs
} from "./drive-client";
import { boundedDriveApi, withDeadline } from "./drive-timeout";
import { resolveGoogleDriveFolder, type DriveFolderApi } from "./folder";
import { defaultHttpClient, type HttpClient } from "./http";
import {
  reconcileReplicationRemote,
  type ReconcileReplicationDeps
} from "./reconcile";
import {
  verifyRemoteFullSha256,
  verifyRemoteMetadata,
  type VerifyRemoteDeps,
  type VerifyRemoteResult
} from "./verify-remote";
import {
  downloadAndVerifyDriveBackup,
  type RemoteRestoreOutcome
} from "./restore-remote";
import {
  discoverRemoteBackup,
  type RemoteDiscoveryOutcome
} from "./remote-discovery";
import {
  checkRemoteRestoreTarget,
  clearRemoteRestoreTargetMarker
} from "./restore-target";
import { REPLICATION_DESTINATION } from "./uploader";
import { GoogleDriveOperationError } from "./errors";
import { classifyGoogleError } from "./classifier";
import {
  StaleReplicationRowError,
  rekeyFailedReplicationRowForRetry,
  updateReplicationRowFenced
} from "./fence";

// ─── Public types ─────────────────────────────────────────────────────────

export interface Actor {
  id: string;
  role: AdminRole;
}

/**
 * Public error codes surfaced by this module. Mirrors the taxonomy of
 * `lib/backup/service.ts` so the admin UI's inline error rendering
 * treats replication failures identically to plain backup failures.
 */
export type ReplicationServiceErrorCode =
  | "UNAUTHORIZED"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "STATE_CONFLICT"
  | "CONFIGURATION_ERROR"
  | "REPLICATION_ERROR"
  | "CONFIRMATION_INVALID"
  | "RATE_LIMITED"
  | "RESTORE_TARGET_REFUSED"
  | "INTERNAL";

export type ReplicationServiceResult<T> =
  | ({ ok: true; operationId: string } & T)
  | {
      ok: false;
      code: ReplicationServiceErrorCode;
      publicMessage: string;
      operationId: string;
    };

class ReplicationServiceError extends Error {
  constructor(
    public readonly code: ReplicationServiceErrorCode,
    public readonly publicMessage: string,
    public readonly internal?: string
  ) {
    super(`${code}: ${publicMessage}`);
    this.name = "ReplicationServiceError";
  }
}

const PUBLIC_MESSAGE: Record<ReplicationServiceErrorCode, string> = {
  UNAUTHORIZED: "Permission refusée.",
  RATE_LIMITED: "Trop de tentatives — veuillez réessayer plus tard.",
  INVALID_INPUT: "Entrée invalide.",
  NOT_FOUND: "Réplication introuvable pour cette sauvegarde.",
  STATE_CONFLICT:
    "Cette opération est incompatible avec l’état actuel de la réplication.",
  CONFIGURATION_ERROR:
    "Configuration Google Drive incomplète — action refusée.",
  REPLICATION_ERROR: "L’opération distante a échoué.",
  CONFIRMATION_INVALID: "Confirmation ou mot de passe invalide.",
  RESTORE_TARGET_REFUSED:
    "Cette base n’est pas une cible de restauration DR désignée — restauration depuis Drive refusée.",
  INTERNAL: "Erreur interne — voir les logs pour l’operationId indiqué."
};

// ─── Validation ───────────────────────────────────────────────────────────

const CUID_RE = /^c[a-z0-9]{24}$/;
const backupIdSchema = z.string().regex(CUID_RE, "invalid cuid");
const verifyLevelSchema = z.enum(["METADATA", "FULL_SHA256"]);

// The confirmation phrase is checked exactly by `runRestore`; we only
// enforce shape here so the destructive engine gets a well-formed
// string. Same length ceiling as the backup restore action.
const restoreInputSchema = z.object({
  backupId: backupIdSchema,
  confirmationPhrase: z.string().min(1).max(200),
  adminPassword: z.string().min(1).max(MAX_ADMIN_PASSWORD_LEN)
});

// ─── Permission helper ─────────────────────────────────────────────────────

type ReplicationPermission = Extract<Permission, `backup.replication.${string}`>;

/**
 * Assert the actor has `perm`. On failure throws a sanitized
 * `ReplicationServiceError("UNAUTHORIZED")`. The caller's `try/catch`
 * (in `runOrCatch`) records a `.denied` audit event.
 *
 * Uses `canWithOverrides` so RolePermissionOverride rows are respected.
 */
async function assertReplicationPermission(
  actor: Actor,
  perm: ReplicationPermission | "backup.restore"
): Promise<void> {
  const ok = await canWithOverrides(actor.role, perm);
  if (!ok) {
    throw new ReplicationServiceError(
      "UNAUTHORIZED",
      PUBLIC_MESSAGE.UNAUTHORIZED,
      `actor=${actor.id} role=${actor.role} needed=${perm}`
    );
  }
}

// ─── Remote-restore re-authentication pre-flight ──────────────────────────

/**
 * Same checks as `runRestore` steps 3–5 (active actor row, no role drift,
 * confirmation phrase + password re-auth), run before any Drive I/O.
 * Phrase and password are both evaluated unconditionally so a wrong
 * phrase is not distinguishable from a wrong password by timing.
 */
async function assertRestoreReauth(
  operationId: string,
  actor: Actor,
  backupId: string,
  confirmationPhrase: string,
  adminPassword: string
): Promise<void> {
  const actorRow = await prisma.adminUser.findUnique({
    where: { id: actor.id },
    select: { role: true, passwordHash: true, status: true }
  });
  if (!actorRow || actorRow.status !== "ACTIVE" || actorRow.role !== actor.role) {
    throw new ReplicationServiceError(
      "UNAUTHORIZED",
      PUBLIC_MESSAGE.UNAUTHORIZED,
      "actor row missing, inactive, or role drift"
    );
  }
  const {
    restoreConfirmationPhrase,
    restoreReauthRateKey,
    RESTORE_REAUTH_FAILS_PER_ACTOR
  } = await import("@/lib/backup/restore");
  // Same per-actor bucket as `runRestore`; checked before scrypt.
  const reauthKey = restoreReauthRateKey(actor.id);
  if (isBlocked(reauthKey, RESTORE_REAUTH_FAILS_PER_ACTOR)) {
    await audit({
      userId: actor.id,
      action: "backup.replication.restore.reauth_failed",
      entity: "Backup",
      entityId: backupId,
      meta: { operationId, backupId, reason: "rate_limited" }
    });
    throw new ReplicationServiceError(
      "RATE_LIMITED",
      PUBLIC_MESSAGE.RATE_LIMITED,
      "restore re-auth throttled"
    );
  }
  const phraseOk = timingSafeStringEquals(
    confirmationPhrase,
    restoreConfirmationPhrase(backupId)
  );
  const passwordOk = verifyPassword(adminPassword, actorRow.passwordHash);
  if (!(phraseOk && passwordOk)) {
    record(reauthKey);
    // Correlatable to the target backup (the generic `.failure` row
    // written by runOrCatch carries no backupId). Categorical reason only.
    await audit({
      userId: actor.id,
      action: "backup.replication.restore.reauth_failed",
      entity: "Backup",
      entityId: backupId,
      meta: {
        operationId,
        backupId,
        reason: phraseOk ? "password_mismatch" : "phrase_mismatch"
      }
    });
    throw new ReplicationServiceError(
      "CONFIRMATION_INVALID",
      PUBLIC_MESSAGE.CONFIRMATION_INVALID,
      phraseOk ? "password mismatch" : "phrase mismatch"
    );
  }
  reset(reauthKey);
}

// ─── Fail-closed configuration gate (§Q.3) ────────────────────────────────

/**
 * Refuse every mutating action when the Drive subsystem is not
 * runnable. Encapsulates the plan's §Q.3 fail-closed rule at the
 * service boundary so every action's precondition path is identical.
 *
 * Never mentions any env value or credential — only categorical labels.
 */
async function assertDriveReady(): Promise<void> {
  try {
    assertGoogleDriveEnabled();
  } catch (err) {
    if (err instanceof GoogleDriveConfigError) {
      throw new ReplicationServiceError(
        "CONFIGURATION_ERROR",
        PUBLIC_MESSAGE.CONFIGURATION_ERROR,
        `flag=${err.code}`
      );
    }
    throw err;
  }
  const status = await googleDriveConfigStatus();
  if (!isGoogleDriveConfigReady(status)) {
    throw new ReplicationServiceError(
      "CONFIGURATION_ERROR",
      PUBLIC_MESSAGE.CONFIGURATION_ERROR,
      `flag=${status.flag} credentials=${status.credentials} folder=${status.folder}`
    );
  }
}

// ─── Retry ─────────────────────────────────────────────────────────────────

/**
 * Reset a FAILED or RETRYABLE_FAILURE replication row to PENDING so the
 * next worker tick re-attempts. NEVER touches Backup.status. NEVER makes
 * a Drive call. Idempotent for rows already in PENDING.
 *
 * State transitions permitted:
 *   FAILED             → PENDING (attemptCount RESET to 0 so backoff
 *                        cap does not immediately re-fire on the first
 *                        post-manual-retry attempt).
 *   RETRYABLE_FAILURE  → PENDING (attemptCount preserved — the row was
 *                        already going to retry automatically; the
 *                        admin action just fast-forwards past the
 *                        scheduled `nextRetryAt`).
 * Any other status is a STATE_CONFLICT (COMPLETED, UPLOADING, VERIFYING,
 * PENDING already).
 */
export async function retryReplicationService(input: {
  actor: Actor;
  backupId: string;
}): Promise<
  ReplicationServiceResult<{
    backupId: string;
    previousStatus: string;
    nextStatus: "PENDING";
  }>
> {
  const operationId = randomUUID();
  return runOrCatch(operationId, input.actor.id, "backup.replication.retry", async () => {
    await assertReplicationPermission(input.actor, "backup.replication.retry");
    const parsed = backupIdSchema.safeParse(input.backupId);
    if (!parsed.success) {
      throw new ReplicationServiceError(
        "INVALID_INPUT",
        PUBLIC_MESSAGE.INVALID_INPUT,
        parsed.error.message
      );
    }
    const backupId = parsed.data;
    await assertDriveReady();

    const rep = await prisma.backupReplication.findUnique({
      where: {
        backupId_destination: {
          backupId,
          destination: REPLICATION_DESTINATION
        }
      },
      select: { id: true, status: true, attemptCount: true }
    });
    if (rep === null) {
      throw new ReplicationServiceError("NOT_FOUND", PUBLIC_MESSAGE.NOT_FOUND);
    }
    if (
      rep.status !== "FAILED" &&
      rep.status !== "RETRYABLE_FAILURE"
    ) {
      throw new ReplicationServiceError(
        "STATE_CONFLICT",
        PUBLIC_MESSAGE.STATE_CONFLICT,
        `status=${rep.status}`
      );
    }

    // Compare-and-set on exactly the state read (./fence.ts): a row that
    // was rehydrated, claimed, completed, restored or retried in between
    // matches nothing → STATE_CONFLICT, nothing written.
    //   RETRYABLE_FAILURE → PENDING, attemptCount preserved (the row was
    //     already re-attempting).
    //   FAILED → PENDING with attemptCount RESET to 0 so the backoff cap
    //     does not immediately re-fire. Resetting the counter would let a
    //     pre-retry ownership token match again, so the row is re-keyed
    //     (new id) instead of updated in place.
    const attemptResetTo =
      rep.status === "FAILED" ? 0 : rep.attemptCount;
    let currentId = rep.id;
    if (rep.status === "FAILED") {
      currentId = await rekeyFailedReplicationRowForRetry(prisma, rep);
    } else {
      await updateReplicationRowFenced(
        prisma,
        { id: rep.id, status: "RETRYABLE_FAILURE", attemptCount: rep.attemptCount },
        {
          status: "PENDING",
          errorCode: "NONE",
          errorMessage: null,
          nextRetryAt: null
        }
      );
    }

    await audit({
      userId: input.actor.id,
      action: "backup.replication.retry",
      entity: "BackupReplication",
      entityId: currentId,
      meta: {
        operationId,
        backupId,
        previousStatus: rep.status,
        nextStatus: "PENDING",
        previousAttemptCount: rep.attemptCount,
        nextAttemptCount: attemptResetTo,
        ...(currentId !== rep.id ? { previousReplicationId: rep.id } : {}),
        actorRole: input.actor.role
      }
    });

    return {
      backupId,
      previousStatus: rep.status,
      nextStatus: "PENDING" as const
    };
  });
}

// ─── Verify ────────────────────────────────────────────────────────────────

export async function verifyRemoteService(input: {
  actor: Actor;
  backupId: string;
  level: "METADATA" | "FULL_SHA256";
}): Promise<
  ReplicationServiceResult<{
    backupId: string;
    level: "METADATA_ONLY" | "FULL_SHA256";
    outcome: VerifyRemoteResult["outcome"];
    errorCode?: string;
  }>
> {
  const operationId = randomUUID();
  return runOrCatch(
    operationId,
    input.actor.id,
    "backup.replication.verify",
    async () => {
      await assertReplicationPermission(input.actor, "backup.replication.verify");
      const parsedId = backupIdSchema.safeParse(input.backupId);
      const parsedLvl = verifyLevelSchema.safeParse(input.level);
      if (!parsedId.success || !parsedLvl.success) {
        throw new ReplicationServiceError(
          "INVALID_INPUT",
          PUBLIC_MESSAGE.INVALID_INPUT,
          parsedId.success ? parsedLvl.error!.message : parsedId.error!.message
        );
      }
      const backupId = parsedId.data;
      const level = parsedLvl.data;
      await assertDriveReady();

      const rep = await prisma.backupReplication.findUnique({
        where: {
          backupId_destination: {
            backupId,
            destination: REPLICATION_DESTINATION
          }
        },
        select: { id: true, status: true }
      });
      if (rep === null) {
        throw new ReplicationServiceError(
          "NOT_FOUND",
          PUBLIC_MESSAGE.NOT_FOUND
        );
      }
      if (rep.status !== "COMPLETED") {
        // §J: deep-verify only makes sense on a COMPLETED row.
        throw new ReplicationServiceError(
          "STATE_CONFLICT",
          PUBLIC_MESSAGE.STATE_CONFLICT,
          `status=${rep.status}`
        );
      }

      const deps = await buildVerifyDeps();
      let result: VerifyRemoteResult;
      const auditAction =
        level === "METADATA"
          ? "backup.replication.verify.metadata"
          : "backup.replication.verify.sha256";
      if (level === "METADATA") {
        result = await verifyRemoteMetadata(rep.id, deps);
      } else {
        result = await verifyRemoteFullSha256(rep.id, deps);
      }

      await audit({
        userId: input.actor.id,
        action: auditAction,
        entity: "BackupReplication",
        entityId: rep.id,
        meta: {
          operationId,
          backupId,
          outcome: result.outcome,
          // `errorCode` is a classified enum, never a raw Google message.
          errorCode: result.outcome === "MISMATCH" ? result.errorCode : undefined,
          actorRole: input.actor.role
        }
      });

      return {
        backupId,
        level: level === "METADATA" ? ("METADATA_ONLY" as const) : ("FULL_SHA256" as const),
        outcome: result.outcome,
        errorCode: result.outcome === "MISMATCH" ? result.errorCode : undefined
      };
    }
  );
}

// ─── Reconcile ────────────────────────────────────────────────────────────

export async function reconcileRemoteService(input: {
  actor: Actor;
  backupId: string;
}): Promise<
  ReplicationServiceResult<{
    backupId: string;
    outcome: string;
    errorCode?: string;
  }>
> {
  const operationId = randomUUID();
  return runOrCatch(
    operationId,
    input.actor.id,
    "backup.replication.reconcile",
    async () => {
      await assertReplicationPermission(input.actor, "backup.replication.reconcile");
      const parsed = backupIdSchema.safeParse(input.backupId);
      if (!parsed.success) {
        throw new ReplicationServiceError(
          "INVALID_INPUT",
          PUBLIC_MESSAGE.INVALID_INPUT,
          parsed.error.message
        );
      }
      const backupId = parsed.data;
      await assertDriveReady();

      const rep = await prisma.backupReplication.findUnique({
        where: {
          backupId_destination: {
            backupId,
            destination: REPLICATION_DESTINATION
          }
        },
        select: {
          id: true,
          status: true,
          errorCode: true
        }
      });
      if (rep === null) {
        throw new ReplicationServiceError(
          "NOT_FOUND",
          PUBLIC_MESSAGE.NOT_FOUND
        );
      }

      const deps: ReconcileReplicationDeps = {
        prisma,
        drive: boundedDriveApi(getGoogleDriveClient(), loadGoogleDriveConfig().httpTimeoutMs),
        now: () => new Date()
      };
      const before = { status: rep.status, errorCode: rep.errorCode };
      const result = await reconcileReplicationRemote(rep.id, deps);
      const after = await prisma.backupReplication.findUnique({
        where: { id: rep.id },
        select: { status: true, errorCode: true }
      });

      await audit({
        userId: input.actor.id,
        action: "backup.replication.reconcile",
        entity: "BackupReplication",
        entityId: rep.id,
        meta: {
          operationId,
          backupId,
          outcome: result.outcome,
          before,
          after: after ?? before,
          errorCode:
            result.outcome === "DRIVE_ERROR" ? result.errorCode : undefined,
          actorRole: input.actor.role
        }
      });

      return {
        backupId,
        outcome: result.outcome,
        errorCode:
          result.outcome === "DRIVE_ERROR" ? result.errorCode : undefined
      };
    }
  );
}

// ─── Restore from Drive ────────────────────────────────────────────────────
//
// Disaster recovery into a FRESH, dedicated restore target. The remote
// artifacts are the source of truth: they are discovered in Drive
// (`remote-discovery.ts`), downloaded into isolated staging, verified
// by the existing verifier, and only then handed to the existing
// `runRestore` engine. No local `Backup` / `BackupReplication` row is
// required (or allowed — see REFUSED_LOCAL_ALREADY_PRESENT) beforehand.
//
// Gate order — every check before the first Drive request:
//   1. `backup.replication.restore` AND `backup.restore`
//   2. input validation
//   3. restore-target isolation (`restore-target.ts`, DB-only; before
//      re-auth so a non-target database never evaluates the password)
//   4. re-authentication (phrase + password, throttled)
//   5. no local Backup row for this id (DB-only)
//   6. one remote restore at a time in this process (bounds staging use)
//   7. Drive configuration gate (flag + credentials)
// Only then are the OAuth token and Drive client built. After a
// successful restore the single-use target marker is cleared.

let remoteRestoreInFlight = false;

export type RestoreFromDriveOutcome =
  | "OK"
  | "REFUSED_LOCAL_ALREADY_PRESENT"
  | "REMOTE_NOT_FOUND"
  | "REMOTE_AMBIGUOUS"
  | "REMOTE_IDENTITY_MISMATCH"
  | "VERIFY_FAILED"
  | "SCHEMA_INCOMPATIBLE"
  | "DOWNLOAD_FAILED"
  | "RESTORE_FAILED";

type RestoreFromDriveInput = {
  actor: Actor;
  backupId: string;
  confirmationPhrase: string;
  adminPassword: string;
};

type RestoreFromDriveResult = ReplicationServiceResult<{
  backupId: string;
  outcome: RestoreFromDriveOutcome;
  restoreOperationId?: string;
  /**
   * Set on `OK` only. `false` means the single-use restore-target marker
   * could NOT be removed: the operator must clear it before this database
   * goes into service (surfaced by the UI and the DR driver).
   */
  targetMarkerCleared?: boolean;
}>;

/** Drive transport for a remote restore. Built only after every gate. */
export type RemoteRestoreDriveDeps = {
  drive: DriveFolderApi;
  http: HttpClient;
  accessToken: string;
  folderIdFromEnv: string | null;
  httpTimeoutMs: number;
};

async function buildRemoteRestoreDriveDeps(): Promise<RemoteRestoreDriveDeps> {
  const cfg = loadGoogleDriveConfig();
  return {
    drive: boundedDriveApi(getGoogleDriveClient(), cfg.httpTimeoutMs),
    http: defaultHttpClient(),
    accessToken: await withDeadline(getGoogleDriveAccessToken(), cfg.httpTimeoutMs, "Google OAuth access-token request"),
    folderIdFromEnv: cfg.folderIdFromEnv,
    httpTimeoutMs: getResolvedGoogleDriveHttpTimeoutMs() ?? 90_000
  };
}

export async function restoreFromDriveService(
  input: RestoreFromDriveInput
): Promise<RestoreFromDriveResult> {
  return runRestoreFromDrive(input, buildRemoteRestoreDriveDeps);
}

/**
 * Test seam: the identical pipeline with an injected Drive transport
 * (fake Drive API + fake HTTP + fake token). Every gate, the target
 * guard, the verifier and `runRestore` run unchanged. Unavailable in
 * production.
 */
export async function _restoreFromDriveServiceWithDriveDepsForTesting(
  input: RestoreFromDriveInput,
  driveDeps: () => Promise<RemoteRestoreDriveDeps>
): Promise<RestoreFromDriveResult> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("test seam unavailable in production");
  }
  return runRestoreFromDrive(input, driveDeps);
}

async function runRestoreFromDrive(
  input: RestoreFromDriveInput,
  driveDepsFactory: () => Promise<RemoteRestoreDriveDeps>
): Promise<RestoreFromDriveResult> {
  const operationId = randomUUID();
  return runOrCatch(
    operationId,
    input.actor.id,
    "backup.replication.restore",
    async () => {
      // TWO-KEY GATE — §P.1 rule. Both must pass. The order below emits
      // the replication permission's denial audit first (via runOrCatch's
      // failure hook) if that one fails; if it passes but `backup.restore`
      // does not, the same failure hook still fires (identical audit
      // action for the replication service) and no Drive I/O happens.
      await assertReplicationPermission(input.actor, "backup.replication.restore");
      await assertReplicationPermission(input.actor, "backup.restore");

      const parsed = restoreInputSchema.safeParse({
        backupId: input.backupId,
        confirmationPhrase: input.confirmationPhrase,
        adminPassword: input.adminPassword
      });
      if (!parsed.success) {
        throw new ReplicationServiceError(
          "INVALID_INPUT",
          PUBLIC_MESSAGE.INVALID_INPUT,
          parsed.error.message
        );
      }
      const { backupId, confirmationPhrase, adminPassword } = parsed.data;

      const auditRestore = (
        action: `backup.replication.${string}`,
        meta: Record<string, string | number | null>
      ) =>
        audit({
          userId: input.actor.id,
          action,
          entity: "Backup",
          entityId: backupId,
          meta: { operationId, backupId, ...meta }
        });

      // Target isolation — the destination must be an explicitly
      // designated DR restore database. DB-only, no secret handled, so it
      // runs BEFORE re-auth: on any other database (production included)
      // the password is never evaluated and the shared per-admin re-auth
      // bucket is never touched.
      const target = await checkRemoteRestoreTarget(prisma);
      if (!target.ok) {
        await auditRestore("backup.replication.restore.target_refused", {
          reason: target.reason
        });
        throw new ReplicationServiceError(
          "RESTORE_TARGET_REFUSED",
          PUBLIC_MESSAGE.RESTORE_TARGET_REFUSED,
          `reason=${target.reason}`
        );
      }

      // Re-authenticate BEFORE any Drive I/O, file promotion, or Backup
      // row insert. `runRestore` repeats this check (defence in depth),
      // but by then the download has already happened — a stolen session
      // without the password must not be able to trigger it.
      await assertRestoreReauth(operationId, input.actor, backupId, confirmationPhrase, adminPassword);

      // A local row means this database already holds the backup (it is
      // the source, or a previous recovery materialized it): the
      // operator uses the local restore instead (§N.3 step 5).
      const existing = await prisma.backup.findUnique({
        where: { id: backupId },
        select: { id: true }
      });
      if (existing) {
        await auditRestore("backup.replication.restore.refused", {
          outcome: "REFUSED_LOCAL_ALREADY_PRESENT"
        });
        return { backupId, outcome: "REFUSED_LOCAL_ALREADY_PRESENT" as const };
      }

      // Every remote restore stages up to MAX_BIN_BYTES; never run two at
      // once in a process. (runRestore additionally refuses overlapping
      // restores across processes via its RestoreOperation guard.)
      if (remoteRestoreInFlight) {
        throw new ReplicationServiceError(
          "STATE_CONFLICT",
          PUBLIC_MESSAGE.STATE_CONFLICT,
          "remote restore already in flight"
        );
      }
      remoteRestoreInFlight = true;
      try {
        await assertDriveReadyForRemoteRestore();

        const singleton = await prisma.backupReplicationConfig.findUnique({
          where: { id: "google_drive" },
          select: { folderId: true, folderName: true, folderMarker: true }
        });
        if (!singleton) {
          throw new ReplicationServiceError(
            "CONFIGURATION_ERROR",
            PUBLIC_MESSAGE.CONFIGURATION_ERROR,
            "BackupReplicationConfig singleton row missing"
          );
        }

        await auditRestore("backup.replication.restore.request", {
          actorId: input.actor.id,
          actorRole: input.actor.role
        });

        // Every gate passed — only now is the OAuth token fetched.
        const driveDeps = await driveDepsFactory();

        // Phase 1: discover the two artifacts in the app-managed folder.
        let discovery: RemoteDiscoveryOutcome;
        try {
          discovery = await discoverRemoteBackup(
            {
              drive: driveDeps.drive,
              folderIdFromEnv: driveDeps.folderIdFromEnv,
              dbFolderId: singleton.folderId,
              folderMarker: singleton.folderMarker,
              expectedFolderName: singleton.folderName
            },
            backupId
          );
        } catch (err) {
          const classified = classifyGoogleErrorForService(err);
          await auditRestore("backup.replication.discovery.failure", {
            errorCode: classified.code
          });
          throw new ReplicationServiceError(
            classified.code === "CONFIGURATION_ERROR"
              ? "CONFIGURATION_ERROR"
              : "REPLICATION_ERROR",
            classified.code === "CONFIGURATION_ERROR"
              ? PUBLIC_MESSAGE.CONFIGURATION_ERROR
              : PUBLIC_MESSAGE.REPLICATION_ERROR,
            `discovery code=${classified.code}`
          );
        }
        if (discovery.outcome !== "FOUND") {
          const outcome =
            discovery.outcome === "NOT_FOUND"
              ? ("REMOTE_NOT_FOUND" as const)
              : discovery.outcome === "AMBIGUOUS"
                ? ("REMOTE_AMBIGUOUS" as const)
                : ("REMOTE_IDENTITY_MISMATCH" as const);
          await auditRestore("backup.replication.discovery.failure", {
            outcome,
            artifact: discovery.artifact
          });
          return { backupId, outcome };
        }
        const found = discovery.backup;
        // File ids are not secrets (they appear in Drive URLs).
        await auditRestore("backup.replication.discovery.success", {
          folderSource: found.folderSource,
          remoteBinFileId: found.remoteBinFileId,
          remoteManifestFileId: found.remoteManifestFileId
        });

        // Phase 2: download into isolated staging + verify + materialize.
        await auditRestore("backup.replication.download.start", {
          remoteBinFileId: found.remoteBinFileId
        });
        let downloadOutcome: RemoteRestoreOutcome;
        try {
          downloadOutcome = await downloadAndVerifyDriveBackup(backupId, {
            prisma,
            http: driveDeps.http,
            accessToken: driveDeps.accessToken,
            now: () => new Date(),
            httpTimeoutMs: driveDeps.httpTimeoutMs,
            remoteFileIds: {
              remoteBinFileId: found.remoteBinFileId,
              remoteManifestFileId: found.remoteManifestFileId
            }
          });
        } catch (err) {
          const classified = classifyGoogleErrorForService(err);
          await auditRestore("backup.replication.download.failure", {
            errorCode: classified.code
          });
          throw new ReplicationServiceError(
            "REPLICATION_ERROR",
            PUBLIC_MESSAGE.REPLICATION_ERROR,
            `code=${classified.code}`
          );
        }

        if (downloadOutcome.outcome !== "LOCAL_BACKUP_MATERIALIZED") {
          await auditRestore("backup.replication.download.failure", {
            outcome: downloadOutcome.outcome,
            errorCode:
              downloadOutcome.outcome === "DOWNLOAD_FAILED"
                ? downloadOutcome.errorCode
                : downloadOutcome.outcome === "VERIFY_FAILED"
                  ? downloadOutcome.code
                  : null,
            stage:
              downloadOutcome.outcome === "VERIFY_FAILED"
                ? downloadOutcome.stage
                : null
          });
          return { backupId, outcome: downloadOutcome.outcome };
        }

        await auditRestore("backup.replication.download.success", {
          sizeBytes: downloadOutcome.verified.sizeBytes,
          totalRows: downloadOutcome.verified.totalRows,
          contentSha256: downloadOutcome.verified.contentSha256
        });

        // Phase 3: chain into the existing restore pipeline. It re-checks
        // `backup.restore`, re-runs confirmation + password verification,
        // re-verifies the now-local copy, creates a safety snapshot, checks
        // the actor exists in the source, and applies destructively.
        const { runRestore } = await import("@/lib/backup/restore");
        const restoreResult = await runRestore({
          actor: input.actor,
          backupId,
          confirmationPhrase,
          adminPassword,
          force: false
        });

        if (!restoreResult.ok) {
          await auditRestore("backup.replication.restore.failure", {
            outcome: "RESTORE_FAILED",
            restoreCode: restoreResult.code,
            restoreOperationId: restoreResult.restoreOperationId ?? null
          });
          if (restoreResult.code === "CONFIRMATION_INVALID") {
            throw new ReplicationServiceError(
              "CONFIRMATION_INVALID",
              PUBLIC_MESSAGE.CONFIRMATION_INVALID,
              `restore code=${restoreResult.code}`
            );
          }
          return {
            backupId,
            outcome: "RESTORE_FAILED" as const,
            restoreOperationId: restoreResult.restoreOperationId
          };
        }

        // Single-use target marker: a recovered database must not remain a
        // Restore-from-Drive target once it is promoted to live service.
        const markerCleared = await clearRemoteRestoreTargetMarker(prisma);
        await auditRestore("backup.replication.restore.success", {
          restoreOperationId: restoreResult.restoreOperationId ?? null,
          targetMarkerCleared: markerCleared ? "yes" : "FAILED"
        });
        return {
          backupId,
          outcome: "OK" as const,
          restoreOperationId: restoreResult.restoreOperationId,
          targetMarkerCleared: markerCleared
        };
      } finally {
        remoteRestoreInFlight = false;
      }
    }
  );
}

/**
 * The §Q.3 fail-closed gate, adapted for a fresh restore target: the
 * flag must be on and the credentials well-formed, exactly as for every
 * other action. A restore target may not have adopted a folder id yet
 * (`NOT_BOOTSTRAPPED`) — that is fine, because discovery resolves the
 * folder read-only by marker + name and never creates one (running the
 * bootstrap script there could create an empty decoy folder). An env /
 * DB folder-id `MISMATCH` or an unreadable state still refuses.
 */
async function assertDriveReadyForRemoteRestore(): Promise<void> {
  try {
    assertGoogleDriveEnabled();
  } catch (err) {
    if (err instanceof GoogleDriveConfigError) {
      throw new ReplicationServiceError(
        "CONFIGURATION_ERROR",
        PUBLIC_MESSAGE.CONFIGURATION_ERROR,
        `flag=${err.code}`
      );
    }
    throw err;
  }
  const status = await googleDriveConfigStatus();
  const folderOk = status.folder === "OK" || status.folder === "NOT_BOOTSTRAPPED";
  if (status.flag !== "ENABLED" || status.credentials !== "OK" || !folderOk) {
    throw new ReplicationServiceError(
      "CONFIGURATION_ERROR",
      PUBLIC_MESSAGE.CONFIGURATION_ERROR,
      `flag=${status.flag} credentials=${status.credentials} folder=${status.folder}`
    );
  }
}

// ─── Bootstrap Drive folder ────────────────────────────────────────────────

export async function bootstrapDriveFolderService(input: {
  actor: Actor;
}): Promise<
  ReplicationServiceResult<{
    folderId: string;
    source: "env" | "db" | "marker";
    audit: "bootstrap" | "discovered";
  }>
> {
  const operationId = randomUUID();
  return runOrCatch(
    operationId,
    input.actor.id,
    "backup.replication.settings",
    async () => {
      await assertReplicationPermission(input.actor, "backup.replication.settings");
      await assertDriveReady();

      const cfg = loadGoogleDriveConfig();
      const singleton = await prisma.backupReplicationConfig.findUnique({
        where: { id: "google_drive" },
        select: {
          folderId: true,
          folderName: true,
          folderMarker: true
        }
      });
      if (!singleton) {
        // The seed SQL is missing — refuse rather than invent a row.
        throw new ReplicationServiceError(
          "CONFIGURATION_ERROR",
          PUBLIC_MESSAGE.CONFIGURATION_ERROR,
          "BackupReplicationConfig singleton row missing"
        );
      }

      const drive = boundedDriveApi(getGoogleDriveClient(), cfg.httpTimeoutMs);
      let resolved: { folderId: string; source: "env" | "db" | "marker" };
      try {
        resolved = await resolveGoogleDriveFolder({
          drive,
          folderIdFromEnv: cfg.folderIdFromEnv,
          dbFolderId: singleton.folderId,
          folderMarker: singleton.folderMarker
        });
      } catch (err) {
        // resolveGoogleDriveFolder REFUSES to auto-create a folder — a
        // brand-new deployment must run scripts/backup-drive-bootstrap.ts
        // once from the operator's machine. Bubble a classified
        // CONFIGURATION_ERROR up to the UI so the operator sees the
        // guidance without any raw Google bytes.
        if (err instanceof GoogleDriveOperationError) {
          throw new ReplicationServiceError(
            "CONFIGURATION_ERROR",
            PUBLIC_MESSAGE.CONFIGURATION_ERROR,
            `code=${err.code}`
          );
        }
        const c = classifyGoogleErrorForService(err);
        throw new ReplicationServiceError(
          "CONFIGURATION_ERROR",
          PUBLIC_MESSAGE.CONFIGURATION_ERROR,
          `code=${c.code}`
        );
      }

      // Persist the discovered folder id. Only update `bootstrappedAt`
      // when this is the first time we've adopted an id.
      const auditAction =
        singleton.folderId === null ? ("bootstrap" as const) : ("discovered" as const);
      await prisma.backupReplicationConfig.update({
        where: { id: "google_drive" },
        data: {
          folderId: resolved.folderId,
          bootstrappedAt: auditAction === "bootstrap" ? new Date() : undefined,
          lastReconciledAt: new Date()
        }
      });

      await audit({
        userId: input.actor.id,
        action:
          auditAction === "bootstrap"
            ? "backup.replication.folder.bootstrap"
            : "backup.replication.folder.discovered",
        entity: "BackupReplicationConfig",
        entityId: "google_drive",
        meta: {
          operationId,
          folderId: resolved.folderId,
          folderName: singleton.folderName,
          source: resolved.source,
          actorRole: input.actor.role
        }
      });

      // §P.3 settings.update event captures the state-row delta.
      await audit({
        userId: input.actor.id,
        action: "backup.replication.settings.update",
        entity: "BackupReplicationConfig",
        entityId: "google_drive",
        meta: {
          operationId,
          before: {
            folderId: singleton.folderId,
            bootstrappedAt: null
          },
          after: {
            folderId: resolved.folderId,
            bootstrappedAt: auditAction === "bootstrap" ? "now" : "unchanged"
          },
          actorRole: input.actor.role
        }
      });

      return {
        folderId: resolved.folderId,
        source: resolved.source,
        audit: auditAction
      };
    }
  );
}

// ─── Shared runner + failure normalization ────────────────────────────────

/**
 * Wrap a service body with the standard success/failure audit
 * discipline. On any thrown `ReplicationServiceError`:
 *   * UNAUTHORIZED  → emit `<baseAudit>.denied` (§P.3 requires denied
 *                     replication attempts to be audited).
 *   * every other  → emit `<baseAudit>.failure` with the classified code.
 * On unexpected exceptions, folds to `INTERNAL` and emits `.failure`.
 *
 * `baseAudit` is the plan's action name for this verb (e.g.
 * "backup.replication.retry"). Success-path audits are the caller's
 * responsibility (they carry action-specific meta).
 */
async function runOrCatch<T>(
  operationId: string,
  actorId: string,
  baseAudit:
    | "backup.replication.retry"
    | "backup.replication.verify"
    | "backup.replication.reconcile"
    | "backup.replication.restore"
    | "backup.replication.settings",
  body: () => Promise<T>
): Promise<ReplicationServiceResult<T>> {
  try {
    const value = await body();
    return { ok: true, operationId, ...value };
  } catch (caught) {
    // The row was replaced under us (a local restore re-keyed it — see
    // ./fence.ts). Nothing was written; the caller re-reads current state.
    const err =
      caught instanceof StaleReplicationRowError
        ? new ReplicationServiceError(
            "STATE_CONFLICT",
            PUBLIC_MESSAGE.STATE_CONFLICT,
            "stale replication row identity"
          )
        : caught;
    if (err instanceof ReplicationServiceError) {
      // Denied-attempt audit path.
      const suffix = err.code === "UNAUTHORIZED" ? "denied" : "failure";
      await audit({
        userId: actorId,
        action: `${baseAudit}.${suffix}`,
        entity: "BackupReplication",
        meta: {
          operationId,
          errorCode: err.code,
          // NEVER expose `err.internal` verbatim — it is the internal
          // hint (e.g. "actor=… needed=…"). Callers only see the code.
          errorClass: err.name
        }
      }).catch(() => undefined);
      return {
        ok: false,
        code: err.code,
        publicMessage: err.publicMessage,
        operationId
      };
    }
    // Unknown throwable — fold to INTERNAL. Never surface `err.message`.
    await audit({
      userId: actorId,
      action: `${baseAudit}.failure`,
      entity: "BackupReplication",
      meta: {
        operationId,
        errorCode: "INTERNAL",
        errorClass: err instanceof Error ? err.name : "unknown"
      }
    }).catch(() => undefined);
    return {
      ok: false,
      code: "INTERNAL",
      publicMessage: PUBLIC_MESSAGE.INTERNAL,
      operationId
    };
  }
}

function classifyGoogleErrorForService(err: unknown): {
  code: string;
} {
  if (err instanceof GoogleDriveOperationError) {
    return { code: err.code };
  }
  const c = classifyGoogleError(err);
  return { code: c.code };
}

// ─── Verify deps builder ──────────────────────────────────────────────────

async function buildVerifyDeps(): Promise<VerifyRemoteDeps> {
  const cfg = loadGoogleDriveConfig();
  const storageDir = loadBackupStorageDir();
  // `verify-remote.ts` uses `mkdtemp(path.join(stagingRoot, "drive-verify-"))`
  // to create its OWN per-verify subdirectory and cleans it up in its
  // own `finally`. We pass the storage root's `staging/` directly so
  // the mkdtemp lands inside the well-known staging tree. We ensure
  // the staging directory exists (idempotent) rather than relying on
  // an earlier bootstrap.
  const stagingRoot = path.join(storageDir, "staging");
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const singleton = await prisma.backupReplicationConfig.findUnique({
    where: { id: "google_drive" },
    select: { folderId: true, folderMarker: true }
  });
  const drive = boundedDriveApi(getGoogleDriveClient(), cfg.httpTimeoutMs);
  const resolved = await resolveGoogleDriveFolder({
    drive,
    folderIdFromEnv: cfg.folderIdFromEnv,
    dbFolderId: singleton?.folderId ?? null,
    folderMarker: singleton?.folderMarker ?? "bis2027-backup-folder-v1"
  });
  return {
    prisma,
    drive,
    http: defaultHttpClient(),
    accessToken: await withDeadline(getGoogleDriveAccessToken(), cfg.httpTimeoutMs, "Google OAuth access-token request"),
    folderId: resolved.folderId,
    stagingRoot,
    now: () => new Date(),
    httpTimeoutMs: getResolvedGoogleDriveHttpTimeoutMs() ?? 90_000
  };
}
