import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { link, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readBoundedFile, sameWindowsCanonicalFileIdentity } from './verify-build-evidence.mjs';

function fileIdentity({ dev = 7n, ino = 41n, nlink = 1n, regular = true, symbolic = false } = {}) {
  return { dev, ino, nlink, isFile: () => regular, isSymbolicLink: () => symbolic };
}

test('Windows canonical spelling is accepted only for the same ordinary file identity', () => {
  const requested = 'C:\\AION\\Build\\helper.exe';
  const canonical = '\\\\?\\c:\\aion\\build\\helper.exe';
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity(), fileIdentity()), true);
  assert.equal(sameWindowsCanonicalFileIdentity(requested, 'C:\\AION\\Build\\other.exe', fileIdentity(), fileIdentity()), false,
    'case folding alone cannot authorize a different path');
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity(), fileIdentity({ ino: 42n })), false,
    'different file identifiers must fail closed');
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity(), fileIdentity({ dev: 8n })), false,
    'different volumes must fail closed');
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity({ nlink: 2n }), fileIdentity({ nlink: 2n })), false,
    'hard-linked inputs remain rejected');
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity({ symbolic: true }), fileIdentity()), false);
  assert.equal(sameWindowsCanonicalFileIdentity(requested, canonical, fileIdentity({ regular: false }), fileIdentity({ regular: false })), false);
  assert.equal(sameWindowsCanonicalFileIdentity('\\\\server\\share\\helper.exe', '\\\\server\\share\\helper.exe', fileIdentity(), fileIdentity()), false);
  assert.equal(sameWindowsCanonicalFileIdentity('\\\\.\\C:\\helper.exe', '\\\\?\\C:\\helper.exe', fileIdentity(), fileIdentity()), false);
  assert.equal(sameWindowsCanonicalFileIdentity('C:\\AION\\helper.exe:stream', 'C:\\AION\\helper.exe:stream', fileIdentity(), fileIdentity()), false);
  assert.equal(sameWindowsCanonicalFileIdentity('\\\\?\\C:\\AION\\helper.exe', '\\\\?\\C:\\AION\\helper.exe', fileIdentity(), fileIdentity()), false,
    'the request side cannot introduce an extended/device namespace');
});

test('Windows case-variant path reads preserve root, volume, and file identity checks', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-canonical-file-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const actualPath = path.join(root, 'CanonicalHelper.bin');
  await writeFile(actualPath, 'verified helper bytes');
  const requestedPath = path.join(root, 'canonicalhelper.bin');
  const result = await readBoundedFile(requestedPath, 1024n, root);
  assert.deepEqual(result.bytes, Buffer.from('verified helper bytes'));
  const actual = await lstat(actualPath, { bigint: true });
  assert.ok(actual.dev !== 0n && actual.ino !== 0n, 'Windows volume and file identifiers must be available');
});

test('bounded file reader refuses hard links and paths outside an expected source root', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-bounded-file-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  await mkdir(sourceRoot);
  const original = path.join(sourceRoot, 'input.bin');
  const alias = path.join(sourceRoot, 'hardlink.bin');
  const outside = path.join(root, 'outside.bin');
  await writeFile(original, 'ordinary input');
  await writeFile(outside, 'outside input');
  assert.equal((await readBoundedFile(original, 1024n, sourceRoot)).sizeBytes, String(Buffer.byteLength('ordinary input')));
  await assert.rejects(readBoundedFile(outside, 1024n, sourceRoot), /RELEASE_INPUT_INVALID/);
  try { await link(original, alias); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) {
      t.skip(`host filesystem did not permit a test hard link (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(readBoundedFile(alias, 1024n, sourceRoot), /RELEASE_INPUT_INVALID/);
});

test('bounded file reader refuses a Windows symbolic-link input', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-reparse-path-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const targetDirectory = path.join(root, 'target');
  const sourceDirectory = path.join(root, 'source');
  await mkdir(targetDirectory);
  await mkdir(sourceDirectory);
  const target = path.join(targetDirectory, 'input.bin');
  await writeFile(target, 'ordinary input');
  const fileLink = path.join(sourceDirectory, 'file-link.bin');
  try {
    await symlink(target, fileLink, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) {
      t.skip(`host filesystem did not permit a symbolic-link fixture (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(readBoundedFile(fileLink, 1024n, sourceDirectory), /RELEASE_INPUT_INVALID/);
});

test('bounded file reader refuses a Windows junction path', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-reparse-path-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const targetDirectory = path.join(root, 'target');
  const sourceDirectory = path.join(root, 'source');
  await mkdir(targetDirectory);
  await mkdir(sourceDirectory);
  const target = path.join(targetDirectory, 'input.bin');
  await writeFile(target, 'ordinary input');
  const junction = path.join(sourceDirectory, 'directory-junction');
  try { await symlink(targetDirectory, junction, 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) {
      t.skip(`host filesystem did not permit a junction fixture (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(readBoundedFile(path.join(junction, 'input.bin'), 1024n, sourceDirectory), /RELEASE_INPUT_INVALID/);
});
