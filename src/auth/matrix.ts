// Minimal Matrix authentication: mxid + password → access token.
// Homeserver discovered via /.well-known/matrix/client per the spec.
// Credentials persisted in localStorage; the client is rebuilt on reload.

import { createClient, MemoryStore, type MatrixClient } from 'matrix-js-sdk';
import { IndexedDBStore } from 'matrix-js-sdk/lib/store/indexeddb.js';
import { cryptoCallbacks } from './secretStorageKeys';
import { parseMxid } from '../mxid';

export { parseMxid };

export interface MatrixCreds {
  homeserverUrl: string;
  userId: string;
  accessToken: string;
  deviceId: string;
}

const LEGACY_STORAGE_KEY = 'wukkiemail.matrix.creds.v1';
const SLOT_INDEX_KEY = 'wukkiemail.matrix.slots';
const ACTIVE_SLOT_KEY = 'wukkiemail.matrix.activeSlot';
const slotKey = (slot: string) => `wukkiemail.matrix.creds.v1.${slot}`;

// One-shot migration: if a single-slot creds blob is still in localStorage
// from before multi-account, move it to a userId-keyed slot.
function migrateLegacyIfPresent(): void {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return;
    const creds = JSON.parse(raw) as MatrixCreds;
    const slot = creds.userId;
    if (slot) {
      localStorage.setItem(slotKey(slot), raw);
      localStorage.setItem(SLOT_INDEX_KEY, JSON.stringify([slot]));
      localStorage.setItem(ACTIVE_SLOT_KEY, slot);
    }
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch { /* leave legacy in place */ }
}

