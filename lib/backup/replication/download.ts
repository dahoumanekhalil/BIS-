import "server-only";

// Bounded download of a Drive file to a staging path (Layer H, §J.1 step 1).
//
// Companion to docs/BACKUP_GOOGLE_DRIVE_IMPLEMENTATION_PLAN.md §J, §N.5.
//
// Absolute rules:
//   * The `?alt=media` URL contains a Drive file id — safe to log at
//     debug level, but this module never logs it anyway.
//   * The `Authorization: Bearer <token>` header is used per-call only.
//     It never appears in an error message, an audit row, a log line,
//     or the returned metadata.
//   * Size ceiling enforcement + memory bound:
//       - The request carries an `HttpRequest.sink`, so the production
//         client streams the 200 body to disk one chunk at a time —
//         memory use does not grow with the remote object's size.
//       - If the response advertises `Content-Length` above `maxBytes`,
//         the client refuses BEFORE reading the body; otherwise it
//         aborts as soon as the running byte count exceeds `maxBytes`
//         (defence against a missing / lying Content-Length).
//       - Either way the partial file is deleted and
//         REMOTE_SIZE_MISMATCH is thrown.
//   * `destPath` MUST resolve inside `stagingRoot`. A caller that
//     passes an attacker-influenced filename is refused by
//     `assertSafeStagingName` before `path.resolve`; the resulting
//     path is then prefix-checked against `stagingRoot` as
//     defence-in-depth.
//
// The verify service (`verify-remote.ts`) is a LIBRARY function; RBAC
// gating is the caller's responsibility (Layer P server actions supply
// `requirePermission("backup.replication.verify")`). This module is
// safe to import from a worker or a server action.

import { createHash } from "node:crypto";
import { open as fsOpen, mkdir, unlink } from "node:fs/promises";
import path from "node:path";

import type { HttpClient, HttpRequest, HttpResponse } from "./http";
import { GoogleDriveOperationError } from "./errors";
import { classifyGoogleError } from "./classifier";

// ─── Ceiling constants ────────────────────────────────────────────────────

/**
 * Ceiling for a downloaded `.bin`. Matches the local verifier's
 * `MAX_BIN_BYTES` (Layer N.5) so a Drive object that has grown beyond
 * what the local pipeline can safely handle is refused before any disk
 * write. Value chosen at 50 GB — comfortably above any realistic
 * backup size the app produces today, and a hard ceiling against a
 * denial-of-service via a swollen remote object.
 */
export const MAX_BIN_BYTES = 50n * 1024n * 1024n * 1024n;

/**
 * Ceiling for a downloaded manifest. Manifests are JSON metadata — a
 * legitimate manifest is well under 100 KiB; the 1 MiB cap lets the
 * format grow moderately without opening a large-file attack surface.
 */
export const MAX_MANIFEST_BYTES = 1n * 1024n * 1024n;

/** Drive's `files.get` media endpoint. */
export const DRIVE_MEDIA_URL_BASE = "https://www.googleapis.com/drive/v3/files";

// ─── Public types ─────────────────────────────────────────────────────────

export type DownloadDriveFileInput = {
  http: HttpClient;
  /**
   * Bearer credential for the download request. Never persisted, never
   * logged, never returned. Treated exactly like the resumable-upload
   * bearer path.
   */
  accessToken: string;
  /**
   * Drive resource id (opaque `A-Za-z0-9_-`). Validated by `assertSafeFileId`
   * before splicing into the URL.
   */
  fileId: string;
  /** Absolute directory the download must land inside. */
  stagingRoot: string;
  /**
   * Filename to write inside `stagingRoot`. Callers derive this
   * server-side; a value that would escape the staging root via `..`
   * or a path separator is refused.
   */
  fileName: string;
  /** Hard cap on the streamed bytes. */
  maxBytes: bigint;
  /**
   * Whether to compute a SHA-256 of the download while streaming. When
   * `true`, the returned result includes `sha256Hex`. Used by
   * `verifyRemoteFullSha256` to avoid a second pass over the file.
   */
  computeSha256: boolean;
  timeoutMs: number;
};

