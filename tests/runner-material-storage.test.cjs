// Focused runner-material-storage tests: the short per-user material root, its
// durable registration and owner marker, exact store binding, canonical
// placement proof, unknown/foreign material handling, accountancy and the
// legacy-layout fallbacks. Real temp directories only; no command is executed
// here (runner-execution covers real child processes).

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const buildDir = path.join(__dirname, '..', process.env.CODEX_TEST_BUILD?.trim() || '.test-build');
const material = require(path.join(buildDir, 'runner-material-storage'));
const { RunnerPool } = require(path.join(buildDir, 'runner-pool'));
const { storageUsage } = require(path.join(buildDir, 'resource-governor'));

const TEAM = 'a'.repeat(32);
const ISO = '2024-01-01T00:00:00.000Z';
const hex32 = label => crypto.createHash('sha256').update(`runner-material:${label}`).digest('hex').slice(0, 32);
const owner = label => ({ ownerId: `owner-${label}`, teamId: TEAM, workerId: hex32(label), workerCreatedAt: ISO });
const exists = async target => fs.lstat(target).then(() => true, () => false);

/**
 * A project root, a per-user base and a sibling store. `deep` puts the store
 * where the reported failure had it (a globalStorage-style tree) so the measured
 * prefix is the real one, not a short test-only store.
 */
async function layout(t, label = 'case', options = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `runner-material-${label}-`)));
  const project = path.join(base, 'project');
  const localAppData = path.join(base, 'la');
  const store = options.deep
    ? path.join(base, 'globalStorage', 'xisui-pa.codex-subagent', 'workspaces', hex32(label), 'sessions', 'store')
    : path.join(base, 'store');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(localAppData, { recursive: true });
  await fs.mkdir(store, { recursive: true });
  t.after(() => fs.rm(base, { recursive: true, force: true }).catch(() => undefined));
  return { base, project, localAppData, store, poolDirectory: path.join(store, 'runners', 'pool') };
}

async function openPool(t, place, options = {}) {
  const pool = new RunnerPool(place.poolDirectory, {
    projectRoot: place.project,
    capacity: 2,
    closeTimeoutMs: 2_000,
    material: { store: place.store, localAppData: options.localAppData ?? place.localAppData },
    ...options
  });
  await pool.open();
  t.after(() => pool.close().catch(() => undefined));
  return pool;
}

