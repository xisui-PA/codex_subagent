'use strict';

/**
 * Findings 3/4 regressions for `benchmarks/parallel-workflow.cjs` and the real
 * repository companion `benchmarks/repository-concurrency.cjs`.
 *
 * Two placement/omission defects are covered here, and each assertion is written
 * so that it FAILS against the previous code:
 *
 * 1. PLACEMENT. `runBenchmark` constructed its broker without
 *    `runnerMaterialBase`, so runner material defaulted to the real per-user
 *    profile directory. Now an EXISTING internal seam
 *    (`WorkerBrokerOptions.runnerMaterialBase`) is injected with a directory
 *    rooted inside the fixture base, while the synthetic `approveCommand` keeps
 *    its unchanged restrictive `isInside(base, cwd)` rule. The test proves the
 *    injected path is inside `cleanup.tmpDir`, is not inside the real profile
 *    material root, and is actually handed to the broker.
 *
 * 2. OMISSION. `repository-concurrency.cjs` copied a hard-coded four-file
 *    `extras` list, so a never-added (untracked but NOT ignored) source module
 *    that the current tree imports could be missing from the fixture. The
 *    capture helper is now exported and side-effect free; the tiny Git fixture
 *    below proves an untracked imported `src` module and a new focused test are
 *    captured with their EXACT hashes while generated/private directories are
 *    excluded.
 *
 * The lifecycle file (`parallel-workflow-benchmark-lifecycle.test.cjs`) owns the
 * full late-start-failure run; this file only drives `runBenchmark` up to the
 * point where the broker exists, so no npm install, build or command runs.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '..', 'benchmarks', 'parallel-workflow.cjs');
const companion = path.resolve(__dirname, '..', 'benchmarks', 'repository-concurrency.cjs');
const {
  parseArguments,
  resolveBuild,
  runBenchmark,
  captureRepositoryInputs,
  copyRepositoryInputs,
  REPOSITORY_INPUT_EXCLUDED_SEGMENTS,
  REPOSITORY_INPUT_PATHSPECS
} = require(script);

const build = resolveBuild();
/** The production helper that owns the `codex-subagent/run/<12hex>` root shape. */
const { materialRootFor } = require(path.join(build.directory, 'runner-material-storage.js'));

/** Case-insensitive on Windows, exact elsewhere. */
function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Path containment in the workspace's own convention (`isInside`). */
function inside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The failure the synthetic benchmark really throws here: broker start rejects. */
function failingBroker(seen) {
  class FixtureBroker extends build.runtime.WorkerBroker {
    constructor(options) {
      super(options);
      seen.push(options);
    }
    async start() {
      throw new Error('injected start failure after option capture');
    }
  }
  return FixtureBroker;
}

function benchmarkOptions(extra) {
  return parseArguments(['--workers', '1', '--files', '10', '--baseline', 'none', ...(extra || [])]);
}

