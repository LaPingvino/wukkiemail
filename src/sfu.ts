// SFU (LiveKit) token + focus resolution — ported from cinny-wally
// (hooks/useSfuToken.ts + PersistentCallContainer focus logic). Our own code.
//
// Flow: OpenID token from homeserver → POST lk-jwt-service /sfu/get → { jwt, url }.
// Service URL: the oldest active call.member's livekit focus (federated), else
// our homeserver's own .well-known rtc_foci.
import type { MatrixClient } from 'matrix-js-sdk';
import { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js';

export interface SfuTokenResult { jwt: string; url: string }

function isLocalhostHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
}

export function validateSfuServiceUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch {
    throw new Error(`Invalid SFU service URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS SFU service URL: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SFU service URL must not contain credentials, query parameters, or fragments');
  }
  if (isLocalhostHost(parsed.hostname)) {
    throw new Error('Refusing loopback SFU service URL');
  }
  return trimmed;
}

export function validateLiveKitUrl(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('SFU returned an empty LiveKit URL');
  }
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch {
    throw new Error(`SFU returned an invalid LiveKit URL: ${raw}`);
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-TLS LiveKit URL: ${parsed.protocol}`);
  }
  if (isLocalhostHost(parsed.hostname)) {
    throw new Error('Refusing loopback LiveKit URL');
  }
  return parsed.toString();
}

const consentedForeignSfuHosts = new Set<string>();

function isTrustedSfuHost(hostname: string, mx: MatrixClient, trustedUrls: string[]): boolean {
  const lower = hostname.toLowerCase();
  const domain = (mx.getDomain?.() ?? mx.getUserId()?.split(':')[1] ?? '').toLowerCase();
  if (domain && (lower === domain || lower.endsWith(`.${domain}`))) return true;
  try {
    const hsHost = new URL(mx.getHomeserverUrl()).hostname.toLowerCase();
    if (lower === hsHost || lower.endsWith(`.${hsHost}`)) return true;
  } catch { /* ignore */ }
  for (const u of trustedUrls) {
    try {
      if (new URL(u).hostname.toLowerCase() === lower) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export async function fetchSfuToken(
  mx: MatrixClient,
  serviceUrl: string,
  roomId: string,
  trustedUrls: string[] = [],
): Promise<SfuTokenResult> {
  const safeServiceUrl = validateSfuServiceUrl(serviceUrl);
  const host = new URL(safeServiceUrl).hostname.toLowerCase();
  if (!isTrustedSfuHost(host, mx, trustedUrls) && !consentedForeignSfuHosts.has(host)) {
    const ok = typeof window === 'undefined' || window.confirm(
      `This call is hosted on a third-party server (${host}). Share a Matrix OpenID verification token with ${host} to join the call?`,
    );
    if (!ok) {
      throw new Error(`Declined sending OpenID token to third-party SFU ${host}`);
    }
    consentedForeignSfuHosts.add(host);
  }
  const deviceId = mx.getDeviceId() ?? 'UNKNOWN';
  const openIdToken = await mx.getOpenIdToken();
  const resp = await fetch(`${safeServiceUrl}/sfu/get`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      room: roomId,
      openid_token: {
        access_token: openIdToken.access_token,
        token_type: openIdToken.token_type,
        matrix_server_name: openIdToken.matrix_server_name,
        expires_in: openIdToken.expires_in,
      },
      device_id: deviceId,
    }),
  });
  if (!resp.ok) throw new Error(`SFU token request failed (${resp.status}): ${await resp.text()}`);
  const data = await resp.json() as { jwt?: unknown; url?: unknown };
  if (typeof data.jwt !== 'string' || !data.jwt) {
    throw new Error('SFU token response missing jwt');
  }
  const safeLkUrl = validateLiveKitUrl(typeof data.url === 'string' ? data.url : '');
  return { jwt: data.jwt, url: safeLkUrl };
}

