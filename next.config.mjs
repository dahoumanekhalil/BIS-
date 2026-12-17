/** @type {import('next').NextConfig} */

const isProd = process.env.NODE_ENV === "production";
// https-only directives (HSTS, upgrade-insecure-requests) are ON by default
// in every production build — safe even if NEXT_PUBLIC_SITE_URL is missing or
// mistyped at build time. A production build that must be served over plain
// http (local testing only) opts out explicitly with ALLOW_HTTP_PROD=1.
const allowHttpProd = process.env.ALLOW_HTTP_PROD === "1";
const isHttpsSite = isProd && !allowHttpProd;
if (isProd && allowHttpProd) {
  console.warn(
    "\n⚠  ALLOW_HTTP_PROD=1 — HSTS and upgrade-insecure-requests are DISABLED for this build. Never deploy it.\n"
  );
}

// Content-Security-Policy. Next.js App Router injects inline bootstrap
// scripts, so `script-src` needs 'unsafe-inline' (dev additionally needs
// 'unsafe-eval' for React Refresh and ws: for HMR). The policy still:
//   * blocks every third-party script / style / font / connect origin,
//   * forbids plugins (<object>/<embed>), foreign <base> and cross-site
//     form posts,
//   * forbids this site being framed by anyone (clickjacking),
//   * allows images from any https host (speaker photos / sponsor logos are
//     admin- or applicant-supplied https URLs) plus data:/blob:.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self'${isProd ? "" : " ws: wss:"}`,
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  ...(isHttpsSite ? ["upgrade-insecure-requests"] : [])
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  // Legacy clickjacking guard for browsers without frame-ancestors support.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Camera is needed by the admin QR scanner (same origin only).
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()"
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // HSTS only in production: it is ignored over http anyway, and must never
  // pin a developer's localhost to https.
  ...(isHttpsSite
    ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
    : [])
];

const nextConfig = {
  reactStrictMode: true,
  // Do not advertise the framework/version in an `X-Powered-By` header.
  poweredByHeader: false,
  // Nothing uses next/image, so the /_next/image optimizer stays off and
  // no remote origins are allowed through it (smaller attack surface).
  images: { unoptimized: true },
  experimental: {
    optimizePackageImports: ["clsx"]
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // Admin-uploaded sponsor logos (may be SVG) are served from our own
      // origin. Opened directly, an SVG would run any embedded script with
      // the site's privileges — so these files get a script-free, sandboxed
      // CSP that overrides the site-wide one. <img> rendering is unaffected.
      {
        source: "/sponsors/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox"
          }
        ]
      },
      {
        // The service worker must always be re-fetched so a bad version can be
        // replaced immediately, and may control the whole origin.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
          { key: "X-Content-Type-Options", value: "nosniff" }
        ]
      },
      {
        // The participant area is personal and its content differs for the
        // mobile app (the badge page may carry the owner's own token): never
        // store it in any shared or browser cache, and vary by User-Agent.
        source: "/compte/:path*",
        headers: [
          { key: "Cache-Control", value: "private, no-store, max-age=0" },
          { key: "Vary", value: "User-Agent" }
        ]
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Content-Type", value: "application/manifest+json" },
          { key: "Cache-Control", value: "public, max-age=3600" }
        ]
      },
      // Offline shell files: small, public, always revalidated.
      ...["/offline.html", "/offline.js", "/offline-core.js"].map((source) => ({
        source,
        headers: [{ key: "Cache-Control", value: "public, max-age=0, must-revalidate" }]
      }))
    ];
  }
};

export default nextConfig;
