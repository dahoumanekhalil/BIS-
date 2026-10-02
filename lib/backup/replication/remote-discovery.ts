import "server-only";

// Remote backup discovery for restore-from-Drive (Plan §E.3 + §N.3 step 1).
//
// A disaster-recovery restore target is a FRESH database: it holds no
// `Backup` row and no `BackupReplication` row for the backup being
// recovered. The remote artifacts are therefore located from Google
// Drive itself, never from local bookkeeping:
//
//   1. Resolve the app-managed folder with the existing Layer E resolver
//      (env override → DB row → `appProperties.marker` discovery). The
//      resolver refuses any folder lacking the marker and never creates
//      one — discovery is strictly read-only.
//   2. Re-read the folder and require its NAME to equal the target's
//      configured `BackupReplicationConfig.folderName`. The marker alone
//      is shared by every environment's folder; the name pins the
//      environment (e.g. the DR non-production folder, never production).
//   3. Look up `<backupId>` artifacts INSIDE that folder only, with the
//      uploader's own query + match predicate (`checkRemoteArtifact`):
//      parent folder, `appProperties.backupId`, `appProperties.artifact`,
//      deterministic name, MIME type, not trashed. Exactly one live match
//      per artifact is required.
//
// Drive metadata is used ONLY to locate the two files. Everything the
// restore trusts about the backup (ids, hashes, schema, row counts)
// comes later from the HMAC-authenticated manifest via `verifyBackup`.
//
// Never runs inside a DB transaction; performs no DB access at all.

import { classifyGoogleError } from "./classifier";
import { GoogleDriveOperationError } from "./errors";
import {
  APP_PROPERTY_MARKER_KEY,
  FOLDER_MIME_TYPE,
  resolveGoogleDriveFolder,
  type DriveFolderApi,
  type FolderResolutionSource
} from "./folder";
import { assertSafeId, checkRemoteArtifact } from "./uploader";

export type RemoteArtifactKind = "bin" | "manifest";

export type DiscoveredRemoteBackup = {
  backupId: string;
  folderId: string;
  folderSource: FolderResolutionSource;
  remoteBinFileId: string;
  remoteManifestFileId: string;
};

export type RemoteDiscoveryOutcome =
  | { outcome: "FOUND"; backup: DiscoveredRemoteBackup }
  /** No live file for this backupId + artifact in the folder. */
  | { outcome: "NOT_FOUND"; artifact: RemoteArtifactKind }
  /** More than one live candidate — refuse rather than guess. */
  | { outcome: "AMBIGUOUS"; artifact: RemoteArtifactKind }
  /** A candidate exists but its name / MIME / tags / parent disagree. */
  | { outcome: "IDENTITY_MISMATCH"; artifact: RemoteArtifactKind };

export type RemoteDiscoveryInput = {
  drive: DriveFolderApi;
  folderIdFromEnv: string | null;
  dbFolderId: string | null;
  folderMarker: string;
  /** `BackupReplicationConfig.folderName` of the restore target. */
  expectedFolderName: string;
};

/**
 * Locate the encrypted `.bin` + signed manifest for `backupId` in the
 * app-managed Drive folder.
 *
 * Throws `GoogleDriveOperationError` for folder-level refusals
 * (`CONFIGURATION_ERROR`: not bootstrapped, duplicate folders, marker
 * or name mismatch) and for classified Drive failures (rate limit,
 * network, auth). Returns a discriminated outcome for artifact-level
 * results. Every message is sanitized — no URL, header or body byte.
 */
export async function discoverRemoteBackup(
  input: RemoteDiscoveryInput,
  backupId: string
): Promise<RemoteDiscoveryOutcome> {
  assertSafeId("backupId", backupId);
  if (
    typeof input.expectedFolderName !== "string" ||
    input.expectedFolderName.length === 0
  ) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: restore target has no configured folderName"
    );
  }

  const resolved = await resolveGoogleDriveFolder({
    drive: input.drive,
    folderIdFromEnv: input.folderIdFromEnv,
    dbFolderId: input.dbFolderId,
    folderMarker: input.folderMarker
  });
  await assertFolderIdentity(input, resolved.folderId);

  const lookupDeps = { drive: input.drive, folderId: resolved.folderId };
  const bin = await lookup(lookupDeps, backupId, "bin");
  const manifest = await lookup(lookupDeps, backupId, "manifest");

  for (const [artifact, r] of [
    ["bin", bin],
    ["manifest", manifest]
  ] as const) {
    if (r.state === "none") return { outcome: "NOT_FOUND", artifact };
    if (r.state === "duplicate") return { outcome: "AMBIGUOUS", artifact };
    if (r.metaMatches !== "match") return { outcome: "IDENTITY_MISMATCH", artifact };
  }
  // Narrowed by the loop above; re-asserted for the type checker.
  if (bin.state !== "found" || manifest.state !== "found") {
    return { outcome: "NOT_FOUND", artifact: bin.state !== "found" ? "bin" : "manifest" };
  }
  if (bin.fileId === manifest.fileId) {
    return { outcome: "IDENTITY_MISMATCH", artifact: "manifest" };
  }

  return {
    outcome: "FOUND",
    backup: {
      backupId,
      folderId: resolved.folderId,
      folderSource: resolved.source,
      remoteBinFileId: bin.fileId,
      remoteManifestFileId: manifest.fileId
    }
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

async function assertFolderIdentity(
  input: RemoteDiscoveryInput,
  folderId: string
): Promise<void> {
  let meta: {
    name?: string | null;
    mimeType?: string | null;
    trashed?: boolean | null;
    appProperties?: { [key: string]: string } | null;
  };
  try {
    const resp = await input.drive.files.get({
      fileId: folderId,
      fields: "id,name,mimeType,trashed,appProperties"
    });
    meta = resp.data;
  } catch (err) {
    throw toOperationError(err);
  }
  const markerOk = meta.appProperties?.[APP_PROPERTY_MARKER_KEY] === input.folderMarker;
  if (
    meta.trashed === true ||
    meta.mimeType !== FOLDER_MIME_TYPE ||
    !markerOk ||
    meta.name !== input.expectedFolderName
  ) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: FOLDER_IDENTITY_MISMATCH — resolved folder is not the restore target's configured backup folder"
    );
  }
}

async function lookup(
  deps: { drive: DriveFolderApi; folderId: string },
  backupId: string,
  artifact: RemoteArtifactKind
) {
  try {
    return await checkRemoteArtifact(deps, backupId, artifact);
  } catch (err) {
    throw toOperationError(err);
  }
}

function toOperationError(err: unknown): GoogleDriveOperationError {
  if (err instanceof GoogleDriveOperationError) return err;
  const c = classifyGoogleError(err);
  return new GoogleDriveOperationError(c.code, c.sanitizedMessage, c.httpStatus, c.retryable);
}