type RtcFocus = {
  type: string;
  livekit_service_url?: string;
  livekit_alias?: string;
};

function normalizeServiceUrl(u?: string): string {
  return typeof u === 'string' ? u.trim().replace(/\/+$/, '') : '';
}

function isLivekitFocus(f: RtcFocus | undefined): f is RtcFocus & { livekit_service_url: string } {
  return !!f
    && (f.type === 'livekit' || f.type === 'livekit_multi_sfu')
    && typeof f.livekit_service_url === 'string'
    && f.livekit_service_url.trim().length > 0;
}

// Discover the homeserver's livekit foci. We build the client from a base URL
// (no autodiscovery), so getClientWellKnown() is usually empty — fetch the
// server-name's /.well-known/matrix/client directly as a fallback.
export async function discoverOwnFoci(mx: MatrixClient): Promise<RtcFocus[]> {
  const cached = (mx.getClientWellKnown?.() as Record<string, unknown> | undefined)?.['org.matrix.msc4143.rtc_foci'];
  if (Array.isArray(cached) && cached.length) return cached as RtcFocus[];
  const domain = mx.getDomain?.() ?? (mx.getUserId()?.split(':')[1] ?? '');
  if (!domain) return [];
  try {
    const res = await fetch(`https://${domain}/.well-known/matrix/client`, { headers: { accept: 'application/json' } });
    if (!res.ok) return [];
    const body = await res.json();
    const foci = body['org.matrix.msc4143.rtc_foci'];
    return Array.isArray(foci) ? (foci as RtcFocus[]) : [];
  } catch { return []; }
}

// Multi-SFU (Element Call v0.25+ & Wally): every member PUBLISHES on its own
// homeserver's SFU (own .well-known rtc_foci, else manual fallback) and
// subscribes to remote members' SFUs separately. Publishing on a foreign
// oldest-member SFU fails across federation because foreign lk-jwt-services
// issue subscribe-only tokens.
export function resolveOwnServiceUrl(ownFoci: RtcFocus[], fallback: string): string {
  const advertised = ownFoci.find(isLivekitFocus)?.livekit_service_url;
  return normalizeServiceUrl(advertised ?? fallback);
}

// Extract distinct remote SFU service URLs advertised by other active call
// members in the room (supporting both MSC3401 foci_preferred and MSC4143
// rtc_transports). Capped to avoid unbounded connections.
const MAX_REMOTE_SFUS = 5;
export function resolveRemoteServiceUrls(mx: MatrixClient, roomId: string, ownServiceUrl: string): string[] {
  const room = mx.getRoom(roomId);
  if (!room) return [];
  const ownNorm = normalizeServiceUrl(ownServiceUrl);
  const selfUser = mx.getUserId();
  const selfDevice = mx.getDeviceId();
  const urls = new Set<string>();
  try {
    for (const m of MatrixRTCSession.callMembershipsForRoom(room)) {
      const mAny = m as unknown as {
        sender?: string;
        deviceId?: string;
        getPreferredFoci?: () => RtcFocus[];
        getTransports?: () => RtcFocus[];
      };
      if (mAny.sender === selfUser && mAny.deviceId === selfDevice) continue;
      const transports = mAny.getTransports?.() ?? [];
      const preferred = mAny.getPreferredFoci?.() ?? [];
      const lk = transports.find(isLivekitFocus) ?? preferred.find(isLivekitFocus);
      const u = normalizeServiceUrl(lk?.livekit_service_url);
      if (u && u !== ownNorm) {
        urls.add(u);
        if (urls.size >= MAX_REMOTE_SFUS) break;
      }
    }
  } catch { /* ignore malformed memberships */ }
  return [...urls];
}

export function fociPreferredFor(roomId: string, ownFoci: RtcFocus[], fallback: string): RtcFocus[] {
  const url = resolveOwnServiceUrl(ownFoci, fallback);
  return url ? [{ type: 'livekit', livekit_service_url: url, livekit_alias: roomId }] : [];
}
