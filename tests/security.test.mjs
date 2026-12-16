import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSfuServiceUrl,
  validateLiveKitUrl,
  resolveOwnServiceUrl,
  fociPreferredFor,
} from '../src/sfu.ts';
import { encryptAttachment, decryptAttachment } from '../src/media.ts';
import { markdownToHtml } from '../src/markdownHtml.ts';
import { parseMatrixToLink } from '../src/matrixToLink.ts';
import { assertJmapApiUrl } from '../src/jmapUrl.ts';
import { isSafeCallTemplate } from '../src/call.ts';
import { parseMxid } from '../src/mxid.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('validateSfuServiceUrl enforces HTTPS and blocks SSRF/loopback/credentials', () => {
  assert.equal(validateSfuServiceUrl('https://lk.example.org///'), 'https://lk.example.org');
  assert.throws(() => validateSfuServiceUrl('http://lk.example.org'), /non-HTTPS/i);
  assert.throws(() => validateSfuServiceUrl('javascript:alert(1)'), /non-HTTPS/i);
  assert.throws(() => validateSfuServiceUrl('https://user:pass@lk.example.org'), /credentials/i);
  assert.throws(() => validateSfuServiceUrl('https://lk.example.org/?x=1'), /query/i);
  assert.throws(() => validateSfuServiceUrl('https://lk.example.org/#frag'), /fragment/i);
  assert.throws(() => validateSfuServiceUrl('https://localhost:8443'), /loopback/i);
  assert.throws(() => validateSfuServiceUrl('https://127.0.0.1'), /loopback/i);
  assert.throws(() => validateSfuServiceUrl('https://[::1]'), /loopback/i);
  assert.throws(() => validateSfuServiceUrl('https://evil.localhost'), /loopback/i);
});

test('validateLiveKitUrl enforces wss/https and blocks loopback', () => {
  assert.equal(validateLiveKitUrl('wss://livekit.example.org/rtc'), 'wss://livekit.example.org/rtc');
  assert.equal(validateLiveKitUrl('https://livekit.example.org'), 'https://livekit.example.org/');
  assert.throws(() => validateLiveKitUrl('ws://livekit.example.org'), /non-TLS/i);
  assert.throws(() => validateLiveKitUrl('http://livekit.example.org'), /non-TLS/i);
  assert.throws(() => validateLiveKitUrl('wss://127.0.0.1:7880'), /loopback/i);
  assert.throws(() => validateLiveKitUrl(''), /empty/i);
});

test('resolveOwnServiceUrl and fociPreferredFor prefer own well-known foci over fallback', () => {
  const foci = [
    { type: 'other', livekit_service_url: 'https://ignored.example.org' },
    { type: 'livekit_multi_sfu', livekit_service_url: 'https://own.example.org/' },
  ];
  assert.equal(resolveOwnServiceUrl(foci, 'https://fallback.example.org'), 'https://own.example.org');
  assert.equal(resolveOwnServiceUrl([], 'https://fallback.example.org/'), 'https://fallback.example.org');
  assert.deepEqual(fociPreferredFor('!r:hs', foci, ''), [
    { type: 'livekit', livekit_service_url: 'https://own.example.org', livekit_alias: '!r:hs' },
  ]);
  assert.deepEqual(fociPreferredFor('!r:hs', [], ''), []);
});

test('encryptAttachment and decryptAttachment round-trip and reject tampering', async () => {
  const payload = new TextEncoder().encode('Top secret E2EE attachment payload 🔐');
  const { ciphertext, file } = await encryptAttachment(payload.buffer);

  assert.equal(file.v, 'v2');
  assert.equal(file.key.alg, 'A256CTR');
  assert.equal(file.key.kty, 'oct');
  assert.ok(!file.iv.includes('='), 'IV must be unpadded base64');
  assert.ok(!file.hashes.sha256.includes('='), 'SHA-256 hash must be unpadded base64');

  const cipherBuf = await ciphertext.arrayBuffer();
  const fullFile = { ...file, url: 'mxc://example.org/abc123' };
  const decrypted = await decryptAttachment(cipherBuf, fullFile);
  assert.deepEqual(new Uint8Array(decrypted), payload);

  // Flip a single bit in ciphertext -> must fail SHA-256 integrity check
  const tampered = new Uint8Array(cipherBuf.slice(0));
  tampered[0] ^= 0xff;
  await assert.rejects(() => decryptAttachment(tampered.buffer, fullFile), /hash mismatch/i);
});

test('markdownToHtml escapes HTML and attribute quotes safely', () => {
  assert.equal(markdownToHtml('plain text without markup'), null);

  const html = markdownToHtml('Check **<script>alert(1)</script>** and `a & b` at https://example.org/?a=1&b="2"');
  assert.ok(html);
  assert.ok(!html.includes('<script>'), 'Raw <script> tag must be escaped');
  assert.ok(html.includes('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>'));
  assert.ok(html.includes('<code>a &amp; b</code>'));
  // Quotes inside URLs must not break out of href="..."
  assert.ok(!html.includes('href="https://example.org/?a=1&b="'), 'Unescaped quote must not break href attribute');
});