test('the synthetic benchmark injects a fixture-rooted runner material base without relaxing approvals',
  { timeout: 30_000 }, async t => {
    const seen = [];
    const broker = failingBroker(seen);
    const copiedBuild = { ...build, runtime: { ...build.runtime, WorkerBroker: broker } };
    assert.notEqual(build.runtime.WorkerBroker, broker, 'the compiled module original stays untouched');
    let failure = null;
    let report = null;
    // Registered before the await: the fixture base is always removed, and it is
    // derived from the storage path this test really handed to the broker rather
    // than trusted from the report.
    t.after(async () => {
      const storagePath = seen.length > 0 ? seen[0].storage : null;
      if (typeof storagePath !== 'string' || storagePath === '') {
        return;
      }
      const base = path.dirname(path.resolve(storagePath));
      const tempRoot = await fsp.realpath(os.tmpdir());
      assert.ok(samePath(await fsp.realpath(path.dirname(base)), tempRoot),
        'the recursive-delete target must live directly in the OS temp directory');
      assert.ok(path.basename(base).startsWith('bench-parallel-'),
        'the recursive-delete target must be a benchmark fixture directory');
      await fsp.rm(base, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    });
    try {
      await runBenchmark(benchmarkOptions(), copiedBuild, { runtime: { node: process.version }, limitations: [] });
    } catch (error) {
      failure = error;
      report = error && error.benchmarkReport ? error.benchmarkReport : null;
    }

    assert.ok(failure, 'the injected start failure must still be thrown');
    assert.match(String(failure.message), /injected start failure after option capture/);
    assert.equal(seen.length, 1, 'exactly one broker was constructed');
    const options = seen[0];
    const base = path.dirname(path.resolve(options.storage));
    const projectRoot = path.join(base, 'project');

    // 1. The seam really reached the broker (a missing option is `undefined`).
    assert.equal(typeof options.runnerMaterialBase, 'function',
      'runnerMaterialBase must be injected, not left to default to the real profile');
    const materialBase = options.runnerMaterialBase();
    assert.equal(typeof materialBase, 'string');
    assert.ok(path.isAbsolute(materialBase), 'the injected base is an absolute path');

    // 2. PLACEMENT: inside the fixture base, so material cleanup is inside the
    //    retained/deleted diagnostic namespace...
    assert.ok(inside(base, materialBase), 'the material base is rooted inside the temporary fixture base');
    assert.ok(!inside(projectRoot, materialBase),
      'the material base is NOT the source project root, so it is not confused with fixture content');
    // 3. ...and NOT inside the production material root the runtime would use
    //    on its own (`<LOCALAPPDATA>/codex-subagent/run/<12hex>` when Windows
    //    has a usable base, otherwise the store's own runners directory). The OS
    //    temp directory may itself live under the profile, so the real material
    //    root - not the profile root - is what must stay untouched.
    const productionRoots = [];
    if (process.platform === 'win32' && typeof process.env.LOCALAPPDATA === 'string' && path.isAbsolute(process.env.LOCALAPPDATA)) {
      productionRoots.push(materialRootFor(process.env.LOCALAPPDATA, options.storage));
    }
    productionRoots.push(path.join(await build.workspaces.workspaceDirectory(options.storage, projectRoot), 'runners'));
    for (const productionRoot of productionRoots) {
      assert.ok(!inside(productionRoot, materialBase),
        'the material base must never live inside the production material root ' + productionRoot);
    }
    assert.ok(await fsp.stat(materialBase).then(stat => stat.isDirectory()).catch(() => false),
      'the injected material base really exists on disk');
    assert.ok(inside(base, await fsp.realpath(materialBase)), 'the real material base stays inside the fixture base');

    // 4. The report names the same directories, so evidence cannot disagree.
    assert.ok(report, 'the failure carries its report');
    assert.ok(samePath(report.cleanup.tmpDir, base), 'cleanup.tmpDir is the fixture base the broker was given');
    assert.ok(samePath(report.cleanup.runnerMaterialBase, materialBase),
      'cleanup.runnerMaterialBase is the injected base that reached the broker');
    assert.equal(report.cleanup.tmpRemoved, false, 'a failed run retains its diagnostic namespace');

    // 5. The restrictive synthetic approval is unchanged and still enforces
    //    containment: a cwd inside the base is approved, one outside is not. No
    //    rule was relaxed to make the injected layout work.
    const approve = options.files.approveCommand;
    assert.equal(typeof approve, 'function');
    assert.equal(await approve('npm ci', materialBase), true,
      'the injected material base is inside the fixture base, so the unchanged rule approves it');
    assert.equal(await approve('npm ci', projectRoot), true, 'the source project root is still approved');
    assert.equal(await approve('npm ci', os.tmpdir()), false,
      'a cwd outside the fixture base is still refused by the unchanged rule');
    assert.equal(fs.existsSync(companion), true);
  });

test('the companion keeps its independent CLI contract', () => {
  // The companion is a separate entry point; it must stay runnable on its own
  // and must fail loudly (not silently succeed) when its required argument is
  // missing.
  const run = spawnSync(process.execPath, [companion], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 1, 'a missing --json-out must fail');
  assert.match(run.stderr, /Usage: node benchmarks\/repository-concurrency\.cjs/);
  assert.match(run.stderr, /--profile quick\|validation/);
});

// ---------------------------------------------------------------------------
// Input capture: a tiny REAL Git fixture
// ---------------------------------------------------------------------------

/** Minimal `git` invocation inside the fixture repository. */
function git(cwd, args) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, 'git ' + args.join(' ') + ' failed: ' + run.stderr);
  return run.stdout;
}

