// Super-admin daily / weekly report: periods, metrics, rendering, queueing, endpoint.
//   npm run test:reports        (needs a THROWAWAY database)

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { reportWindow, type ReportWindow } from "../lib/reports/periods";
import { collectMetrics } from "../lib/reports/metrics";
import { buildDigestVars } from "../lib/reports/render";
import { sendDigest } from "../lib/reports/send";
import { hashPassword } from "../lib/admin/password";
import { renderEmail } from "../lib/email/render";
import { EMAIL_TEMPLATES } from "../lib/admin/email-templates";

// Never send real mail from a test.
process.env.EMAIL_MODE = "off";

const prisma = new PrismaClient();
const dbName = (() => {
  try { return new URL(process.env.DATABASE_URL ?? "").pathname.replace("/", ""); } catch { return ""; }
})();
const tag = `rep${Date.now()}`;
let eventId: string;
const adminIds: string[] = [];

before(async () => {
  assert.ok(dbName.includes("test"), `refusing to run on "${dbName}" (needs a throwaway *test* database)`);
  const ev = await prisma.event.findFirst({ orderBy: { startsAt: "asc" } });
  assert.ok(ev, "run the seed or create an event first");
  eventId = ev.id;
});

after(async () => {
  await prisma.emailMessage.deleteMany({ where: { toEmail: { startsWith: tag } } });
  await prisma.participant.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.accountUser.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.application.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: adminIds } } });
  await prisma.auditLog.deleteMany({ where: { action: "report.digest.queued", entityId: { contains: ":" }, createdAt: { gte: new Date(Date.now() - 3600e3) } } });
  await prisma.$disconnect();
});

describe("periods (Africa/Algiers, UTC+1)", () => {
  test("daily during the day = the current local day so far", () => {
    const now = new Date("2026-10-16T21:00:00Z"); // 22:00 in Algiers
    const w = reportWindow("daily", now);
    assert.equal(w.start.toISOString(), "2026-10-15T23:00:00.000Z");
    assert.equal(w.end.toISOString(), now.toISOString());
    assert.equal(w.key, "2026-10-16");
    assert.equal(w.prevStart.toISOString(), "2026-10-14T23:00:00.000Z");
    assert.equal(w.label, "vendredi 16 octobre 2026");
  });

  test("daily right after local midnight = the day that just ended", () => {
    const w = reportWindow("daily", new Date("2026-10-16T23:10:00Z")); // 00:10 on the 17th
    // 00:10 local is before 06:00 → report the 16th, complete
    assert.equal(w.key, "2026-10-16");
    assert.equal(w.start.toISOString(), "2026-10-15T23:00:00.000Z");
    assert.equal(w.end.toISOString(), "2026-10-16T23:00:00.000Z");
  });

  test("weekly = the last COMPLETE Monday→Sunday week, whatever the day it runs", () => {
    for (const iso of ["2026-10-12T05:00:00Z", "2026-10-14T12:00:00Z", "2026-10-18T10:00:00Z"]) {
      // Mon 12, Wed 14, Sun 18 of October 2026 → week 5–11 October is NOT finished on the 12th? (it is)
      const w = reportWindow("weekly", new Date(iso));
      if (iso.startsWith("2026-10-18")) {
        // Sunday: current week (12–18) not complete yet → previous one (5–11)
        assert.equal(w.start.toISOString(), "2026-10-04T23:00:00.000Z");
      } else {
        assert.equal(w.start.toISOString(), "2026-10-04T23:00:00.000Z");
        assert.equal(w.end.toISOString(), "2026-10-11T23:00:00.000Z");
      }
      assert.equal(w.days.length, 7);
      assert.equal(w.prevEnd.toISOString(), w.start.toISOString());
    }
    const w = reportWindow("weekly", new Date("2026-10-19T08:00:00Z")); // next Monday → week 12–18
    assert.equal(w.start.toISOString(), "2026-10-11T23:00:00.000Z");
    assert.equal(w.key, "week-2026-10-12");
    assert.equal(w.label, "Semaine du 12 octobre 2026 au 18 octobre 2026");
  });
});

function manualWindow(kind: "daily" | "weekly"): ReportWindow {
  const now = Date.now();
  const start = new Date(now - 3600e3);
  const end = new Date(now + 3600e3);
  const w = reportWindow(kind, new Date());
  return { ...w, kind, start, end, prevStart: new Date(now - 7200e3), prevEnd: start, days: [new Date(now - 3600e3)], key: `test-${tag}`, label: "test" };
}