/** A junction/symlink; returns false when the platform cannot express one. */
async function replaceWithLink(target, to) {
  await fs.rm(target, { recursive: true, force: true });
  try {
    await fs.symlink(to, target, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('the material root is materially shorter than the reported globalStorage path', async t => {
  const place = await layout(t, 'short', { deep: true });
  const pool = await openPool(t, place);
  const lease = await pool.acquire(owner('short'));
  t.after(() => lease.release({ drained: true }).catch(() => undefined));

  // The lease root IS the physical material directory, and its source/temp are
  // the short `s` and `t` children of that same directory.
  assert.equal(lease.directory, path.join(material.materialRootFor(place.localAppData, place.store), lease.id));
  assert.equal(lease.sourceDir, path.join(lease.directory, 's'));
  assert.equal(lease.tempDir, path.join(lease.directory, 't'));
  assert.equal(lease.status().materialRoot, material.materialRootFor(place.localAppData, place.store));
  assert.equal(lease.status().materialDirectory, lease.directory);
  assert.equal((await fs.stat(lease.sourceDir)).isDirectory(), true);
  assert.ok(lease.directory.length < 260, 'a material lease root stays well inside the legacy limit');

  // No in-store lease directory is manufactured for a material lease: the whole
  // physical tree lives outside the store.
  const legacy = path.join(place.poolDirectory, 'slots', '0', lease.id);
  assert.equal(await exists(legacy), false);
  assert.equal(await exists(path.join(place.poolDirectory, 'slots')), false);

  const legacySource = path.join(legacy, 'source');
  assert.ok(lease.sourceDir.length < legacySource.length, 'the material source path is shorter than the pool-relative one');
  t.diagnostic(`legacy source ${legacySource.length} chars vs material source ${lease.sourceDir.length} chars`
    + ` (${legacySource.length - lease.sourceDir.length} saved)`);
  // The registration lives in the store and binds the exact canonical store.
  const registration = await material.readMaterialRegistration(place.store);
  assert.equal(registration.store, place.store);
  assert.equal(registration.storeDigest, material.materialStoreDigest(place.store));
  assert.equal(registration.root, material.materialRootFor(place.localAppData, place.store));
  assert.match(path.basename(registration.root), /^[a-f0-9]{12}$/);
  assert.equal(path.dirname(registration.root), path.join(place.localAppData, 'codex-subagent', 'run'));
});

test('the registration is durable before any external directory exists, and a failed write refuses the decision', async t => {
  const place = await layout(t, 'before');
  const pool = new RunnerPool(place.poolDirectory, {
    projectRoot: place.project, closeTimeoutMs: 1_000,
    material: {
      store: place.store,
      localAppData: place.localAppData,
      withStorageWrite: async () => { throw new Error('store is read-only'); }
    }
  });
  t.after(() => pool.close().catch(() => undefined));
  await assert.rejects(pool.open(), error => error.code === 'runner_material_storage');
  assert.equal(await exists(path.join(place.localAppData, 'codex-subagent')), false,
    'no external material directory may exist after the registration write failed');
  assert.equal(await exists(path.join(place.store, 'runner-material.json')), false);

  // A working pool on the same store then registers and materializes normally.
  const working = await openPool(t, place);
  const lease = await working.acquire(owner('before'));
  assert.equal(await exists(lease.sourceDir), true);
  await lease.release({ drained: true });
});

test('a foreign or tampered registration is rejected instead of adopted or charged', async t => {
  const foreign = await layout(t, 'foreign');
  const local = await layout(t, 'local');
  const foreignPool = await openPool(t, foreign);
  const lease = await foreignPool.acquire(owner('foreign'));
  await lease.release({ drained: true });
  await foreignPool.close();

  // Copy the whole foreign identity - registration AND a valid owner marker and
  // root - into the local store. It is valid, but it is not THIS store's.
  const registration = await material.readMaterialRegistration(foreign.store);
  await fs.copyFile(path.join(foreign.store, 'runner-material.json'), path.join(local.store, 'runner-material.json'));
  const pool = new RunnerPool(local.poolDirectory, {
    projectRoot: local.project, closeTimeoutMs: 1_000, material: { store: local.store, localAppData: local.localAppData }
  });
  t.after(() => pool.close().catch(() => undefined));
  await assert.rejects(pool.open(), error => error.code === 'runner_material_corrupt');
  await assert.rejects(storageUsage(local.store), error => error.code === 'runner_material_corrupt',
    'a copied registration must never be charged to the local store');

  // A malformed registration fails closed too, rather than reading as "none".
  await fs.writeFile(path.join(local.store, 'runner-material.json'), '{"version":1,"store":');
  await assert.rejects(storageUsage(local.store), error => error.code === 'runner_material_corrupt');

  // A registration whose root spelling does not derive from its own fields is
  // rejected as well, even when the store identity matches.
  await fs.writeFile(path.join(local.store, 'runner-material.json'), JSON.stringify({ ...registration, store: local.store }));
  await assert.rejects(storageUsage(local.store), error => error.code === 'runner_material_corrupt');
  const mismatched = new RunnerPool(local.poolDirectory, {
    projectRoot: local.project, closeTimeoutMs: 1_000, material: { store: local.store, localAppData: local.localAppData }
  });
  await assert.rejects(mismatched.open(), error => error.code === 'runner_material_corrupt');
  await mismatched.close().catch(() => undefined);
});

test('a root replaced by a plain directory, a junction or a foreign marker is never traversed', async t => {
  const place = await layout(t, 'replace');
  const pool = await openPool(t, place);
  const lease = await pool.acquire(owner('replace'));
  await fs.writeFile(path.join(lease.sourceDir, 'kept.txt'), 'material');
  const registration = await material.readMaterialRegistration(place.store);
  const root = registration.root;

  // (1) The owner marker is overwritten with another store's identity.
  await fs.writeFile(path.join(root, 'owner.json'), JSON.stringify({
    schema: 1, kind: 'runner-material-owner', store: place.store + '-other',
    storeDigest: material.materialStoreDigest(place.store + '-other'), root
  }));
  await assert.rejects(material.assertRunnerMaterialOwnership(registration), error => error.code === 'runner_material_corrupt');
  await assert.rejects(pool.acquire(owner('marker-mismatch')), error => error.code === 'pool_setup_failed');
  assert.equal(await fs.readFile(path.join(lease.sourceDir, 'kept.txt'), 'utf8'), 'material');

  // (2) A missing marker over material children is unowned, never adopted, and a
  // release through it is quarantined rather than deleted.
  await fs.rm(path.join(root, 'owner.json'));
  await assert.rejects(material.assertRunnerMaterialOwnership(registration), error => error.code === 'runner_material_corrupt');
  const released = await lease.release({ drained: true });
  assert.equal(released.state, 'quarantined');
  assert.equal(await exists(lease.sourceDir), true, 'the unowned material tree is preserved for inspection');

  // (3) The managed root component replaced by a junction is refused, and the
  // outside target keeps its data.
  const place2 = await layout(t, 'junction');
  const pool2 = await openPool(t, place2);
  const reg2 = await material.readMaterialRegistration(place2.store);
  const outside = path.join(place2.base, 'outside-material');
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'marker.txt'), 'external marker');
  if (!await replaceWithLink(reg2.root, outside)) {
    t.diagnostic('symlink/junction creation is unavailable; the swapped-root case was not exercised');
    return;
  }
  await assert.rejects(pool2.acquire(owner('junction')), error => error.code === 'pool_setup_failed');
  assert.equal(await fs.readFile(path.join(outside, 'marker.txt'), 'utf8'), 'external marker');
  assert.deepEqual(await fs.readdir(outside), ['marker.txt'], 'nothing was created through the swapped root');
});

test('unknown material children are reported and preserved, never adopted or deleted', async t => {
  const place = await layout(t, 'unknown');
  const pool = await openPool(t, place);
  const lease = await pool.acquire(owner('known'));
  const registration = await material.readMaterialRegistration(place.store);
  const stray = path.join(registration.root, 'not-a-lease');
  await fs.mkdir(stray, { recursive: true });
  await fs.writeFile(path.join(stray, 'note.txt'), 'keep');
  const idLookalike = path.join(registration.root, 'f'.repeat(32));
  await fs.mkdir(idLookalike, { recursive: true });

  // A reopen reports both unknown material children without touching them, and
  // still reconciles the known lease.
  await lease.release({ drained: true });
  await pool.close();
  const reopened = await openPool(t, place);
  const unknown = reopened.status().unknownEntries;
  assert.ok(unknown.includes(stray), 'an unknown material child is reported');
  assert.ok(unknown.includes(idLookalike), 'an unrecorded lease-shaped child is reported');
  assert.equal(await fs.readFile(path.join(stray, 'note.txt'), 'utf8'), 'keep');
  assert.equal(await exists(idLookalike), true);
  const cleanup = await reopened.cleanup({ ownerId: 'owner-known', teamId: TEAM });
  assert.equal(cleanup.discarded.length, 0);
  assert.equal(await exists(stray), true, 'cleanup never deletes an unknown material child');
});

test('a missing journal over registered material children fails closed', async t => {
  const place = await layout(t, 'nojournal');
  const pool = await openPool(t, place);
  const registration = await material.readMaterialRegistration(place.store);
  await pool.close();
  // An untracked material lease directory with no journal beside it could hide a
  // still-running tree, so a fresh start is refused instead of adopting it.
  const orphan = path.join(registration.root, 'd'.repeat(32));
  await fs.mkdir(path.join(orphan, 's'), { recursive: true });
  await fs.writeFile(path.join(orphan, 's', 'kept.txt'), 'untracked');
  await fs.rm(path.join(place.poolDirectory, 'pool.json'));

  const reopened = new RunnerPool(place.poolDirectory, {
    projectRoot: place.project, closeTimeoutMs: 1_000, material: { store: place.store, localAppData: place.localAppData }
  });
  t.after(() => reopened.close().catch(() => undefined));
  await assert.rejects(reopened.open(), error => error.code === 'pool_corrupt');
  assert.equal(await fs.readFile(path.join(orphan, 's', 'kept.txt'), 'utf8'), 'untracked');
});

test('a changed or missing environment never switches a registered root and still charges it', async t => {
  const place = await layout(t, 'env');
  const first = await openPool(t, place);
  const lease = await first.acquire(owner('env'));
  await fs.writeFile(path.join(lease.sourceDir, 'payload.bin'), Buffer.alloc(4096, 7));
  await lease.release({ drained: false, preserve: true });
  const registration = await material.readMaterialRegistration(place.store);
  await first.close();

  // A different existing base, and no base at all, both keep the persisted root.
  const moved = path.join(place.base, 'moved-base');
  await fs.mkdir(moved, { recursive: true });
  for (const localAppData of [moved, undefined]) {
    const reopened = new RunnerPool(place.poolDirectory, {
      projectRoot: place.project, closeTimeoutMs: 1_000,
      material: { store: place.store, ...(localAppData === undefined ? {} : { localAppData }) }
    });
    await reopened.open();
    const record = reopened.status().leases.find(entry => entry.leaseId === lease.id);
    assert.equal(record.materialRoot, registration.root);
    assert.equal(record.materialDirectory, path.join(registration.root, lease.id));
    assert.deepEqual(await fs.readdir(path.join(registration.root, lease.id)).then(names => names.sort()), ['s', 't']);
    const charged = await storageUsage(place.store);
    assert.ok(charged >= 4096, `retained quarantined material bytes are charged (${charged})`);
    // A base that is not the registered one is never materialized into.
    assert.equal(await exists(path.join(moved, 'codex-subagent')), false);
    await reopened.close();
  }
});

test('storageUsage charges material bytes before and after release, and never double counts a missing root', async t => {
  const place = await layout(t, 'account');
  const pool = await openPool(t, place);
  const registration = await material.readMaterialRegistration(place.store);
  const before = await storageUsage(place.store);
  const lease = await pool.acquire(owner('account'));
  const inStore = await storageUsage(place.store);
  await fs.writeFile(path.join(lease.sourceDir, 'big.bin'), Buffer.alloc(2048, 3));
  await fs.writeFile(path.join(lease.tempDir, 'scratch.tmp'), Buffer.alloc(512, 4));
  const withMaterial = await storageUsage(place.store);
  assert.ok(withMaterial >= inStore + 2560, `material bytes are charged (${inStore} -> ${withMaterial})`);
  assert.ok(inStore >= before);

  // A release that proves the drain removes the material tree and returns to
  // the in-store baseline plus the small owner marker.
  assert.equal((await lease.release({ drained: true })).deleted, true);
  const after = await storageUsage(place.store);
  assert.ok(after < withMaterial);
  assert.equal(await exists(lease.directory), false);
  const marker = (await fs.stat(path.join(registration.root, 'owner.json'))).size;

  // An absent registered root charges 0 and is never read as a drain proof: the
  // registration still exists, so accounting succeeds. Removing the root drops
  // exactly its owner marker from the charged bytes.
  await fs.rm(registration.root, { recursive: true, force: true });
  assert.equal(await storageUsage(place.store), after - marker);

  // A registered root that became a link fails closed instead of counting 0.
  const outside = path.join(place.base, 'outside-account');
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'charged'), 'must not be silently skipped');
  if (!await replaceWithLink(registration.root, outside)) {
    t.diagnostic('symlink/junction creation is unavailable; the linked-root accounting case was not exercised');
    return;
  }
  await assert.rejects(storageUsage(place.store), error => error.code === 'runner_material_corrupt');
});

