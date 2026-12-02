// Lifecycle tests for the validation-acceptance gate in TaskBoard (no real workers;
// the coordinator drives an unassigned task through ready->...->accepted).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TaskBoard } = require('../.test-build/task-board');

const coordinator = { kind: 'coordinator', ownerId: 'co-1' };
const FIXED_AT = '2024-05-01T10:00:00.000Z';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-board-lifecycle-'));
  const workspaceRoot = path.join(root, 'workspace');
  const boardDir = path.join(root, 'sessions');
  await fs.mkdir(workspaceRoot);
  await fs.mkdir(boardDir);
  const board = new TaskBoard(boardDir, workspaceRoot, () => undefined);
  await board.open();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    board,
    boardDir,
    workspaceRoot,
    file: path.join(boardDir, 'task-board.json'),
    reopen: async () => {
      const next = new TaskBoard(boardDir, workspaceRoot, () => undefined);
      await next.open();
      return next;
    }
  };
}

async function driveToValidating(board, teamId, reqPrefix) {
  const task = await board.createTask(coordinator, {
    requestId: `${reqPrefix}-t0`, teamId, title: 'Build widget', description: 'make it', assigneeWorkerId: null
  });
  await board.updateTask(coordinator, { requestId: `${reqPrefix}-t1`, taskId: task.id, expectedRevision: 0, state: 'in_progress' });
  await board.updateTask(coordinator, {
    requestId: `${reqPrefix}-t2`, taskId: task.id, expectedRevision: 1, state: 'submitted',
    candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }]
  });
  await board.updateTask(coordinator, { requestId: `${reqPrefix}-t3`, taskId: task.id, expectedRevision: 2, state: 'validating' });
  return task;
}

test('distinct verdicts are kept in order; the latest verdict decides acceptability', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'l-team', name: 'Alpha', description: '' });
  const task = await driveToValidating(board, team.id, 'l');

  // Append a passed verdict with a fixed at; it must be preserved verbatim.
  await board.updateTask(coordinator, {
    requestId: 'l-v1', taskId: task.id, expectedRevision: 3,
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep1', version: 1, uri: 'mem:rep1/1' } }]
  });
  const afterPass = board.getTask(coordinator, task.id);
  assert.deepEqual(afterPass.validations.map(v => v.outcome), ['passed']);
  assert.equal(afterPass.validations[0].at, FIXED_AT);

  // A failed verdict with a NEW report id/version for the same candidate must be recorded.
  await board.updateTask(coordinator, {
    requestId: 'l-v2', taskId: task.id, expectedRevision: 4,
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'failed', at: FIXED_AT, resultRef: { id: 'rep2', version: 1, uri: 'mem:rep2/1' } }]
  });
  assert.deepEqual(board.getTask(coordinator, task.id).validations.map(v => v.outcome), ['passed', 'failed']);

  // Acceptance MUST fail while the latest verdict is failed, and the revision must not move.
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'l-acc1', taskId: task.id, expectedRevision: 5, state: 'accepted' }),
    err => err.code === 'acceptance_invalid'
  );
  const stillValidating = board.getTask(coordinator, task.id);
  assert.equal(stillValidating.state, 'validating');
  assert.equal(stillValidating.revision, 5);

  // A new passed report (new id/version) is recorded; the task stays validating until explicitly accepted.
  await board.updateTask(coordinator, {
    requestId: 'l-v3', taskId: task.id, expectedRevision: 5,
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep3', version: 1, uri: 'mem:rep3/1' } }]
  });
  assert.equal(board.getTask(coordinator, task.id).state, 'validating');
  assert.equal(board.getTask(coordinator, task.id).validations.length, 3);

  // Explicit acceptance now works.
  const accepted = await board.updateTask(coordinator, { requestId: 'l-acc2', taskId: task.id, expectedRevision: 6, state: 'accepted' });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.revision, 7);
  // The three distinct verdicts are all preserved in order.
  assert.equal(board.getTask(coordinator, task.id).validations.length, 3);
});

test('validations require the exact candidate and keep reused resultRefs immutable', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'r-team', name: 'Beta', description: '' });
  const task = await driveToValidating(board, team.id, 'r');

  // Exact candidateVersion missing is rejected.
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'r-missing', taskId: task.id, expectedRevision: 3,
      validations: [{ artifactId: 'a1', candidateVersion: 2, outcome: 'passed', at: FIXED_AT }]
    }),
    err => err.code === 'validation_invalid'
  );

  const base = { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep1', version: 1, uri: 'mem:rep1/1', label: 'run-1' } };
  const first = await board.updateTask(coordinator, { requestId: 'r-v1', taskId: task.id, expectedRevision: 3, validations: [base] });
  assert.equal(first.revision, 4);
  assert.equal(board.getTask(coordinator, task.id).validations[0].at, FIXED_AT);

  // Reusing the SAME report id/version with a different uri is rejected.
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'r-uri', taskId: task.id, expectedRevision: 4,
      validations: [{ ...base, resultRef: { ...base.resultRef, uri: 'mem:other/1' } }]
    }),
    err => err.code === 'validation_invalid'
  );
  // Reusing it with the same uri but a different label is rejected too.
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'r-label', taskId: task.id, expectedRevision: 4,
      validations: [{ ...base, resultRef: { ...base.resultRef, label: 'run-2' } }]
    }),
    err => err.code === 'validation_invalid'
  );
  // A NEW report id/version is allowed.
  const next = await board.updateTask(coordinator, {
    requestId: 'r-v2', taskId: task.id, expectedRevision: 4,
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'failed', at: FIXED_AT, resultRef: { id: 'rep2', version: 1, uri: 'mem:rep2/1', label: 'run-1' } }]
  });
  assert.equal(next.revision, 5);
  assert.equal(board.getTask(coordinator, task.id).validations.length, 2);

  // Reload with a no-op resolver: the `at` metadata survived and a replayed requestId returns the ORIGINAL record.
  const reloaded = await fx.reopen();
  const view = reloaded.getTask(coordinator, task.id);
  assert.equal(view.state, 'validating');
  assert.deepEqual(view.validations.map(v => v.at), [FIXED_AT, FIXED_AT]);
  const replay = await reloaded.updateTask(coordinator, { requestId: 'r-v1', taskId: task.id, expectedRevision: 3, validations: [base] });
  assert.equal(replay.id, first.id);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(replay.validations, first.validations);
  assert.deepEqual(replay.history.entries.map(e => e.reason), first.history.entries.map(e => e.reason));
  assert.equal(reloaded.getTask(coordinator, task.id).revision, 5);
});