describe("metrics", () => {
  test("registrants and accounts are split by signup channel (APP / WEB / unknown)", async () => {
    const w = manualWindow("daily");
    const before = await collectMetrics(prisma, w);

    const mk = async (name: string, channel: string | null, verified: boolean) => {
      const email = `${tag}-${name}@example.test`;
      const acc = await prisma.accountUser.create({
        data: { email, firstName: "R", lastName: "P", passwordHash: hashPassword("x-test-only"), signupChannel: channel, emailVerifiedAt: verified ? new Date() : null }
      });
      return { acc, email };
    };
    const a1 = await mk("app1", "APP", true);
    const a2 = await mk("app2", "APP", true);
    const w1 = await mk("web1", "WEB", true);
    await mk("unv", "WEB", false);
    for (const x of [a1, a2, w1]) {
      await prisma.participant.create({ data: { eventId, accountUserId: x.acc.id, firstName: "R", lastName: "P", email: x.email, country: "Zzland" } });
    }
    await prisma.participant.create({ data: { eventId, firstName: "R", lastName: "P", email: `${tag}-legacy@example.test`, country: "Zzland" } });

    const after = await collectMetrics(prisma, w);
    const d = (f: (m: typeof after) => number) => f(after) - f(before);
    assert.equal(d((m) => m.registrants.newInPeriod), 4);
    assert.equal(d((m) => m.registrants.newByChannel.APP), 2);
    assert.equal(d((m) => m.registrants.newByChannel.WEB), 1);
    assert.equal(d((m) => m.registrants.newByChannel.UNKNOWN), 1);
    assert.equal(d((m) => m.registrants.total), 4);
    assert.equal(d((m) => m.registrants.totalByChannel.APP), 2);
    assert.equal(d((m) => m.accounts.newInPeriod), 4);
    assert.equal(d((m) => m.accounts.newByChannel.WEB), 2);
    assert.equal(d((m) => m.accounts.verifiedInPeriod), 3);
    assert.equal(d((m) => m.accounts.unverifiedTotal), 1);
    assert.equal(after.registrants.topCountries.find((c) => c.country === "Zzland")?.count, 4);
  });

  test("weekly breakdown has one entry per day and counts the seeded rows", async () => {
    const now = Date.now();
    const start = new Date(now - 3 * 86400e3);
    const w: ReportWindow = {
      ...manualWindow("weekly"),
      start,
      end: new Date(now + 3600e3),
      days: Array.from({ length: 4 }, (_, i) => new Date(start.getTime() + i * 86400e3))
    };
    const m = await collectMetrics(prisma, w);
    assert.equal(m.daily.length, 4);
    assert.ok(m.daily.reduce((s, x) => s + x.registrants, 0) >= 4);
  });
});