export type DownloadedDriveFile = {
  absolutePath: string;
  bytesWritten: bigint;
  sha256Hex: string | null;
};

// ─── Public validators ────────────────────────────────────────────────────

/**
 * Drive resource ids are drawn from `[A-Za-z0-9_-]`. Refuse anything
 * outside that alphabet before splicing into the download URL — even
 * though the callers we ship never pass user input, defence in depth
 * catches a future bug at the boundary.
 */
export const SAFE_FILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function assertSafeFileId(fileId: string): void {
  if (typeof fileId !== "string" || !SAFE_FILE_ID_RE.test(fileId)) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: fileId failed defensive slug check"
    );
  }
}

/**
 * Filename component of the staging path. Constrained to
 * `[A-Za-z0-9._-]` so nothing that could escape via `/`, `\`, `..`, or
 * a nul byte can reach `path.join`. Length capped at 128 chars — the
 * uploader's naming helpers stay well under that.
 */
export const SAFE_STAGING_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function assertSafeStagingName(name: string): void {
  if (typeof name !== "string" || !SAFE_STAGING_NAME_RE.test(name)) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: staging filename failed defensive slug check"
    );
  }
  // The character class in `SAFE_STAGING_NAME_RE` legitimately accepts
  // `.`, but the special filenames `.` and `..` refer to the current
  // and parent directories on every OS we support. Refuse them as
  // filenames outright — a `path.join(stagingRoot, "..")` would
  // resolve OUTSIDE `stagingRoot`, which the caller's prefix check
  // catches too, but catching it here is a clearer error message.
  if (name === "." || name === "..") {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: staging filename may not be '.' or '..'"
    );
  }
}

// ─── Main entry ───────────────────────────────────────────────────────────

/**
 * Stream a Drive file to `<stagingRoot>/<fileName>`. Never trusts the
 * remote size — the ceiling is enforced against actual bytes written.
 *
 * On any failure (network, non-200 status, ceiling exceeded, disk
 * error) the partial file is deleted before the error is thrown so a
 * caller cannot accidentally consume a truncated download.
 *
 * Successful return exposes only the metadata a verifier needs: the
 * absolute written path, the byte count, and an optional SHA-256.
 */