test('same-state progress update and exact candidate idempotency', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 's-team', name: 'Gamma', description: '' });
  const task = await board.createTask(coordinator, {
    requestId: 's-t0', teamId: team.id, title: 'Same state', description: 'd', assigneeWorkerId: null
  });
  assert.equal(task.state, 'ready');

  // Same-state (ready->ready) progress update with an explicit 300-char reason succeeds.
  const reason = 'x'.repeat(300);
  const sameState = await board.updateTask(coordinator, {
    requestId: 's-same', taskId: task.id, expectedRevision: 0, state: 'ready', progress: 'half done', reason
  });
  assert.equal(sameState.state, 'ready');
  assert.equal(sameState.revision, 1);
  assert.equal(sameState.progress, 'half done');
  assert.equal(sameState.history.entries[sameState.history.entries.length - 1].reason, reason);

  // Fill 8 unique v1 candidates in one update.
  const refs = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, version: 1, uri: `mem:c${i + 1}/1` }));
  await board.updateTask(coordinator, { requestId: 's-cands', taskId: task.id, expectedRevision: 1, candidates: refs });
  assert.equal(board.getTask(coordinator, task.id).candidates.length, 8);

  // Exact re-read of one existing ref (new requestId) is a no-op and succeeds.
  await board.updateTask(coordinator, { requestId: 's-reread', taskId: task.id, expectedRevision: 2, candidates: [refs[0]] });
  assert.equal(board.getTask(coordinator, task.id).candidates.length, 8);

  // Same id/version with a changed LABEL is a ref_conflict.
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 's-label', taskId: task.id, expectedRevision: 3,
      candidates: [{ ...refs[0], label: 'mutated' }]
    }),
    err => err.code === 'ref_conflict'
  );
  assert.equal(board.getTask(coordinator, task.id).revision, 3);

  // A 9th unique candidate exceeds the candidates capacity.
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 's-ninth', taskId: task.id, expectedRevision: 3,
      candidates: [{ id: 'c9', version: 1, uri: 'mem:c9/1' }]
    }),
    err => err.code === 'capacity_exceeded'
  );
});

test('mutating global guard rejects queued and replayed calls when the feature is disabled', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-board-guard-'));
  const workspaceRoot = path.join(root, 'workspace');
  const boardDir = path.join(root, 'sessions');
  await fs.mkdir(workspaceRoot);
  await fs.mkdir(boardDir);
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const enabled = { value: true };
  const guard = () => {
    if (!enabled.value) {
      const e = new Error('The task board is disabled.');
      e.code = 'feature_disabled';
      throw e;
    }
  };
  const board = new TaskBoard(boardDir, workspaceRoot, () => undefined, guard);
  await board.open();

  const team = await board.createTeam(coordinator, { requestId: 'g-team', name: 'Delta', description: '' });
  const task = await board.createTask(coordinator, {
    requestId: 'g-t0', teamId: team.id, title: 'Guarded', description: 'd', assigneeWorkerId: null
  });
  const ok = await board.updateTask(coordinator, { requestId: 'g-upd', taskId: task.id, expectedRevision: 0, progress: 'ok' });
  assert.equal(ok.revision, 1);

  // Disabling the feature: a fresh mutation is rejected before it is even queued/recorded.
  enabled.value = false;
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'g-fresh', taskId: task.id, expectedRevision: 1, progress: 'x' }),
    err => err.code === 'feature_disabled'
  );
  // A replay of the SAME previously-successful receipt is also rejected, and the revision does not move.
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'g-upd', taskId: task.id, expectedRevision: 0, progress: 'ok' }),
    err => err.code === 'feature_disabled'
  );
  assert.equal(board.getTask(coordinator, task.id).revision, 1);
});

async function driveToAccepted(board, teamId, p) {
  const task = await board.createTask(coordinator, {
    requestId: `${p}-t0`, teamId, title: 'Accepted', description: 'd', assigneeWorkerId: null
  });
  await board.updateTask(coordinator, { requestId: `${p}-t1`, taskId: task.id, expectedRevision: 0, state: 'in_progress' });
  await board.updateTask(coordinator, {
    requestId: `${p}-t2`, taskId: task.id, expectedRevision: 1, state: 'submitted',
    candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }]
  });
  await board.updateTask(coordinator, { requestId: `${p}-t3`, taskId: task.id, expectedRevision: 2, state: 'validating' });
  await board.updateTask(coordinator, {
    requestId: `${p}-v`, taskId: task.id, expectedRevision: 3,
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep1', version: 1, uri: 'mem:rep1/1' } }]
  });
  await board.updateTask(coordinator, { requestId: `${p}-acc`, taskId: task.id, expectedRevision: 4, state: 'accepted' });
  return task;
}

test('a valid accepted board reloads cleanly and stays accepted', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'd-team', name: 'Eps', description: '' });
  const task = await driveToAccepted(board, team.id, 'd');
  assert.equal(board.getTask(coordinator, task.id).state, 'accepted');
  const reloaded = await fx.reopen();
  const view = reloaded.getTask(coordinator, task.id);
  assert.equal(view.state, 'accepted');
  assert.equal(view.validations.length, 1);
});

