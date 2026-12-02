const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { listFiles, PackageManager } = require('@vscode/vsce');

const repoRoot = path.join(__dirname, '..');

// Runtime files the published VSIX must keep: the webpack bundle entry,
// the media assets referenced by the manifest, and the bundled license texts.
const required = ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'dist/extension.js', 'media/icon.png', 'media/container.svg'];

// Local review output that must never ship: benchmarks and reviews write these
// under `.artifacts/`, which is intentionally not covered by the git ignore file
// or by vsce's built-in default ignore list.
const canaries = [
  '.artifacts/review/vsix-packaging-review.json',
  '.artifacts/review/windows-packaging-review.log',
  '.artifacts/step7-benchmark.json'
];

async function seed(root) {
  const write = async (relative, content) => {
    const target = path.join(root, ...relative.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  };
  const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  // Only the properties vsce validates for packaging are mirrored, so the
  // fixture stays valid if unrelated manifest content changes.
  await write('package.json', `${JSON.stringify({
    name: manifest.name,
    publisher: manifest.publisher,
    version: manifest.version,
    engines: manifest.engines,
    activationEvents: manifest.activationEvents,
    main: manifest.main
  }, null, 2)}\n`);
  await write('README.md', '# Codex Subagent\n');
  await write('LICENSE', 'MIT License\n');
  await write('THIRD_PARTY_NOTICES.txt', 'Third party notices\n');
  await write('media/icon-prompt.txt', 'prompt source\n');
  await write('dist/extension.js', 'module.exports = {};\n');
  // A source map under dist is still filtered by the `**/*.map` ignore entry,
  // so it doubles as a preserved-exclusion check.
  await write('dist/extension.js.map', '{}\n');
  await write('media/icon.png', 'png');
  await write('media/container.svg', '<svg/>');
  for (const canary of canaries) {
    await write(canary, `${JSON.stringify({ canary, generated: true })}\n`);
  }
}

async function listPackaged(t, ignoreText) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vsix-packaging-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seed(root);
  // Copy the CURRENT .vscodeignore verbatim so the test exercises the real file
  // rather than a restated pattern, and isolate it from the checkout's git state.
  const ignore = ignoreText ?? await fs.readFile(path.join(repoRoot, '.vscodeignore'), 'utf8');
  await fs.writeFile(path.join(root, '.vscodeignore'), ignore);
  const files = await listFiles({ cwd: root, packageManager: PackageManager.None });
  return files.map(file => file.replace(/\\/g, '/'));
}

test('vsix packaging excludes local .artifacts review output and keeps runtime files', async t => {
  const packaged = await listPackaged(t);

  for (const canary of canaries) {
    assert.ok(!packaged.includes(canary), `local artifact ${canary} must not be packaged`);
  }
  assert.ok(!packaged.some(file => file.startsWith('.artifacts/')), 'no .artifacts file may be packaged');

  for (const file of required) {
    assert.ok(packaged.includes(file), `required file ${file} must be packaged`);
  }

  // Existing exclusions must survive: the fix adds a line, it does not rewrite policy.
  assert.ok(!packaged.includes('dist/extension.js.map'), 'source maps stay excluded');
  assert.ok(!packaged.some(file => file.startsWith('media/icon-prompt.txt')), 'media/icon-prompt.txt stays excluded');
});

test('vsix packaging regression detects an .vscodeignore without the .artifacts exclusion', async t => {
  // Guard against a test that trivially passes: with the explicit exclusion
  // removed (but everything else identical) the .artifacts canaries leak.
  const current = await fs.readFile(path.join(repoRoot, '.vscodeignore'), 'utf8');
  const withoutExclusion = current
    .split(/\r?\n/)
    .filter(line => line.trim() !== '.artifacts/**')
    .join('\n');
  assert.notEqual(withoutExclusion, current, '.vscodeignore must carry an explicit .artifacts/** exclusion');

  const packaged = await listPackaged(t, withoutExclusion);
  for (const canary of canaries) {
    assert.ok(packaged.includes(canary), `${canary} leaks into the VSIX without the exclusion`);
  }
  for (const file of required) {
    assert.ok(packaged.includes(file), `required file ${file} must be packaged`);
  }
});
