import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APPLICATION_DATA_SCHEMA_VERSION, APPLICATION_MIGRATIONS, SqliteDatabase } from './database.js';
import { SqliteGenerationHealthObserver, type SqliteGenerationHealthExpectation } from './sqlite-generation-health-observer.js';
import {
  APPLICATION_MIGRATION_REGISTRY_SHA256,
  TransactionalSqliteDataGenerationExecutor,
  type TransactionalSqliteApplicationSchemaMappingV1,
  type TransactionalSqliteMigrationBinding,
} from './transactional-data-generation.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('read-only SQLite generation health observer', () => {
  it('observes actual migrated database, workspace, and settings values bound to a fresh transaction challenge', async () => {
    const root = await makeRoot();
    const source = new SqliteDatabase(path.join(root, 'previous.sqlite'));
    source.connection.prepare('INSERT INTO workspaces (id, display_name, root_path, real_root_path, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('workspace-health', 'Health fixture', path.join(root, 'workspace'), path.join(root, 'workspace'), '2026-12-29T00:00:00.000Z');
    source.connection.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('permission.profile', '{"mode":"synthetic"}');
    source.connection.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('full_bypass.enabled', 'true');
    const binding = migrationBinding();
    const generation = await new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source.connection,
      generationsRoot: path.join(root, 'generations'),
      binding,
    });
    const databasePath = path.join(path.join(root, 'generations'), binding.transactionId,
      binding.candidateDataGenerationId, 'data.sqlite');
    source.close();

    const expectation = healthExpectation(binding, generation.databaseSha256);
    const observed = await new SqliteGenerationHealthObserver().observe(databasePath, expectation);
    expect(observed.expectedBinding).toEqual({
      transactionId: binding.transactionId,
      requestId: binding.requestId,
      candidateDataGenerationId: binding.candidateDataGenerationId,
      runtimeBuildIdentitySha256: binding.runtimeBuildIdentitySha256,
      releaseIdentitySha256: binding.releaseIdentitySha256,
    });
    expect(observed.observedDatabase.databaseSha256).toBe(generation.databaseSha256);
    expect(observed.observedDatabase.dataSchemaVersion).toBe(APPLICATION_DATA_SCHEMA_VERSION);
    expect(observed.observedDatabase.databaseIntegrity).toBe('ok');
    expect(observed.observedDatabase.workspaceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(observed.observedDatabase.settingsDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(observed.observerId).toBe('aion.storage.sqlite-readonly-observer.v1');
    expect(observed.signed).toBe(false);
  });

  it('rejects stale challenges, schema mismatches, and data replaced after the transaction manifest', async () => {
    const root = await makeRoot();
    const source = new SqliteDatabase(path.join(root, 'previous.sqlite'));
    const binding = migrationBinding();
    const generation = await new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source.connection,
      generationsRoot: path.join(root, 'generations'),
      binding,
    });
    const databasePath = path.join(root, 'generations', binding.transactionId, binding.candidateDataGenerationId, 'data.sqlite');
    source.close();
    const observer = new SqliteGenerationHealthObserver();
    const expectation = healthExpectation(binding, generation.databaseSha256);

    await expect(observer.observe(databasePath, { ...expectation, challengeIssuedAtEpochMs: Date.now() - 31_000 }))
      .rejects.toThrow('AION_HEALTH_CHALLENGE_INVALID_OR_STALE');
    await expect(observer.observe(databasePath, { ...expectation, expectedSchemaVersion: APPLICATION_DATA_SCHEMA_VERSION - 1 }))
      .rejects.toThrow('AION_HEALTH_DATABASE_SCHEMA_MISMATCH');

    const writable = new DatabaseSync(databasePath);
    writable.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('tampered-after-witness', 'true');
    writable.close();
    await expect(observer.observe(databasePath, expectation)).rejects.toThrow('AION_HEALTH_DATABASE_DIGEST_MISMATCH');
  });
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-sqlite-health-observer-'));
  temporaryRoots.push(root);
  return root;
}

function migrationBinding(): TransactionalSqliteMigrationBinding {
  const schemaMapping: TransactionalSqliteApplicationSchemaMappingV1 = {
    version: 1,
    v3FromDataSchema: 1,
    v3ToDataSchema: 2,
    applicationFromMigrationId: APPLICATION_MIGRATIONS.at(-1)!.id,
    applicationToMigrationId: APPLICATION_MIGRATIONS.at(-1)!.id,
    applicationMigrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
    runtimeBuildIdentitySha256: 'f'.repeat(64),
    strategy: 'dual-read-then-commit',
  };
  return {
    transactionId: randomUUID(),
    requestId: randomUUID(),
    callerSid: 'S-1-5-21-1001-2002-3003-1001',
    receiptSha256: 'a'.repeat(64),
    authorityIdentitySha256: 'b'.repeat(64),
    releaseIdentitySha256: 'c'.repeat(64),
    sourceCommit: 'd'.repeat(40),
    packageSha256: 'e'.repeat(64),
    packageSizeBytes: 397_669_201,
    nativeExecutionAttemptId: randomUUID(),
    nativeOwnerAttemptId: randomUUID(),
    runtimeBuildIdentitySha256: 'f'.repeat(64),
    migrationContractSha256: createHash('sha256').update(JSON.stringify(schemaMapping), 'utf8').digest('hex'),
    schemaMapping,
    fromDataSchema: schemaMapping.v3FromDataSchema,
    toDataSchema: schemaMapping.v3ToDataSchema,
    previousDataGenerationId: randomUUID(),
    candidateDataGenerationId: randomUUID(),
    strategy: 'dual-read-then-commit',
  };
}

function healthExpectation(binding: TransactionalSqliteMigrationBinding, databaseSha256: string): SqliteGenerationHealthExpectation {
  return {
    transactionId: binding.transactionId,
    requestId: binding.requestId,
    candidateDataGenerationId: binding.candidateDataGenerationId,
    runtimeBuildIdentitySha256: binding.runtimeBuildIdentitySha256,
    releaseIdentitySha256: binding.releaseIdentitySha256,
    expectedSchemaVersion: APPLICATION_DATA_SCHEMA_VERSION,
    expectedDatabaseSha256: databaseSha256,
    challengeSha256: '2'.repeat(64),
    challengeIssuedAtEpochMs: Date.now(),
  };
}