export function listSlots(): string[] {
  migrateLegacyIfPresent();
  try {
    const raw = localStorage.getItem(SLOT_INDEX_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch { return []; }
}

export function getActiveSlot(): string | null {
  migrateLegacyIfPresent();
  const slot = localStorage.getItem(ACTIVE_SLOT_KEY);
  return slot && listSlots().includes(slot) ? slot : (listSlots()[0] ?? null);
}

export function setActiveSlot(slot: string): void {
  localStorage.setItem(ACTIVE_SLOT_KEY, slot);
}

export function loadCreds(slot?: string): MatrixCreds | null {
  migrateLegacyIfPresent();
  const target = slot ?? getActiveSlot();
  if (!target) return null;
  try {
    const raw = localStorage.getItem(slotKey(target));
    return raw ? (JSON.parse(raw) as MatrixCreds) : null;
  } catch { return null; }
}

export function saveCreds(c: MatrixCreds): void {
  const slot = c.userId;
  localStorage.setItem(slotKey(slot), JSON.stringify(c));
  const slots = new Set(listSlots());
  slots.add(slot);
  localStorage.setItem(SLOT_INDEX_KEY, JSON.stringify([...slots]));
  if (!localStorage.getItem(ACTIVE_SLOT_KEY)) setActiveSlot(slot);
}

// Lite storage: keep the large matrix sync accumulator in memory instead of
// IndexedDB. The visible inbox is served from the localStorage item cache and
// room timelines sync on demand, so the big data never has to be persisted —
// which keeps IndexedDB tiny (only the small crypto store uses it) and avoids
// the size/quota failures some devices hit. Auto-enabled after a persistent
// IndexedDB failure so we stop retrying a broken store every load.
const LITE_STORAGE_KEY = 'wukkiemail.liteStorage';
let liteStorageAutoSwitched = false;
export function wasLiteStorageAutoSwitched(): boolean {
  return liteStorageAutoSwitched;
}
export function isLiteStorage(): boolean {
  try { return localStorage.getItem(LITE_STORAGE_KEY) === '1'; } catch { return false; }
}
export function setLiteStorage(on: boolean): void {
  try {
    if (on) localStorage.setItem(LITE_STORAGE_KEY, '1');
    else localStorage.removeItem(LITE_STORAGE_KEY);
  } catch { /* ignore */ }
}

// Force classic /sync even on a server that supports sliding sync. Durable
// fallback (the ?classicsync URL flag is the one-shot equivalent).
const CLASSIC_SYNC_KEY = 'wukkiemail.classicSync';
export function isClassicSync(): boolean {
  try { return localStorage.getItem(CLASSIC_SYNC_KEY) === '1'; } catch { return false; }
}
export function setClassicSync(on: boolean): void {
  try {
    if (on) localStorage.setItem(CLASSIC_SYNC_KEY, '1');
    else localStorage.removeItem(CLASSIC_SYNC_KEY);
  } catch { /* ignore */ }
}

export function clearCreds(slot?: string): void {
  const target = slot ?? getActiveSlot();
  if (!target) return;
  // Capture BEFORE mutating the slot list: afterwards getActiveSlot() falls
  // back to another slot, so comparing then never matches and the raw
  // activeSlot key kept pointing at the removed account (the prepaint shell
  // reads it directly and would paint that account's cached inbox).
  const wasActive = localStorage.getItem(ACTIVE_SLOT_KEY) === target;
  localStorage.removeItem(slotKey(target));
  const slots = listSlots().filter((s) => s !== target);
  localStorage.setItem(SLOT_INDEX_KEY, JSON.stringify(slots));
  if (wasActive) {
    if (slots[0]) setActiveSlot(slots[0]);
    else localStorage.removeItem(ACTIVE_SLOT_KEY);
  }
}

// Best-effort wipe of everything this account left on the device, for sign-out.
// Before this, sign-out only dropped the token: the sync store, the Rust
// crypto store (device identity + megolm keys), the localStorage inbox cache
// (subjects/snippets the prepaint paints before React mounts), composer
// drafts and the search index all survived — readable by the next person to
// open the browser profile. Callers must stop the client first (open
// IndexedDB connections block deletion) and clear the search DB separately
// (MatrixSource.clearSearch). Other accounts' slots/caches are untouched;
// drafts are keyed by room, not account, so they go wholesale.
export async function purgeLocalAccountData(userId: string, deviceId?: string): Promise<void> {
  try {
    localStorage.removeItem(`wukkiemail.items.cache.v1.${userId}`);
    const draftKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      // Composer drafts + the SDK's pending-events queue (unsent message
      // bodies in localStorage, keyed mx_pending_events_<roomId>).
      if (k?.startsWith('wukkiemail:draft:') || k?.startsWith('mx_pending_events_')) draftKeys.push(k);
    }
    draftKeys.forEach((k) => localStorage.removeItem(k));
    sessionStorage.removeItem('wm.lastVisitedRoom');
  } catch { /* storage unavailable — nothing to purge */ }
  const dbNames = [`wukkiemail:matrix:${userId}`];
  if (deviceId) {
    const prefix = `wukkiemail-crypto:${userId}:${deviceId}`;
    dbNames.push(`${prefix}::matrix-sdk-crypto`, `${prefix}::matrix-sdk-crypto-meta`);
  }
  await Promise.all(dbNames.map((name) => new Promise<void>((resolve) => {
    try {
      const req = window.indexedDB.deleteDatabase(name);
      const timer = setTimeout(resolve, 3000);
      const done = () => { clearTimeout(timer); resolve(); };
      req.onsuccess = done;
      req.onerror = done;
      req.onblocked = done;
    } catch { resolve(); }
  })));
}

// Returns the base URL for a server name (host portion of an mxid).
// Falls back to https://<serverName> if .well-known is absent — same behavior
// as Element and matrix-js-sdk's autoDiscoveryFromDomain.
export async function discoverHomeserver(serverName: string): Promise<string> {
  try {
    const res = await fetch(`https://${serverName}/.well-known/matrix/client`, {
      headers: { accept: 'application/json' },
    });
    if (res.ok) {
      const body = (await res.json()) as { 'm.homeserver'?: { base_url?: string } };
      const base = body['m.homeserver']?.base_url;
      if (typeof base === 'string') {
        try {
          const parsed = new URL(base);
          // https only, and no embedded credentials: the login password is
          // POSTed to this URL, so a .well-known pointing at
          // https://user:pass@host (or plain http) must not be honoured.
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            return parsed.origin + parsed.pathname.replace(/\/+$/, '');
          }
        } catch {
          // invalid URL in .well-known → ignore and fall through to https://<serverName>
        }
      }
    }
  } catch {
    // network error → fall through to default
  }
  return `https://${serverName}`;
}

export async function loginWithPassword(
  mxidInput: string,
  password: string,
): Promise<MatrixCreds> {
  const { userId, serverName } = parseMxid(mxidInput);
  const homeserverUrl = await discoverHomeserver(serverName);

  // A throwaway client just for the login call.
  const tmp = createClient({ baseUrl: homeserverUrl });
  const res = await tmp.login('m.login.password', {
    identifier: { type: 'm.id.user', user: userId },
    password,
    initial_device_display_name: 'WukkieMail',
  });

  return {
    homeserverUrl,
    userId: res.user_id,
    accessToken: res.access_token,
    deviceId: res.device_id,
  };
}

