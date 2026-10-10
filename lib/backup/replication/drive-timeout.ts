import "server-only";

// Hard deadlines for Google requests made by the replication tree outside
// our own resumable HTTP client (R-2 / CL-1 heartbeat bound):
//   * every Drive METADATA request (files.get / files.list), and
//   * the OAuth access-token fetch.
//
// The resumable byte transfer already runs on our own HTTP client with a
// per-request timeout (./http.ts). The googleapis client deliberately has
// no global timeout (./drive-client.ts), so without this wrapper a single
// hung metadata call could outlive the worker watchdog ceiling and let a
// live owner be reclaimed while it still issues Drive requests. Wrapped,
// the longest gap between two ownership heartbeats is bounded by a few
// `httpTimeoutMs` (config-capped at 600 s) plus, on a resumed session,
// one local re-hash of the already-sent prefix (the uploader heartbeats
// again right after that re-hash, before its first Drive write).
//
// Both layers are applied to metadata calls: the per-request `timeout`
// option (gaxios aborts the request) and a Promise.race backstop that
// rejects even if a client ignores the option. The rejection is a
// retryable, sanitized TIMEOUT.
//
// Absolute invariants: no DB access, no logging, no secrets in errors.

import type { DriveFolderApi } from "./folder";
import { GoogleDriveOperationError } from "./errors";

/** Reject with a retryable, sanitized TIMEOUT if `work` is not settled within `timeoutMs`. */
export function withDeadline<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(
      new GoogleDriveOperationError(
        "CONFIGURATION_ERROR",
        "CONFIGURATION_ERROR: Google request timeout must be a positive integer"
      )
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new GoogleDriveOperationError(
            "TIMEOUT",
            `TIMEOUT: ${what} exceeded the configured HTTP timeout`,
            null,
            true
          )
        ),
      timeoutMs
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function boundedDriveApi(drive: DriveFolderApi, timeoutMs: number): DriveFolderApi {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new GoogleDriveOperationError(
      "CONFIGURATION_ERROR",
      "CONFIGURATION_ERROR: Drive metadata timeout must be a positive integer"
    );
  }
  const what = "Google Drive metadata request";
  return {
    files: {
      get: (params) => withDeadline(drive.files.get(params, { timeout: timeoutMs }), timeoutMs, what),
      list: (params) => withDeadline(drive.files.list(params, { timeout: timeoutMs }), timeoutMs, what)
    }
  };
}
