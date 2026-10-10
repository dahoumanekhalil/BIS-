import "server-only";

// Replication-row ownership + write fence (R-2 — restore / worker
// concurrency).
//
// OWNERSHIP MODEL
//   * A row is OWNED while its status is UPLOADING or VERIFYING. The
//     owner is whoever performed the CLAIM that produced the current
//     `(id, attemptCount)` pair — the ownership token
//     (`ReplicationClaim`). Only the worker claim transaction
//     (worker.ts, PENDING → UPLOADING, attemptCount + 1, atomically) and
//     the direct uploader path (`claimReplicationRow` below) create
//     tokens.
//   * Within one id, attemptCount only grows: claims increment it;
//     watchdog / rehydrate / admin retry from RETRYABLE_FAILURE keep it.
//     The two operations that would reset or reuse it — a LOCAL restore
//     (re-inserts survivors) and an admin retry from FAILED (resets the
//     attempt budget) — re-key the row to a NEW id instead, so a token
//     is never reissued (no ABA).
//   * A token is invalidated by: the owner's own terminal write
//     (COMPLETED / FAILED / RETRYABLE_FAILURE), the watchdog (owned →
//     PENDING once the owner's heartbeat `lastAttemptAt` is stale), a
//     restore (new id), an admin retry from FAILED (new id).
//
// WRITE FENCE
//   Every write to a row after it was read goes through
//   `updateReplicationRowFenced`: ONE `UPDATE … WHERE` statement that
//   repeats the expectation the writer read (id, and for owners the
//   token + owned status; for verify / reconcile the COMPLETED state and
//   the remote file ids they inspected). If the row no longer matches,
//   NOTHING is written and `StaleReplicationRowError` is thrown. Callers
//   must never turn that error into another write.
//
// Absolute invariants:
//   * Never writes to `Backup` (scripts/check-replication-invariants.ts).
//   * No Drive I/O. No logging of row contents.

import type {
  BackupReplicationErrorCode,
  BackupReplicationStatus,
  Prisma,
  PrismaClient
} from "@prisma/client";

export class StaleReplicationRowError extends Error {
  readonly code = "STALE_REPLICATION_ROW" as const;
  constructor() {
    super("STALE_REPLICATION_ROW: replication row identity is no longer current");
    this.name = "StaleReplicationRowError";
  }
}

/** States in which a row has exactly one owner (the token holder). */
export const OWNED_STATUSES = ["UPLOADING", "VERIFYING"] as const satisfies readonly BackupReplicationStatus[];

/** Ownership token produced by a claim. */
export type ReplicationClaim = { replicationId: string; attemptCount: number };

/** What a fenced writer read and still requires to be true. */
export type ReplicationRowExpectation = {
  id: string;
  status?: BackupReplicationStatus | readonly BackupReplicationStatus[];
  attemptCount?: number;
  remoteBinFileId?: string | null;
  remoteManifestFileId?: string | null;
  /** Version stamp of the last verify / reconcile outcome (lost-update guard). */
  lastVerifiedAt?: Date | null;
  errorCode?: BackupReplicationErrorCode;
};

/** Expectation for a write by the holder of `claim`. */
export function ownerExpectation(claim: ReplicationClaim): ReplicationRowExpectation {
  return {
    id: claim.replicationId,
    attemptCount: claim.attemptCount,
    status: OWNED_STATUSES
  };
}

function toWhere(e: ReplicationRowExpectation): Prisma.BackupReplicationWhereInput {
  const where: Prisma.BackupReplicationWhereInput = { id: e.id };
  if (e.status !== undefined) {
    where.status =
      typeof e.status === "string" ? e.status : { in: [...e.status] };
  }
  if (e.attemptCount !== undefined) where.attemptCount = e.attemptCount;
  if (e.remoteBinFileId !== undefined) where.remoteBinFileId = e.remoteBinFileId;
  if (e.remoteManifestFileId !== undefined) {
    where.remoteManifestFileId = e.remoteManifestFileId;
  }
  if (e.lastVerifiedAt !== undefined) where.lastVerifiedAt = e.lastVerifiedAt;
  if (e.errorCode !== undefined) where.errorCode = e.errorCode;
  return where;
}

