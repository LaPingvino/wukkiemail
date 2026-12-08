import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeIssueEdit } from '../src/issueMerge.ts';

// Exhaustive step-interleaving explorer for 2 concurrent actors (modeled on
// Wally's exploreInterleavings helper). Every possible ordering of steps
// across actor A and actor B is executed deterministically.
function exploreInterleavings(actorASteps, actorBSteps, check) {
  const total = actorASteps.length + actorBSteps.length;
  const run = (ai, bi, trace, state) => {
    if (ai === actorASteps.length && bi === actorBSteps.length) {
      check(state, trace);
      return;
    }
    if (ai < actorASteps.length) {
      const nextState = structuredClone(state);
      actorASteps[ai](nextState);
      run(ai + 1, bi, [...trace, `A${ai}`], nextState);
    }
    if (bi < actorBSteps.length) {
      const nextState = structuredClone(state);
      actorBSteps[bi](nextState);
      run(ai, bi + 1, [...trace, `B${bi}`], nextState);
    }
  };
  run(0, 0, [], {
    server: { title: 'Initial title', status: 'Todo', assignee: '@alice:hs', notes: 'v1' },
    aBase: null,
    bBase: null,
  });
  return total;
}

test('mergeIssueEdit preserves concurrent remote edits on unrelated fields', () => {
  const base = { title: 'Bug', status: 'Todo', priority: 'high' };
  const theirs = { title: 'Bug', status: 'In Progress', priority: 'high' };
  const patch = { title: 'Fixed bug title', status: 'Todo' };

  const merged = mergeIssueEdit(base, patch, theirs);
  assert.deepEqual(merged, {
    title: 'Fixed bug title',
    status: 'In Progress', // kept theirs because patch.status === base.status
    priority: 'high',
  });
});

test('mergeIssueEdit adds new keys and applies changed keys over remote state', () => {
  const base = { title: 'Bug', status: 'Todo' };
  const theirs = { title: 'Bug', status: 'In Progress', extra: 123 };
  const patch = { status: 'Done', due: '2026-12-31' };

  const merged = mergeIssueEdit(base, patch, theirs);
  assert.deepEqual(merged, {
    title: 'Bug',
    status: 'Done',
    extra: 123,
    due: '2026-12-31',
  });
});

test('concurrent 3-way issue edits never clobber disjoint fields in any interleaving', () => {
  let runs = 0;
  exploreInterleavings(
    [
      // Actor A snapshots base, then reads latest server & writes title
      (s) => { s.aBase = { ...s.server }; },
      (s) => {
        s.server = mergeIssueEdit(s.aBase, { title: 'Updated title' }, s.server);
      },
    ],
    [
      // Actor B snapshots base, then reads latest server & writes status
      (s) => { s.bBase = { ...s.server }; },
      (s) => {
        s.server = mergeIssueEdit(s.bBase, { status: 'Done' }, s.server);
      },
    ],
    (state, trace) => {
      runs += 1;
      assert.equal(state.server.title, 'Updated title', `Lost A's title in trace ${trace.join(',')}`);
      assert.equal(state.server.status, 'Done', `Lost B's status in trace ${trace.join(',')}`);
      assert.equal(state.server.assignee, '@alice:hs');
    },
  );
  assert.equal(runs, 6); // C(4,2) = 6 interleavings
});

test('cyclic space hierarchy traversal terminates safely without stack overflow', () => {
  // Mirrors App.tsx buildSpace cycle guard (ancestors Set passed down recursion)
  const childrenByParent = new Map([
    ['!a:hs', ['!b:hs']],
    ['!b:hs', ['!c:hs', '!a:hs']], // cycle back to !a:hs
    ['!c:hs', ['!c:hs']],          // self-cycle
  ]);

  function buildSpace(id, ancestors = new Set()) {
    if (ancestors.has(id)) return null;
    const nextAnc = new Set(ancestors);
    nextAnc.add(id);
    const children = [];
    for (const cid of childrenByParent.get(id) ?? []) {
      const child = buildSpace(cid, nextAnc);
      if (child) children.push(child);
    }
    return { id, children };
  }

  const tree = buildSpace('!a:hs');
  assert.deepEqual(tree, {
    id: '!a:hs',
    children: [
      {
        id: '!b:hs',
        children: [{ id: '!c:hs', children: [] }],
      },
    ],
  });
});

test('verification session switch resets stale SAS state across interleavings', () => {
  // Models VerificationSheet.tsx effect: switching active request ID immediately
  // clears prior SAS / error / busy state so request A never leaks into request B.
  let activeReqId = null;
  let state = { sas: null, busy: false, err: null };

  const setActiveRequest = (id) => {
    if (id !== activeReqId) {
      activeReqId = id;
      state = { sas: null, busy: false, err: null };
    }
  };
  const onSasFromReq = (reqId, emojis) => {
    if (reqId !== activeReqId) return; // stale callback from previous request ignored
    state = { ...state, sas: emojis };
  };

  setActiveRequest('req-A');
  onSasFromReq('req-A', ['🐶', '🔥']);
  assert.deepEqual(state.sas, ['🐶', '🔥']);

  // New request arrives -> immediate reset
  setActiveRequest('req-B');
  assert.equal(state.sas, null);
  assert.equal(state.busy, false);
  assert.equal(state.err, null);

  // Late SAS callback from req-A must be ignored
  onSasFromReq('req-A', ['💀']);
  assert.equal(state.sas, null);

  // SAS callback from req-B is accepted
  onSasFromReq('req-B', ['🚀', '🌟']);
  assert.deepEqual(state.sas, ['🚀', '🌟']);
});
