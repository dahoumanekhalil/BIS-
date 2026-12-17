import "server-only";

import { timingSafeStringEquals } from "@/lib/email/crypto";
import { sendDigest } from "@/lib/reports/send";
import { audit } from "@/lib/admin/audit";

// Request handling of /api/internal/reports/tick (kept free of next/server so
// it can be unit-tested). Protected by its OWN secret (INTERNAL_REPORT_TICK_SECRET,
// >= 24 chars) in the `x-internal-secret` header, compared in constant time.
// Anything else gets a uniform 404. Idempotent per period.

const HEADER = "x-internal-secret";

function hasSecret(req: Request): boolean {
  const expected = process.env.INTERNAL_REPORT_TICK_SECRET;
  if (!expected || expected.length < 24) return false;
  // Fail closed if this secret was copied from another scheduler's secret.
  if (
    expected === process.env.INTERNAL_EMAIL_TICK_SECRET ||
    expected === process.env.INTERNAL_BACKUP_TICK_SECRET
  ) {
    return false;
  }
  const provided = req.headers.get(HEADER);
  if (!provided) return false;
  return timingSafeStringEquals(provided, expected);
}

export async function handleReportTick(req: Request): Promise<Response> {
  if (!hasSecret(req)) return new Response("Not found", { status: 404 });

  const kind = new URL(req.url).searchParams.get("kind");
  if (kind !== "daily" && kind !== "weekly") {
    return Response.json({ ok: false, message: "kind must be daily or weekly." }, { status: 400 });
  }

  try {
    const result = await sendDigest(kind);
    await audit({
      userId: null,
      action: "report.digest.queued",
      entity: "Report",
      entityId: `${kind}:${result.period}`,
      meta: result
    });
    return Response.json({ ok: true, ...result });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[reports.tick] failed", err instanceof Error ? err.message : err);
    return Response.json({ ok: false, message: "Report tick failed." }, { status: 500 });
  }
}

export function handleReportTickHead(req: Request): Response {
  return new Response(null, { status: hasSecret(req) ? 204 : 404 });
}
