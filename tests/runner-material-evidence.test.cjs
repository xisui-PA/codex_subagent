// Focused regression for the integration runner-evidence path proof: a store that
// registers a Windows material root must keep validating the results its leases
// produced BEFORE that root existed (legacy `.../slots/<slot>/<lease>/source`),
// while new results use the short material `<root>/<lease>/s` directory. Both
// shapes coexist for the same full lease id, and both must keep working after the
// released lease rows were collected - the proof has never depended on a lease
// record. Also covered: the same store reached through an alias or another
// drive-letter case.
//
// The durable results are produced by the REAL results store, the durable material
// registration by the REAL pool, and the checks call the host's actual evidence
// validator (not a copy of its path formula).

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const buildDir = path.join(__dirname, '..', process.env.CODEX_TEST_BUILD?.trim() || '.test-build');
const { IsolatedViewHost } = require(path.join(buildDir, 'isolated-view-host'));
const { RunnerResults } = require(path.join(buildDir, 'runner-results'));
const { RunnerPool } = require(path.join(buildDir, 'runner-pool'));
const material = require(path.join(buildDir, 'runner-material-storage'));

const WINDOWS = process.platform === 'win32';
const TEAM = 'a'.repeat(32);
const ISO = '2024-01-01T00:00:00.000Z';
const OWNER_ID = 'parent';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const hex32 = label => sha256(`runner-material-evidence:${label}`).slice(0, 32);
const exists = target => fs.lstat(target).then(() => true, () => false);

/** A host over one real store directory; the material base is fixture-owned. */
function makeHost(root, storeDir, localAppData) {
  const board = { assertTeam: () => undefined, open: async () => ({ snapshot: () => ({ tasks: [] }) }) };
  const store = {
    directory: storeDir,
    list: () => [],
    // The evidence validator only reads the worker identity of the result owner.
    get: id => ({ id, createdAt: ISO, ownerId: OWNER_ID })
  };
  return new IsolatedViewHost(root, store, board, {
    enabled: () => true,
    guard: () => undefined,
    canWrite: () => true,
    settings: () => ({ models: {} }),
    runners: () => ({ enabled: true, capacity: 1, maxQueue: 1 }),
    approveCommand: async () => false,
    runnerMaterialBase: () => localAppData
  });
}

/**
 * One durable succeeded, drained, import-free result for an exact directory. Its
 * id IS its lease id, exactly as the real service records it.
 */
async function recordResult(results, logicalRoot, id, executionDirectory) {
  const label = id;
  const inputVersion = { snapshotId: 'a'.repeat(64), overlayId: 'b'.repeat(64), revision: 2 };
  const attempt = {
    id,
    owner: { ownerId: OWNER_ID, teamId: TEAM, workerId: hex32('worker-' + label), workerCreatedAt: ISO },
    leaseId: id,
    logicalRoot,
    executionDirectory,
    command: 'node verify.cjs',
    timeoutMs: 30_000,
    inputVersion,
    setup: {
      identityHash: sha256('setup-' + label), platform: process.platform, arch: process.arch,
      nodeVersion: process.version, shell: 'cmd.exe', environmentHash: sha256('env-' + label), caches: []
    },
    startedAt: ISO
  };
  await results.start(attempt);
  return results.finish(id, {
    outcome: 'succeeded', afterVersion: { ...inputVersion }, import: 'unchanged',
    exitCode: 0, signal: null, output: 'ok', truncated: false, drained: true, completedAt: ISO
  });
}

/** The sealed input a production validator would bind this exact result to. */
const submissionFor = result => ({
  ownerId: OWNER_ID, teamId: TEAM, snapshotId: result.attempt.inputVersion.snapshotId,
  overlayId: result.attempt.inputVersion.overlayId, revision: result.attempt.inputVersion.revision,
  workerId: result.attempt.owner.workerId, workerCreatedAt: result.attempt.owner.workerCreatedAt
});

const evidenceFor = (result, submission) => ({
  ref: { id: result.id, version: result.version, uri: result.uri },
  submission,
  command: result.attempt.command
});

/** Seed a closed legacy lease row, so the pool opens on a real existing journal. */
async function seedLegacyJournal(poolDirectory, leaseId, slot) {
  const directory = path.join(poolDirectory, 'slots', String(slot), leaseId);
  await fs.mkdir(poolDirectory, { recursive: true });
  await fs.writeFile(path.join(poolDirectory, 'pool.json'), JSON.stringify({
    schema: 1, root: poolDirectory, revision: 2, nextSequence: 1,
    leases: {
      [leaseId]: {
        leaseId, slot, sequence: 0, state: 'released', phase: 'executing',
        owner: { ownerId: OWNER_ID, teamId: TEAM, workerId: hex32('worker-legacy'), workerCreatedAt: ISO },
        directory, sourceDir: path.join(directory, 'source'), tempDir: path.join(directory, 'temp'),
        process: null, preserve: false, createdAt: ISO, updatedAt: ISO
      }
    }
  }));
  return directory;
}

