const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planManualIsolated, startManualIsolated } = require('../.test-build/manual-startup');
const response = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

test('manual isolated startup plans without effects and dispatches create-bind-start with fresh revisions', async () => {
  const calls = [];
  const team = { id: 'a'.repeat(32), revision: 3, coordinatorOwnerId: 'manual' };
  const task = { id: 'b'.repeat(32), revision: 4, state: 'ready', assigneeWorkerId: null, title: 'Implement', description: 'Build it', acceptanceCriteria: ['The result works'] };
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      calls.push({ name, args });
      if (name.includes('team_')) return response(team);
      if (name.includes('task_')) return response(task);
      if (name === 'subagent_snapshot_create') return response({ id: 'c'.repeat(64) });
      assert.equal(name, 'subagent_isolated_spawn');
      return response({ id: 'd'.repeat(32) });
    }
  };
  const inputs = ['Manual team', 'The result works'];
  const plan = await planManualIsolated(broker, process.cwd(), 'Implement', {
    flags: { board: true, views: true, resources: true }, dirtyEditors: 1,
    pick: async choices => choices[0], input: async () => inputs.shift(), unavailable: async () => assert.fail('unexpected prerequisite failure')
  });
  assert.equal(calls.length, 0, 'interactive planning creates no durable records');
  const worker = await startManualIsolated(broker, process.cwd(), plan, 'workspace-write', 'chosen/model');
  assert.equal(worker.id, 'd'.repeat(32));
  const spawn = calls.at(-1);
  assert.equal(spawn.name, 'subagent_isolated_spawn');
  assert.equal(spawn.args.setup.teamRevision, 3);
  assert.equal(spawn.args.setup.taskRevision, 4);
  assert.equal(spawn.args.setup.snapshotId, 'c'.repeat(64));
  assert.equal(spawn.args.model, 'chosen/model');
  assert.equal(calls.some(call => call.name === 'subagent_spawn'), false);
  assert.deepEqual(calls.find(call => call.name === 'subagent_snapshot_create').args.selectedUntracked, []);
});

test('disabled capabilities and cancelled selection create no records or workers', async () => {
  let warnings = 0;
  const broker = { boardStatus: async () => [], invoke: async () => assert.fail('unexpected mutation') };
  const ui = { flags: { board: true, views: false, resources: true }, dirtyEditors: 0, unavailable: async message => { assert.match(message, /User Settings/); warnings++; }, pick: async () => undefined, input: async () => undefined };
  assert.equal(await planManualIsolated(broker, process.cwd(), 'Task', ui), undefined);
  assert.equal(warnings, 1);
  assert.equal(await planManualIsolated(broker, process.cwd(), 'Task', { ...ui, flags: { board: true, views: true, resources: true } }), undefined);
});

/** A team whose coordinator owns exactly one ready, unassigned task. */
const boardFixture = (task, calls = []) => ({
  boardStatus: async () => [{
    workspaceRoot: process.cwd(),
    teams: [{ id: 'a'.repeat(32), namePreview: 'Team', coordinatorOwnerId: 'manual' }]
  }],
  invoke: async (_root, name, args) => {
    calls.push({ name, args });
    if (name === 'subagent_task_list') return response({ tasks: [task], nextOffset: null });
    if (name === 'subagent_view_status') return response({ items: [], nextOffset: null });
    return assert.fail('unexpected call ' + name);
  }
});
const planUi = (warnings, picks) => ({
  flags: { board: true, views: true, resources: true }, dirtyEditors: 0,
  unavailable: async message => { warnings.push(message); },
  pick: async () => { const next = picks.shift(); assert.ok(next, 'unexpected pick'); return next; },
  input: async () => assert.fail('unexpected input')
});
const readyTask = dependencies => ({
  id: 'b'.repeat(32), revision: 4, state: 'ready', assigneeWorkerId: null,
  title: 'Consume artifact', description: 'Needs the producer files', acceptanceCriteria: ['Works'], dependencies
});

test('an artifact-dependent ready task is refused by planning before capture or spawn', async () => {
  const warnings = [];
  const stated = readyTask([{ taskId: 'e'.repeat(32), kind: 'artifact' }]);
  const calls = [];
  const plan = await planManualIsolated(boardFixture(stated, calls), process.cwd(), 'Consume', planUi(warnings, [
    { label: 'Team', team: { id: 'a'.repeat(32), namePreview: 'Team', coordinatorOwnerId: 'manual' } },
    { label: 'Consume artifact', task: stated }
  ]));
  assert.equal(plan, undefined, 'unsupported manual route is not planned');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /artifact dependency/i);
  assert.match(warnings[0], /accepting or readying the producer does not put its files into a snapshot/i);
  assert.match(warnings[0], /subagent_integration begin/);
  assert.match(warnings[0], /derivedSnapshotId/);
  assert.match(warnings[0], /governed MCP/);
  assert.equal(calls.some(call => call.name.includes('snapshot') || call.name.includes('spawn') || call.name.includes('_create')), false);
});

