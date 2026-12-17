// Report periods (pure, no I/O). Event time zone = Africa/Algiers (UTC+1, no
// daylight saving), so "today" and "this week" follow the organisers' clock,
// not the server's.

export const TZ_OFFSET_MS = 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

export type ReportKind = "daily" | "weekly";

export type ReportWindow = {
  kind: ReportKind;
  /** [start, end) in UTC */
  start: Date;
  end: Date;
  /** Comparison window, same length, immediately before. */
  prevStart: Date;
  prevEnd: Date;
  /** Stable id of the period, used for idempotency ("2026-10-16"). */
  key: string;
  /** Human label (French). */
  label: string;
  /** Local start-of-day (UTC ms) of each day of the window, for breakdowns. */
  days: Date[];
};

const WEEKDAYS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const MONTHS = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre"
];

function localMidnight(ms: number): number {
  return Math.floor((ms + TZ_OFFSET_MS) / DAY) * DAY - TZ_OFFSET_MS;
}

export function localDateKey(d: Date): string {
  return new Date(d.getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function frenchDate(d: Date, withWeekday = true): string {
  const l = new Date(d.getTime() + TZ_OFFSET_MS);
  const base = `${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]} ${l.getUTCFullYear()}`;
  return withWeekday ? `${WEEKDAYS[l.getUTCDay()]} ${base}` : base;
}

export function reportWindow(kind: ReportKind, now: Date = new Date()): ReportWindow {
  const todayStart = localMidnight(now.getTime());

  if (kind === "daily") {
    // Run just after midnight (before 06:00 local) → report the day that just
    // ended; otherwise report the current day so far.
    const finished = now.getTime() - todayStart < 6 * 60 * 60 * 1000;
    const start = finished ? todayStart - DAY : todayStart;
    const end = finished ? todayStart : now.getTime();
    const prevStart = start - DAY;
    return {
      kind,
      start: new Date(start),
      end: new Date(end),
      prevStart: new Date(prevStart),
      prevEnd: new Date(prevStart + (end - start)),
      key: localDateKey(new Date(start)),
      label: frenchDate(new Date(start)),
      days: [new Date(start)]
    };
  }

  // Weekly: the last COMPLETE Monday→Sunday week.
  const dayIndex = Math.floor((todayStart + TZ_OFFSET_MS) / DAY); // 0 = 1970-01-01 (Thursday)
  const sinceMonday = (dayIndex + 3) % 7; // Monday = 0
  const thisMonday = todayStart - sinceMonday * DAY;
  const start = thisMonday - 7 * DAY;
  const end = thisMonday;
  const days = Array.from({ length: 7 }, (_, i) => new Date(start + i * DAY));
  return {
    kind,
    start: new Date(start),
    end: new Date(end),
    prevStart: new Date(start - 7 * DAY),
    prevEnd: new Date(start),
    key: `week-${localDateKey(new Date(start))}`,
    label: `Semaine du ${frenchDate(new Date(start), false)} au ${frenchDate(new Date(end - DAY), false)}`,
    days
  };
}
