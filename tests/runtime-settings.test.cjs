const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkerBroker, unpack } = require('../.test-build/runtime');
const { defaults } = require('../.test-build/engine');
const { readResourceConfig, resourceDefaults, STORAGE_MB_BYTES } = require('../.test-build/resource-governor');
const pkg = require('../package.json');
const { model, deferred, until } = require('./helpers.cjs');

async function fixture(t, overrides = {}) {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'worker-settings-')));
  const root = path.join(temporary, 'repo'); await fs.mkdir(root);
  const gate = deferred();
  t.after(() => gate.resolve());
  const requests = [];
  const errors = [];
  // Mutable strict settings mirror the extension callback: a malformed pool
  // throws instead of silently degrading to legacy behavior.
  let malformed = false;
  const settings = () => {
    if (malformed) {
      throw new Error('codexSubagent.models is invalid: model/x: expected boolean.');
    }
    return { ...defaults, autoCompact: false, retries: 0, models: { [model.id]: { allowWrite: true, numSessions: capacity } } };
  };
  let capacity = 1;
  const options = {
    storage: path.join(temporary, 'storage'), registry: path.join(temporary, 'registry'), roots: [root], identity: `folder:${root}`,
    provider: {
      models: async () => [model], countTokens: async () => 10,
      async *stream(selected, messages) { requests.push({ model: selected, messages }); await gate.promise; yield { type: 'text', text: 'done' }; }
    },
    settings,
    files: { canWrite: () => true, allowShell: () => false },
    onChange() {}, onError(message) { errors.push(message); }
  };
  const broker = new WorkerBroker({ ...options, ...overrides });
  await broker.start();
  t.after(async () => { await broker.close(); await fs.rm(temporary, { recursive: true, force: true }); });
  return {
    broker, root, requests, errors, release: () => gate.resolve(),
    setCapacity: value => { capacity = value; },
    setMalformed: value => { malformed = value; }
  };
}
async function done(broker, root, id) {
  await until(async () => !['queued', 'running'].includes((await broker.session(root, id)).state));
  return broker.session(root, id);
}

test('broker.settingsChanged releases queued work immediately after live capacity increase', async t => {
  const { broker, root, requests, release, setCapacity } = await fixture(t);
  const first = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'live-1', task: 'One' }));
  const second = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'live-2', task: 'Two' }));
  await until(() => requests.length === 1);
  assert.equal((await broker.session(root, second.id)).state, 'queued');

  // Raising numSessions must not require a restart, cancel, or ownership change.
  setCapacity(2);
  broker.settingsChanged();
  await until(() => requests.length === 2);
  release();

  assert.equal((await done(broker, root, first.id)).state, 'completed');
  assert.equal((await done(broker, root, second.id)).state, 'completed');
});

test('broker.settingsChanged survives malformed settings and reschedules after repair', async t => {
  const { broker, root, requests, errors, release, setCapacity, setMalformed } = await fixture(t);
  const first = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'repair-1', task: 'One' }));
  const second = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'repair-2', task: 'Two' }));
  await until(() => requests.length === 1);
  assert.equal((await broker.session(root, second.id)).state, 'queued');

  // A malformed save must not throw from the UI notification path...
  setMalformed(true);
  assert.doesNotThrow(() => broker.settingsChanged());
  await until(() => errors.some(message => /invalid/.test(message)));

  // ...and repairing the settings must release the worker that was stranded.
  setMalformed(false);
  setCapacity(2);
  broker.settingsChanged();
  await until(() => requests.length === 2);
  release();

  assert.equal((await done(broker, root, first.id)).state, 'completed');
  assert.equal((await done(broker, root, second.id)).state, 'completed');
});

test('disabled governance leaves legacy startup available with malformed resource limits', async t => {
  let parsedLimits = 0;
  const { broker, root, release } = await fixture(t, {
    resourcesEnabled: () => false,
    resources: () => {
      parsedLimits++;
      return readResourceConfig(key => ({ globalValue: key === 'resources.modelCapacity' ? 0 : undefined }));
    }
  });
  const worker = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'legacy-opt-out', task: 'Run legacy work' }));
  release();
  assert.equal((await done(broker, root, worker.id)).state, 'completed');
  assert.equal(parsedLimits, 0);
});

// The trusted User surface: an entry is `{ globalValue, workspaceValue, ... }`.
const inspectOf = values => key => (key in values ? { globalValue: values[key], workspaceValue: true, workspaceFolderValue: true } : undefined);
const MIB = 1024 ** 2;

