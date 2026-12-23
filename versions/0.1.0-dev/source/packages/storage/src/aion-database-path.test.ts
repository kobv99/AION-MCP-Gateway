import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AION_DATABASE_FILENAME, LEGACY_AION_DATABASE_FILENAME, resolveAionDatabaseFilename } from './aion-database-path.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('AION database path', () => {
  it('chooses the AION filename for a new profile', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'aion-db-new-'));
    roots.push(root);
    expect(resolveAionDatabaseFilename(root)).toBe(path.join(root, AION_DATABASE_FILENAME));
  });

  it('keeps a pre-release AION database in place when no AION database exists yet', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'aion-db-legacy-'));
    roots.push(root);
    await writeFile(path.join(root, LEGACY_AION_DATABASE_FILENAME), 'fixture');
    expect(resolveAionDatabaseFilename(root)).toBe(path.join(root, LEGACY_AION_DATABASE_FILENAME));
  });

  it('prefers the AION database when both names exist and stays inside the AION root', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'aion-db-both-'));
    roots.push(root);
    await writeFile(path.join(root, LEGACY_AION_DATABASE_FILENAME), 'legacy fixture');
    await writeFile(path.join(root, AION_DATABASE_FILENAME), 'AION fixture');
    expect(resolveAionDatabaseFilename(root)).toBe(path.join(root, AION_DATABASE_FILENAME));
  });
});