test('tampered accepted verdict or malformed receipt rejects as board_malformed with bytes untouched', async t => {
  const mk = async (name) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), name));
    const ws = path.join(root, 'ws');
    const dir = path.join(root, 'sessions');
    await fs.mkdir(ws);
    await fs.mkdir(dir);
    t.after(async () => fs.rm(root, { recursive: true, force: true }));
    return { root, ws, dir, file: path.join(dir, 'task-board.json') };
  };

  // Copy 1: tamper the accepted verdict (flip to failed) -> acceptance invariant broken.
  const a = await mk('codex-tamper-verdict-');
  let board = new TaskBoard(a.dir, a.ws, () => undefined);
  await board.open();
  const team = await board.createTeam(coordinator, { requestId: 'd-team', name: 'Eps', description: '' });
  await driveToAccepted(board, team.id, 'd');
  const verdictBytes = await fs.readFile(a.file, 'utf8');
  const verdictData = JSON.parse(verdictBytes);
  verdictData.tasks[0].validations[0].outcome = 'failed';
  const verdictTampered = JSON.stringify(verdictData);
  await fs.writeFile(a.file, verdictTampered);
  await assert.rejects(
    new TaskBoard(a.dir, a.ws, () => undefined).open(),
    err => err.code === 'board_malformed'
  );
  assert.equal(await fs.readFile(a.file, 'utf8'), verdictTampered);

  // Copy 2: corrupt a stored receipt result -> must not parse as a team or task.
  const b = await mk('codex-tamper-receipt-');
  board = new TaskBoard(b.dir, b.ws, () => undefined);
  await board.open();
  const team2 = await board.createTeam(coordinator, { requestId: 'd-team', name: 'Eps', description: '' });
  await driveToAccepted(board, team2.id, 'd');
  const receiptBytes = await fs.readFile(b.file, 'utf8');
  const receiptData = JSON.parse(receiptBytes);
  receiptData.requests[Object.keys(receiptData.requests)[0]].result = { bogus: true };
  const receiptTampered = JSON.stringify(receiptData);
  await fs.writeFile(b.file, receiptTampered);
  await assert.rejects(
    new TaskBoard(b.dir, b.ws, () => undefined).open(),
    err => err.code === 'board_malformed'
  );
  assert.equal(await fs.readFile(b.file, 'utf8'), receiptTampered);
});

test('one update cannot store two reports with the same id/version but different URIs', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'c-team', name: 'Zeta', description: '' });
  const task = await driveToValidating(board, team.id, 'c');
  const before = board.getTask(coordinator, task.id);
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'c-clash', taskId: task.id, expectedRevision: 3,
      validations: [
        { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep1', version: 1, uri: 'mem:A/1' } },
        { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'rep1', version: 1, uri: 'mem:B/1' } }
      ]
    }),
    err => err.code === 'validation_invalid'
  );
  const after = board.getTask(coordinator, task.id);
  assert.equal(after.state, 'validating');
  assert.equal(after.revision, before.revision);
  assert.equal(after.validations.length, 0);
});

test('same-state blocker reports do not trigger transition_blocked', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-blocker-'));
  const workspaceRoot = path.join(root, 'workspace');
  const boardDir = path.join(root, 'sessions');
  await fs.mkdir(workspaceRoot);
  await fs.mkdir(boardDir);
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const workerId = 'a'.repeat(32);
  const resolver = (id) => id === workerId ? { id, workspaceRoot, ownerId: 'co-1' } : undefined;
  const board = new TaskBoard(boardDir, workspaceRoot, resolver);
  await board.open();
  const worker = { kind: 'worker', workerId };

  const team = await board.createTeam(coordinator, { requestId: 'b-team', name: 'Blk', description: '' });
  await board.updateTeam(coordinator, { requestId: 'b-add', teamId: team.id, expectedRevision: 0, addMembers: [workerId] });

  const task = await board.createTask(coordinator, {
    requestId: 'b-t0', teamId: team.id, title: 'Blocked', description: 'd', assigneeWorkerId: workerId
  });

  // ready -> in_progress (true start) succeeds with no blockers
  await board.updateTask(coordinator, { requestId: 'b-start', taskId: task.id, expectedRevision: 0, state: 'in_progress' });

  // in_progress same-state: report progress + blocker
  const r1 = await board.updateTask(coordinator, {
    requestId: 'b-same1', taskId: task.id, expectedRevision: 1,
    state: 'in_progress', progress: 'waiting', blockers: ['waiting on review']
  });
  assert.equal(r1.state, 'in_progress');
  assert.equal(r1.revision, 2);
  assert.equal(r1.progress, 'waiting');
  assert.deepEqual(r1.blockers, ['waiting on review']);

  // in_progress same-state: repeat blocker report (repeats while blocked)
  const r2 = await board.updateTask(coordinator, {
    requestId: 'b-same2', taskId: task.id, expectedRevision: 2,
    state: 'in_progress', progress: 'still waiting', blockers: ['waiting on review']
  });
  assert.equal(r2.state, 'in_progress');
  assert.equal(r2.revision, 3);

  // submitted same-state metadata reports blocker
  await board.updateTask(coordinator, {
    requestId: 'b-submit', taskId: task.id, expectedRevision: 3, state: 'submitted',
    blockers: [],
    candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }]
  });
  const r3 = await board.updateTask(coordinator, {
    requestId: 'b-same3', taskId: task.id, expectedRevision: 4,
    state: 'submitted', blockers: ['needs metadata fix']
  });
  assert.equal(r3.state, 'submitted');
  assert.equal(r3.revision, 5);
  assert.deepEqual(r3.blockers, ['needs metadata fix']);

  // acceptance is blocked while blockers remain
  await board.updateTask(coordinator, { requestId: 'b-val', taskId: task.id, expectedRevision: 5, state: 'validating', blockers: ['needs metadata fix'] });
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'b-acc', taskId: task.id, expectedRevision: 6, state: 'accepted',
      validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'r1', version: 1, uri: 'mem:r1/1' } }]
    }),
    err => err.code === 'acceptance_invalid'
  );
  assert.equal(board.getTask(coordinator, task.id).state, 'validating');

  // clear the blocker (same-state validating), then a TRUE validating->in_progress start succeeds
  await board.updateTask(coordinator, { requestId: 'b-clear', taskId: task.id, expectedRevision: 6, blockers: [] });
  await board.updateTask(coordinator, { requestId: 'b-back', taskId: task.id, expectedRevision: 7, state: 'in_progress' });
  const r4 = await board.updateTask(worker, {
    requestId: 'b-w-same', taskId: task.id, expectedRevision: 8,
    state: 'in_progress', progress: 'fixing', blockers: ['needs metadata fix']
  });
  assert.equal(r4.state, 'in_progress');
  assert.equal(r4.revision, 9);
  assert.deepEqual(r4.blockers, ['needs metadata fix']);
});