export async function downloadDriveFile(
  input: DownloadDriveFileInput
): Promise<DownloadedDriveFile> {
  assertSafeFileId(input.fileId);
  assertSafeStagingName(input.fileName);
  assertBearerLooksSafe(input.accessToken);

  const stagingRoot = path.resolve(input.stagingRoot);
  const destPath = path.resolve(stagingRoot, input.fileName);
  // Prefix check with the trailing separator prevents
  // `/root` matching a sibling like `/rootlike/…`.
  if (
    destPath !== stagingRoot + path.sep + input.fileName &&
    !destPath.startsWith(stagingRoot + path.sep)
  ) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: computed staging path escaped stagingRoot"
    );
  }

  await mkdir(stagingRoot, { recursive: true });

  const url = `${DRIVE_MEDIA_URL_BASE}/${input.fileId}?alt=media&supportsAllDrives=false`;

  // The destination is opened BEFORE the request so a 200 body can be
  // streamed straight to disk (one chunk in memory at a time). Any
  // failure path below closes the handle and deletes the partial file
  // in `finally` — a caller can never consume a truncated download.
  const fh = await fsOpen(destPath, "w");
  const hash = input.computeSha256 ? createHash("sha256") : null;
  let completed = false;
  try {
    const req: HttpRequest = {
      url,
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.accessToken}`
      },
      timeoutMs: input.timeoutMs,
      sink: {
        maxBytes: input.maxBytes,
        write: async (chunk) => {
          hash?.update(chunk);
          await fh.write(chunk);
        }
      }
    };

    let resp: HttpResponse;
    try {
      resp = await input.http(req);
    } catch (err) {
      // Network / abort / TLS — classify and rethrow with a sanitized
      // message. The URL itself does not carry a secret (Drive resource
      // ids are not tokens), but we still keep the classifier's message
      // as the ground truth.
      const c = classifyGoogleError(err);
      throw new GoogleDriveOperationError(
        c.code,
        c.sanitizedMessage,
        c.httpStatus,
        c.retryable
      );
    }

    if (resp.status !== 200) {
      // The body is never read into the error message. Google's error
      // bodies routinely echo request fragments and can carry PII.
      const synthetic = { status: resp.status, response: { status: resp.status, data: {} } };
      const c = classifyGoogleError(synthetic);
      throw new GoogleDriveOperationError(
        c.code,
        c.sanitizedMessage,
        c.httpStatus,
        c.retryable
      );
    }

    let totalBytes: bigint;
    if (resp.streamedBytes !== undefined) {
      // Streaming path (production `defaultHttpClient`): the client has
      // already enforced the ceiling against the advertised
      // `Content-Length` (before reading) and the running byte count.
      if (resp.sizeLimitExceeded === true) {
        throw new GoogleDriveOperationError(
          "REMOTE_SIZE_MISMATCH",
          `REMOTE_SIZE_MISMATCH: remote object exceeds ceiling ${input.maxBytes.toString()}`
        );
      }
      totalBytes = resp.streamedBytes;
    } else {
      // Buffered path (an injected client that ignores `sink`, e.g. a
      // test fake). Same two-stage ceiling: advertised length first,
      // then the bytes actually held.
      const contentLengthRaw = resp.headers["content-length"];
      if (typeof contentLengthRaw === "string" && /^\d+$/.test(contentLengthRaw)) {
        const advertised = BigInt(contentLengthRaw);
        if (advertised > input.maxBytes) {
          throw new GoogleDriveOperationError(
            "REMOTE_SIZE_MISMATCH",
            `REMOTE_SIZE_MISMATCH: advertised size ${advertised.toString()} exceeds ceiling ${input.maxBytes.toString()}`
          );
        }
      }
      totalBytes = BigInt(resp.body.byteLength);
      if (totalBytes > input.maxBytes) {
        throw new GoogleDriveOperationError(
          "REMOTE_SIZE_MISMATCH",
          `REMOTE_SIZE_MISMATCH: downloaded size ${totalBytes.toString()} exceeds ceiling ${input.maxBytes.toString()}`
        );
      }
      hash?.update(resp.body);
      await fh.write(resp.body, 0, resp.body.byteLength, 0);
    }

    await fh.sync();
    completed = true;
    return {
      absolutePath: destPath,
      bytesWritten: totalBytes,
      sha256Hex: hash ? hash.digest("hex") : null
    };
  } finally {
    // Close before unlink (Windows cannot delete an open file). A close
    // failure must neither skip the cleanup nor mask the original error;
    // on the success path it is rethrown so a bad flush is never ignored.
    let closeErr: unknown = null;
    try {
      await fh.close();
    } catch (err) {
      closeErr = err;
    }
    if (!completed) {
      // Best-effort cleanup — never leave a partial file behind.
      await unlink(destPath).catch(() => undefined);
    } else if (closeErr !== null) {
      await unlink(destPath).catch(() => undefined);
      throw closeErr;
    }
  }
}

/** Delete a downloaded staging artifact; swallows ENOENT. */
export async function deleteStagedFile(absolutePath: string): Promise<void> {
  await unlink(absolutePath).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    throw err;
  });
}

// ─── Belt-and-braces bearer sanity check (mirrors resumable-upload.ts) ────

function assertBearerLooksSafe(token: string): void {
  if (typeof token !== "string" || token.length === 0) {
    throw new GoogleDriveOperationError(
      "AUTHENTICATION_ERROR",
      "AUTHENTICATION_ERROR: access token missing for Drive download"
    );
  }
  if (/^Bearer\s+/i.test(token)) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: access token double-prefixed with 'Bearer '"
    );
  }
}
