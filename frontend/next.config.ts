import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

// Where pages may load from (the Next.js guide's policy without nonces: nonces would make every page dynamic, no
// cache). Nothing third-party: fonts are self-hosted (next/font), the API is our own /api, QR codes are drawn here.
// LiqPay gets the checkout form POST. Enforced since 2026-11-30; every violation still goes to /csp-report
// (app/csp-report/route.ts, Vercel logs), so a page it breaks shows up there. Bank links are plain navigation, not
// limited by it. A new outside source (a script, a font, an API) needs its own line here
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://www.liqpay.ua",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
  "report-uri /csp-report",
].join("; ");

const nextConfig: NextConfig = {
  // HSTS comes from Vercel
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Content-Security-Policy", value: csp },
        ],
      },
    ];
  },

  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${process.env.BACKEND_URL ?? "http://localhost:3001"}/:path*`,
      },
    ];
  },
};

export default nextConfig;