test('contract-only dependencies still plan and a late artifact dependency refuses before capture', async () => {
  const contractTask = readyTask([{ taskId: 'e'.repeat(32), kind: 'contract' }]);
  const calls = [];
  const plan = await planManualIsolated(boardFixture(contractTask, calls), process.cwd(), 'Consume', planUi([], [
    { label: 'Team', team: { id: 'a'.repeat(32), namePreview: 'Team', coordinatorOwnerId: 'manual' } },
    { label: 'Consume artifact', task: contractTask },
    { label: 'Capture tracked files', id: undefined, selection: [] },
    { label: 'Implementation', lane: 'work' }
  ]));
  assert.equal(calls.some(call => call.name.includes('snapshot')), false, 'planning stays effect-free');
  assert.equal(plan.task.id, contractTask.id);

  const startCalls = [];
  const lateTask = { ...contractTask, revision: 5, dependencies: [{ taskId: 'e'.repeat(32), kind: 'artifact' }] };
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      startCalls.push({ name, args });
      if (name === 'subagent_team_get') return response({ id: 'a'.repeat(32), revision: 3, coordinatorOwnerId: 'manual' });
      if (name === 'subagent_task_get') return response(lateTask);
      return assert.fail('unexpected call ' + name);
    }
  };
  await assert.rejects(() => startManualIsolated(broker, process.cwd(), plan, 'workspace-write'), error => {
    assert.match(error.message, /failed in phase "capture"/);
    assert.match(error.message, /subagent_integration begin/);
    assert.match(error.message, /derivedSnapshotId/);
    assert.match(error.message, /governed MCP/);
    assert.match(error.message, /Team a{32} \(existing\)/);
    assert.match(error.message, /task b{32} \(existing\)/);
    assert.match(error.message, /retained/);
    return true;
  });
  assert.equal(startCalls.some(call => call.name.includes('snapshot_create') || call.name.includes('isolated_spawn') || call.name.includes('delete')), false,
    'no capture, spawn or deletion for a refused dependency route');
});

test('a capture failure after team and task creation reports both ids, spawns nothing and deletes nothing', async () => {
  const calls = [];
  const team = { id: 'a'.repeat(32), revision: 0, coordinatorOwnerId: 'manual' };
  const task = { ...readyTask([]), state: 'ready', assigneeWorkerId: null };
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      calls.push({ name, args });
      if (name === 'subagent_team_create') return response(team);
      if (name === 'subagent_task_create') return response(task);
      if (name === 'subagent_snapshot_create') throw new Error('capture refused: dirty editors');
      return assert.fail('unexpected call ' + name);
    }
  };
  const plan = { teamName: 'Manual team', acceptance: ['Works'], selectedUntracked: [], lane: 'work', prompt: 'Implement' };
  await assert.rejects(() => startManualIsolated(broker, process.cwd(), plan, 'workspace-write'), error => {
    assert.match(error.message, /failed in phase "capture"/);
    assert.match(error.message, /Team a{32} \(created by this attempt\)/);
    assert.match(error.message, /task b{32} \(created by this attempt\)/);
    assert.match(error.message, /snapshot no confirmed id/);
    // The reported operation and request are the capture's own, never the task create's.
    const snapshotCall = calls.find(call => call.name === 'subagent_snapshot_create');
    const taskCall = calls.find(call => call.name === 'subagent_task_create');
    assert.match(error.message, new RegExp('last mutation: snapshot capture with request ' + snapshotCall.args.requestId));
    assert.notEqual(snapshotCall.args.requestId, taskCall.args.requestId, 'distinct per-operation request ids');
    assert.equal(error.message.includes('task create with request'), false, 'no stale task-create request is presented');
    assert.match(error.message, new RegExp('Retry the snapshot capture only by replaying request ' + snapshotCall.args.requestId + ' with byte-identical arguments'));
    assert.match(error.message, /reuse the exact team and task ids/);
    assert.match(error.message, /capture refused: dirty editors/, 'the underlying error is preserved');
    return true;
  });
  assert.equal(calls.some(call => call.name === 'subagent_isolated_spawn'), false, 'nothing was spawned');
  assert.equal(calls.some(call => call.name.includes('delete')), false, 'no record is deleted');
  assert.equal(calls.filter(call => call.name === 'subagent_team_create').length, 1, 'no automatic retry');
  assert.equal(calls.filter(call => call.name === 'subagent_snapshot_create').length, 1, 'no automatic capture retry');
});

