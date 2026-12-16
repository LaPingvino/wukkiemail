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
// session host, a subdomain of it, or a sibling directly under the session
// host's parent (session.example.com -> api.example.com). The parent must
// keep at least two labels and IP literals get no sibling rule, so
// mail.example.co.uk cannot hand the token to evil.co.uk and 10.0.0.5
// cannot hand it to 192.168.0.5. Without a public-suffix list, shared
// hosting under a two-label suffix (a.pages.dev -> b.pages.dev) still passes.
export function assertJmapApiUrl(sessionUrl: string, apiUrl: string): string {
  const safe = assertHttpsUrl(apiUrl, 'JMAP apiUrl');
  const sessionHost = new URL(sessionUrl).hostname.toLowerCase();
  const apiHost = new URL(safe).hostname.toLowerCase();
  const isIp = (h: string) => h.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(h);
  const parent = sessionHost.split('.').slice(1).join('.');
  const sibling = !isIp(sessionHost) && !isIp(apiHost)
    && parent.split('.').length >= 2
    && apiHost.endsWith(`.${parent}`);
  const related = apiHost === sessionHost
    || apiHost.endsWith(`.${sessionHost}`)
    || sibling;
  if (!related) {
    throw new Error(`Refusing JMAP apiUrl on unrelated host ${apiHost} (session host ${sessionHost}) — bearer token would leak`);
  }
  return safe;
}