test('a legacy journal without material fields reloads on its exact legacy paths', async t => {
  const place = await layout(t, 'legacy');
  const leaseId = 'b'.repeat(32);
  const directory = path.join(place.poolDirectory, 'slots', '0', leaseId);
  await fs.mkdir(path.join(directory, 'source'), { recursive: true });
  await fs.writeFile(path.join(directory, 'source', 'kept.txt'), 'legacy');
  const journal = {
    schema: 1, root: place.poolDirectory, revision: 3, nextSequence: 1,
    leases: {
      [leaseId]: {
        leaseId, slot: 0, sequence: 0, state: 'quarantined', phase: 'executing',
        owner: owner('legacy'), directory, sourceDir: path.join(directory, 'source'),
        tempDir: path.join(directory, 'temp'), process: { pid: 42 }, preserve: false,
        diagnostic: 'legacy tree retained', createdAt: ISO, updatedAt: ISO
      }
    }
  };
  await fs.mkdir(place.poolDirectory, { recursive: true });
  await fs.writeFile(path.join(place.poolDirectory, 'pool.json'), JSON.stringify(journal));

  // The pool registers a material root for future leases, and the legacy record
  // keeps its exact paths without any material field.
  const pool = await openPool(t, place);
  const record = pool.status().leases.find(entry => entry.leaseId === leaseId);
  assert.equal(record.directory, directory);
  assert.equal(record.materialRoot, undefined);
  assert.equal(record.materialDirectory, undefined);
  assert.equal(await fs.readFile(path.join(directory, 'source', 'kept.txt'), 'utf8'), 'legacy');

  // A new lease on the same pool materializes in the short root.
  const fresh = await pool.acquire(owner('legacy-new'));
  assert.equal(fresh.status().materialDirectory, fresh.directory);
  assert.notEqual(fresh.directory, directory);
  await fresh.release({ drained: true });
});

