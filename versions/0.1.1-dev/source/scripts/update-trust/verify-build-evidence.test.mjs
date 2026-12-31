import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { link, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
  assert.equal(sameWindowsCanonicalFileIdentity(requested, 'C:\\AION\\Build\\other.exe',
    fileIdentity(), fileIdentity({ ino: 42n })), false, 'a different file identifier must fail closed');
  assert.equal(sameWindowsCanonicalFileIdentity('C:\\AION\\Build output\\helper.exe',
    '\\\\?\\c:\\aion\\BUILD~1\\HELPER.EXE', fileIdentity(), fileIdentity()), true,
  'a short or long canonical spelling is accepted only after the same file and volume identities are proved');
  assert.equal(sameWindowsCanonicalFileIdentity('C:\\AION\\Build output\\helper.exe',
    '\\\\?\\d:\\aion\\BUILD~1\\HELPER.EXE', fileIdentity(), fileIdentity()), false,
  'a different drive spelling is not accepted as an alias');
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
  const distinctPath = path.join(root, 'DifferentHelper.bin');
  await writeFile(actualPath, 'verified helper bytes');
  await writeFile(distinctPath, 'different helper bytes');
  const requestedPath = path.join(root, 'canonicalhelper.bin');
  const result = await readBoundedFile(requestedPath, 1024n, root);
  assert.deepEqual(result.bytes, Buffer.from('verified helper bytes'));
  const actual = await lstat(actualPath, { bigint: true });
  assert.ok(actual.dev !== 0n && actual.ino !== 0n, 'Windows volume and file identifiers must be available');
  const canonicalPath = await realpath(actualPath);
  const canonical = await lstat(canonicalPath, { bigint: true });
  assert.equal(sameWindowsCanonicalFileIdentity(actualPath, canonicalPath, actual, canonical), true,
    'the actual realpath spelling must be accepted only through stable file and volume identity');
  const distinct = await lstat(distinctPath, { bigint: true });
  assert.equal(sameWindowsCanonicalFileIdentity(actualPath, distinctPath, actual, distinct), false,
    'a distinct regular file must not be treated as a canonical alias');
});

test('bounded file reader rejects parent traversal and paths outside an expected source root at the containment guard', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-bounded-file-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  await mkdir(sourceRoot);
  const original = path.join(sourceRoot, 'input.bin');
  const outside = path.join(root, 'outside.bin');
  await writeFile(original, 'ordinary input');
  await writeFile(outside, 'outside input');
  assert.equal((await readBoundedFile(original, 1024n, sourceRoot)).sizeBytes, String(Buffer.byteLength('ordinary input')));
  const traversalPath = `${sourceRoot}${path.sep}..${path.sep}outside.bin`;
  await assert.rejects(readBoundedFile(traversalPath, 1024n, sourceRoot), (error) => {
    assert.equal(error.message, 'RELEASE_INPUT_INVALID');
    assert.equal(error.validationFailureCategory,
      process.platform === 'win32' ? 'parent_traversal' : 'outside_expected_root');
    return true;
  });
  await assert.rejects(readBoundedFile(outside, 1024n, sourceRoot), (error) => {
    assert.equal(error.message, 'RELEASE_INPUT_INVALID');
    assert.equal(error.validationFailureCategory, 'outside_expected_root');
    return true;
  });
});

test('bounded file reader rejects hard links at the single-link guard', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-bounded-hardlink-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  await mkdir(sourceRoot);
  const original = path.join(sourceRoot, 'input.bin');
  const alias = path.join(sourceRoot, 'hardlink.bin');
  await writeFile(original, 'ordinary input');
  try { await link(original, alias); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) {
      t.skip(`host filesystem did not permit a test hard link (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(readBoundedFile(alias, 1024n, sourceRoot), (error) => {
    assert.equal(error.message, 'RELEASE_INPUT_INVALID');
    assert.equal(error.validationFailureCategory, 'hard_link_count_rejected');
    return true;
  });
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
  await assert.rejects(readBoundedFile(fileLink, 1024n, sourceDirectory), (error) => {
    assert.equal(error.message, 'RELEASE_INPUT_INVALID');
    assert.equal(error.validationFailureCategory, 'reparse_component');
    return true;
  });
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
  await assert.rejects(readBoundedFile(path.join(junction, 'input.bin'), 1024n, sourceDirectory), (error) => {
    assert.equal(error.message, 'RELEASE_INPUT_INVALID');
    assert.equal(error.validationFailureCategory, 'reparse_component');
    return true;
  });
});
