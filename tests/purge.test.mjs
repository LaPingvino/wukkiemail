import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PENDING_PURGE_KEY, JMAP_CREDS_KEY, MAX_PURGE_ATTEMPTS,
  accountDbNames, beginPurge, purgeWebStorage, readPendingPurges, resumePendingPurges, releaseReusedDbs,
} from '../src/purge.ts';

function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    map: m,
  };
}

// outcome(name) -> 'ok' | 'blocked' | 'error'
function fakeIdb(outcome = () => 'ok') {
  const deleted = [];
  return {
    deleted,
    deleteDatabase(name) {
      const req = { onsuccess: null, onerror: null, onblocked: null };
      setTimeout(() => {
        const o = outcome(name);
        if (o === 'ok') { deleted.push(name); req.onsuccess?.({}); } else if (o === 'error') req.onerror?.({}); else req.onblocked?.({});
      }, 0);
      return req;
    },
  };
}

const U = '@alice:example.org';

test('accountDbNames covers sync, search, crypto, legacy default-prefix crypto and JMAP index', () => {
  const names = accountDbNames(U, 'DEV1', ['alice@mail.example']);
  for (const n of [
    `wukkiemail:matrix:${U}`, `wukkiemail-search:${U}`, 'wukkiemail-search',
    'matrix-js-sdk::matrix-sdk-crypto', 'matrix-js-sdk::matrix-sdk-crypto-meta',
    `wukkiemail-crypto:${U}:DEV1::matrix-sdk-crypto`, `wukkiemail-crypto:${U}:DEV1::matrix-sdk-crypto-meta`,
    'wukkiemail-search:jmap:alice@mail.example',
  ]) assert.ok(names.includes(n), n);
});

test('purgeWebStorage wipes inbox cache, drafts, pending events and the JMAP token; keeps other accounts', () => {
  const ls = fakeStorage({
    [`wukkiemail.items.cache.v1.${U}`]: '[]',
    'wukkiemail.items.cache.v1.@bob:example.org': '[]',
    'wukkiemail:draft:!r:x': 'hi',
    'mx_pending_events_!r:x': '[]',
    [JMAP_CREDS_KEY]: '{"token":"t"}',
    'wukkiemail.theme': 'dark',
  });
  const ss = fakeStorage({ 'wm.lastVisitedRoom': '!r:x' });
  purgeWebStorage(ls, ss, U);
  assert.deepEqual([...ls.map.keys()].sort(), ['wukkiemail.items.cache.v1.@bob:example.org', 'wukkiemail.theme']);
  assert.equal(ss.getItem('wm.lastVisitedRoom'), null);
});

test('resume revokes the token, deletes every DB and drops the marker', async () => {
  const ls = fakeStorage();
  beginPurge(ls, { userId: U, dbNames: accountDbNames(U, 'D', []), homeserverUrl: 'https://hs.example/', accessToken: 'tok' });
  const idb = fakeIdb();
  const calls = [];
  await resumePendingPurges({ ls, idb, fetch: async (url, init) => { calls.push([url, init.headers.Authorization]); return { status: 401 }; }, timeoutMs: 50 });
  assert.deepEqual(calls, [['https://hs.example/_matrix/client/v3/logout', 'Bearer tok']]);
  assert.equal(idb.deleted.length, accountDbNames(U, 'D', []).length);
  assert.equal(ls.getItem(PENDING_PURGE_KEY), null);
});

test('blocked deletes and offline revoke keep the marker for the next boot, minus what succeeded', async () => {
  const ls = fakeStorage();
  beginPurge(ls, { userId: U, dbNames: ['a', 'b'], homeserverUrl: 'https://hs.example', accessToken: 'tok' });
  await resumePendingPurges({ ls, idb: fakeIdb((n) => (n === 'b' ? 'blocked' : 'ok')), fetch: async () => { throw new Error('offline'); }, timeoutMs: 30 });
  let [e] = readPendingPurges(ls);
  assert.deepEqual(e.dbNames, ['b']);
  assert.equal(e.accessToken, 'tok', 'token kept until a revoke reaches the server');
  assert.equal(e.attempts, 1);
  // Next boot: everything goes through.
  await resumePendingPurges({ ls, idb: fakeIdb(), fetch: async () => ({ status: 200 }), timeoutMs: 30 });
  assert.equal(ls.getItem(PENDING_PURGE_KEY), null);
});

test('a permanently blocked purge is abandoned after MAX_PURGE_ATTEMPTS (token not kept forever)', async () => {
  const ls = fakeStorage();
  beginPurge(ls, { userId: U, dbNames: ['stuck'], homeserverUrl: 'https://hs.example', accessToken: 'tok' });
  for (let i = 0; i < MAX_PURGE_ATTEMPTS; i++) {
    // eslint-disable-next-line no-await-in-loop
    await resumePendingPurges({ ls, idb: fakeIdb(() => 'blocked'), fetch: async () => { throw new Error('offline'); }, timeoutMs: 5 });
  }
  assert.equal(ls.getItem(PENDING_PURGE_KEY), null);
});

test('signing the same user in again keeps its new sync store and search index out of the pending purge', () => {
  const ls = fakeStorage();
  beginPurge(ls, { userId: U, dbNames: accountDbNames(U, 'OLD', []) });
  releaseReusedDbs(ls, U);
  const [e] = readPendingPurges(ls);
  assert.ok(!e.dbNames.includes(`wukkiemail:matrix:${U}`));
  assert.ok(!e.dbNames.includes(`wukkiemail-search:${U}`));
  assert.ok(e.dbNames.includes(`wukkiemail-crypto:${U}:OLD::matrix-sdk-crypto`));
});
