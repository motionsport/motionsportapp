// The browser's CSP violation reports (next.config.ts): one line each in the Vercel logs, so a page the policy breaks
// shows up there. Only the fields that say what and where, no page content
const MAX_BODY = 8_000;

export async function POST(request: Request) {
  const text = (await request.text()).slice(0, MAX_BODY);
  try {
    const body = JSON.parse(text);
    // report-uri sends {"csp-report": {...}}; the Reporting API an array of {type, body}
    const reports = Array.isArray(body) ? body.map((r) => r.body ?? {}) : [body["csp-report"] ?? {}];
    for (const r of reports) {
      console.warn(
        "CSP violation:",
        JSON.stringify({
          directive: r["violated-directive"] ?? r.effectiveDirective,
          blocked: r["blocked-uri"] ?? r.blockedURL,
          page: String(r["document-uri"] ?? r.documentURL ?? "").split("?")[0],
          source: r["source-file"] ?? r.sourceFile,
          line: r["line-number"] ?? r.lineNumber,
        }),
      );
    }
  } catch {
    console.warn("CSP violation: unreadable report");
  }
  return new Response(null, { status: 204 });
}