/**
 * A tiny repository that reproduces the omitted-input bug:
 * - `src/index.ts` imports `./untracked-helper`, which is NEVER `git add`ed
 *   (untracked but not ignored by .gitignore);
 * - a new focused test exists as an untracked file;
 * - generated/private trees (`node_modules/`, `dist/`, `.test-build/`,
 *   `.artifacts/`) carry bytes that must never be copied.
 */
async function gitFixture(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-input-fixture-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }).catch(() => undefined));
  const repository = path.join(base, 'repository');
  await fsp.mkdir(repository, { recursive: true });
  git(repository, ['init', '--quiet']);
  git(repository, ['config', 'user.email', 'bench@example.invalid']);
  git(repository, ['config', 'user.name', 'Bench Fixture']);
  git(repository, ['config', 'commit.gpgsign', 'false']);
  const write = async (relative, content) => {
    const target = path.join(repository, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content);
  };
  await write('.gitignore', ['node_modules/', 'dist/', '.test-build/', '.artifacts/'].join('\n') + '\n');
  await write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }, null, 2) + '\n');
  await write('src/importer.ts', "import { helper } from './untracked-helper';\nexport const value = helper();\n");
  await write('tests/existing.test.cjs', "'use strict';\n");
  git(repository, ['add', '.gitignore', 'package.json', 'src/importer.ts', 'tests/existing.test.cjs']);
  git(repository, ['commit', '--quiet', '-m', 'fixture base']);
  // Untracked, NOT ignored: the module that the current tree imports, plus the
  // new focused test.
  await write('src/untracked-helper.ts', 'export function helper() {\n  return 42;\n}\n');
  await write('tests/new-focused.test.cjs', "'use strict';\nconst assert = require('node:assert');\nassert.ok(true);\n");
  // Generated and private trees. These are git-ignored, so they only prove the
  // segment filter independently of the ignore rules.
  await write('node_modules/pkg/index.js', 'module.exports = 1;\n');
  await write('dist/bundle.js', 'generated\n');
  await write('.test-build/runtime.js', 'generated\n');
  await write('.artifacts/run.json', '{}\n');
  return { base, repository };
}

test('captureRepositoryInputs includes untracked imported modules and new tests', { timeout: 30_000 }, async t => {
  const { repository } = await gitFixture(t);
  const files = captureRepositoryInputs(repository);
  assert.ok(Array.isArray(files), 'the helper returns a plain path list');
  assert.deepEqual(files, [...files].sort(), 'the captured list is deterministically sorted');
  assert.equal(new Set(files).size, files.length, 'no duplicate paths');

  // The tracked tree is present.
  for (const tracked of ['package.json', 'src/importer.ts', 'tests/existing.test.cjs', '.gitignore']) {
    assert.ok(files.includes(tracked), 'tracked input ' + tracked + ' is captured');
  }
  // ...the OMISSION bug: a nonignored untracked module is included...
  assert.ok(files.includes('src/untracked-helper.ts'),
    'a nonignored untracked module imported by src/importer.ts must be captured');
  // ...and a new focused test is included too.
  assert.ok(files.includes('tests/new-focused.test.cjs'), 'a new untracked focused test is captured');

  // Generated and private trees are excluded at any depth.
  for (const file of files) {
    assert.ok(!file.split('/').some(segment => REPOSITORY_INPUT_EXCLUDED_SEGMENTS.includes(segment)),
      'excluded segment leaked into the capture: ' + file);
  }
  for (const excluded of ['node_modules/pkg/index.js', 'dist/bundle.js', '.test-build/runtime.js', '.artifacts/run.json']) {
    assert.ok(!files.includes(excluded), 'generated path must not be captured: ' + excluded);
  }
});

