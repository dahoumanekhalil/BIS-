// Target guard for the DR-RESTORE scripts (provision / restore / validate).
//
// Refuses unless the process is unmistakably pointed at the dedicated DR
// restore target:
//   * `DR_ENVIRONMENT_LABEL=DR-RESTORE`;
//   * DATABASE_URL: loopback host, DR port, database
//     `getplus_summit_2026_dr_restore`, only harmless query keys;
//   * server side (with a client): the same `checkRemoteRestoreTarget`
//     the application enforces — restore-target marker present, database
//     not deny-listed.
// Never prints any part of the connection string.

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import type { PrismaClient } from "@prisma/client";

import { checkRemoteRestoreTarget } from "../lib/backup/replication/restore-target";
import { DR_ALLOWED_QUERY_KEYS, DR_DATABASE_HOSTS, DR_DATABASE_PORT } from "./dr-nonprod-guard";

export const DR_RESTORE_DATABASE_NAME = "getplus_summit_2026_dr_restore";

/**
 * Our own plain `Error`s carry fixed messages; anything else (Prisma,
 * fs, network) is reported by class name only — such messages can embed
 * connection details or paths.
 */
export function safeErrorLabel(err: unknown): string {
  if (err instanceof Error && err.constructor === Error) return err.message;
  return err instanceof Error ? err.constructor.name : "unknown";
}

function refuse(reason: string): never {
  process.stderr.write(`Refusing to run: not the DR-RESTORE target (${reason}).\n`);
  process.exit(1);
}

/** Label + connection-string shape (shared by both guards). */
function assertRestoreUrlShape(): void {
  if (process.env.DR_ENVIRONMENT_LABEL !== "DR-RESTORE") refuse("DR_ENVIRONMENT_LABEL is not DR-RESTORE");
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    refuse("DATABASE_URL unparsable or missing");
  }
  if (!DR_DATABASE_HOSTS.has(url.hostname)) refuse("host is not loopback");
  if (url.port !== DR_DATABASE_PORT) refuse("port is not the DR port");
  if (url.pathname.replace(/^\//, "") !== DR_RESTORE_DATABASE_NAME) refuse("database name is not the DR restore database");
  for (const key of url.searchParams.keys()) {
    if (!DR_ALLOWED_QUERY_KEYS.has(key)) refuse(`query parameter '${key}' is not allowed`);
  }
}

/**
 * READ-ONLY tooling only (post-restore validation). A successful restore
 * clears the single-use marker, so on a RECOVERED target only the label,
 * the URL shape and the server-reported database name are pinned. Never
 * use this from a script that writes — use `assertDrRestoreTarget`.
 */
export async function assertDrRestoreTargetReadOnly(client: PrismaClient): Promise<void> {
  assertRestoreUrlShape();
  const rows = await client.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
  if (rows[0]?.db !== DR_RESTORE_DATABASE_NAME) refuse("server reports a different database");
}

/** Full guard (marker required) — for anything that restores or writes. */
export function assertDrRestoreTarget(): void;
export function assertDrRestoreTarget(client: PrismaClient): Promise<void>;
export function assertDrRestoreTarget(client?: PrismaClient): void | Promise<void> {
  assertRestoreUrlShape();
  if (!client) return;
  return checkRemoteRestoreTarget(client).then((r) => {
    if (!r.ok) refuse(`server-side identity check: ${r.reason}`);
    if (r.database !== DR_RESTORE_DATABASE_NAME) refuse("server reports a different database");
  });
}

/** SYSTEM, BUILTIN\Administrators — plus the current user (resolved live). */
const ALLOWED_SIDS = new Set(["S-1-5-18", "S-1-5-32-544"]);

/**
 * Refuse to write a credential into a directory that anyone beyond the
 * operator, SYSTEM and Administrators can reach. On Windows the ACL is
 * the only protection (`mode` is ignored). Principals are compared by
 * SID (an ALLOW-list — catches Everyone, Authenticated Users, Users,
 * INTERACTIVE, …) because `icacls` prints localized names.
 */
export function assertProtectedDirectory(dir: string): void {
  if (process.platform !== "win32") {
    if ((statSync(dir).mode & 0o077) !== 0) {
      throw new Error("password directory is group/world accessible; chmod 700 it before provisioning");
    }
    return;
  }
  // The path travels as an environment variable, never spliced into the
  // command text; no shell is involved (execFileSync with an argv array).
  // The child inherits the environment MINUS every secret-bearing variable
  // (by pattern, so future secrets are excluded too), and PowerShell is
  // resolved by absolute path, not PATH.
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DR_ACL_DIR: dir };
  for (const k of Object.keys(childEnv)) {
    if (/^(DATABASE_URL|GOOGLE_DRIVE_.*|.*(SECRET|_KEY|TOKEN|PASSWORD).*)$/i.test(k)) delete childEnv[k];
  }
  const sids = execFileSync(
    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
        "(Get-Acl -LiteralPath $env:DR_ACL_DIR).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }"
    ],
    { encoding: "utf8", env: childEnv }
  )
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const [currentUser, ...aceSids] = sids;
  if (!currentUser || aceSids.length === 0) throw new Error("could not read the password directory ACL");
  if (aceSids.some((sid) => sid !== currentUser && !ALLOWED_SIDS.has(sid))) {
    throw new Error("password directory ACL grants access beyond the operator, SYSTEM and Administrators; harden it before provisioning");
  }
}