test('true start with blockers still rejects as transition_blocked', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'tb-team', name: 'TB', description: '' });
  const task = await board.createTask(coordinator, {
    requestId: 'tb-t0', teamId: team.id, title: 'TB', description: 'd', assigneeWorkerId: null
  });

  // ready with blockers -> in_progress must reject
  await board.updateTask(coordinator, { requestId: 'tb-blk', taskId: task.id, expectedRevision: 0, blockers: ['external dep'] });
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'tb-start', taskId: task.id, expectedRevision: 1, state: 'in_progress' }),
    err => err.code === 'transition_blocked'
  );
  assert.equal(board.getTask(coordinator, task.id).state, 'ready');

  // the blocker update itself is a same-state (ready) mutation: revision 0 -> 1
  assert.equal(board.getTask(coordinator, task.id).revision, 1);
  // clear blockers, start succeeds
  await board.updateTask(coordinator, { requestId: 'tb-clear', taskId: task.id, expectedRevision: 1, blockers: [] });
  const started = await board.updateTask(coordinator, { requestId: 'tb-start2', taskId: task.id, expectedRevision: 2, state: 'in_progress' });
  assert.equal(started.state, 'in_progress');

  // in_progress with blockers -> submitted must reject
  await board.updateTask(coordinator, { requestId: 'tb-blk2', taskId: task.id, expectedRevision: 3, blockers: ['wip'] });
  await assert.rejects(
    board.updateTask(coordinator, {
      requestId: 'tb-sub', taskId: task.id, expectedRevision: 4, state: 'submitted',
      candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }]
    }),
    err => err.code === 'transition_blocked'
  );
  assert.equal(board.getTask(coordinator, task.id).state, 'in_progress');
});

/** Convenience: read the CURRENT revision so test flows never depend on manual revision counts. */
const mkUpdate = (board, taskId) => {

  return async (input, attemptId) => {
    const base = board.getTask(coordinator, taskId).revision;
    const promise = board.updateTask(coordinator, { ...input, taskId, expectedRevision: base });
    try {
      const result = await promise;

      return result;
    } catch (error) {
      await assert.rejects(promise, err => err.code === error.code);
      // failed mutations do not move the revision
      if (board.getTask(coordinator, taskId).revision !== base) {
        throw new Error(`revision moved after rejected ${attemptId}`);
      }
      throw error;
    }
  };
};

test('contract refs cannot be re-bound to a different uri/label after removal or replay', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'cr-team', name: 'Crt', description: '' });
  const task = await board.createTask(coordinator, {
    requestId: 'cr-t0', teamId: team.id, title: 'Contracts', description: 'd', assigneeWorkerId: null
  });
  const upd = mkUpdate(board, task.id);

  const orig = { id: 'c1', version: 1, uri: 'mem:c1/1', label: 'L1' };
  await upd({ requestId: 'cr-add1', agreedContracts: { add: [orig] } }, 'add1');
  assert.deepEqual(board.getTask(coordinator, task.id).agreedContracts, [orig]);
  const bytesAfterAdd = await fs.readFile(fx.file, 'utf8');

  // (A1) Same-call remove+add of the SAME id/version with a different uri is rejected,
  // and leaves revision, durable bytes and receipts untouched.
  await assert.rejects(
    upd({ requestId: 'cr-clash', agreedContracts: { remove: [{ id: 'c1', version: 1 }], add: [{ id: 'c1', version: 1, uri: 'mem:c1/X' }] } }, 'clash'),
    err => err.code === 'ref_conflict'
  );
  assert.deepEqual(board.getTask(coordinator, task.id).agreedContracts, [orig]);
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesAfterAdd);


  // (A2) A PROPER removal succeeds; after a reload the same id/version still cannot be re-bound
  // to a different uri or label, while the ORIGINAL ref can be reactivated and a NEW version may
  // carry a new uri.
  await upd({ requestId: 'cr-remove', agreedContracts: { remove: [{ id: 'c1', version: 1 }] } }, 'remove');
  assert.deepEqual(board.getTask(coordinator, task.id).agreedContracts, []);
  const reloaded = await fx.reopen();
  const upd2 = mkUpdate(reloaded, task.id);
  await assert.rejects(
    upd2({ requestId: 'cr-rebind-uri', agreedContracts: { add: [{ id: 'c1', version: 1, uri: 'mem:c1/other' }] } }, 'rebind-uri'),
    err => err.code === 'ref_conflict'
  );
  await assert.rejects(
    upd2({ requestId: 'cr-rebind-label', agreedContracts: { add: [{ id: 'c1', version: 1, uri: 'mem:c1/1', label: 'L2' }] } }, 'rebind-label'),
    err => err.code === 'ref_conflict'
  );
  // (A2b) Replaying the ORIGINAL add receipt while the contract is STILL removed returns the
  // original result and reactivates nothing, leaving durable bytes untouched.
  const bytesAfterRemove = await fs.readFile(fx.file, 'utf8');
  const earlyReplay = await reloaded.updateTask(coordinator, { requestId: 'cr-add1', taskId: task.id, expectedRevision: 0, agreedContracts: { add: [orig] } });
  assert.deepEqual(earlyReplay.agreedContracts, [orig]);
  assert.deepEqual(reloaded.getTask(coordinator, task.id).agreedContracts, []);
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesAfterRemove);
  const reactivated = await upd2({ requestId: 'cr-orig', agreedContracts: { add: [orig] } }, 'orig');
  assert.deepEqual(reactivated.agreedContracts, [orig]);
  const newer = await upd2({ requestId: 'cr-v2', agreedContracts: { add: [{ id: 'c1', version: 2, uri: 'mem:c1/2' }] } }, 'v2');
  assert.equal(newer.agreedContracts.length, 2);
  assert.deepEqual(newer.agreedContracts.find(ref => ref.version === 2), { id: 'c1', version: 2, uri: 'mem:c1/2' });

  // (A3) Replaying the ORIGINAL add receipt does not overwrite the newer current version.

  const replay = await reloaded.updateTask(coordinator, { requestId: 'cr-add1', taskId: task.id, expectedRevision: 0, agreedContracts: { add: [orig] } });
  assert.deepEqual(replay.agreedContracts, [orig]);
  assert.deepEqual(reloaded.getTask(coordinator, task.id).agreedContracts, [orig, { id: 'c1', version: 2, uri: 'mem:c1/2' }]);
});

