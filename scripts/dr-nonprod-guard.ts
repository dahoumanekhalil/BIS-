// Shared target guard for the DR-NONPROD scripts (seed / backup / rotation).
//
// The `DR_ENVIRONMENT_LABEL` check in each script is necessary but not
// sufficient: a stale shell could carry the label while `DATABASE_URL`
// points somewhere else. These checks refuse unless the connection string
// AND (when a client is supplied) the server itself identify the isolated
// DR database. Never prints any part of the connection string.

import type { PrismaClient } from "@prisma/client";

export const DR_DATABASE_NAME = "getplus_summit_2026_dr";
export const DR_DATABASE_PORT = "5433";
export const DR_DATABASE_HOSTS = new Set(["127.0.0.1", "localhost"]);
export const DR_ALLOWED_QUERY_KEYS = new Set([
  "schema",
  "connection_limit",
  "pool_timeout",
  "connect_timeout",
  "socket_timeout",
  "sslmode",
  "application_name"
]);

function refuse(reason: string): never {
  process.stderr.write(`Refusing to run: DATABASE_URL is not the DR-NONPROD target (${reason}).\n`);
  process.exit(1);
}

/**
 * Without a client: validates the DATABASE_URL shape (loopback host,
 * DR port, DR database name). With a client: additionally asks the
 * server for `current_database()`.
 */
export function assertDrDatabaseTarget(): void;
export function assertDrDatabaseTarget(client: PrismaClient): Promise<void>;
export function assertDrDatabaseTarget(client?: PrismaClient): void | Promise<void> {
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    refuse("unparsable or missing");
  }
  if (!DR_DATABASE_HOSTS.has(url.hostname)) refuse("host is not loopback");
  if (url.port !== DR_DATABASE_PORT) refuse("port is not the DR port");
  if (url.pathname.replace(/^\//, "") !== DR_DATABASE_NAME) refuse("database name is not the DR database");
  // Query parameters can override connection targets (e.g. `host=`,
  // `port=`, `dbname=` in libpq-style URLs), so only a closed set of
  // harmless tuning keys is accepted.
  for (const key of url.searchParams.keys()) {
    if (!DR_ALLOWED_QUERY_KEYS.has(key)) refuse(`query parameter '${key}' is not allowed`);
  }
  if (!client) return;
  return client
    .$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`
    .then((rows) => {
      if (rows[0]?.db !== DR_DATABASE_NAME) refuse("server reports a different database");
    });
}
