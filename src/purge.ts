// Sign-out purge — pure helpers (no matrix-js-sdk import, so the node test
// runner can load them with fake storage/IndexedDB).
//
// Sign-out must leave nothing of the account on the device: tokens, the sync
// store, the Rust crypto store (device identity + megolm keys), the inbox
// cache the prepaint paints, drafts, search indexes, and the JMAP mail token.
// IndexedDB deletion is asynchronous and is blocked while any connection is
// open (a worker, another tab), and the page can be closed half-way, so the
// purge is RESUMABLE: a marker is written to localStorage before anything
// else, everything synchronous is wiped at once, and the marker is only
// removed once every database deletion has really succeeded. main.tsx runs
// resumePendingPurges() before the app mounts, i.e. before any sign-in.

export const PENDING_PURGE_KEY = 'wukkiemail.pendingPurge.v1';
export const JMAP_CREDS_KEY = 'wukkiemail.jmap.creds.v1';
// Give up on an entry after this many boots, so one permanently blocked
// database cannot keep a stale token in localStorage forever.
export const MAX_PURGE_ATTEMPTS = 10;

export interface PendingPurge {
  userId: string;
  dbNames: string[];
  // Kept only until the server-side revoke has been attempted: the creds
  // slot is cleared immediately, so this is the one copy left for resuming.
  homeserverUrl?: string;
  accessToken?: string;
  attempts?: number;
}

export interface KVStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}

export interface IdbFactoryLike {
  deleteDatabase(name: string): {
    onsuccess: ((this: unknown, ev: unknown) => unknown) | null;
    onerror: ((this: unknown, ev: unknown) => unknown) | null;
    onblocked: ((this: unknown, ev: unknown) => unknown) | null;
  };
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number }>;

// Every IndexedDB database the account (and the device's mail account) can own.
export function accountDbNames(userId: string, deviceId: string | undefined, jmapIds: string[]): string[] {
  const names = [
    `wukkiemail:matrix:${userId}`, // sync store
    `wukkiemail-search:${userId}`, // per-account search index
    'wukkiemail-search', // legacy shared search index from older builds
    // Old SDK-default-prefix Rust crypto store from before per-device
    // prefixes (see MatrixSource.start); nothing opens it any more.
    'matrix-js-sdk::matrix-sdk-crypto',
    'matrix-js-sdk::matrix-sdk-crypto-meta',
  ];
  if (deviceId) {
    const prefix = `wukkiemail-crypto:${userId}:${deviceId}`;
    names.push(`${prefix}::matrix-sdk-crypto`, `${prefix}::matrix-sdk-crypto-meta`);
  }
  for (const id of jmapIds) names.push(`wukkiemail-search:jmap:${id}`);
  return names;
}

export function readPendingPurges(ls: KVStorage): PendingPurge[] {
  try {
    const raw = ls.getItem(PENDING_PURGE_KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? (v as PendingPurge[]).filter((e) => e && typeof e.userId === 'string' && Array.isArray(e.dbNames)) : [];
  } catch { return []; }
}

function writePendingPurges(ls: KVStorage, list: PendingPurge[]): void {
  if (list.length) ls.setItem(PENDING_PURGE_KEY, JSON.stringify(list));
  else ls.removeItem(PENDING_PURGE_KEY);
}

// Step 1 of sign-out: record what must go, before touching anything.
export function beginPurge(ls: KVStorage, entry: PendingPurge): void {
  const list = readPendingPurges(ls).filter((e) => e.userId !== entry.userId);
  list.push(entry);
  writePendingPurges(ls, list);
}

// Step 2 (synchronous): everything in Web Storage. Drafts and the SDK's
// pending-events queue are keyed by room, not account, so they go wholesale;
// the JMAP mail token is per device profile, so it goes too.
export function purgeWebStorage(ls: KVStorage, ss: Pick<KVStorage, 'removeItem'> | null, userId: string): void {
  try {
    ls.removeItem(`wukkiemail.items.cache.v1.${userId}`);
    ls.removeItem(JMAP_CREDS_KEY);
    const doomed: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k?.startsWith('wukkiemail:draft:') || k?.startsWith('mx_pending_events_')) doomed.push(k);
    }
    doomed.forEach((k) => ls.removeItem(k));
  } catch { /* storage unavailable */ }
  try { ss?.removeItem('wm.lastVisitedRoom'); } catch { /* ignore */ }
}

