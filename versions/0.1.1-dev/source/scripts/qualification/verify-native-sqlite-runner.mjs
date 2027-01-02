import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runId = process.env.GITHUB_RUN_ID;
const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
if (process.env.GITHUB_ACTIONS !== 'true' || !/^\d+$/.test(runId ?? '') || !/^\d+$/.test(runAttempt)) {
  throw new Error('AION_NATIVE_SQLITE_SMOKE_REQUIRES_GITHUB_HOSTED_RUNNER');
}

const root = mkdtempSync(join(tmpdir(), 'aion-v02-sqlite-'));
const databasePath = join(root, `sqlite-${runId}-${runAttempt}.db`);
let database;
let databaseDigest = null;
let databaseSizeBytes = null;

try {
  if (existsSync(databasePath)) throw new Error('AION_NATIVE_SQLITE_SMOKE_PATH_COLLISION');
  database = new DatabaseSync(databasePath);
  database.exec('PRAGMA journal_mode=WAL; CREATE TABLE qualification_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  const insert = database.prepare('INSERT INTO qualification_probe(value) VALUES (?)');
  insert.run('synthetic-runner-probe');
  const integrity = database.prepare('PRAGMA integrity_check').get().integrity_check;
  const count = database.prepare('SELECT COUNT(*) AS count FROM qualification_probe').get().count;
  if (integrity !== 'ok' || count !== 1) throw new Error('AION_NATIVE_SQLITE_SMOKE_RESULT_INVALID');
  database.close();
  database = undefined;

  const bytes = readFileSync(databasePath);
  databaseDigest = createHash('sha256').update(bytes).digest('hex');
  databaseSizeBytes = statSync(databasePath).size;
  if (!/^[a-f0-9]{64}$/.test(databaseDigest) || databaseSizeBytes <= 0) {
    throw new Error('AION_NATIVE_SQLITE_SMOKE_INVENTORY_INVALID');
  }

  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    qualificationClass: 'GENERIC_WINDOWS_RUNNER_NATIVE_SQLITE_SMOKE',
    runtime: process.version,
    databaseEngine: 'node:sqlite',
    integrity: 'ok',
    syntheticRecordCount: count,
    databaseSizeBytes,
    databaseSha256: databaseDigest,
    cleanup: 'PENDING',
  }) + '\n');
} finally {
  database?.close();
  rmSync(root, { recursive: true, force: true });
}