export async function updateReplicationRowFenced(
  prisma: Pick<PrismaClient, "backupReplication">,
  expected: ReplicationRowExpectation,
  data: Prisma.BackupReplicationUpdateManyMutationInput
): Promise<void> {
  // First-writer-wins for verify / reconcile (expectations that pin
  // `lastVerifiedAt`): the write must MOVE `lastVerifiedAt` strictly past
  // the value it was read with. Otherwise a second writer whose clock
  // yields the same millisecond (or that runs after a clock step-back)
  // would still match the fence and overwrite the first outcome.
  const fencedData =
    expected.lastVerifiedAt instanceof Date &&
    data.lastVerifiedAt instanceof Date &&
    data.lastVerifiedAt.getTime() <= expected.lastVerifiedAt.getTime()
      ? { ...data, lastVerifiedAt: new Date(expected.lastVerifiedAt.getTime() + 1) }
      : data;
  const { count } = await prisma.backupReplication.updateMany({
    where: toWhere(expected),
    data: fencedData
  });
  if (count !== 1) throw new StaleReplicationRowError();
}

/**
 * Direct (non-worker) claim: compare-and-set from exactly the state the
 * caller read, which must be claimable (PENDING / RETRYABLE_FAILURE).
 * Owned rows are never taken over here — only the watchdog may reclaim
 * them, and only once their heartbeat is stale. Returns the new token.
 */
export async function claimReplicationRow(
  prisma: Pick<PrismaClient, "backupReplication">,
  read: { id: string; status: BackupReplicationStatus; attemptCount: number; uploadStartedAt: Date | null },
  now: Date
): Promise<ReplicationClaim> {
  if (read.status !== "PENDING" && read.status !== "RETRYABLE_FAILURE") {
    throw new StaleReplicationRowError();
  }
  const attemptCount = read.attemptCount + 1;
  await updateReplicationRowFenced(
    prisma,
    { id: read.id, status: read.status, attemptCount: read.attemptCount },
    {
      status: "UPLOADING",
      attemptCount,
      uploadStartedAt: read.uploadStartedAt ?? now,
      lastAttemptAt: now,
      errorCode: "NONE",
      errorMessage: null,
      nextRetryAt: null
    }
  );
  return { replicationId: read.id, attemptCount };
}

/**
 * Admin retry from FAILED: the attempt budget is reset, so the row is
 * RE-KEYED (delete + re-insert under a new id, one transaction) — a
 * token issued before the retry can never match the reset counter.
 * Compare-and-set on the state the caller read; returns the new id.
 */
export async function rekeyFailedReplicationRowForRetry(
  prisma: PrismaClient,
  read: { id: string; attemptCount: number }
): Promise<string> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.backupReplication.findUnique({ where: { id: read.id } });
    if (row === null || row.status !== "FAILED" || row.attemptCount !== read.attemptCount) {
      throw new StaleReplicationRowError();
    }
    const { count } = await tx.backupReplication.deleteMany({
      where: { id: read.id, status: "FAILED", attemptCount: read.attemptCount }
    });
    if (count !== 1) throw new StaleReplicationRowError();
    const { id: _old, updatedAt: _u, ...rest } = row;
    const created = await tx.backupReplication.create({
      data: {
        ...rest,
        status: "PENDING",
        attemptCount: 0,
        errorCode: "NONE",
        errorMessage: null,
        nextRetryAt: null
      },
      select: { id: true }
    });
    return created.id;
  });
}

/**
 * Expectation for verify / reconcile writes: the row must still be the
 * COMPLETED row they read, pointing at the remote files they inspected,
 * with no other verify / reconcile outcome recorded since the read
 * (`lastVerifiedAt` + `errorCode` as read). Concurrent verify / reconcile
 * runs on one row are therefore first-writer-wins: the later one writes
 * nothing (StaleReplicationRowError → STATE_CONFLICT) instead of, e.g.,
 * clearing a REMOTE_MISSING that a reconcile recorded meanwhile.
 */
export function completedExpectation(rep: {
  id: string;
  attemptCount: number;
  remoteBinFileId: string | null;
  remoteManifestFileId: string | null;
  lastVerifiedAt: Date | null;
  errorCode: BackupReplicationErrorCode;
}): ReplicationRowExpectation {
  return {
    id: rep.id,
    status: "COMPLETED",
    attemptCount: rep.attemptCount,
    remoteBinFileId: rep.remoteBinFileId,
    remoteManifestFileId: rep.remoteManifestFileId,
    lastVerifiedAt: rep.lastVerifiedAt,
    errorCode: rep.errorCode
  };
}