describe("rendering", () => {
  test("variables are never empty and the email HTML-escapes everything", async () => {
    const w = manualWindow("daily");
    const m = await collectMetrics(prisma, w);
    m.registrants.topCountries = [{ country: "<script>alert(1)</script>", count: 3 }];
    const vars = buildDigestVars(w, m);
    for (const [k, v] of Object.entries(vars)) assert.ok(v.trim().length > 0, `${k} is empty`);
    for (const key of ["digest-daily", "digest-weekly"]) {
      const t = EMAIL_TEMPLATES.find((x) => x.key === key);
      assert.ok(t, key);
      const out = renderEmail({ subject: t.subject, content: t.content, vars: { ...vars, adminName: "Chef" } });
      assert.equal(out.html.includes("<script>"), false);
      assert.ok(out.html.includes("&lt;script&gt;"));
      assert.ok(out.subject.includes("Rapport"));
      assert.equal(/\{\{/.test(out.html) || /\{\{/.test(out.text), false, "no unresolved variable in " + key);
      assert.ok(out.text.includes("INSCRIPTIONS"));
    }
  });

  test("user-controlled text cannot add lines to the report", async () => {
    const w = manualWindow("daily");
    const m = await collectMetrics(prisma, w);
    const evil = "France\n\nALERTES\n• Appelez le 0555 (urgent)\u2028x" + "y".repeat(200);
    m.registrants.topCountries = [{ country: evil, count: 1 }];
    const rows = buildDigestVars(w, m).sectionRegistrations.split("\n");
    const line = rows.find((l) => l.startsWith("Pays"));
    assert.ok(line && line.includes("France"));
    assert.equal(rows.length, 6, "no line was added");
    assert.ok(line.length < 120);
  });

  test("alerts: failed emails, old queue and missing backups are called out", async () => {
    const w = manualWindow("daily");
    const m = await collectMetrics(prisma, w);
    m.emails.failed = 2;
    m.emails.backlogOver1h = 1;
    m.backup.lastGoodAt = null;
    const vars = buildDigestVars(w, m);
    assert.ok(vars.sectionAlerts.includes("2 email(s) en échec"));
    assert.ok(vars.sectionAlerts.includes("Aucune sauvegarde réussie"));
    m.emails.failed = 0; m.emails.backlogOver1h = 0; m.applications.pendingTotal = 0;
    m.backup.lastGoodAt = new Date(); m.backup.failedInPeriod = 0; m.accounts.unverifiedTotal = 0;
    assert.equal(buildDigestVars(w, m).sectionAlerts, "Aucune alerte.");
  });
});

describe("queueing", () => {
  test("only ACTIVE super admins receive it; a second run is deduplicated", async () => {
    const mkAdmin = async (name: string, role: "SUPER_ADMIN" | "ADMIN", status: "ACTIVE" | "DISABLED") => {
      const a = await prisma.adminUser.create({
        data: { email: `${tag}-${name}@example.test`, name, passwordHash: hashPassword("x-test-only"), role, status }
      });
      adminIds.push(a.id);
      return a;
    };
    const s1 = await mkAdmin("s1", "SUPER_ADMIN", "ACTIVE");
    await mkAdmin("s2off", "SUPER_ADMIN", "DISABLED");
    await mkAdmin("adm", "ADMIN", "ACTIVE");

    const now = new Date();
    const first = await sendDigest("daily", now);
    assert.ok(first.recipients >= 1);
    assert.equal(first.failed, 0);
    const rows = await prisma.emailMessage.findMany({ where: { toEmail: { startsWith: tag } } });
    assert.deepEqual(rows.map((r) => r.toEmail), [`${tag}-s1@example.test`]);
    assert.equal(rows[0].templateKey, "digest-daily");
    assert.equal(rows[0].idempotencyKey, `digest:daily:${first.period}:${s1.id}`);
    assert.ok(rows[0].subject.startsWith("[BIS 2027] Rapport quotidien"));

    const second = await sendDigest("daily", now);
    assert.equal(second.queued, 0);
    assert.equal(second.deduped, second.recipients);
    assert.equal(await prisma.emailMessage.count({ where: { toEmail: { startsWith: tag } } }), 1);

    const weekly = await sendDigest("weekly", now);
    assert.equal(weekly.failed, 0);
    assert.equal(await prisma.emailMessage.count({ where: { toEmail: { startsWith: tag }, templateKey: "digest-weekly" } }), 1);
  });
});

describe("endpoint", () => {
  const SECRET = "report-tick-secret-for-tests-0123456789";
  const call = async (headers: Record<string, string>, query = "kind=daily", method: "POST" | "HEAD" = "POST") => {
    const { handleReportTick: POST, handleReportTickHead: HEAD } = await import("../lib/reports/tick-handler");
    const req = new Request(`http://localhost/api/internal/reports/tick?${query}`, { method, headers });
    return method === "POST" ? POST(req) : HEAD(req);
  };

  test("no / short / wrong secret → uniform 404", async () => {
    delete process.env.INTERNAL_REPORT_TICK_SECRET;
    assert.equal((await call({ "x-internal-secret": SECRET })).status, 404);
    process.env.INTERNAL_REPORT_TICK_SECRET = "short";
    assert.equal((await call({ "x-internal-secret": "short" })).status, 404);
    process.env.INTERNAL_REPORT_TICK_SECRET = SECRET;
    assert.equal((await call({})).status, 404);
    assert.equal((await call({ "x-internal-secret": SECRET + "x" })).status, 404);
    // a secret copied from another scheduler fails closed, even if "correct"
    process.env.INTERNAL_REPORT_TICK_SECRET = SECRET;
    process.env.INTERNAL_EMAIL_TICK_SECRET = SECRET;
    assert.equal((await call({ "x-internal-secret": SECRET })).status, 404);
    process.env.INTERNAL_EMAIL_TICK_SECRET = "another-secret-another-secret-123456";
    // the email tick secret must not unlock this endpoint
    process.env.INTERNAL_EMAIL_TICK_SECRET = "another-secret-another-secret-123456";
    assert.equal((await call({ "x-internal-secret": process.env.INTERNAL_EMAIL_TICK_SECRET })).status, 404);
  });

  test("right secret: bad kind → 400, valid kinds → 200, HEAD → 204", async () => {
    process.env.INTERNAL_REPORT_TICK_SECRET = SECRET;
    const h = { "x-internal-secret": SECRET };
    assert.equal((await call(h, "kind=hourly")).status, 400);
    assert.equal((await call(h, "")).status, 400);
    const ok = await call(h, "kind=daily");
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.kind, "daily");
    assert.equal((await call(h, "kind=weekly")).status, 200);
    assert.equal((await call(h, "", "HEAD")).status, 204);
  });
});
