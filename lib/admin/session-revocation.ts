import "server-only";

import { createHash } from "crypto";

import { prisma } from "@/lib/db";

// Admin session token hashing + bulk revocation, kept free of Next.js
// request APIs (`next/headers`, `next/navigation`) so it can be exercised
// directly by tests. `lib/admin/auth.ts` re-exports the public parts —
// callers keep importing from there.

// Phase 15 — the DB stores only sha256(rawToken). The raw token lives
// exclusively in the client's HTTP-only cookie; a DB dump cannot be
// replayed directly as a session because sha256 is one-way. Mirrors the
// AccountSession pattern (lib/account/auth.ts:hashToken).
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Delete every AdminSession for `userId` EXCEPT the one whose raw cookie
 * token is presented by the caller (typically read from the request via
 * `readSessionToken`). Used by the "change password" flow and by
 * "sign out all other sessions", so a hijacked / shared-workstation
 * session is locked out while the actor's own tab stays logged in.
 *
 * `currentRawToken` may be null (caller has no cookie) — in that case
 * every session for the user is deleted. Returns the number of rows
 * removed. A database failure REJECTS (never reported as "0 removed"):
 * each caller decides whether revocation is best-effort or must surface.
 */
export async function revokeOtherAdminSessions(
  userId: string,
  currentRawToken: string | null
): Promise<number> {
  const currentHash = currentRawToken ? hashToken(currentRawToken) : null;
  const where = currentHash
    ? { userId, NOT: { tokenHash: currentHash } }
    : { userId };
  const { count } = await prisma.adminSession.deleteMany({ where });
  return count;
}