test('a journal that invents material paths is rejected, and long paths are never blanket-rejected', async t => {
  const place = await layout(t, 'invent');
  const pool = await openPool(t, place);
  const lease = await pool.acquire(owner('invent'));
  await lease.release({ drained: true });
  await pool.close();

  const journalFile = path.join(place.poolDirectory, 'pool.json');
  const original = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  const registration = await material.readMaterialRegistration(place.store);
  const id = 'c'.repeat(32);
  const invented = structuredClone(original);
  invented.revision += 1;
  invented.nextSequence = 1;
  invented.leases[id] = {
    leaseId: id, slot: 0, sequence: 0, state: 'leased', phase: 'reserved', owner: owner('invent'),
    directory: path.join(registration.root, id), sourceDir: path.join(registration.root, id, 'src'),
    tempDir: path.join(registration.root, id, 'tmp'),
    materialRoot: registration.root, materialDirectory: path.join(registration.root, id),
    process: null, preserve: false, createdAt: ISO, updatedAt: ISO
  };
  await fs.writeFile(journalFile, JSON.stringify(invented));
  const rejecting = new RunnerPool(place.poolDirectory, {
    projectRoot: place.project, closeTimeoutMs: 1_000, material: { store: place.store, localAppData: place.localAppData }
  });
  await assert.rejects(rejecting.open(), error => error.code === 'pool_corrupt');
  await rejecting.close().catch(() => undefined);
  await fs.writeFile(journalFile, JSON.stringify(original));

  // A long but valid path stays usable: Node's long-path-capable APIs must keep
  // working, and a longer base is not refused for its length alone.
  const longBase = path.join(place.base, ...Array.from({ length: 10 }, (_, index) => `segment-${index}-0123456789`));
  await fs.mkdir(longBase, { recursive: true });
  const longStore = path.join(longBase, 'store');
  await fs.mkdir(longStore, { recursive: true });
  const longProject = path.join(place.base, 'long-project');
  await fs.mkdir(longProject, { recursive: true });
  const longPool = new RunnerPool(path.join(longStore, 'runners', 'pool'), {
    projectRoot: longProject, closeTimeoutMs: 2_000, material: { store: longStore, localAppData: longBase }
  });
  t.after(() => longPool.close().catch(() => undefined));
  await longPool.open();
  const longLease = await longPool.acquire(owner('long'));
  const nested = path.join(longLease.sourceDir, 'a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60), 'd'.repeat(60), 'file.txt');
  assert.ok(nested.length > 260, `the exercised nested path must really exceed 260 chars (${nested.length})`);
  assert.ok(nested.split(path.sep).every(component => component.length < 255));
  await fs.mkdir(path.dirname(nested), { recursive: true });
  await fs.writeFile(nested, 'deep');
  assert.equal(await fs.readFile(nested, 'utf8'), 'deep');
  assert.equal((await longLease.release({ drained: true })).deleted, true);
  assert.equal(await exists(path.join(longLease.sourceDir, 'a'.repeat(60))), false);
});

test('the registration, root and owner marker are published inside one store write scope', async t => {
  const place = await layout(t, 'scope');
  const scopes = [];
  const pool = new RunnerPool(place.poolDirectory, {
    projectRoot: place.project, closeTimeoutMs: 2_000,
    material: {
      store: place.store, localAppData: place.localAppData,
      withStorageWrite: async action => {
        const at = {
          // Nothing external may exist before the registration is written.
          rootBefore: await exists(path.join(place.localAppData, 'codex-subagent')),
          registrationBefore: await exists(path.join(place.store, 'runner-material.json'))
        };
        const result = await action();
        const registration = JSON.parse(await fs.readFile(path.join(place.store, 'runner-material.json'), 'utf8'));
        // ...and the whole root plus its owner marker are published BEFORE the
        // scope returns, so a census taken after it can never see a transient
        // unowned root or an uncharged marker.
        at.markerAfter = JSON.parse(await fs.readFile(path.join(registration.root, 'owner.json'), 'utf8'));
        at.rootAfter = await exists(registration.root);
        scopes.push(at);
        return result;
      }
    }
  });
  await pool.open();
  t.after(() => pool.close().catch(() => undefined));
  assert.equal(scopes.length, 1, 'one write scope establishes the whole material root');
  assert.deepEqual({ rootBefore: scopes[0].rootBefore, registrationBefore: scopes[0].registrationBefore },
    { rootBefore: false, registrationBefore: false });
  assert.equal(scopes[0].rootAfter, true);
  assert.equal(scopes[0].markerAfter.store, place.store);
  const lease = await pool.acquire(owner('scope'));
  assert.equal(await exists(lease.sourceDir), true);
  await lease.release({ drained: true });
});

test('an owner marker is claimed exclusively and a foreign or partial marker is never overwritten', async t => {
  const place = await layout(t, 'claim');
  const la = place.localAppData;
  const store = place.store;
  const registration = {
    version: 1, store, storeDigest: material.materialStoreDigest(store), localAppData: la,
    root: material.materialRootFor(la, store), createdAt: ISO
  };
  await fs.mkdir(registration.root, { recursive: true });
  const markerFile = path.join(registration.root, 'owner.json');
  const foreign = JSON.stringify({ schema: 1, kind: 'runner-material-owner', store: store + '-other',
    storeDigest: material.materialStoreDigest(store + '-other'), root: registration.root });
  await fs.writeFile(markerFile, foreign);
  await assert.rejects(material.prepareRunnerMaterialRoot(registration), error => error.code === 'runner_material_corrupt');
  assert.equal(await fs.readFile(markerFile, 'utf8'), foreign, 'a foreign owner marker is never replaced');

  // A partially written marker (the honest failure mode of an interrupted
  // claim) fails closed too and is left for inspection rather than repaired.
  await fs.writeFile(markerFile, '{"schema":1,');
  await assert.rejects(material.prepareRunnerMaterialRoot(registration), error => error.code === 'runner_material_corrupt');
  assert.equal(await fs.readFile(markerFile, 'utf8'), '{"schema":1,');

  // Two concurrent claims converge on ONE exact marker: neither observes an
  // overwritten or duplicated owner, and the root holds exactly that marker.
  await fs.rm(markerFile);
  await Promise.all([material.prepareRunnerMaterialRoot(registration), material.prepareRunnerMaterialRoot(registration)]);
  const claimed = JSON.parse(await fs.readFile(markerFile, 'utf8'));
  assert.deepEqual(claimed, { schema: 1, kind: 'runner-material-owner', store,
    storeDigest: registration.storeDigest, root: registration.root });
  assert.deepEqual(await fs.readdir(registration.root), ['owner.json']);
  await material.assertRunnerMaterialOwnership(registration);
});

test('a concurrent preparation waits for an in-progress owner marker to finish', { timeout: 10000 }, async t => {
  const place = await layout(t, 'claim-pending');
  const registration = {
    version: 1, store: place.store, storeDigest: material.materialStoreDigest(place.store), localAppData: place.localAppData,
    root: material.materialRootFor(place.localAppData, place.store), createdAt: ISO
  };
  const markerFile = path.join(registration.root, 'owner.json');
  let started, resume;
  const writing = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === markerFile && args[0] === 'wx') {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (...writeArgs) => {
        started();
        await gate;
        return writeFile(...writeArgs);
      };
    }
    return handle;
  });

  const first = material.prepareRunnerMaterialRoot(registration);
  await writing;
  assert.equal(await fs.readFile(markerFile, 'utf8'), '', 'the exclusive create is visible before its write');
  const second = material.prepareRunnerMaterialRoot(registration);
  const foreignStore = registration.store + '-other';
  const foreign = material.prepareRunnerMaterialRoot({
    ...registration, store: foreignStore, storeDigest: material.materialStoreDigest(foreignStore)
  });
  let secondSettled = false;
  const observed = second.finally(() => { secondSettled = true; });
  const results = Promise.allSettled([first, observed, foreign]);
  let settled;
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(secondSettled, false, 'the contender must wait while this host is still writing its marker');
  } finally {
    resume();
    settled = await results;
  }
  assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled', 'rejected']);
  assert.equal(settled[2].reason.code, 'runner_material_corrupt', 'a queued foreign owner is still refused');
  await material.assertRunnerMaterialOwnership(registration);
  assert.deepEqual(await fs.readdir(registration.root), ['owner.json']);
});

