const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { storageUsage } = require(path.join('..', process.env.CODEX_TEST_BUILD || '.test-build', 'resource-governor'));

// Exercise the actual census used by WorkerLifecycle admission. Mock one read
// boundary, not a new accounting API, to deterministically expose delete-pending
// Windows behavior on every CI platform.
test('a delete-pending runner directory is re-observed before accounting continues', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-census-'));
  const lease = path.join(root, 'runners', 'lease');
  await fs.mkdir(lease, { recursive: true });
  await fs.writeFile(path.join(root, 'kept'), 'count me');
  await fs.writeFile(path.join(lease, 'gone'), 'removed bytes');
  const original = fs.readdir;
  let intercepted = false;
  fs.readdir = async function (at, ...args) {
    if (at === lease && !intercepted) {
      intercepted = true;
      await fs.rm(lease, { recursive: true });
      throw Object.assign(new Error('delete pending'), { code: 'EPERM' });
    }
    return original.call(this, at, ...args);
  };
  t.after(async () => { fs.readdir = original; await fs.rm(root, { recursive: true, force: true }); });
  assert.equal(await storageUsage(root), Buffer.byteLength('count me'));
  assert.equal(intercepted, true);
});

test('persistent access errors remain accounting failures rather than zero-byte subtrees', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-census-denied-'));
  const denied = path.join(root, 'denied');
  await fs.mkdir(denied);
  await fs.writeFile(path.join(denied, 'charged'), 'must never disappear from accounting');
  const original = fs.readdir;
  let attempts = 0;
  fs.readdir = async function (at, ...args) {
    if (at === denied) {
      attempts++;
      throw Object.assign(new Error('persistent denial'), { code: 'EPERM' });
    }
    return original.call(this, at, ...args);
  };
  t.after(async () => { fs.readdir = original; await fs.rm(root, { recursive: true, force: true }); });
  await assert.rejects(storageUsage(root), error => error.code === 'EPERM');
  assert.equal(attempts, 5, 'read retries are bounded');
});
