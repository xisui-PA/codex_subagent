#!/usr/bin/env node
'use strict';

// Real-repository companion to parallel-workflow.cjs. Models and approvals are
// scripted; snapshots, npm installs, compilation, focused tests, runner leases,
// resource accounting and task verdicts use the production implementation.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const repository = path.resolve(__dirname, '..');
const build = path.resolve(repository, process.env.BENCH_TEST_BUILD || '.test-build');
const { WorkerBroker, unpack } = require(path.join(build, 'runtime'));
const { defaults } = require(path.join(build, 'engine'));
const { resourceDefaults } = require(path.join(build, 'resource-governor'));
const { workspaceDirectory } = require(path.join(build, 'workspaces'));
// The input-capture helpers are shared with the synthetic benchmark instead of
// being re-implemented here, so both fixtures capture the same bounded input set
// and report the same exact-hash manifest shape.
const { captureRepositoryInputs, copyRepositoryInputs, REPOSITORY_INPUT_EXCLUDED_SEGMENTS } = require('./parallel-workflow.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const ownerId = 'repository-benchmark';
const model = { id: 'benchmark/repository', name: 'Scripted repository validator', vendor: 'benchmark', family: 'scripted', version: '1', maxInputTokens: 100_000 };
const quickGroups = [
  ['tests/runner-storage-scan-race.test.cjs', 'tests/task-board-lifecycle.test.cjs'],
  ['tests/integration-publication.test.cjs', 'tests/runtime-integration.test.cjs'],
  ['tests/runner-view.test.cjs', 'tests/isolated-views-core.test.cjs', 'tests/manual-startup.test.cjs', 'tests/panel.test.cjs']
];
const argument = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};
const profile = argument('--profile', 'validation');
const groups = profile === 'quick' ? quickGroups : [
  [...quickGroups[0], 'tests/integration-attempts.test.cjs'],
  [...quickGroups[1], 'tests/runtime-board-delete.test.cjs'],
  [...quickGroups[2], 'tests/runner-pool.test.cjs']
];
const output = argument('--json-out', undefined);
const baseline = argument('--baseline', 'sequential');
if (!output || !['quick', 'validation'].includes(profile) || !['sequential', 'none'].includes(baseline)) {
  throw new Error('Usage: node benchmarks/repository-concurrency.cjs --json-out <file> [--profile quick|validation] [--baseline sequential|none] [--cache-source <npm-cache>] [--keep]');
}

function driver() {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { performance } = require('node:perf_hooks');
  const groups = JSON.parse(process.env.REPOSITORY_BENCH_GROUPS);
  const selected = groups[Number(process.argv[2])];
  const evidence = { startedAt: new Date().toISOString(), freshDependencies: !fs.existsSync('node_modules'), freshBuild: !fs.existsSync('.test-build'), commands: [] };
  const run = (command, args) => {
    const started = performance.now();
    const result = spawnSync(command, args, { encoding: 'utf8', shell: process.platform === 'win32' && command === 'npm', windowsHide: true, maxBuffer: 8 * 1024 ** 2 });
    evidence.commands.push({ command, args, exitCode: result.status, error: result.error?.message, ms: performance.now() - started, outputTail: ((result.stdout || '') + (result.stderr || '')).slice(-2000) });
    return result.status === 0 && !result.error;
  };
  const bytes = directory => fs.readdirSync(directory, { withFileTypes: true }).reduce((sum, entry) => {
    const target = path.join(directory, entry.name);
    return sum + (entry.isDirectory() && !entry.isSymbolicLink() ? bytes(target) : fs.lstatSync(target).size);
  }, 0);
  let passed = evidence.freshDependencies && evidence.freshBuild;
  passed = passed && run('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund']);
  if (passed) evidence.installedBytes = bytes('node_modules');
  passed = passed && run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--outDir', '.test-build', '--sourceMap', 'false']);
  passed = passed && run(process.execPath, ['--test', '--test-concurrency=1', ...selected]);
  evidence.finishedAt = new Date().toISOString(); evidence.passed = passed;
  console.log('REPOSITORY_BENCH_RESULT:' + JSON.stringify(evidence));
  process.exitCode = passed ? 0 : 1;
}