test('report refs recorded by validations keep their identity across rework and reload', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'rr-team', name: 'Rpt', description: '' });
  const task = await driveToValidating(board, team.id, 'rr');
  const upd = mkUpdate(board, task.id);

  const report = { id: 'r1', version: 1, uri: 'mem:r1/1', label: 'A' };
  await upd({
    requestId: 'rr-v1',
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: report }]
  }, 'v1');
  assert.equal(board.getTask(coordinator, task.id).validations.length, 1);

  // Rework back to in_progress clears the verdicts (the report ref remains in durable history).
  await upd({ requestId: 'rr-back', state: 'in_progress' }, 'back');
  assert.equal(board.getTask(coordinator, task.id).validations.length, 0);

  // Re-submit while still holding candidate a1, then validate and RELOAD.
  await upd({ requestId: 'rr-sub2', state: 'submitted', candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }] }, 'sub2');
  await upd({ requestId: 'rr-val2', state: 'validating' }, 'val2');
  const reloaded = await fx.reopen();
  const upd2 = mkUpdate(reloaded, task.id);

  // Reusing r1/v1 with a changed uri or label is rejected atomically (no revision/bytes/receipt change).
  const bytesBefore = await fs.readFile(fx.file, 'utf8');
  await assert.rejects(
    upd2({
      requestId: 'rr-uri',
      validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'r1', version: 1, uri: 'mem:r1/other', label: 'A' } }]
    }, 'uri'),
    err => err.code === 'validation_invalid'
  );
  await assert.rejects(
    upd2({
      requestId: 'rr-label',
      validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'r1', version: 1, uri: 'mem:r1/1', label: 'B' } }]
    }, 'label'),
    err => err.code === 'validation_invalid'
  );
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesBefore);
  assert.equal(reloaded.getTask(coordinator, task.id).validations.length, 0);

  // The ORIGINAL uri+label is allowed again, and a NEW version of the SAME report may carry a new uri.
  const same = await upd2({
    requestId: 'rr-orig',
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: report }]
  }, 'orig');
  assert.deepEqual(same.validations.map(v => v.resultRef), [report]);
  const newer = await upd2({
    requestId: 'rr-new',
    validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 'r1', version: 2, uri: 'mem:r1/2' } }]
  }, 'new');
  assert.equal(newer.validations.length, 2);
  assert.deepEqual(newer.validations[1].resultRef, { id: 'r1', version: 2, uri: 'mem:r1/2' });
});

test('a ref identity conflict between a historical receipt and the current record fails open() closed', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'tp-team', name: 'Tmp', description: '' });
  await driveToValidating(board, team.id, 'tp');
  const data = JSON.parse(await fs.readFile(fx.file, 'utf8'));
  // Rebind the CURRENT candidate ref to a different uri; a historical receipt still holds the original uri.
  data.tasks[0].candidates[0].uri = 'mem:a1/tampered';
  const tampered = JSON.stringify(data);
  await fs.writeFile(fx.file, tampered);
  await assert.rejects(
    new TaskBoard(fx.boardDir, fx.workspaceRoot, () => undefined).open(),
    err => err.code === 'board_malformed'
  );
  assert.equal(await fs.readFile(fx.file, 'utf8'), tampered);
});

// END_LIFECYCLE_TESTS


