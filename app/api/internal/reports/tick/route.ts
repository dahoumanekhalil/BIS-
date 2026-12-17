import { handleReportTick, handleReportTickHead } from "@/lib/reports/tick-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Scheduler endpoint (cPanel cron):
//   POST /api/internal/reports/tick?kind=daily    (e.g. every day 23:55)
//   POST /api/internal/reports/tick?kind=weekly   (e.g. every Monday 07:00)
// See lib/reports/tick-handler.ts for the protection rules.

export async function POST(req: Request) {
  return handleReportTick(req);
}

export async function HEAD(req: Request) {
  return handleReportTickHead(req);
}

// Any other method looks like a missing page (uniform 404).
const notFound = () => new Response("Not found", { status: 404 });
export const GET = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