test('a nonignored untracked file inside an excluded directory is still left out', { timeout: 30_000 }, async t => {
  const { repository } = await gitFixture(t);
  // `dist/` is NOT in .gitignore here, so git reports this path as untracked and
  // not ignored - exactly the case the old extras list could never exclude. The
  // segment filter must still drop it.
  await fsp.rm(path.join(repository, '.gitignore'));
  await fsp.writeFile(path.join(repository, '.gitignore'), 'node_modules/\n');
  await fsp.mkdir(path.join(repository, 'dist'), { recursive: true });
  await fsp.writeFile(path.join(repository, 'dist', 'untracked-bundle.js'), 'generated\n');
  const files = captureRepositoryInputs(repository);
  assert.ok(!files.includes('dist/untracked-bundle.js'),
    'a nonignored untracked generated file is excluded by its directory segment');
  assert.ok(files.includes('src/untracked-helper.ts'), 'the untracked module is still captured');
});

test('copyRepositoryInputs reports the exact bytes and hashes it really wrote', { timeout: 30_000 }, async t => {
  const { base, repository } = await gitFixture(t);
  const files = captureRepositoryInputs(repository);
  const destination = path.join(base, 'fixture-copy');
  await fsp.mkdir(destination, { recursive: true });
  const manifest = await copyRepositoryInputs(repository, destination, files, { verify: true });

  assert.equal(manifest.files, files.length, 'every captured input was copied');
  assert.deepEqual(manifest.fileHashes.map(entry => entry[0]), files, 'the manifest lists exactly the captured files');
  assert.equal(new Set(manifest.fileHashes.map(entry => entry[0])).size, files.length, 'one manifest entry per file');

  // Every reported hash is a real SHA-256 of the COPIED bytes (not just of the
  // source), and the byte totals agree.
  const crypto = require('node:crypto');
  const digestOf = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  let total = 0;
  for (const [file, hash] of manifest.fileHashes) {
    const copied = await fsp.readFile(path.join(destination, file));
    assert.equal(hash, digestOf(copied), 'manifest hash matches the copied bytes of ' + file);
    assert.equal(hash, digestOf(await fsp.readFile(path.join(repository, file))),
      'manifest hash matches the source bytes of ' + file);
    total += copied.length;
  }
  assert.equal(manifest.bytes, total, 'the reported byte total is the copied total');
  for (const [file, bytes] of manifest.fileBytes) {
    assert.equal(bytes, (await fsp.readFile(path.join(destination, file))).length, 'reported size of ' + file);
  }
  assert.equal(manifest.digest, digestOf(JSON.stringify(manifest.fileHashes)),
    'the combined digest is derived from the exact hash list');

  // The captured copy really contains the untracked imported module, so the
  // fixture can compile; and it contains no generated/private tree.
  assert.ok(fs.existsSync(path.join(destination, 'src', 'untracked-helper.ts')));
  assert.ok(fs.existsSync(path.join(destination, 'tests', 'new-focused.test.cjs')));
  assert.equal(fs.existsSync(path.join(destination, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(destination, 'dist')), false);
  assert.equal(fs.existsSync(path.join(destination, '.test-build')), false);
  assert.equal(fs.existsSync(path.join(destination, '.artifacts')), false);

  // Side-effect free: the source repository is untouched - still exactly the
  // same file list and no new directories.
  assert.deepEqual(captureRepositoryInputs(repository), files, 'capturing again yields the identical list');
  assert.equal(fs.existsSync(path.join(repository, 'fixture-copy')), false, 'nothing was written into the source');
});

test('the exclusion pathspecs stop git from enumerating an unignored generated tree',
  { timeout: 30_000 }, async t => {
    const { repository } = await gitFixture(t);
    // The unignored `.artifacts/` tree this checkout really keeps: git must not
    // even list it, so the bounded capture never pays for its contents. The
    // fixture's own .gitignore must NOT cover it, otherwise this precondition
    // would prove nothing about the pathspecs.
    await fsp.writeFile(path.join(repository, '.gitignore'), 'node_modules/\n');
    const artifacts = path.join(repository, '.artifacts', 'logs');
    await fsp.mkdir(artifacts, { recursive: true });
    for (let index = 0; index < 25; index += 1) {
      await fsp.writeFile(path.join(artifacts, 'run-' + String(index).padStart(3, '0') + '.json'), '{"retained":true}\n');
    }
    // Unbounded enumeration the old way WOULD see them...
    const raw = git(repository, ['ls-files', '-z', '--others', '--exclude-standard']).split('\u0000').filter(Boolean);
    const rawGenerated = raw.filter(file => file.startsWith('.artifacts/')).sort();
    assert.equal(rawGenerated.filter(file => file.startsWith('.artifacts/logs/')).length, 25,
      'the fixture really holds a nonignored generated tree');
    assert.ok(rawGenerated.includes('.artifacts/run.json'),
      'the whole nonignored .artifacts/ namespace is enumerable the unbounded way');
    // `git check-ignore` exits 1 exactly when the path is NOT ignored, so its
    // status is read directly instead of through the asserting helper.
    const ignored = spawnSync('git', ['check-ignore', '-v', '.artifacts/logs/run-000.json'], { cwd: repository, encoding: 'utf8', timeout: 30_000 });
    assert.equal(ignored.status, 1, 'git reports the generated tree as NOT ignored');
    assert.equal(ignored.stdout.trim(), '', 'no ignore rule matches the generated tree');
    // ...and the bounded pathspecs do not.
    const bounded = git(repository, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...REPOSITORY_INPUT_PATHSPECS])
      .split('\u0000').filter(Boolean);
    assert.deepEqual(bounded.filter(file => file.startsWith('.artifacts/')), [],
      'git itself excludes the generated tree before any JavaScript filter');
    assert.ok(bounded.includes('src/untracked-helper.ts'), 'real inputs still enumerate');

    const files = captureRepositoryInputs(repository);
    assert.ok(files.includes('src/untracked-helper.ts'));
    assert.equal(files.some(file => file.startsWith('.artifacts/')), false,
      'the capture reports no generated input');
  });

