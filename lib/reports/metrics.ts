import "server-only";

import { Prisma, PrismaClient } from "@prisma/client";
import { TZ_OFFSET_MS, type ReportWindow } from "./periods";

// Everything the super-admin report shows, computed with read-only queries.
// Counts only — no personal data leaves this module.

export type Channel = "APP" | "WEB" | "UNKNOWN";
export type ByChannel = Record<Channel, number>;

export type DigestMetrics = {
  generatedAt: Date;
  registrants: {
    newInPeriod: number;
    newInPrev: number;
    newByChannel: ByChannel;
    total: number;
    totalByChannel: ByChannel;
    byStatus: Record<string, number>;
    topCountries: Array<{ country: string; count: number }>;
  };
  accounts: {
    newInPeriod: number;
    newInPrev: number;
    newByChannel: ByChannel;
    verifiedInPeriod: number;
    total: number;
    unverifiedTotal: number;
  };
  applications: {
    newByType: Record<string, number>;
    newInPeriod: number;
    newInPrev: number;
    pendingTotal: number;
    decided: Record<string, number>;
  };
  checkins: {
    byResult: Record<string, number>;
    total: number;
    prevTotal: number;
    uniqueAdmittedAllTime: number;
  };
  badges: { issued: number; regenerated: number; revoked: number; activeTotal: number };
  emails: { sent: number; failed: number; queued: number; backlogOver1h: number };
  contactMessages: number;
  backup: {
    lastGoodAt: Date | null;
    failedInPeriod: number;
  };
  daily: Array<{ day: string; registrants: number; accounts: number }>;
};

const emptyChannels = (): ByChannel => ({ APP: 0, WEB: 0, UNKNOWN: 0 });

function toChannels(rows: Array<{ ch: string | null; n: number }>): ByChannel {
  const out = emptyChannels();
  for (const r of rows) {
    const k: Channel = r.ch === "APP" ? "APP" : r.ch === "WEB" ? "WEB" : "UNKNOWN";
    out[k] += r.n;
  }
  return out;
}

