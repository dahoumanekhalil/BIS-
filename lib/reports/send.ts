import "server-only";

import { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { queueTemplatedEmail } from "@/lib/email/queue";
import { collectMetrics } from "./metrics";
import { buildDigestVars } from "./render";
import { reportWindow, type ReportKind } from "./periods";

// Queues the digest for every ACTIVE super admin through the normal email
// outbox (same retry / audit path as every other email). Idempotent per
// (kind, period, admin): a scheduler that fires twice, or a retry, never sends
// the same report twice.

export type DigestResult = {
  kind: ReportKind;
  period: string;
  recipients: number;
  queued: number;
  deduped: number;
  failed: number;
};

export async function sendDigest(
  kind: ReportKind,
  now: Date = new Date(),
  db: PrismaClient = prisma
): Promise<DigestResult> {
  const w = reportWindow(kind, now);
  const admins = await db.adminUser.findMany({
    where: { role: "SUPER_ADMIN", status: "ACTIVE" },
    select: { id: true, email: true, name: true }
  });
  const result: DigestResult = {
    kind,
    period: w.key,
    recipients: admins.length,
    queued: 0,
    deduped: 0,
    failed: 0
  };
  if (admins.length === 0) return result;

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/+$/, "");
  const vars = buildDigestVars(
    w,
    await collectMetrics(db, w, now),
    /^https:\/\//.test(siteUrl) ? siteUrl : undefined
  );

  for (const admin of admins) {
    const r = await queueTemplatedEmail({
      templateKey: `digest-${kind}`,
      to: admin.email,
      toName: admin.name,
      vars: { ...vars, adminName: admin.name },
      idempotencyKey: `digest:${kind}:${w.key}:${admin.id}`
    });
    if (!r.ok) result.failed += 1;
    else if (r.deduped) result.deduped += 1;
    else result.queued += 1;
  }
  return result;
}
