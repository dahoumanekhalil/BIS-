// DR-NONPROD operator password rotation.
//
// Replaces the DR operator's password with a fresh 192-bit CSPRNG value,
// revokes every session of that operator, and writes the new clear-text
// password ONLY to the protected local file C:\bis-dr-nonprod\dr-operator-password
// (overwritten in place, so the file keeps its restricted ACL).
// Never prints the password, its hash, or any part of DATABASE_URL.
//
// Usage (DR env loaded):
//   set -a && . /c/bis-dr-nonprod/.env.dr && set +a
//   npx tsx scripts/dr-nonprod-rotate-operator-password.ts
//
// Refuses to run unless DR_ENVIRONMENT_LABEL=DR-NONPROD AND DATABASE_URL
// (plus the server's current_database()) identify the isolated DR DB.

import { PrismaClient } from "@prisma/client";
import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { hashPassword, verifyPassword } from "../lib/admin/password";
import { assertDrDatabaseTarget } from "./dr-nonprod-guard";

const OPERATOR_EMAIL = "dr-operator@dr-nonprod.local";
const PASSWORD_FILE = "C:\\bis-dr-nonprod\\dr-operator-password";

if (process.env.DR_ENVIRONMENT_LABEL !== "DR-NONPROD") {
  process.stderr.write("Refusing to run: DR_ENVIRONMENT_LABEL != 'DR-NONPROD'.\n");
  process.exit(1);
}
assertDrDatabaseTarget();

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    await assertDrDatabaseTarget(prisma);
    const operator = await prisma.adminUser.findUnique({
      where: { email: OPERATOR_EMAIL },
      select: { id: true, passwordHash: true }
    });
    if (!operator) {
      process.stderr.write("DR operator not found — nothing rotated.\n");
      process.exit(1);
    }

    // The file must already exist: overwriting keeps its protected ACL,
    // whereas creating it fresh would rely on directory inheritance.
    await fs.access(PASSWORD_FILE);
    const oldPassword = (await fs.readFile(PASSWORD_FILE, "utf8")).trim();

    const newPassword = randomBytes(24).toString("base64url");
    const newHash = hashPassword(newPassword);

    // Hash update + session revocation + audit row are one atomic DB change
    // (DB-only; no external I/O inside the transaction). The audit records
    // the count actually deleted inside the same transaction.
    const revoked = await prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id: operator.id },
        data: { passwordHash: newHash }
      });
      const deleted = await tx.adminSession.deleteMany({ where: { userId: operator.id } });
      await tx.auditLog.create({
        data: {
          userId: operator.id,
          action: "admin.password.rotate",
          entity: "AdminUser",
          entityId: operator.id,
          meta: { tool: "dr-nonprod-rotate-operator-password", sessionsRevoked: deleted.count }
        }
      });
      return deleted;
    });

    await fs.writeFile(PASSWORD_FILE, newPassword + "\n", "utf8");

    const stored = await prisma.adminUser.findUniqueOrThrow({
      where: { id: operator.id },
      select: { passwordHash: true }
    });
    const fileValue = (await fs.readFile(PASSWORD_FILE, "utf8")).trim();
    process.stdout.write(
      [
        `[rotate] operator id=${operator.id}`,
        `[rotate] sessions revoked=${revoked.count}`,
        `[rotate] new password verifies against stored hash: ${verifyPassword(fileValue, stored.passwordHash)}`,
        `[rotate] old password still verifies: ${oldPassword.length > 0 && verifyPassword(oldPassword, stored.passwordHash)}`,
        `[rotate] new password length=${fileValue.length}`
      ].join("\n") + "\n"
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // Name only — Prisma error messages can embed connection details.
  process.stderr.write(
    "DR operator rotation failed: " + (err instanceof Error ? err.constructor.name : "unknown") + "\n"
  );
  process.exit(1);
});
