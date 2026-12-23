const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { planLocalCopyNames } = require('../out/localCopyNames.js');
const { downloadAtomically } = require('../out/core.js');

test('name planning follows destination filesystem semantics and maps nested paths', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bmftp-name-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const items = [
    { relativePath: 'Folder', kind: 'directory' },
    { relativePath: 'Folder/child.txt', kind: 'file' },
    { relativePath: 'folder', kind: 'directory' },
    { relativePath: 'folder/child.txt', kind: 'file' },
    { relativePath: 'folder (1)', kind: 'directory' }
  ];
  const probe = path.join(root, 'Probe');
  await fs.writeFile(probe, '');
  const insensitive = await fs.stat(path.join(root, 'probe')).then(() => true, () => false);
  await fs.unlink(probe);
  const names = await planLocalCopyNames(root, items);
  assert.equal(names.get('Folder'), 'Folder');
  assert.equal(names.get('Folder/child.txt'), 'Folder/child.txt');
  assert.equal(names.get('folder'), insensitive ? 'folder (2)' : 'folder');
  assert.equal(names.get('folder/child.txt'), insensitive ? 'folder (2)/child.txt' : 'folder/child.txt');
  assert.equal(names.get('folder (1)'), 'folder (1)');
  assert.deepEqual(await fs.readdir(root), []);
});

test('new downloads do not overwrite a file created during the transfer', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bmftp-race-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target.txt');
  await assert.rejects(downloadAtomically(target, async (staging) => {
    await fs.writeFile(staging, 'download');
    await fs.writeFile(target, 'other');
  }, false), { code: 'EEXIST' });
  assert.equal(await fs.readFile(target, 'utf8'), 'other');
  assert.deepEqual(await fs.readdir(root), ['target.txt']);
});