test('resource defaults are enabled with an explicit User false retained and repository values ignored', () => {
  // No global value at all: the documented default applies, which is enabled.
  const absent = readResourceConfig(() => ({ globalValue: undefined, workspaceValue: true, workspaceFolderValue: false, defaultValue: false }));
  assert.equal(absent.enabled, true);
  assert.deepEqual(absent, { ...resourceDefaults, enabled: true });
  assert.equal(readResourceConfig(() => undefined).enabled, true);
  // An explicit User false stays false, even while a repository says true.
  assert.equal(readResourceConfig(inspectOf({ 'resources.enabled': false })).enabled, false);
  assert.equal(readResourceConfig(key => ({ globalValue: key === 'resources.enabled' ? false : resourceDefaults[key], workspaceValue: true, workspaceFolderValue: true })).enabled, false);
  // Repository true/false never turns governance on or off.
  for (const repoValue of [true, false, 'yes', 1]) {
    const config = readResourceConfig(key => ({ globalValue: key === 'resources.enabled' ? undefined : resourceDefaults[key], workspaceValue: repoValue, workspaceFolderValue: repoValue }));
    assert.equal(config.enabled, true, `repository value ${repoValue} is ignored`);
  }
  // Other limits keep their own defaults and are still read from User only.
  assert.deepEqual(readResourceConfig(inspectOf({ 'resources.enabled': false })),
    { ...resourceDefaults, enabled: false });
  // A read exception still fails closed instead of inventing an enabled policy.
  assert.throws(() => readResourceConfig(() => { throw new Error('unreadable settings'); }), /unreadable settings/);
  // A non-boolean User value is rejected by the strict schema, not coerced.
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.enabled': 'false' })));
});

test('resources.storageMB converts once into the unchanged byte ceiling with bounds and type checks', () => {
  assert.equal(STORAGE_MB_BYTES, 1048576);
  // Default: 8192 MB is exactly the previous 8 GiB byte default.
  assert.equal(readResourceConfig(() => undefined).storageBytes, 8 * 1024 ** 3);
  assert.equal(resourceDefaults.storageBytes, 8192 * STORAGE_MB_BYTES);
  // MB convert once, before the existing byte schema and its byte bounds.
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageMB': 64 })).storageBytes, 64 * MIB);
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageMB': 4096 })).storageBytes, 4 * 1024 ** 3);
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageMB': 1048576 })).storageBytes, 1024 ** 4);
  // Out-of-range MB and non-integer types are refused by the same schema.
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': 63 })));
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': 1048577 })));
  // The MB value is validated in MB, BEFORE conversion: an in-range fraction must
  // be refused even though 64.5 x 1048576 is itself an integer number of bytes.
  assert.equal(64.5 * STORAGE_MB_BYTES, 67633152);
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': 64.5 })), '64.5 MB is not an integer MB value');
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': 65.000001 })));
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': 1048575.5 })));
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': Number.NaN })));
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': Number.POSITIVE_INFINITY })));
  // Every accepted value is an exact integer MB conversion.
  for (const mb of [64, 65, 8192, 1048575, 1048576]) {
    const bytes = readResourceConfig(inspectOf({ 'resources.storageMB': mb })).storageBytes;
    assert.equal(bytes, mb * STORAGE_MB_BYTES, `${mb} MB`);
    assert.equal(Number.isInteger(bytes / STORAGE_MB_BYTES), true);
  }
  // A non-numeric value is passed through unconverted and the strict schema
  // refuses it, so a typo can never silently become bytes.
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageMB': true })));
  // The MB value is never accepted from a workspace/folder scope.
  assert.equal(readResourceConfig(() => ({ workspaceValue: 64, workspaceFolderValue: 64 })).storageBytes, 8 * 1024 ** 3);
});

test('resources.storageMB takes precedence over an explicit legacy byte limit without mutating settings', () => {
  // A previously explicit byte limit is preserved while storageMB is unset.
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageBytes': 64 * MIB })).storageBytes, 64 * MIB);
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageBytes': 512 * MIB })).storageBytes, 512 * MIB);
  assert.throws(() => readResourceConfig(inspectOf({ 'resources.storageBytes': 1 })), 'the legacy byte bounds still apply');
  // storageMB wins whenever both are present.
  assert.equal(readResourceConfig(inspectOf({ 'resources.storageMB': 128, 'resources.storageBytes': 64 * MIB })).storageBytes, 128 * MIB);
  // Reading is pure: no inspect call writes, and the returned object is fresh.
  const reads = [];
  const inspect = key => { reads.push(key); return { globalValue: key === 'resources.storageMB' ? 256 : undefined }; };
  const first = readResourceConfig(inspect);
  assert.equal(first.storageBytes, 256 * MIB);
  assert.deepEqual(reads.sort(), ['resources.enabled', 'resources.modelCapacity', 'resources.runnerCapacity', 'resources.runnableCapacity', 'resources.storageMB'].sort(),
    'the legacy byte key is not consulted while storageMB is set');
});

test('package.json defaults enable all six toggles and advertise storageMB in MB', () => {
  const properties = pkg.contributes.configuration.properties;
  const setting = key => properties[`codexSubagent.${key}`];
  for (const key of ['taskBoard.enabled', 'taskBoard.messaging.enabled', 'isolatedViews.enabled', 'isolatedViews.runners.enabled', 'isolatedViews.integration.enabled', 'resources.enabled']) {
    assert.equal(setting(key).default, true, `${key} defaults to true`);
    assert.equal(setting(key).scope, 'machine', `${key} stays machine scoped`);
  }
  assert.equal(setting('resources.storageBytes'), undefined, 'the byte setting is removed');
  const storage = setting('resources.storageMB');
  assert.deepEqual({ type: storage.type, default: storage.default, minimum: storage.minimum, maximum: storage.maximum, scope: storage.scope },
    { type: 'integer', default: 8192, minimum: 64, maximum: 1048576, scope: 'machine' });
  assert.equal(storage.default * STORAGE_MB_BYTES, 8 * 1024 ** 3);
  assert.match(storage.description, /1048576 bytes/);
});