test('an ambiguous team creation reply is reported unconfirmed with its exact create request', async () => {
  const calls = [];
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      calls.push({ name, args });
      if (name === 'subagent_team_create') throw new Error('bridge timeout after send');
      return assert.fail('unexpected call ' + name);
    }
  };
  const plan = { teamName: 'Manual team', acceptance: ['Works'], selectedUntracked: [], lane: 'work', prompt: 'Implement' };
  await assert.rejects(() => startManualIsolated(broker, process.cwd(), plan, 'workspace-write'), error => {
    assert.match(error.message, /failed in phase "team"/);
    assert.match(error.message, /Team no confirmed id \(creation unconfirmed: its reply never arrived, so it may exist\)/);
    assert.equal(error.message.includes('Team no confirmed id (not created)'), false, 'an unconfirmed creation is never reported as absent');
    assert.match(error.message, /task no confirmed id \(not created\)/);
    const create = calls.find(call => call.name === 'subagent_team_create');
    assert.match(error.message, new RegExp('last mutation: team create with request ' + create.args.requestId));
    assert.match(error.message, /inspect the board for it first and replay that exact create request before creating anything new/);
    assert.match(error.message, /bridge timeout after send/);
    return true;
  });
  assert.equal(calls.filter(call => call.name === 'subagent_team_create').length, 1, 'an uncertain create is never retried');
  assert.equal(calls.some(call => call.name.includes('task_create') || call.name.includes('snapshot') || call.name.includes('spawn') || call.name.includes('delete')), false,
    'nothing downstream of the unconfirmed creation is attempted');
});

test('an artifact dependency added after a successful capture refuses at re-read and keeps the confirmed ids', async () => {
  const calls = [];
  const team = { id: 'a'.repeat(32), revision: 3, coordinatorOwnerId: 'manual' };
  const before = readyTask([]);
  const after = { ...before, revision: 6, dependencies: [{ taskId: 'e'.repeat(32), kind: 'artifact' }] };
  let reads = 0;
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      calls.push({ name, args });
      if (name === 'subagent_team_get') return response(team);
      if (name === 'subagent_task_get') {
        reads++;
        return response(reads === 1 ? before : after);
      }
      if (name === 'subagent_snapshot_create') return response({ id: 'c'.repeat(64) });
      return assert.fail('unexpected call ' + name);
    }
  };
  const plan = { team: { id: 'a'.repeat(32), coordinatorOwnerId: 'manual' }, task: before, acceptance: ['Works'], lane: 'work', prompt: 'Implement' };
  await assert.rejects(() => startManualIsolated(broker, process.cwd(), plan, 'workspace-write'), error => {
    assert.match(error.message, /failed in phase "re-read"/);
    assert.match(error.message, /Team a{32} \(existing\)/);
    assert.match(error.message, /task b{32} \(existing\)/);
    assert.match(error.message, /snapshot c{64};/, 'the confirmed capture is retained in later recovery');
    assert.match(error.message, /subagent_integration begin/);
    assert.match(error.message, /derivedSnapshotId/);
    assert.match(error.message, /no snapshot can be chosen here by hand/);
    assert.match(error.message, /last mutation: snapshot capture with request [0-9a-f-]{36}/);
    return true;
  });
  assert.equal(reads, 2, 'the guard re-read the task after capture');
  assert.equal(calls.some(call => call.name === 'subagent_isolated_spawn'), false, 'no spawn');
  assert.equal(calls.some(call => call.name.includes('delete')), false, 'no deletion');
});

test('an ambiguous spawn failure says so and retains the exact ids and request id', async () => {
  const calls = [];
  const broker = {
    boardStatus: async () => [],
    invoke: async (_root, name, args) => {
      calls.push({ name, args });
      if (name === 'subagent_team_get') return response({ id: 'a'.repeat(32), revision: 3, coordinatorOwnerId: 'manual' });
      if (name === 'subagent_task_get') return response(readyTask([]));
      if (name === 'subagent_isolated_spawn') throw new Error('bridge timeout');
      return assert.fail('unexpected call ' + name);
    }
  };
  const plan = { team: { id: 'a'.repeat(32), coordinatorOwnerId: 'manual' }, task: readyTask([]), acceptance: ['Works'], snapshotId: 'c'.repeat(64), lane: 'work', prompt: 'Implement' };
  await assert.rejects(() => startManualIsolated(broker, process.cwd(), plan, 'workspace-write'), error => {
    assert.match(error.message, /failed in phase "spawn"/);
    assert.match(error.message, /spawn reply is uncertain/);
    assert.match(error.message, /snapshot c{64};/, 'a planned snapshot id is still reported');
    const spawn = calls.filter(call => call.name === 'subagent_isolated_spawn');
    assert.equal(spawn.length, 1, 'the spawn was sent exactly once');
    assert.match(error.message, new RegExp('last mutation: isolated spawn with request ' + spawn[0].args.requestId));
    assert.match(error.message, new RegExp('Retry the isolated spawn only by replaying request ' + spawn[0].args.requestId + ' with byte-identical arguments'));
    assert.match(error.message, /do not delete anything/);
    assert.match(error.message, /bridge timeout/);
    return true;
  });
  const spawn = calls.filter(call => call.name === 'subagent_isolated_spawn');
  assert.equal(spawn.length, 1, 'an uncertain spawn is never retried');
  assert.match(spawn[0].args.requestId, /^[0-9a-f-]{36}$/);
});
