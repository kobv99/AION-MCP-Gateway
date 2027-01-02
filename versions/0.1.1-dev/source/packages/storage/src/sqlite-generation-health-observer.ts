import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { APPLICATION_MIGRATIONS } from './database.js';

const OBSERVER_ID = 'aion.storage.sqlite-readonly-observer.v1';
const MAX_CHALLENGE_AGE_MS = 30_000;

export interface SqliteGenerationHealthExpectation {
  readonly transactionId: string;
  readonly requestId: string;
  readonly candidateDataGenerationId: string;
  readonly runtimeBuildIdentitySha256: string;
  readonly releaseIdentitySha256: string;
  readonly expectedSchemaVersion: number;
  readonly expectedDatabaseSha256: string;
  readonly challengeSha256: string;
  readonly challengeIssuedAtEpochMs: number;
}

export interface SqliteGenerationHealthObservation {
  readonly observerId: typeof OBSERVER_ID;
  readonly expectedBinding: {
    readonly transactionId: string;
    readonly requestId: string;
    readonly candidateDataGenerationId: string;
    readonly runtimeBuildIdentitySha256: string;
    readonly releaseIdentitySha256: string;
  };
  readonly observedDatabase: {
    readonly databaseSha256: string;
    readonly dataSchemaVersion: number;
    readonly databaseIntegrity: 'ok';
    readonly workspaceDigest: string;
    readonly settingsDigest: string;
  };
  readonly challengeSha256: string;
  readonly observedAtEpochMs: number;
  /** This SQLite-only observation is unsigned and cannot authorize commit. */
  readonly signed: false;
}

/**
 * Reads a transaction-owned generation from an independent read-only SQLite
 * connection. It does not trust application readiness booleans. It deliberately
 * produces unsigned, database-only evidence until a service-owned witness can
 * bind process, selected slot, MCP readiness, and the native V3 trust identity.
 */
export class SqliteGenerationHealthObserver {
  public async observe(databaseFilename: string, expected: SqliteGenerationHealthExpectation,
    nowEpochMs = Date.now()): Promise<SqliteGenerationHealthObservation> {
    validateExpectation(expected, nowEpochMs);
    if (!path.isAbsolute(databaseFilename)) throw healthRefusal('AION_HEALTH_DATABASE_PATH_INVALID');
    const info = await lstat(databaseFilename).catch(() => null);
    if (info === null || !info.isFile() || info.isSymbolicLink()) throw healthRefusal('AION_HEALTH_DATABASE_PATH_INVALID');
    const actualDigest = await sha256File(databaseFilename);
    if (actualDigest !== expected.expectedDatabaseSha256) throw healthRefusal('AION_HEALTH_DATABASE_DIGEST_MISMATCH');

    const database = new DatabaseSync(databaseFilename, { readOnly: true });
    let dataSchemaVersion: number;
    let workspaceDigest: string;
    let settingsDigest: string;
    try {
      const integrityRows = database.prepare('PRAGMA integrity_check;').all() as unknown as Array<{ integrity_check?: unknown }>;
      if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
        throw healthRefusal('AION_HEALTH_DATABASE_INTEGRITY_FAILED');
      }
      if (database.prepare('PRAGMA foreign_key_check;').all().length !== 0) {
        throw healthRefusal('AION_HEALTH_DATABASE_INTEGRITY_FAILED');
      }
      dataSchemaVersion = readSchemaVersion(database);
      if (dataSchemaVersion !== expected.expectedSchemaVersion) throw healthRefusal('AION_HEALTH_DATABASE_SCHEMA_MISMATCH');
      workspaceDigest = digestRows(database.prepare('SELECT * FROM workspaces ORDER BY id').all());
      settingsDigest = digestRows(database.prepare('SELECT * FROM settings ORDER BY key').all());
    } finally {
      database.close();
    }

    return {
      observerId: OBSERVER_ID,
      expectedBinding: {
        transactionId: expected.transactionId,
        requestId: expected.requestId,
        candidateDataGenerationId: expected.candidateDataGenerationId,
        runtimeBuildIdentitySha256: expected.runtimeBuildIdentitySha256,
        releaseIdentitySha256: expected.releaseIdentitySha256,
      },
      observedDatabase: {
        databaseSha256: actualDigest,
        dataSchemaVersion,
        databaseIntegrity: 'ok',
        workspaceDigest,
        settingsDigest,
      },
      challengeSha256: expected.challengeSha256,
      observedAtEpochMs: nowEpochMs,
      signed: false,
    };
  }
}

function validateExpectation(expected: SqliteGenerationHealthExpectation, nowEpochMs: number): void {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const digest = /^[0-9a-f]{64}$/;
  if (!uuid.test(expected.transactionId) || !uuid.test(expected.requestId) || !uuid.test(expected.candidateDataGenerationId)
    || !digest.test(expected.runtimeBuildIdentitySha256) || !digest.test(expected.releaseIdentitySha256)
    || !digest.test(expected.expectedDatabaseSha256) || !digest.test(expected.challengeSha256)
    || !Number.isSafeInteger(expected.expectedSchemaVersion) || expected.expectedSchemaVersion < 1
    || !Number.isSafeInteger(expected.challengeIssuedAtEpochMs) || !Number.isSafeInteger(nowEpochMs)
    || nowEpochMs < expected.challengeIssuedAtEpochMs || nowEpochMs - expected.challengeIssuedAtEpochMs > MAX_CHALLENGE_AGE_MS) {
    throw healthRefusal('AION_HEALTH_CHALLENGE_INVALID_OR_STALE');
  }
}

function readSchemaVersion(database: DatabaseSync): number {
  const exists = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (exists === undefined) throw healthRefusal('AION_HEALTH_DATABASE_SCHEMA_MISMATCH');
  const rows = database.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as unknown as Array<{ id?: unknown }>;
  if (rows.length > APPLICATION_MIGRATIONS.length) throw healthRefusal('AION_HEALTH_DATABASE_SCHEMA_MISMATCH');
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.id !== APPLICATION_MIGRATIONS[index]?.id) {
      throw healthRefusal('AION_HEALTH_DATABASE_SCHEMA_MISMATCH');
    }
  }
  return rows.length === 0 ? 0 : Number(/^(\d{3})/.exec(APPLICATION_MIGRATIONS[rows.length - 1]!.id)?.[1]);
}

function digestRows(rows: readonly unknown[]): string {
  const normalized = rows.map((row) => {
    if (row === null || typeof row !== 'object') throw healthRefusal('AION_HEALTH_DATABASE_ROW_INVALID');
    const value = row as Record<string, unknown>;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeSqliteValue(value[key])]));
  });
  return sha256(Buffer.from(JSON.stringify(normalized), 'utf8'));
}

function normalizeSqliteValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { bytesHex: Buffer.from(value).toString('hex') };
  if (typeof value === 'bigint') return { integerDecimal: value.toString(10) };
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  throw healthRefusal('AION_HEALTH_DATABASE_VALUE_INVALID');
}

async function sha256File(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function healthRefusal(code: string): Error {
  return new Error(code);
}