test('parseMatrixToLink handles matrix.to and matrix: URIs', () => {
  assert.deepEqual(parseMatrixToLink('https://matrix.to/#/@alice:example.org?action=chat'), {
    kind: 'user',
    userId: '@alice:example.org',
    action: 'chat',
  });
  assert.deepEqual(parseMatrixToLink('https://matrix.to/#/!room:example.org/$evt1?via=a.org&via=b.org'), {
    kind: 'room',
    roomId: '!room:example.org',
    eventId: '$evt1',
    via: ['a.org', 'b.org'],
    action: undefined,
  });
  assert.deepEqual(parseMatrixToLink('matrix:roomid/room:example.org/e/evt2?via=hs&action=join'), {
    kind: 'room',
    roomId: '!room:example.org',
    eventId: '$evt2',
    via: ['hs'],
    action: 'join',
  });
  assert.equal(parseMatrixToLink('https://example.org/#/@alice:example.org'), null);
});

test('assertJmapApiUrl keeps the bearer token on session-related hosts', () => {
  const session = 'https://api.fastmail.com/jmap/session';
  assert.equal(assertJmapApiUrl(session, 'https://api.fastmail.com/jmap/api/'), 'https://api.fastmail.com/jmap/api/');
  assert.equal(assertJmapApiUrl('https://session.example.com/jmap/session', 'https://api.example.com/jmap/'), 'https://api.example.com/jmap/');
  assert.throws(() => assertJmapApiUrl(session, 'https://evil.example.net/jmap/'), /unrelated host/i);
  assert.throws(() => assertJmapApiUrl(session, 'http://api.fastmail.com/jmap/'), /non-HTTPS/i);
  assert.throws(() => assertJmapApiUrl(session, 'https://user:pass@api.fastmail.com/jmap/'), /credentials/i);
  // Multi-label public suffix and IP literals: no sibling rule across the suffix.
  assert.throws(() => assertJmapApiUrl('https://mail.example.co.uk/jmap/session', 'https://evil.co.uk/jmap/'), /unrelated host/i);
  assert.equal(assertJmapApiUrl('https://mail.example.co.uk/jmap/session', 'https://api.example.co.uk/jmap/'), 'https://api.example.co.uk/jmap/');
  assert.throws(() => assertJmapApiUrl('https://10.0.0.5/jmap/session', 'https://192.168.0.5/jmap/'), /unrelated host/i);
  assert.throws(() => assertJmapApiUrl('https://example.com/jmap/session', 'https://evil.com/jmap/'), /unrelated host/i);
});

test('isSafeCallTemplate only allows https templates', () => {
  assert.equal(isSafeCallTemplate('https://chat.example.eu/guest/{roomId}'), true);
  assert.equal(isSafeCallTemplate('javascript:alert(1)'), false);
  assert.equal(isSafeCallTemplate('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeCallTemplate('http://chat.example.eu/{roomId}'), false);
  assert.equal(isSafeCallTemplate('https://user:pass@chat.example.eu/{roomId}'), false);
  assert.equal(isSafeCallTemplate('not a url'), false);
});

test('CSP in public/_headers allows exactly the inline scripts in index.html', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  const csp = headers.split('\n').find((l) => l.includes('Content-Security-Policy:')) ?? '';
  assert.ok(csp, '_headers must carry a CSP');
  assert.ok(!csp.includes("'unsafe-inline'") || !/script-src[^;]*'unsafe-inline'/.test(csp),
    'script-src must not allow arbitrary inline scripts');
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(inlineScripts.length > 0, 'expected inline prepaint/watchdog scripts');
  for (const body of inlineScripts) {
    const hash = `sha256-${createHash('sha256').update(body).digest('base64')}`;
    assert.ok(csp.includes(`'${hash}'`),
      `inline script hash ${hash} missing from CSP — update public/_headers (prod boot would break)`);
  }
  // No stale hashes for scripts that no longer exist.
  const cspHashes = [...csp.matchAll(/'(sha256-[^']+)'/g)].map((m) => m[1]);
  assert.equal(cspHashes.length, inlineScripts.length, 'CSP hash count must match inline script count');
});

test('parseMxid rejects server names that could steer the login POST', () => {
  assert.deepEqual(parseMxid('@alice:matrix.org'), { userId: '@alice:matrix.org', serverName: 'matrix.org' });
  assert.deepEqual(parseMxid('alice@chat.example.eu:8448'), { userId: '@alice:chat.example.eu:8448', serverName: 'chat.example.eu:8448' });
  assert.throws(() => parseMxid('@alice:evil.example/x'), /not a Matrix ID/i);
  assert.throws(() => parseMxid('@alice:user@evil.example'), /not a Matrix ID/i);
  assert.throws(() => parseMxid('@alice:evil example'), /not a Matrix ID/i);
  assert.throws(() => parseMxid('@al ice:matrix.org'), /not a Matrix ID/i);
  assert.throws(() => parseMxid('@alice:'), /not a Matrix ID/i);
});
