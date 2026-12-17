import "server-only";

import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

// Admin-initiated password reset (users.manage). Kept out of
// `lib/admin/auth.ts` (which pulls in `next/headers`) so it can be
// exercised directly by node:test.

/**
 * Apply an AdminUser update that changes the password AND end that
 * account's sessions in ONE transaction. Either both happen or neither:
 * a reset must never report success while a stolen session survives it.
 * Errors propagate (no swallowing) so the caller cannot report success.
 *
 * `keepRawSessionToken` — the acting admin's own session token, kept so
 * an admin editing their own row is not signed out. For any other
 * target it matches none of their rows (token hashes are unique).
 * Hashing matches `lib/admin/auth.ts` (SHA-256 hex of the raw token).
 *
 * Returns the number of sessions revoked.
 */
export async function updateAdminUserRevokingSessions(
  userId: string,
  data: Prisma.AdminUserUpdateInput,
  keepRawSessionToken: string | null
): Promise<number> {
  const keepHash = keepRawSessionToken
    ? createHash("sha256").update(keepRawSessionToken).digest("hex")
    : null;
  const [, revoked] = await prisma.$transaction([
    prisma.adminUser.update({ where: { id: userId }, data }),
    prisma.adminSession.deleteMany({
      where: keepHash ? { userId, NOT: { tokenHash: keepHash } } : { userId }
    })
  ]);
  return revoked.count;
}
