// JMAP URL validation — pure helpers (kept out of sources/jmap.ts so the
// node test runner can import them without the search worker chain).

export function assertHttpsUrl(raw: string, label: string): string {
  let parsed: URL;
  try { parsed = new URL(raw); } catch {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS ${label} (${parsed.protocol}) — bearer tokens require HTTPS`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing ${label} with embedded credentials`);
  }
  return parsed.toString();
}

// The session response tells us where to send the bearer token next
// (apiUrl). A hostile or compromised session endpoint must not be able to
// redirect that token to an unrelated host, so apiUrl's host must be the
// session host, a subdomain of it, or a sibling under the same registrable
// domain (session.example.com → api.example.com; approximated by the last
// two labels, which is conservative for multi-label public suffixes).
export function assertJmapApiUrl(sessionUrl: string, apiUrl: string): string {
  const safe = assertHttpsUrl(apiUrl, 'JMAP apiUrl');
  const sessionHost = new URL(sessionUrl).hostname.toLowerCase();
  const apiHost = new URL(safe).hostname.toLowerCase();
  const registrable = (h: string) => h.split('.').slice(-2).join('.');
  const related = apiHost === sessionHost
    || apiHost.endsWith(`.${sessionHost}`)
    || (sessionHost.includes('.') && registrable(apiHost) === registrable(sessionHost));
  if (!related) {
    throw new Error(`Refusing JMAP apiUrl on unrelated host ${apiHost} (session host ${sessionHost}) — bearer token would leak`);
  }
  return safe;
}