// Resolves true only when the database is really gone. onblocked is NOT
// success: the delete stays queued behind an open connection.
export function deleteDb(idb: IdbFactoryLike, name: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      const req = idb.deleteDatabase(name);
      req.onsuccess = () => finish(true);
      req.onerror = () => finish(false);
      req.onblocked = () => { /* wait: success may still follow once connections close */ };
    } catch { finish(false); }
  });
}

// Server-side logout with the stored token. Any HTTP answer (200, or 401 for
// an already-dead token) settles it; only a network failure is retried.
async function revoke(fetchFn: FetchLike, homeserverUrl: string, token: string): Promise<boolean> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), 4000);
  try {
    await fetchFn(`${homeserverUrl.replace(/\/+$/, '')}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: ctrl?.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Step 3, and the resume path at boot: delete the databases, revoke the token
// if that has not happened yet, and drop each entry once it is complete.
export async function resumePendingPurges(deps: {
  ls: KVStorage;
  idb: IdbFactoryLike | null;
  fetch: FetchLike | null;
  timeoutMs?: number;
}): Promise<void> {
  const { ls, idb } = deps;
  for (const entry of readPendingPurges(ls)) {
    const attempts = (entry.attempts ?? 0) + 1;
    // Persist the attempt first so a crash mid-way still counts.
    updateEntry(ls, entry.userId, { attempts });

    // Revoke and deletes run in parallel and are time-boxed (~4 s), so a
    // resume at boot stays well inside the index.html boot watchdog's grace.
    const revokeP = entry.accessToken && entry.homeserverUrl && deps.fetch
      ? revoke(deps.fetch, entry.homeserverUrl, entry.accessToken)
      : Promise.resolve(!entry.accessToken);
    const deletesP = Promise.all(entry.dbNames.map((name) => (idb ? deleteDb(idb, name, deps.timeoutMs) : Promise.resolve(false))));
    const [revoked, results] = await Promise.all([revokeP, deletesP]);
    if (revoked) updateEntry(ls, entry.userId, { accessToken: undefined, homeserverUrl: undefined });
    const left = entry.dbNames.filter((_, i) => !results[i]);

    if ((left.length === 0 && revoked) || attempts >= MAX_PURGE_ATTEMPTS) {
      writePendingPurges(ls, readPendingPurges(ls).filter((e) => e.userId !== entry.userId));
    } else {
      updateEntry(ls, entry.userId, { dbNames: left });
    }
  }
}

function updateEntry(ls: KVStorage, userId: string, patch: Partial<PendingPurge>): void {
  const list = readPendingPurges(ls).map((e) => {
    if (e.userId !== userId) return e;
    const next: PendingPurge = { ...e, ...patch };
    if (patch.accessToken === undefined && 'accessToken' in patch) delete next.accessToken;
    if (patch.homeserverUrl === undefined && 'homeserverUrl' in patch) delete next.homeserverUrl;
    return next;
  });
  writePendingPurges(ls, list);
}

// A new sign-in of the same user reuses the per-user sync store and search
// index names; a still-pending purge must not delete them under the new
// session on a later boot. (The old device's crypto store keeps its name.)
export function releaseReusedDbs(ls: KVStorage, userId: string): void {
  const reused = new Set([`wukkiemail:matrix:${userId}`, `wukkiemail-search:${userId}`]);
  const list = readPendingPurges(ls).map((e) => (e.userId === userId ? { ...e, dbNames: e.dbNames.filter((n) => !reused.has(n)) } : e));
  writePendingPurges(ls, list);
}
