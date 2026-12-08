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
