// BIS email design tokens — kept in one place so every template
// stays visually consistent.

export const EMAIL_COLORS = {
  frost: "#F8FAF9",
  white: "#FFFFFF",
  ink: "#111827",
  inkSoft: "#334155",
  inkMuted: "#64748B",
  line: "#E6E8ED",
  cobalt: "#2453E0",
  cobaltDark: "#1339B7",
  lime: "#B8E62E",
  limeDark: "#A6D420",
  frostOnDark: "rgba(248,250,249,0.72)",
  frostOnDarkMuted: "rgba(248,250,249,0.5)"
} as const;

export const EMAIL_FONT_STACK =
  "'Alexandria', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, Helvetica, sans-serif";

export const EMAIL_CONTAINER_WIDTH = 640;

export const EMAIL_SPACING = {
  contentX: 32,
  contentY: 36,
  mobileContentX: 20,
  mobileContentY: 24
} as const;

export const EMAIL_RADIUS = {
  card: 12,
  cta: 8,
  block: 8
} as const;

export type EmailBrandInfo = {
  eventName: string;
  editionLabel: string;
  eventDate: string;
  eventVenue: string;
  eventCity: string;
  legalName: string;
  siteUrl: string;
  contactUrl: string;
  programmeUrl: string;
};

// Public address of the site used in email links. During the current period
// the site lives on the app sub-domain; at go-live set NEXT_PUBLIC_SITE_URL to
// https://brandimpactsummit.org (no code change). Only an https origin is
// accepted (http only for localhost, for local development).
export const DEFAULT_SITE_URL = "https://app.brandimpactsummit.org";
export function resolveSiteUrl(raw: string | undefined): string {
  const v = (raw ?? "").trim().replace(/\/+$/, "");
  try {
    const u = new URL(v);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    const okProto = u.protocol === "https:" || (u.protocol === "http:" && local);
    if (okProto && !u.username && !u.password && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash) {
      return u.origin;
    }
  } catch {
    /* fall through */
  }
  return DEFAULT_SITE_URL;
}
export const SITE_URL = resolveSiteUrl(process.env.NEXT_PUBLIC_SITE_URL);

export const EMAIL_BRAND: EmailBrandInfo = {
  eventName: "Algeria Brand Impact Summit",
  editionLabel: "BIS 2027",
  eventDate: "3 – 5 janvier 2027",
  eventVenue: "Palais des Expositions – Pins Maritimes (SAFEX)",
  eventCity: "Alger, Algérie",
  legalName: "Algeria Brand Impact Summit",
  // Only URLs that actually exist on the marketing site are used.
  siteUrl: SITE_URL,
  contactUrl: `${SITE_URL}/contact`,
  programmeUrl: `${SITE_URL}/programme`
};