async function main() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repository-concurrency-')));
  const root = path.join(base, 'project');
  await fs.mkdir(root);
  const report = { schema: 1, benchmark: 'repository-concurrency', profile, generatedAt: new Date().toISOString(), status: 'failed', runtime: { node: process.version, platform: process.platform }, benchmarkScriptSha256: sha(await fs.readFile(__filename)), project: {}, rounds: [], limitations: [
    'Copies the current codex_subagent sources, lockfile and tests; the original working tree is never edited.',
    'The input set is captured from this worktree as tracked files plus NONIGNORED untracked files (so an uncommitted or never-added imported module is compiled), with generated and private trees (' + REPOSITORY_INPUT_EXCLUDED_SEGMENTS.join(', ') + ') excluded; the report lists the exact copied SHA-256 of every input.',
    'The runner material base is injected from the existing internal options seam and rooted inside this temporary fixture, so no runner material is written to the real per-user profile directory; material cleanup stays inside the retained or deleted diagnostic namespace.',
    'Models and command approval are scripted. This measures repository validation and resource machinery, not inference throughput.',
    'The existing synthetic benchmark separately covers composition and publication; this companion measures real dependencies and compilation.',
    'A download cache is prepared once. Installed dependencies and build outputs are fresh for every command, including the sequential baseline.',
    'The sequential baseline runs second and may benefit from warm OS and download caches.',
    'Stored result refs in this JSON are historical when the temporary namespace is removed; complete command evidence is copied into this report.'
  ] };
  let broker;
  const scripts = new Map();
  let releaseParallel;
  const barrier = new Promise(resolve => { releaseParallel = resolve; });
  // Runner material is rooted INSIDE this temporary fixture through the existing
  // internal options seam, so the real per-user profile (local app data) is
  // never written and material cleanup stays inside the retained/deleted
  // diagnostic namespace. commandApproval is left as the unchanged scripted
  // `async () => true`; no production rule is touched.
  const materialBase = path.join(base, 'material');
  await fs.mkdir(materialBase, { recursive: true });
  try {
    // The hard-coded four-file `extras` list is gone: every current input is
    // captured, including the nonignored untracked files that a stale list used
    // to omit (a never-added module that an existing source imports). This is
    // the ONLY input enumeration: it is the bounded one (exclusion pathspecs),
    // so no extra raw `git ls-files` runs. `verify` re-reads every copied file
    // and compares its hash, which is what the manifest claims.
    const files = captureRepositoryInputs(repository);
    const copied = await copyRepositoryInputs(repository, root, files, { verify: true });
    // This helper is fixture-only and is part of the immutable input snapshot.
    const driverText = 'process.env.REPOSITORY_BENCH_GROUPS=' + JSON.stringify(JSON.stringify(groups)) + ';\n(' + driver.toString() + ')();\n';
    await fs.writeFile(path.join(root, 'repository-benchmark-command.cjs'), driverText);
    report.project = { sourceRepository: repository, files: copied.files, bytes: copied.bytes, digest: copied.digest, packageLockHash: sha(await fs.readFile(path.join(root, 'package-lock.json'))), fileHashes: copied.fileHashes, fileBytes: copied.fileBytes, manifestScope: 'exact SHA-256 of the bytes written into the fixture copy; every copied file was re-read and compared before the run', excludedSegments: REPOSITORY_INPUT_EXCLUDED_SEGMENTS.slice(), capture: 'tracked plus nonignored untracked files, enumerated once through the bounded exclusion pathspecs', groups };
    broker = new WorkerBroker({
      storage: path.join(base, 'storage'), registry: path.join(base, 'bridges'), roots: [root], identity: 'repository-benchmark',
      provider: { models: async () => [model], countTokens: async () => 10, async *stream(_model, messages) {
        const key = messages.flatMap(message => message.parts.filter(part => part.type === 'text').map(part => part.text)).findLast(text => scripts.has(text));
        const action = scripts.get(key)?.shift();
        if (action?.name === 'run_command' && key.startsWith('parallel')) await barrier;
        yield action ? { type: 'call', id: crypto.randomUUID(), ...action } : { type: 'text', text: 'Validation complete.' };
      } },
      settings: () => ({ ...defaults, retries: 0, autoCompact: false, models: { [model.id]: { numSessions: 5, allowWrite: true, allowShell: true, turnTimeoutSeconds: 360 } } }),
      taskBoardEnabled: () => true, isolatedViewsEnabled: () => true, resources: () => ({ ...resourceDefaults, enabled: true }),
      resourceDirectory: path.join(base, 'resources'), runnerMaterialBase: () => materialBase, runners: () => ({ enabled: true, capacity: 3, maxQueue: 8 }),
      files: { canWrite: () => true, allowShell: () => true, approveCommand: async () => true }, publicationDocuments: () => [],
      onChange() {}, onError(message) { report.hostErrors ??= []; report.hostErrors.push(message); }
    });
    await broker.start();
    const cacheSource = argument('--cache-source', process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local', 'npm-cache') : path.join(os.homedir(), '.npm')));
    const store = await workspaceDirectory(path.join(base, 'storage'), root);
    const cache = path.join(store, 'runners', 'manager-cache', 'npm', '_cacache');
    const cacheStarted = performance.now();
    await fs.cp(path.join(path.resolve(cacheSource), '_cacache'), cache, { recursive: true });
    report.cachePreparation = { source: path.resolve(cacheSource), ms: performance.now() - cacheStarted };
    const call = async (name, args) => unpack(await broker.invoke(root, name, args));
    const team = await call('subagent_team_create', { ownerId, requestId: 'team', name: 'Real repository validation', description: 'Independent focused validation over one immutable repository snapshot.' });
    const snapshot = await call('subagent_snapshot_create', { ownerId, teamId: team.id, requestId: 'snapshot' });
    report.snapshot = snapshot;
    const wait = async id => {
      for (;;) {
        const result = await call('subagent_wait', { ids: [id], timeoutMs: 30000 });
        const worker = result.workers[0];
        if (!['running', 'queued'].includes(worker.state)) {
          const session = await broker.session(root, id);
          if (session.state !== 'completed') throw new Error('Worker stopped: ' + JSON.stringify(worker.turns.at(-1)?.error));
          return session;
        }
      }
    };
    for (const mode of baseline === 'none' ? ['parallel'] : ['parallel', 'sequential']) {
      const started = performance.now();
      console.error('Repository benchmark: starting ' + mode + ' round');
      const workers = [];
      const collect = async record => {
        const session = await wait(record.worker.id);
        const results = session.messages.flatMap(message => message.parts).filter(part => part.type === 'result').map(part => { try { return JSON.parse(part.text); } catch { return {}; } });
        const result = results.find(part => part.uri?.startsWith('urn:codex-runner-result:'));
        const seal = results.find(part => part.overlayId && part.uri?.startsWith('codex-subagent://submission/'));
        if (!result || !seal || result.outcome !== 'succeeded' || result.exitCode !== 0 || !result.drained || result.import !== 'unchanged') throw new Error('Repository validation failed: ' + JSON.stringify(result ?? results).slice(-6000));
        const payload = result.output.split(/\r?\n/).find(line => line.startsWith('REPOSITORY_BENCH_RESULT:'));
        if (!payload) throw new Error('Repository driver evidence is missing');
        const command = JSON.parse(payload.slice('REPOSITORY_BENCH_RESULT:'.length));
        if (!command.passed || !command.freshDependencies || !command.freshBuild || !(command.installedBytes > 0)) throw new Error('Repository validation was not a fresh successful install');
        return { key: record.key, workerId: session.id, taskId: record.task.id, seal, result, command };
      };
      const review = async record => {
        const { seal, result } = record;
        await call('subagent_view_pin', { ownerId, teamId: team.id, requestId: record.key + '-pin', name: record.key, resource: { kind: 'submission', id: seal.id } });
        await call('subagent_evidence_retention', { ownerId, teamId: team.id, action: 'pin', name: record.key, uri: result.uri });
        let current = await call('subagent_task_get', { ownerId, id: record.taskId });
        for (const update of [
          { state: 'submitted', candidates: [{ id: seal.id, version: seal.version, uri: seal.uri }] }, { state: 'validating' },
          { validations: [{ artifactId: seal.id, candidateVersion: seal.version, outcome: 'passed', at: new Date().toISOString(), resultRef: { id: result.id, version: result.version, uri: result.uri } }] }, { state: 'accepted' }
        ]) current = await call('subagent_task_update', { ownerId, taskId: current.id, expectedRevision: current.revision, requestId: record.key + '-review-' + current.revision, ...update });
        record.state = current.state;
      };
      for (let index = 0; index < groups.length; index++) {
        const key = mode + '-' + index;
        const task = await call('subagent_task_create', { ownerId, teamId: team.id, requestId: key, title: key, description: 'Fresh install, compile and focused repository validation.', acceptanceCriteria: ['The exact command succeeds with fresh dependencies, no source imports and a confirmed drain.'] });
        scripts.set(key, [
          { name: 'subagent_task_update', input: { taskId: task.id, expectedRevision: 1, requestId: key + '-start', state: 'in_progress' } },
          { name: 'run_command', input: { command: 'node repository-benchmark-command.cjs ' + index, path: '.', timeoutMs: 120000 } },
          { name: 'seal_submission', input: { requestId: key + '-seal', expectedRevision: 0 } }
        ]);
        const freshTeam = await call('subagent_team_get', { ownerId, id: team.id });
        const worker = await call('subagent_isolated_spawn', { ownerId, requestId: key, task: key, model: model.id, permission: 'workspace-write', parentPolicy: 'keep', leaseSeconds: 120,
          setup: { teamId: team.id, teamRevision: freshTeam.revision, taskId: task.id, taskRevision: task.revision, snapshotId: snapshot.id, lane: 'work' } });
        const record = { key, task, worker };
        workers.push(mode === 'sequential' ? await collect(record) : record);
      }
      releaseParallel();
      const results = mode === 'parallel' ? await Promise.all(workers.map(collect)) : workers;
      // Metadata pin admission is nonblocking. Review only after ALL commands and
      // worker checkpoints drain, rather than racing a sibling's storage fence.
      for (const record of results) await review(record);
      const events = results.flatMap(item => [{ time: Date.parse(item.command.startedAt), delta: 1 }, { time: Date.parse(item.command.finishedAt), delta: -1 }]).sort((a, b) => a.time - b.time || a.delta - b.delta);
      let active = 0, peak = 0;
      for (const event of events) { active += event.delta; peak = Math.max(peak, active); }
      report.rounds.push({ mode, ms: performance.now() - started, observedConcurrentCommands: peak, configuredWorkCeiling: 2, workers: results });
    }
    report.speedup = report.rounds.length === 2 ? report.rounds[1].ms / report.rounds[0].ms : null;
    if (report.rounds[0].observedConcurrentCommands < 2) throw new Error('The run did not establish actual concurrent commands');
    if (report.hostErrors?.length) throw new Error('Unexpected host errors: ' + report.hostErrors.join('; '));
    report.status = 'ok';
  } catch (error) {
    report.error = { message: error.message, stack: error.stack };
    process.exitCode = 1;
  } finally {
    releaseParallel();
    // 1. Close the broker FIRST: material and store cleanup ran while the
    //    fixture still existed, and a close failure marks the run failed.
    if (broker) await broker.close().catch(error => { report.closeError = error.message; process.exitCode = 1; });
    // 2. Then decide whether the diagnostic namespace is retained. Failure, a
    //    close error or --keep retains it; only a clean pass deletes it. A
    //    failed removal keeps the path, marks the run failed and records the
    //    removal error, so `status`, `cleanup.retainedFixture` and the error
    //    fields never claim a deletion that did not happen.
    const keep = process.argv.includes('--keep') || report.status !== 'ok' || Boolean(report.closeError);
    if (!keep) {
      try {
        await fs.rm(base, { recursive: true, force: true });
        report.cleanup = { retainedFixture: null, runnerMaterialBase: materialBase, excludedSegments: REPOSITORY_INPUT_EXCLUDED_SEGMENTS.slice() };
      } catch (error) {
        report.status = 'failed';
        report.removalError = error.message;
        report.cleanup = { retainedFixture: base, runnerMaterialBase: materialBase, excludedSegments: REPOSITORY_INPUT_EXCLUDED_SEGMENTS.slice() };
        process.exitCode = 1;
      }
    } else {
      report.cleanup = { retainedFixture: base, runnerMaterialBase: materialBase, excludedSegments: REPOSITORY_INPUT_EXCLUDED_SEGMENTS.slice() };
    }
    if (report.closeError) {
      report.status = 'failed';
    }
    // 3. The report is written before any remaining temporary state is touched,
    //    so a write failure keeps the run's measured evidence intact.
    await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
    await fs.writeFile(path.resolve(output), JSON.stringify(report, null, 2) + '\n');
    // 4. Last both broker close and input copy are done with the temporary
    //    directory: report the outcome.
    console.log(JSON.stringify({ status: report.status, output: path.resolve(output), rounds: report.rounds.map(round => ({ mode: round.mode, ms: round.ms, observedConcurrentCommands: round.observedConcurrentCommands })), speedup: report.speedup, error: report.error?.message, retainedFixture: report.cleanup.retainedFixture }));
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