test('explicit supersession accepts corrected B without inventing a passing verdict for A', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'sup-team', name: 'Rework', description: '' });
  const initial = await driveToValidating(board, team.id, 'sup');
  const update = (requestId, input) => board.updateTask(coordinator, {
    taskId: initial.id, expectedRevision: board.getTask(coordinator, initial.id).revision, requestId, ...input
  });
  const previous = { id: 'a1', version: 1, uri: 'mem:a1/1' };
  const replacement = { id: 'b1', version: 1, uri: 'mem:b1/1' };
  await update('sup-fail', { validations: [{ artifactId: 'a1', candidateVersion: 1, outcome: 'failed', at: FIXED_AT }] });
  await update('sup-rework', { state: 'in_progress' });
  await update('sup-submit', { state: 'submitted', candidates: [replacement] });
  await update('sup-review', { state: 'validating' });
  await update('sup-pass', { validations: [{ artifactId: 'b1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT }] });
  await assert.rejects(update('sup-accept-too-soon', { state: 'accepted' }), error => error.code === 'acceptance_invalid');
  const decision = { supersedeCandidates: [{ previous, replacement }] };
  const before = board.getTask(coordinator, initial.id);
  await assert.rejects(update('sup-spoof', { supersedeCandidates: [{ previous: { ...previous, uri: 'spoof' }, replacement }] }),
    error => error.code === 'candidate_supersession_invalid');
  assert.equal(board.getTask(coordinator, initial.id).revision, before.revision);
  const superseded = await update('sup-decide', decision);
  assert.deepEqual(superseded.candidates, [previous, replacement]);
  assert.equal(superseded.validations.some(v => v.artifactId === 'a1' && v.outcome === 'passed'), false);
  // Exact transport replay returns the original revision rather than appending.
  assert.deepEqual(await board.updateTask(coordinator, { taskId: initial.id, expectedRevision: before.revision, requestId: 'sup-decide', ...decision }), superseded);
  await assert.rejects(update('sup-cycle', { supersedeCandidates: [{ previous: replacement, replacement: previous }] }),
    error => error.code === 'candidate_supersession_invalid');
  await update('sup-accept', { state: 'accepted' });
  const reopened = await fx.reopen();
  const accepted = reopened.getTask(coordinator, initial.id);
  assert.equal(accepted.state, 'accepted');
  assert.deepEqual(accepted.candidateSupersessions, decision.supersedeCandidates);
  const { activeCandidateRefs, workerTaskUpdateInput } = require('../.test-build/task-board-types');
  assert.deepEqual(activeCandidateRefs(accepted), [replacement]);
  assert.equal(workerTaskUpdateInput.safeParse({ taskId: initial.id, expectedRevision: 1, requestId: 'worker-spoof', ...decision }).success, false);
});

// --- Archived validation history: audit only, never an approval -----------------

const { limits, archivedValidations } = require('../.test-build/task-board-types');

/** Drive a fresh task to validating with one candidate `a1` v1 and the given verdicts. */
async function validationsOnTask(board, teamId, prefix, verdicts) {
  const task = await driveToValidating(board, teamId, prefix);
  let revision = board.getTask(coordinator, task.id).revision;
  for (const [index, verdict] of verdicts.entries()) {
    await board.updateTask(coordinator, { requestId: `${prefix}-v${index}`, taskId: task.id, expectedRevision: revision, validations: [verdict] });
    revision = board.getTask(coordinator, task.id).revision;
  }
  return { id: task.id, revision };
}

test('failed -> ready archives the exact verdicts in insertion order and survives reload', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'fh-team', name: 'FailedHistory', description: '' });
  // Insertion order deliberately differs from the verdict timestamps: the
  // archive keeps insertion order and never sorts by a caller-provided `at`.
  const first = { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', note: 'first run', at: '2024-05-02T00:00:00.000Z', resultRef: { id: 'h1', version: 1, uri: 'mem:h1/1', label: 'A' } };
  const second = { artifactId: 'a1', candidateVersion: 1, outcome: 'failed', note: 'second run', at: '2024-05-01T00:00:00.000Z', resultRef: { id: 'h2', version: 1, uri: 'mem:h2/1' } };
  const { id } = await validationsOnTask(board, team.id, 'fh', [first, second]);
  assert.deepEqual(board.getTask(coordinator, id).validationHistory, undefined, 'no archive exists before a rework');

  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'fh-acc', taskId: id, expectedRevision: 5, state: 'accepted' }),
    err => err.code === 'acceptance_invalid'
  );
  const failed = await board.updateTask(coordinator, { requestId: 'fh-fail', taskId: id, expectedRevision: 5, state: 'failed' });
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.validations, [first, second], 'failed keeps the active verdicts');

  const bytesBefore = await fs.readFile(fx.file, 'utf8');
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'fh-acc-again', taskId: id, expectedRevision: 6, state: 'accepted' }),
    err => err.code === 'transition_invalid' && err.message.includes('from failed to accepted')
  );
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesBefore, 'a refused acceptance leaves the durable bytes untouched');

  const ready = await board.updateTask(coordinator, { requestId: 'fh-ready', taskId: id, expectedRevision: 6, state: 'ready' });
  assert.equal(ready.state, 'ready');
  assert.deepEqual(ready.validations, [], 'the active verdicts were cleared');
  assert.deepEqual(ready.validationHistory, [first, second], 'the exact records, notes, times and resultRefs moved to the archive in insertion order');

  const reloaded = await fx.reopen();
  const view = reloaded.getTask(coordinator, id);
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.validationHistory, [first, second], 'the archive survives a reload byte for byte');
  assert.deepEqual(archivedValidations(view), [first, second]);

  // An archived pass NEVER authorizes acceptance: the task must be re-validated.
  await reloaded.updateTask(coordinator, { requestId: 'fh-start', taskId: id, expectedRevision: 7, state: 'in_progress' });
  await reloaded.updateTask(coordinator, { requestId: 'fh-sub', taskId: id, expectedRevision: 8, state: 'submitted' });
  await reloaded.updateTask(coordinator, { requestId: 'fh-val', taskId: id, expectedRevision: 9, state: 'validating' });
  const bytesBeforeStale = await fs.readFile(fx.file, 'utf8');
  let staleError;
  try {
    await reloaded.updateTask(coordinator, { requestId: 'fh-stale-acc', taskId: id, expectedRevision: 10, state: 'accepted' });
    assert.fail('an archived-only pass must not accept');
  } catch (error) {
    staleError = error;
  }
  assert.equal(staleError.code, 'acceptance_invalid', 'the archived pass never authorizes acceptance');
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesBeforeStale, 'a stale archived pass fails closed without a write');
});