test('legacy and material runner evidence coexist for one store, before and after lease collection', { timeout: 60_000 }, async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runner-material-evidence-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }).catch(() => undefined));
  const project = path.join(base, 'repo');
  const storeDir = path.join(base, 'store');
  const localAppData = path.join(base, 'la');
  const runnerRoot = path.join(storeDir, 'runners');
  const poolDirectory = path.join(runnerRoot, 'pool');
  for (const directory of [project, storeDir, localAppData]) {
    await fs.mkdir(directory, { recursive: true });
  }

  // The store's history: a lease that already finished in the historical
  // `<pool>/slots/<slot>/<leaseId>/source` layout, and its durable result.
  const legacyId = hex32('legacy');
  const legacyDirectory = await seedLegacyJournal(poolDirectory, legacyId, 0);
  const legacySource = path.join(legacyDirectory, 'source');
  const results = new RunnerResults(path.join(runnerRoot, 'results'), project);
  await results.open();
  t.after(() => results.close().catch(() => undefined));
  const legacy = await recordResult(results, project, legacyId, legacySource);
  const legacySubmission = submissionFor(legacy);

  // Now the SAME store registers a short material root through the real pool and
  // takes a real lease. This is the coexistence state: a registration exists while
  // a legacy result is still evidence this store must keep validating.
  const pool = new RunnerPool(poolDirectory, {
    projectRoot: project, capacity: 1, closeTimeoutMs: 5_000,
    material: { store: storeDir, localAppData }
  });
  await pool.open();
  t.after(() => pool.close().catch(() => undefined));
  const registration = await material.readMaterialRegistration(storeDir);
  assert.equal(registration.store, storeDir);
  assert.deepEqual(pool.status().leases, [], 'the finished legacy row is reconciled on open');

  const lease = await pool.acquire({ ownerId: OWNER_ID, teamId: TEAM, workerId: hex32('worker-material'), workerCreatedAt: ISO });
  assert.equal(lease.directory, path.join(registration.root, lease.id));
  const materialSource = lease.sourceDir;
  assert.equal(path.basename(materialSource), 's');
  // The saving depends on the store prefix, so it is measured where the store is
  // deep; this test only needs both spellings to be exact and to coexist.
  t.diagnostic(`legacy source ${legacySource.length} chars, material source ${materialSource.length} chars`);
  const materialResult = await recordResult(results, project, lease.id, materialSource);
  const materialSubmission = submissionFor(materialResult);

  // Two more durable results exist before the host opens, so its results index
  // already holds them when it is constructed.
  const tempResult = await recordResult(results, project, hex32('temp'), path.join(poolDirectory, 'slots', '0', hex32('temp'), 'temp'));
  const foreignResult = await recordResult(results, project, hex32('other-material'), path.join(registration.root, 'f'.repeat(32), 's'));

  const host = makeHost(project, storeDir, localAppData);
  t.after(() => host.close().catch(() => undefined));
  const scope = { attemptId: 'c'.repeat(32), ownerId: OWNER_ID, teamId: TEAM };
  const authorize = () => undefined;

  // BOTH shapes are accepted while the material registration exists.
  await host.verifyIntegrationEvidence(scope, evidenceFor(legacy, legacySubmission), authorize);
  await host.verifyIntegrationEvidence(scope, evidenceFor(materialResult, materialSubmission), authorize);

  // Exact spelling is still required: a temp directory of the same lease and
  // another lease's material directory are refused.
  await assert.rejects(host.verifyIntegrationEvidence(scope,
    evidenceFor(tempResult, submissionFor(tempResult)), authorize),
  error => error.code === 'evidence_invalid');
  await assert.rejects(host.verifyIntegrationEvidence(scope,
    evidenceFor(foreignResult, submissionFor(foreignResult)), authorize),
  error => error.code === 'evidence_invalid');

  // Release the material lease and collect its released row: the durable results
  // survive, and BOTH shapes still validate with no lease record left at all.
  assert.equal((await lease.release({ drained: true })).deleted, true);
  assert.equal(await pool.collectReleased({ ownerId: OWNER_ID, teamId: TEAM }), 1);
  assert.deepEqual(pool.status().leases, []);
  await host.verifyIntegrationEvidence(scope, evidenceFor(legacy, legacySubmission), authorize);
  await host.verifyIntegrationEvidence(scope, evidenceFor(materialResult, materialSubmission), authorize);
  assert.equal(await exists(materialSource), false, 'the collected lease tree is gone; only evidence remains');

  // The DURABLE REGISTRATION is bound to one canonical store, so reading it
  // through an alias (a junction) or another drive-letter case yields the SAME
  // identity - the same full store digest, the same root. A host that resolves a
  // store by any of those spellings therefore sees one material identity, not a
  // second root.
  const alias = path.join(base, 'store-alias');
  const spellings = [];
  try {
    await fs.symlink(storeDir, alias, WINDOWS ? 'junction' : 'dir');
    spellings.push(alias);
  } catch {
    t.diagnostic('symlink/junction creation is unavailable; the canonical store alias case was not exercised');
  }
  if (WINDOWS) {
    spellings.push(storeDir.toLowerCase());
  }
  for (const spelling of spellings) {
    assert.deepEqual(await material.readMaterialRegistration(spelling), registration,
      `the material registration is the same exact identity through ${spelling}`);
    // The runner POOL is stricter than the registration lookup: its journal is
    // bound to its exact directory spelling, so a host over an alias or another
    // case cannot open a second pool there and silently bypass the one journal.
    const aliasedHost = makeHost(project, spelling, localAppData);
    t.after(() => aliasedHost.close().catch(() => undefined));
    await assert.rejects(aliasedHost.runnerStore(), error => error.code === 'pool_corrupt',
      `an alias must never open a second runner pool (${spelling})`);
  }
});