// Build a client backed by IndexedDB so the next page load is fast.
// Order is load-bearing: IndexedDBStore.startup() MUST be called AFTER
// the store is assigned to a client (createClient does that), otherwise
// the SDK throws "must be called after assigning it to the client".
//
// URL flags for debugging:
//   ?nostore — skip IndexedDB, use MemoryStore
//   ?reset   — delete the IndexedDB before building
export async function buildClient(creds: MatrixCreds): Promise<MatrixClient> {
  const params = new URLSearchParams(window.location.search);
  const dbName = `wukkiemail:matrix:${creds.userId}`;
  if (params.has('reset')) {
    // eslint-disable-next-line no-console
    console.warn('[wukkiemail] ?reset — deleting IndexedDB', dbName);
    try {
      await new Promise<void>((resolve) => {
        const req = window.indexedDB.deleteDatabase(dbName);
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolve(); } };
        const timer = setTimeout(finish, 1500);
        const done = () => { clearTimeout(timer); finish(); };
        req.onsuccess = done;
        req.onerror = done;
        req.onblocked = done;
      });
    } catch (e) { console.warn(e); }
    // One-shot: strip the flag so a later manual refresh doesn't wipe + full-
    // resync every time.
    try {
      params.delete('reset');
      const qs = params.toString();
      window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash);
    } catch { /* ignore */ }
  }

  let store: IndexedDBStore | MemoryStore;
  if (params.has('nostore') || isLiteStorage()) {
    // eslint-disable-next-line no-console
    console.info(`[wukkiemail] lite storage — sync store in memory (${params.has('nostore') ? '?nostore' : 'enabled'})`);
    store = new MemoryStore({ localStorage: window.localStorage });
  } else {
    store = new IndexedDBStore({
      indexedDB: window.indexedDB,
      localStorage: window.localStorage,
      dbName,
    });
  }

  const client = createClient({
    baseUrl: creds.homeserverUrl,
    accessToken: creds.accessToken,
    userId: creds.userId,
    deviceId: creds.deviceId,
    store,
    // Both getSecretStorageKey AND cacheSecretStorageKey, keyed by 4S key id —
    // mirrors Wally. Without cacheSecretStorageKey the SDK can't stash the key
    // it needs to import cross-signing private keys from 4S.
    cryptoCallbacks,
    // Match Wally: restrict to SAS. Without this the OlmMachine advertises extra
    // methods (QR reciprocate) — the only inequivalence in the otherwise-identical
    // verification flow vs the proven Wally setup.
    verificationMethods: ['m.sas.v1'],
  });

  // Now that the store has been linked to a client, hydrate it. A corrupt
  // IndexedDB throws "Query failed: UnknownError" on startup; rather than
  // permanently falling back to MemoryStore (which forces a full re-sync on
  // EVERY reload), delete the broken DB and rebuild it once — that restores
  // persistence so subsequent loads hydrate from cache instantly. Only if the
  // rebuild also fails do we use MemoryStore.
  if (store instanceof IndexedDBStore) {
    try {
      await store.startup();
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[wukkiemail] IndexedDB startup failed — rebuilding the local store', e);
      try {
        // Close the failed store's connection first, or deleteDatabase is
        // blocked and the "fresh" store just reopens the same broken DB.
        try { await (store as unknown as { destroy?: () => Promise<void> }).destroy?.(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => {
          const req = window.indexedDB.deleteDatabase(dbName);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        });
        const fresh = new IndexedDBStore({
          indexedDB: window.indexedDB,
          localStorage: window.localStorage,
          dbName,
        });
        (client as unknown as { store: IndexedDBStore }).store = fresh;
        await fresh.startup();
        // eslint-disable-next-line no-console
        console.info('[wukkiemail] local store rebuilt; persistence restored');
      } catch (e2) {
        // eslint-disable-next-line no-console
        console.warn('[wukkiemail] store rebuild failed, switching to lite storage (sync in memory)', e2);
        // Persisting the sync store is failing on this device — remember it so
        // future loads skip IndexedDB for sync entirely (straight to memory),
        // instead of paying the failed-startup cost every time.
        liteStorageAutoSwitched = true;
        setLiteStorage(true);
        const mem = new MemoryStore({ localStorage: window.localStorage });
        (client as unknown as { store: MemoryStore }).store = mem;
      }
    }
  }

  return client;
}