test('a stale archived pass cannot accept a reworked candidate; the same version needs a FRESH verdict', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'st-team', name: 'Stale', description: '' });
  const verdict = { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', at: FIXED_AT, resultRef: { id: 's1', version: 1, uri: 'mem:s1/1' } };
  const { id } = await validationsOnTask(board, team.id, 'st', [verdict]);

  // Rework the SAME candidate version back through the lifecycle.
  await board.updateTask(coordinator, { requestId: 'st-back', taskId: id, expectedRevision: 4, state: 'in_progress' });
  const archived = board.getTask(coordinator, id);
  assert.deepEqual(archived.validations, []);
  assert.deepEqual(archived.validationHistory, [verdict]);
  await board.updateTask(coordinator, { requestId: 'st-sub', taskId: id, expectedRevision: 5, state: 'submitted', candidates: [{ id: 'a1', version: 1, uri: 'mem:a1/1' }] });
  await board.updateTask(coordinator, { requestId: 'st-val', taskId: id, expectedRevision: 6, state: 'validating' });

  // The archived pass for a1 v1 is not a current verdict, so acceptance fails
  // and nothing is committed.
  const before = board.getTask(coordinator, id);
  const bytesBefore = await fs.readFile(fx.file, 'utf8');
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'st-stale', taskId: id, expectedRevision: before.revision, state: 'accepted' }),
    err => err.code === 'acceptance_invalid' && /no passed verdict/.test(err.message)
  );
  assert.equal(board.getTask(coordinator, id).revision, before.revision);
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesBefore);
  assert.deepEqual(board.getTask(coordinator, id).validationHistory, [verdict], 'the archived pass is untouched by the refusal');

  // A fresh verdict for the SAME candidate version (same resultRef identity) is
  // recorded as a new CURRENT verdict, and acceptance then succeeds.
  const fresh = { ...verdict, at: '2024-06-01T00:00:00.000Z', note: 're-verified after rework' };
  await board.updateTask(coordinator, { requestId: 'st-fresh', taskId: id, expectedRevision: before.revision, validations: [fresh] });
  const revalidated = board.getTask(coordinator, id);
  assert.deepEqual(revalidated.validations, [fresh], 'the fresh verdict is active evidence');
  assert.deepEqual(revalidated.validationHistory, [verdict], 're-validating never rewrites the archive');
  const accepted = await board.updateTask(coordinator, { requestId: 'st-acc', taskId: id, expectedRevision: revalidated.revision, state: 'accepted' });
  assert.equal(accepted.state, 'accepted');
  const reopened = await fx.reopen();
  const durable = reopened.getTask(coordinator, id);
  assert.equal(durable.state, 'accepted');
  assert.deepEqual(durable.validations, [fresh]);
  assert.deepEqual(durable.validationHistory, [verdict]);
});

test('validating -> in_progress archives the verdicts and keeps the report ref identity', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'vh-team', name: 'Vh', description: '' });
  const report = { id: 'v1', version: 1, uri: 'mem:v1/1', label: 'L' };
  const verdict = { artifactId: 'a1', candidateVersion: 1, outcome: 'failed', note: 'rejected', at: FIXED_AT, resultRef: report };
  const { id } = await validationsOnTask(board, team.id, 'vh', [verdict]);

  await board.updateTask(coordinator, { requestId: 'vh-back', taskId: id, expectedRevision: 4, state: 'in_progress' });
  const archivedView = board.getTask(coordinator, id);
  assert.deepEqual(archivedView.validations, []);
  assert.deepEqual(archivedView.validationHistory, [verdict]);
  const bytesBefore = await fs.readFile(fx.file, 'utf8');

  await board.updateTask(coordinator, { requestId: 'vh-sub', taskId: id, expectedRevision: 5, state: 'submitted' });
  await board.updateTask(coordinator, { requestId: 'vh-val', taskId: id, expectedRevision: 6, state: 'validating' });
  const before = board.getTask(coordinator, id).revision;
  const beforeBytes = await fs.readFile(fx.file, 'utf8');
  // The archived verdict's resultRef identity is immutable: a re-used id/version
  // with another uri or label is refused atomically.
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'vh-uri', taskId: id, expectedRevision: before, validations: [{ ...verdict, outcome: 'passed', resultRef: { ...report, uri: 'mem:v1/other' } }] }),
    err => err.code === 'validation_invalid'
  );
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'vh-label', taskId: id, expectedRevision: before, validations: [{ ...verdict, outcome: 'passed', resultRef: { ...report, label: 'other' } }] }),
    err => err.code === 'validation_invalid'
  );
  assert.equal(await fs.readFile(fx.file, 'utf8'), beforeBytes);
  // The exact original identity is accepted again for a new current verdict.
  const same = await board.updateTask(coordinator, { requestId: 'vh-same', taskId: id, expectedRevision: before, validations: [{ ...verdict, outcome: 'passed' }] });
  assert.deepEqual(same.validations.map(v => v.resultRef), [report]);
  assert.deepEqual(same.validationHistory, [verdict]);
  assert.notEqual(await fs.readFile(fx.file, 'utf8'), bytesBefore);

  const reopened = await fx.reopen();
  const durable = reopened.getTask(coordinator, id);
  assert.deepEqual(durable.validationHistory, [verdict], 'the archive is durable across reload');
  assert.equal(reopened.retainedUris().has(report.uri), true, 'the archived report URI stays a retention root');
});

test('an archived verdict resultRef identity is preserved across rework, reload and receipt rollover', async t => {
  const fx = await fixture(t);
  let board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'ar-team', name: 'ArchRet', description: '' });
  const report = { id: 'ar1', version: 1, uri: 'mem:ar1/1', label: 'audit' };
  const verdict = { artifactId: 'a1', candidateVersion: 1, outcome: 'passed', note: 'ok', at: FIXED_AT, resultRef: report };
  const { id } = await validationsOnTask(board, team.id, 'ar', [verdict]);
  await board.updateTask(coordinator, { requestId: 'ar-back', taskId: id, expectedRevision: 4, state: 'in_progress' });
  assert.deepEqual(board.getTask(coordinator, id).validationHistory, [verdict]);
  assert.equal(board.retainedUris().has(report.uri), true, 'the archived report is a live retention root');

  const rollover = await board.rolloverReceipts('co-1', 0);
  assert.equal(rollover.epoch, 1);
  board = await fx.reopen();
  const durable = board.getTask(coordinator, id);
  assert.deepEqual(durable.validationHistory, [verdict], 'rollover never re-binds an archived resultRef');
  assert.equal(board.retainedUris().has(report.uri), true, 'the archived report stays retained after rollover');

  // The archived receipt named the original uri; a different uri for the same
  // id/version is refused even now that the active list is empty.
  await board.updateTask(coordinator, { requestId: 'e1:ar-sub', taskId: id, expectedRevision: durable.revision, state: 'submitted' });
  await board.updateTask(coordinator, { requestId: 'e1:ar-val', taskId: id, expectedRevision: durable.revision + 1, state: 'validating' });
  await assert.rejects(
    board.updateTask(coordinator, { requestId: 'e1:ar-rebind', taskId: id, expectedRevision: durable.revision + 2, validations: [{ ...verdict, resultRef: { ...report, uri: 'mem:ar1/other' } }] }),
    err => err.code === 'validation_invalid'
  );
  assert.deepEqual(board.getTask(coordinator, id).validationHistory, [verdict]);
});