test('the capture is bounded and refuses a non-repository directory', { timeout: 30_000 }, async t => {
  const { base } = await gitFixture(t);
  const notARepository = path.join(base, 'not-a-repository');
  await fsp.mkdir(notARepository, { recursive: true });
  await fsp.writeFile(path.join(notARepository, 'file.txt'), 'x');
  assert.throws(() => captureRepositoryInputs(notARepository), /git ls-files failed/,
    'a directory that is not a worktree fails loudly instead of capturing nothing');
});

test('the companion script no longer hard-codes its input list', async () => {
  const text = await fsp.readFile(companion, 'utf8');
  assert.ok(!/const extras = \[/.test(text), 'the hard-coded four-file extras list is gone');
  assert.match(text, /captureRepositoryInputs\(repository\)/,
    'the companion captures the current input set through the shared helper');
  // The capture path must be bounded END TO END: no second, raw `git ls-files`
  // enumeration may run alongside the bounded helper.
  assert.ok(!/execFileSync\('git'/.test(text), 'the companion runs no unbounded raw git enumeration');
  assert.ok(!/untrackedIncluded/.test(text), 'the annotation derived from the raw enumeration is gone');
  assert.equal((text.match(/git', \['ls-files/g) || []).length, 0, 'the only input enumeration is the bounded helper');
  // The manifest claim must be the check that is really performed.
  assert.match(text, /copyRepositoryInputs\(repository, root, files, \{ verify: true \}\)/,
    'the companion really re-reads and compares every copied file, matching its manifestScope claim');
  assert.match(text, /manifestScope: 'exact SHA-256 of the bytes written into the fixture copy; every copied file was re-read and compared before the run'/);
  assert.match(text, /runnerMaterialBase: \(\) => materialBase/,
    'the companion injects a fixture-rooted runner material base');
  assert.match(text, /path\.join\(base, 'material'\)/,
    'that base is rooted inside the companion fixture base');
});

// ---------------------------------------------------------------------------
// Real CLI smoke: the emitted cleanup fields must match the real filesystem
// ---------------------------------------------------------------------------

/**
 * Drive the REAL benchmark CLI once with known-small arguments and assert both
 * the serialized `cleanup` fields and the actual filesystem. This is the
 * regression the review found: cleaning up after serialization reported
 * `tmpRemoved: false` for a directory that really was deleted.
 *
 * All benchmark output files live in the lease-local OS temp directory, never
 * in the project, so the smoke leaves the working tree untouched.
 */
test('the real CLI reports tmpRemoved=true only when the fixture is really gone',
  { timeout: 110_000 }, async t => {
    const directory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-cli-smoke-')));
    t.after(() => fsp.rm(directory, { recursive: true, force: true }).catch(() => undefined));
    const reportFile = path.join(directory, 'report.json');
    const outFile = path.join(directory, 'stdout.txt');
    const errFile = path.join(directory, 'stderr.txt');
    const fds = { out: fs.openSync(outFile, 'w'), err: fs.openSync(errFile, 'w') };
    let run;
    try {
      run = spawnSync(process.execPath, [script, '--workers', '1', '--capacity', '1', '--max-queue', '1',
        '--files', '10', '--baseline', 'none', '--json-out', reportFile], {
        cwd: directory, encoding: 'utf8', timeout: 105_000, stdio: ['ignore', fds.out, fds.err],
        env: { ...process.env, BENCH_TEST_BUILD: build.directory }
      });
    } finally {
      fs.closeSync(fds.out);
      fs.closeSync(fds.err);
    }
    const stdout = fs.readFileSync(outFile, 'utf8');
    const stderr = fs.readFileSync(errFile, 'utf8');
    assert.equal(run.status, 0, 'the smoke run must pass: ' + tail(stdout, 800) + tail(stderr, 2000));
    const report = JSON.parse(await fsp.readFile(reportFile, 'utf8'));

    // 1. Emitted fields describe the deletion that really happened.
    assert.equal(report.status, 'ok');
    assert.equal(report.cleanup.closeError, null);
    assert.equal(report.cleanup.tmpRemoved, true, 'the emitted report must say the fixture was removed');
    assert.equal(report.cleanup.retainedTmpDir, null, 'no retained path is reported after a real deletion');
    // 2. The material base was injected inside that same fixture base.
    const fixtureBase = report.cleanup.tmpDir;
    assert.ok(fixtureBase && path.isAbsolute(fixtureBase));
    assert.equal(path.dirname(report.cleanup.runnerMaterialBase), fixtureBase,
      'the injected runner material base sits directly inside the removed fixture base');
    // 3. The actual filesystem agrees: the fixture base is really absent.
    assert.equal(fs.existsSync(fixtureBase), false, 'the fixture base is really removed from disk');
    assert.equal(fs.existsSync(report.cleanup.runnerMaterialBase), false,
      'the injected runner material base is really removed from disk');
    // 4. Nothing was left inside the smoke directory either.
    assert.deepEqual(fs.readdirSync(directory).sort(), ['report.json', 'stderr.txt', 'stdout.txt'],
      'the fixture never lived inside the smoke working directory');
  });

/** Last `limit` characters of one text, for a bounded assertion message. */
function tail(text, limit) {
  const value = typeof text === 'string' ? text : '';
  return value.length <= limit ? value : value.slice(value.length - limit);
}