test('a journal with relative or non-derivable material paths is rejected', async t => {
  const place = await layout(t, 'relative');
  const seed = async lease => {
    await fs.mkdir(place.poolDirectory, { recursive: true });
    await fs.writeFile(path.join(place.poolDirectory, 'pool.json'), JSON.stringify({
      schema: 1, root: place.poolDirectory, revision: 1, nextSequence: 1, leases: { [lease.leaseId]: lease }
    }));
    const pool = new RunnerPool(place.poolDirectory, {
      projectRoot: place.project, closeTimeoutMs: 1_000, material: { store: place.store, localAppData: place.localAppData }
    });
    await assert.rejects(pool.open(), error => error.code === 'pool_corrupt', JSON.stringify(lease).slice(0, 300));
    await pool.close().catch(() => undefined);
  };
  const id = 'e'.repeat(32);
  const base = {
    leaseId: id, slot: 0, sequence: 0, state: 'leased', phase: 'reserved', owner: owner('relative'),
    process: null, preserve: false, createdAt: ISO, updatedAt: ISO
  };

  // (1) An explicit RELATIVE material spelling is never accepted: journal paths are
  // rederived from the durable registration and compared exactly.
  await seed({ ...base, directory: 'relative', sourceDir: path.join('relative', 's'), tempDir: path.join('relative', 't'),
    materialRoot: 'relative', materialDirectory: 'relative' });

  // (2) A correct root with a truncated (collision-prone) lease directory fails.
  const root = material.materialRootFor(place.localAppData, place.store);
  const truncated = path.join(root, id.slice(0, 24));
  await seed({ ...base, directory: truncated, sourceDir: path.join(truncated, 's'), tempDir: path.join(truncated, 't'),
    materialRoot: root, materialDirectory: truncated });

  // (3) A material record that omits its directory is refused, not repaired.
  await seed({ ...base, directory: root, sourceDir: path.join(root, 's'), tempDir: path.join(root, 't'), materialRoot: root });

  // (4) A legacy record with a relative directory is refused as well.
  await seed({ ...base, directory: path.join('slots', '0', id), sourceDir: path.join('slots', '0', id, 'source'),
    tempDir: path.join('slots', '0', id, 'temp') });

  // The registered root exists because registration durably precedes journal
  // validation, but no material lease child was created or adopted for any of
  // these rejected journals: only this exact store's owner marker is there.
  assert.deepEqual(await fs.readdir(root), ['owner.json']);
});