test('an archive overflow refuses the rework atomically: no revision, bytes or receipt change', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'ov-team', name: 'Overflow', description: '' });
  const verdict = index => ({ artifactId: 'a1', candidateVersion: 1, outcome: index % 2 ? 'failed' : 'passed', at: FIXED_AT, resultRef: { id: `ov${index}`, version: 1, uri: `mem:ov${index}/1` } });
  const first = Array.from({ length: limits.validations }, (_, index) => verdict(index));
  const { id } = await validationsOnTask(board, team.id, 'ov', first.slice(0, 1));
  // Fill the remaining 15 of the active bound in ONE update, then archive them.
  await board.updateTask(coordinator, { requestId: 'ov-fill', taskId: id, expectedRevision: 4, validations: first.slice(1) });
  await board.updateTask(coordinator, { requestId: 'ov-back1', taskId: id, expectedRevision: 5, state: 'in_progress' });
  let view = board.getTask(coordinator, id);
  assert.deepEqual(view.validationHistory, first);
  assert.equal(view.validationHistory.length, limits.validationHistory - 48);

  // Build the archive up to exactly the bound, 16 verdicts per round.
  let round = 0;
  while (board.getTask(coordinator, id).validationHistory.length < limits.validationHistory) {
    round += 1;
    const cycle = [
      () => board.updateTask(coordinator, { requestId: `ov-s${round}`, taskId: id, expectedRevision: board.getTask(coordinator, id).revision, state: 'submitted' }),
      () => board.updateTask(coordinator, { requestId: `ov-v${round}`, taskId: id, expectedRevision: board.getTask(coordinator, id).revision, state: 'validating' }),
      () => board.updateTask(coordinator, { requestId: `ov-f${round}`, taskId: id, expectedRevision: board.getTask(coordinator, id).revision, validations: Array.from({ length: limits.validations }, (_, index) => verdict(100 * round + index)) }),
      () => board.updateTask(coordinator, { requestId: `ov-b${round}`, taskId: id, expectedRevision: board.getTask(coordinator, id).revision, state: 'in_progress' })
    ];
    for (const step of cycle) {
      await step();
    }
  }
  view = board.getTask(coordinator, id);
  assert.equal(view.validationHistory.length, limits.validationHistory, 'the archive is full but nothing was evicted');

  // Fill the active verdicts once more, then attempt one more rework.
  await board.updateTask(coordinator, { requestId: 'ov-s-last', taskId: id, expectedRevision: view.revision, state: 'submitted' });
  await board.updateTask(coordinator, { requestId: 'ov-v-last', taskId: id, expectedRevision: view.revision + 1, state: 'validating' });
  await board.updateTask(coordinator, { requestId: 'ov-f-last', taskId: id, expectedRevision: view.revision + 2, validations: [verdict(999)] });
  const before = board.getTask(coordinator, id);
  assert.equal(before.validations.length, 1);
  const bytesBefore = await fs.readFile(fx.file, 'utf8');
  const requestsBefore = Object.keys(JSON.parse(bytesBefore).requests).length;
  let overflowError;
  try {
    await board.updateTask(coordinator, { requestId: 'ov-overflow', taskId: id, expectedRevision: before.revision, state: 'in_progress' });
    assert.fail('an archive overflow must refuse the rework');
  } catch (error) {
    overflowError = error;
  }
  assert.equal(overflowError.code, 'capacity_exceeded');
  assert.match(overflowError.message, /archived validations/);
  assert.match(overflowError.message, /No verdict is evicted/);
  const after = board.getTask(coordinator, id);
  assert.equal(after.revision, before.revision, 'a refused rework moves no revision');
  assert.equal(after.state, 'validating');
  assert.deepEqual(after.validations, before.validations, 'the active verdicts stay');
  assert.deepEqual(after.validationHistory, before.validationHistory, 'no archive entry was evicted or added');
  assert.equal(await fs.readFile(fx.file, 'utf8'), bytesBefore, 'a refused rework leaves the durable bytes identical');
  assert.equal(Object.keys(JSON.parse(await fs.readFile(fx.file, 'utf8')).requests).length, requestsBefore, 'no receipt was committed');
  assert.deepEqual(await fs.readdir(fx.boardDir).then(names => names.sort()), ['task-board.json', 'task-board.namespace.json'], 'no receipt/archive file was published');

  // The exact failed request is not recorded, so an unrelated fresh request still
  // works and the refusal is fully atomic.
  await board.updateTask(coordinator, { requestId: 'ov-progress', taskId: id, expectedRevision: after.revision, progress: 'still blocked on archive capacity' });
  const reopened = await fx.reopen();
  assert.deepEqual(reopened.getTask(coordinator, id).validationHistory, before.validationHistory, 'the full archive reloads unchanged');
});

test('old current-schema records without validationHistory stay readable and are not backfilled', async t => {
  const fx = await fixture(t);
  const board = fx.board;
  const team = await board.createTeam(coordinator, { requestId: 'lg-team', name: 'Legacy', description: '' });
  await board.createTask(coordinator, { requestId: 'lg-t0', teamId: team.id, title: 'Legacy task', description: '', assigneeWorkerId: null });
  const data = JSON.parse(await fs.readFile(fx.file, 'utf8'));
  assert.equal('validationHistory' in data.tasks[0], false, 'the fixture starts without the optional field');
  assert.equal(JSON.stringify(data).includes('validationHistory'), false);
  const reloaded = await fx.reopen();
  const view = reloaded.getTask(coordinator, data.tasks[0].id);
  assert.deepEqual(view.validations, []);
  assert.equal('validationHistory' in view, false, 'reading never invents an archive');
  assert.equal(await fs.readFile(fx.file, 'utf8'), JSON.stringify(data), 'open()/read never rewrites the legacy record');
});
