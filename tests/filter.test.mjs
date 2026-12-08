import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, matchItem, isEmptyFilter } from '../src/filter.ts';

function makeItem(overrides = {}) {
  return {
    id: 'matrix:!room:example.org',
    source: 'matrix',
    flavor: 'matrix',
    subject: 'Team standup',
    from: 'Alice Smith',
    snippet: 'Deploying the release today',
    ts: 1_700_000_000_000,
    unread: true,
    priority: 1,
    bundles: ['space:!AbCdEf:example.org'],
    openPath: '#/m/!room:example.org',
    ...overrides,
  };
}

test('parseQuery handles quoted multi-word values and operators', () => {
  const f = parseQuery('status:"in progress" from:"Alice Smith" is:unread flavor:whatsapp release');
  assert.deepEqual(f.status, ['in progress']);
  assert.deepEqual(f.from, ['alice smith']);
  assert.deepEqual(f.is, ['unread']);
  assert.deepEqual(f.flavor, ['whatsapp']);
  assert.deepEqual(f.text, ['release']);
  assert.equal(isEmptyFilter(f), false);
});

test('parseQuery handles empty input', () => {
  const f = parseQuery('   ');
  assert.equal(isEmptyFilter(f), true);
});

test('matchItem matches quoted status and case-insensitive space IDs', () => {
  const issue = makeItem({
    id: 'matrix:!tasks:example.org:issue:42',
    flavor: 'issue',
    subject: 'Fix login race',
    statusValue: 'In Progress',
    userValues: ['@joop:example.org'],
    bundles: ['space:!MixedCaseSpace:Example.ORG', 'pinned'],
  });

  // Quoted multi-word status
  assert.equal(matchItem(parseQuery('status:"in progress"'), issue), true);
  assert.equal(matchItem(parseQuery('status:done'), issue), false);

  // Case-insensitive space bundle ID (was broken when parseQuery lowercased the token)
  assert.equal(matchItem(parseQuery('in:space:!MixedCaseSpace:Example.ORG'), issue), true);
  assert.equal(matchItem(parseQuery('in:space:!mixedcasespace:example.org'), issue), true);
  assert.equal(matchItem(parseQuery('in:space:!other:example.org'), issue), false);

  // assigned:me resolves against selfMxid
  assert.equal(matchItem(parseQuery('assigned:me'), issue, { selfMxid: '@joop:example.org' }), true);
  assert.equal(matchItem(parseQuery('assigned:me'), issue, { selfMxid: '@other:example.org' }), false);
  assert.equal(matchItem(parseQuery('assigned:@joop:example.org'), issue), true);
});

test('matchItem evaluates is:* flags and multi-word free text AND', () => {
  const dm = makeItem({
    unread: true,
    bundles: ['dm', 'pinned'],
    from: 'Alice Smith',
    subject: 'Coffee tomorrow?',
    snippet: 'Let us meet at 10',
  });
  const readGroup = makeItem({
    unread: false,
    bundles: ['space:!s:hs'],
    from: 'Bob',
    subject: 'Random',
    snippet: 'Nothing urgent',
  });

  assert.equal(matchItem(parseQuery('is:unread is:dm is:pinned'), dm), true);
  assert.equal(matchItem(parseQuery('is:read'), dm), false);
  assert.equal(matchItem(parseQuery('is:dm'), readGroup), false);
  assert.equal(matchItem(parseQuery('is:read'), readGroup), true);

  // Free text AND across fields
  assert.equal(matchItem(parseQuery('alice coffee 10'), dm), true);
  assert.equal(matchItem(parseQuery('alice coffee 11'), dm), false);
  assert.equal(matchItem(parseQuery('from:"Alice Smith" coffee'), dm), true);
});
