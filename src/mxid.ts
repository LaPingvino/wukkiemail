// Matrix ID parsing — pure helper (kept out of auth/matrix.ts so the node
// test runner can import it without the matrix-js-sdk chain).

// Server name: hostname labels (incl. IDN/punycode) or an [IPv6] literal,
// with an optional :port. Anything else — slashes, @, whitespace, userinfo —
// is rejected, because the server name is interpolated into the discovery
// URL and the account password is sent to whatever host it resolves to; a
// crafted "mxid" must not be able to steer that POST to another origin.
const SERVER_NAME_RE = /^(?:\[[0-9a-fA-F:]+\]|[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*)(?::\d{1,5})?$/u;
// Localpart per spec: lowercase alphanumerics and . _ = - / + (uppercase
// tolerated for historical accounts).
const LOCALPART_RE = /^[A-Za-z0-9._=+\-/]+$/;

export function parseMxid(input: string): { userId: string; serverName: string } {
  const trimmed = input.trim();
  // Accept "@user:server", "user:server", or "user@server". The server part
  // may itself contain ':' (port / IPv6), so split on the FIRST separator
  // after the localpart, which cannot contain ':' or '@'.
  const m = trimmed.match(/^@?([^:@]+)[:@](.+)$/);
  if (!m) throw new Error(`not a Matrix ID: ${input}`);
  const [, user, server] = m;
  if (!LOCALPART_RE.test(user) || !SERVER_NAME_RE.test(server)) {
    throw new Error(`not a Matrix ID: ${input}`);
  }
  return { userId: `@${user}:${server}`, serverName: server };
}