test('a store reached through another drive-letter case keeps one registered root and one charge', async t => {
  const place = await layout(t, 'case');
  const lower = place.store.toLowerCase();
  const options = materialBase => ({
    projectRoot: place.project, closeTimeoutMs: 2_000, material: { store: materialBase, localAppData: place.localAppData }
  });
  // Register through a lower-case spelling, exactly as a host reporting a
  // lower-case TMP on Windows would: the stored identity is canonical.
  const pool = new RunnerPool(place.poolDirectory, options(process.platform === 'win32' ? lower : place.store));
  await pool.open();
  t.after(() => pool.close().catch(() => undefined));
  const registration = await material.readMaterialRegistration(place.store);
  assert.equal(registration.store, await fs.realpath(place.store), 'the registration binds the canonical store');
  const lease = await pool.acquire(owner('case'));
  await fs.writeFile(path.join(lease.sourceDir, 'bytes.bin'), Buffer.alloc(1024, 5));
  await lease.release({ drained: false, preserve: true });
  const charged = await storageUsage(place.store);
  await pool.close();

  // Reopening through the other spelling finds the SAME registration, journal
  // paths and charge; nothing is re-registered and no root is switched.
  const other = process.platform === 'win32' ? place.store : null;
  const reopened = new RunnerPool(place.poolDirectory, options(other === null ? place.store : place.store.toUpperCase()));
  await reopened.open();
  t.after(() => reopened.close().catch(() => undefined));
  const record = reopened.status().leases.find(entry => entry.leaseId === lease.id);
  assert.equal(record.materialRoot, registration.root);
  assert.equal(record.directory, path.join(registration.root, lease.id));
  assert.equal(await storageUsage(place.store), charged, 'the same material bytes are charged once');
  if (other === null) {
    t.diagnostic('POSIX is case-sensitive; only the canonical spelling can reach this store');
    return;
  }
  assert.equal(await storageUsage(lower), charged, 'a lower-case store spelling charges the same registered root');
});