export async function collectMetrics(
  db: PrismaClient,
  w: ReportWindow,
  now: Date = new Date()
): Promise<DigestMetrics> {
  const inP = { gte: w.start, lt: w.end };
  const inPrev = { gte: w.prevStart, lt: w.prevEnd };

  const [
    newReg,
    newRegPrev,
    newRegCh,
    regTotal,
    regTotalCh,
    regStatus,
    regCountries,
    newAcc,
    newAccPrev,
    newAccCh,
    accVerified,
    accTotal,
    accUnverified,
    appByType,
    appPrev,
    appPending,
    appDecided,
    ciByResult,
    ciPrev,
    ciUnique,
    badgeActions,
    badgeActive,
    mailByStatus,
    mailBacklog,
    contactCount,
    lastGood,
    backupFailed,
    dailyRows
  ] = await Promise.all([
    db.participant.count({ where: { createdAt: inP } }),
    db.participant.count({ where: { createdAt: inPrev } }),
    db.$queryRaw<Array<{ ch: string | null; n: number }>>(Prisma.sql`
      SELECT a."signupChannel" AS ch, count(*)::int AS n
      FROM "Participant" p LEFT JOIN "AccountUser" a ON a.id = p."accountUserId"
      WHERE p."createdAt" >= ${w.start} AND p."createdAt" < ${w.end}
      GROUP BY 1`),
    db.participant.count(),
    db.$queryRaw<Array<{ ch: string | null; n: number }>>(Prisma.sql`
      SELECT a."signupChannel" AS ch, count(*)::int AS n
      FROM "Participant" p LEFT JOIN "AccountUser" a ON a.id = p."accountUserId"
      GROUP BY 1`),
    db.participant.groupBy({ by: ["status"], _count: { _all: true } }),
    db.participant.groupBy({
      by: ["country"],
      where: { createdAt: inP },
      _count: { _all: true },
      orderBy: { _count: { country: "desc" } },
      take: 5
    }),
    db.accountUser.count({ where: { createdAt: inP } }),
    db.accountUser.count({ where: { createdAt: inPrev } }),
    db.$queryRaw<Array<{ ch: string | null; n: number }>>(Prisma.sql`
      SELECT "signupChannel" AS ch, count(*)::int AS n FROM "AccountUser"
      WHERE "createdAt" >= ${w.start} AND "createdAt" < ${w.end} GROUP BY 1`),
    db.accountUser.count({ where: { emailVerifiedAt: inP } }),
    db.accountUser.count(),
    db.accountUser.count({ where: { emailVerifiedAt: null } }),
    db.application.groupBy({ by: ["type"], where: { createdAt: inP }, _count: { _all: true } }),
    db.application.count({ where: { createdAt: inPrev } }),
    db.application.count({ where: { status: { in: ["RECEIVED", "UNDER_REVIEW"] } } }),
    db.application.groupBy({
      by: ["status"],
      where: { reviewedAt: inP, status: { in: ["APPROVED", "REJECTED"] } },
      _count: { _all: true }
    }),
    db.checkIn.groupBy({ by: ["result"], where: { scannedAt: inP }, _count: { _all: true } }),
    db.checkIn.count({ where: { scannedAt: inPrev } }),
    db.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(DISTINCT "participantId")::int AS n FROM "CheckIn" WHERE result = 'VALID'`),
    db.auditLog.groupBy({
      by: ["action"],
      where: { createdAt: inP, action: { in: ["badge.issue", "badge.regenerate", "badge.revoke"] } },
      _count: { _all: true }
    }),
    db.badgeCredential.count({ where: { status: "ACTIVE" } }),
    db.emailMessage.groupBy({ by: ["status"], where: { createdAt: inP }, _count: { _all: true } }),
    db.emailMessage.count({
      where: { status: "QUEUED", createdAt: { lt: new Date(now.getTime() - 60 * 60 * 1000) } }
    }),
    db.auditLog.count({ where: { createdAt: inP, action: "contact.submit" } }),
    db.backup.findFirst({
      where: { status: { in: ["COMPLETED", "VERIFIED"] }, completedAt: { not: null } },
      orderBy: { completedAt: "desc" },
      select: { completedAt: true }
    }),
    db.backup.count({ where: { status: "FAILED", startedAt: inP } }),
    w.kind === "weekly"
      ? db.$queryRaw<Array<{ day: string; kind: string; n: number }>>(Prisma.sql`
          SELECT to_char(("createdAt" + (${TZ_OFFSET_MS}::int * interval '1 millisecond')), 'YYYY-MM-DD') AS day,
                 'registrants' AS kind, count(*)::int AS n
          FROM "Participant" WHERE "createdAt" >= ${w.start} AND "createdAt" < ${w.end} GROUP BY 1
          UNION ALL
          SELECT to_char(("createdAt" + (${TZ_OFFSET_MS}::int * interval '1 millisecond')), 'YYYY-MM-DD'),
                 'accounts', count(*)::int
          FROM "AccountUser" WHERE "createdAt" >= ${w.start} AND "createdAt" < ${w.end} GROUP BY 1`)
      : Promise.resolve([])
  ]);

  const rec = <T extends string>(rows: Array<{ k: T; n: number }>) =>
    Object.fromEntries(rows.map((r) => [r.k, r.n])) as Record<string, number>;
  const act = (a: string) => badgeActions.find((r) => r.action === a)?._count._all ?? 0;
  const mail = (s: string) => mailByStatus.find((r) => r.status === s)?._count._all ?? 0;

  const dailyMap = new Map<string, { registrants: number; accounts: number }>();
  for (const d of w.days) {
    dailyMap.set(new Date(d.getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10), {
      registrants: 0,
      accounts: 0
    });
  }
  for (const r of dailyRows) {
    const cell = dailyMap.get(r.day);
    if (cell) cell[r.kind === "registrants" ? "registrants" : "accounts"] = r.n;
  }

  const ciRec = rec(ciByResult.map((r) => ({ k: r.result, n: r._count._all })));

  return {
    generatedAt: now,
    registrants: {
      newInPeriod: newReg,
      newInPrev: newRegPrev,
      newByChannel: toChannels(newRegCh),
      total: regTotal,
      totalByChannel: toChannels(regTotalCh),
      byStatus: rec(regStatus.map((r) => ({ k: r.status, n: r._count._all }))),
      topCountries: regCountries.map((r) => ({ country: r.country, count: r._count._all }))
    },
    accounts: {
      newInPeriod: newAcc,
      newInPrev: newAccPrev,
      newByChannel: toChannels(newAccCh),
      verifiedInPeriod: accVerified,
      total: accTotal,
      unverifiedTotal: accUnverified
    },
    applications: {
      newByType: rec(appByType.map((r) => ({ k: r.type, n: r._count._all }))),
      newInPeriod: appByType.reduce((s, r) => s + r._count._all, 0),
      newInPrev: appPrev,
      pendingTotal: appPending,
      decided: rec(appDecided.map((r) => ({ k: r.status, n: r._count._all })))
    },
    checkins: {
      byResult: ciRec,
      total: Object.values(ciRec).reduce((s, n) => s + n, 0),
      prevTotal: ciPrev,
      uniqueAdmittedAllTime: ciUnique[0]?.n ?? 0
    },
    badges: {
      issued: act("badge.issue"),
      regenerated: act("badge.regenerate"),
      revoked: act("badge.revoke"),
      activeTotal: badgeActive
    },
    emails: {
      sent: mail("SENT"),
      failed: mail("FAILED"),
      queued: mail("QUEUED"),
      backlogOver1h: mailBacklog
    },
    contactMessages: contactCount,
    backup: { lastGoodAt: lastGood?.completedAt ?? null, failedInPeriod: backupFailed },
    daily: [...dailyMap.entries()].map(([day, v]) => ({ day, ...v }))
  };
}
