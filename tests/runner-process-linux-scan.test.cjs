const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const build = path.resolve(__dirname, '..', process.env.CODEX_TEST_BUILD?.trim() || '.test-build');
const { scanLinuxMarkedDescendants, recoverRunnerProcess, runnerContainmentSeams, RUNNER_DESCENDANT_MARKER_ENV } = require(path.join(build, 'runner-process'));

const target = { envName: RUNNER_DESCENDANT_MARKER_ENV, marker: 'a'.repeat(32) };
const pid = process.pid === 7403 ? 7404 : 7403;
const stat = started => `${pid} (fixture (process)) S ${Array(18).fill('0').join(' ')} ${started} 0`;

function procFixture(t, options = {}) {
  t.mock.method(fs, 'readdir', async directory => {
    assert.equal(directory, '/proc');
    return [String(pid)];
  });
  t.mock.method(fs, 'stat', async file => {
    assert.equal(file, `/proc/${pid}`);
    return { uid: process.geteuid?.() ?? 0 };
  });
  t.mock.method(fs, 'readFile', async file => {
    if (file === `/proc/${pid}/stat`) {
      if (options.statError) throw Object.assign(Error('stat denied'), { code: 'EACCES' });
      return stat(options.started ?? '99');
    }
    assert.equal(file, `/proc/${pid}/environ`);
    if (options.environment !== undefined) return Buffer.from(options.environment);
    throw Object.assign(Error('environment denied'), { code: options.code ?? 'EACCES' });
  });
}

test('Linux scan excludes unreadable same-user services proven older than the run', async t => {
  procFixture(t);
  assert.deepEqual(await scanLinuxMarkedDescendants(target, '100'), { complete: true, processes: [] });
});

test('Linux scan keeps equal, newer, unknown and unbounded unreadable processes unproven', async t => {
  for (const options of [
    { started: '100', floor: '100' }, { started: '101', floor: '100' },
    { started: 'bad', floor: '100' }, { statError: true, floor: '100' },
    {}, { floor: 'bad' }, { started: '9007199254740993', floor: '9007199254740992' }
  ]) {
    await t.test(JSON.stringify(options), async t => {
      procFixture(t, options);
      const result = await scanLinuxMarkedDescendants(target, options.floor);
      assert.equal(result.complete, false);
      assert.deepEqual(result.processes, []);
      assert.match(result.diagnostic, /could not be read/);
    });
  }
});

test('Linux scan still returns a proven marker owner even when it predates the floor', async t => {
  procFixture(t, { environment: `${target.envName}=${target.marker}\0` });
  assert.deepEqual(await scanLinuxMarkedDescendants(target, '100'), {
    complete: true, processes: [{ pid, startMarker: '99' }]
  });
});

test('Linux scan tolerates a process disappearing while its environment is read', async t => {
  for (const code of ['ENOENT', 'ESRCH']) {
    await t.test(code, async t => {
      procFixture(t, { code });
      assert.deepEqual(await scanLinuxMarkedDescendants(target, '100'), { complete: true, processes: [] });
    });
  }
});

test('recovery uses the original run birth time when its leader has exited', async t => {
  for (const groupInitiallyAlive of [false, true]) {
    await t.test(String(groupInitiallyAlive), async t => {
      procFixture(t);
      let checks = 0;
      runnerContainmentSeams.portable = { platform: 'linux' };
      runnerContainmentSeams.recovery = {
        platform: 'linux', startMarker: async () => '',
        groupAlive: () => groupInitiallyAlive && checks++ === 0
      };
      runnerContainmentSeams.control = { signal: () => assert.fail('an unrelated CI service must never be signalled') };
      t.after(() => {
        delete runnerContainmentSeams.portable;
        delete runnerContainmentSeams.recovery;
        delete runnerContainmentSeams.control;
      });
      const result = await recoverRunnerProcess({
        platform: 'linux', pid, startMarker: '100',
        supervisor: { kind: 'posix-process-group', name: String(pid) }, descendants: target
      });
      assert.equal(result.drained, true, result.diagnostic);
      assert.equal(result.status, groupInitiallyAlive ? 'terminated' : 'absent');
    });
  }
});
