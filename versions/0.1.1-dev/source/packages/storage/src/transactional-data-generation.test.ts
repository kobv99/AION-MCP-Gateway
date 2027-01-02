import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { APPLICATION_DATA_SCHEMA_VERSION, APPLICATION_MIGRATIONS, SqliteDatabase } from './database.js';
import {
  APPLICATION_MIGRATION_REGISTRY_SHA256,
  TransactionalSqliteDataGenerationExecutor,
  type TransactionalSqliteApplicationSchemaMappingV1,
  type TransactionalSqliteMigrationBinding,
} from './transactional-data-generation.js';
import { configureGoalContractConnection } from './goal-contract-compatibility.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('transaction-owned SQLite data generation', () => {
  it('rejects request identifiers outside the Native service contract before creating a generation', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), 1);
    const generationsRoot = path.join(root, 'generations');
    const binding = createBinding(1, { overrides: { requestId: 'invalid request id' } });

    await expect(new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot,
      binding,
    })).rejects.toThrow('AION_UPDATE_MIGRATION_BINDING_INVALID');
    expect(await readdir(root)).not.toContain('generations');
    source.close();
  });

  it('uses the application migration registry on a consistent snapshot and preserves prior data', async () => {
    const root = await makeRoot();
    const sourcePath = path.join(root, 'previous.sqlite');
    const previousSchema = 1;
    const source = createSchemaFixture(sourcePath, previousSchema);
    source.exec('PRAGMA journal_mode=WAL;');
    const binding = createBinding(previousSchema);
    const generationsRoot = path.join(root, 'generations');

    const result = await new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot,
      binding,
    });

    expect(result.transactionId).toBe(binding.transactionId);
    expect(result.requestId).toBe(binding.requestId);
    expect(result.receiptSha256).toBe(binding.receiptSha256);
    expect(result.releaseIdentitySha256).toBe(binding.releaseIdentitySha256);
    expect(result.fromDataSchema).toBe(1);
    expect(result.observedSourceDataSchema).toBe(previousSchema);
    expect(result.toDataSchema).toBe(2);
    expect(result.applicationFromSchema).toBe(previousSchema);
    expect(result.applicationToSchema).toBe(APPLICATION_DATA_SCHEMA_VERSION);
    expect(result.applicationMigrationRegistrySha256).toBe(APPLICATION_MIGRATION_REGISTRY_SHA256);
    expect(result.schemaMappingSha256).toBe(binding.migrationContractSha256);
    expect(result.executionAttemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.ownerAttemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.integrityCheck).toBe('ok');

    const candidatePath = path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId, 'data.sqlite');
    const candidate = new DatabaseSync(candidatePath, { readOnly: true });
    try {
      expect(schemaVersion(candidate)).toBe(APPLICATION_DATA_SCHEMA_VERSION);
      expect(candidate.prepare('PRAGMA integrity_check;').get()).toEqual({ integrity_check: 'ok' });
      expect(candidate.prepare('PRAGMA foreign_key_check;').all()).toEqual([]);
      const provenance = candidate.prepare(
        'SELECT contract_json FROM aion_update_migration_provenance WHERE singleton = 1',
      ).get() as { contract_json: string };
      expect(JSON.parse(provenance.contract_json)).toMatchObject({
        transactionId: binding.transactionId,
        requestId: binding.requestId,
        bindingSha256: createHash('sha256').update(JSON.stringify(binding)).digest('hex'),
        executionAttemptId: result.executionAttemptId,
        migrationOwnerAttemptId: result.ownerAttemptId,
        migrationOwnerProcessId: result.ownerProcessId,
        executorIdentity: result.executorIdentity,
        migrationRegistrySha256: result.applicationMigrationRegistrySha256,
        schemaMappingSha256: result.schemaMappingSha256,
        sourceSchema: 1,
        targetSchema: APPLICATION_DATA_SCHEMA_VERSION,
      });
      expect(candidate.prepare('SELECT id, display_name FROM workspaces WHERE id = ?').get('synthetic-workspace'))
        .toEqual({ id: 'synthetic-workspace', display_name: 'Synthetic workspace' });
      expect(candidate.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
        { key: 'full_bypass.enabled', value: 'true' },
        { key: 'permission.profile', value: '{"mode":"synthetic"}' },
        { key: 'user.theme', value: 'dark' },
      ]);
    } finally {
      candidate.close();
      source.close();
    }

    const previous = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      expect(schemaVersion(previous)).toBe(previousSchema);
      expect(previous.prepare('SELECT id, display_name FROM workspaces WHERE id = ?').get('synthetic-workspace'))
        .toEqual({ id: 'synthetic-workspace', display_name: 'Synthetic workspace' });
      expect(previous.prepare('SELECT key, value FROM settings ORDER BY key').all()).toHaveLength(3);
    } finally {
      previous.close();
    }

    const manifest = JSON.parse(await import('node:fs/promises').then(({ readFile }) =>
      readFile(path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId, 'generation-manifest.json'), 'utf8')));
    expect(manifest.transactionId).toBe(binding.transactionId);
    expect(manifest.candidateDataGenerationId).toBe(binding.candidateDataGenerationId);
    expect(manifest.databaseSha256).toBe(result.databaseSha256);
    expect(manifest.manifestSha256).toBe(result.manifestSha256);
  });

  it('reconciles a durable migration intent after interruption without altering the previous generation', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), 1);
    const binding = createBinding(1);
    const options = { previousDatabase: source, generationsRoot: path.join(root, 'generations'), binding };
    const executor = new TransactionalSqliteDataGenerationExecutor();

    await expect(executor.execute({
      ...options,
      onDurableBoundary: (phase) => {
        if (phase === 'migration-intent') throw new Error('simulated process interruption after durable intent');
      },
    })).rejects.toThrow('simulated process interruption');

    const recovered = await executor.execute(options);
    expect(recovered.applicationToSchema).toBe(APPLICATION_DATA_SCHEMA_VERSION);
    expect(recovered.transactionId).toBe(binding.transactionId);
    expect(schemaVersion(source)).toBe(1);
    source.close();
  });

  it.each(['snapshot-verified', 'migration-applied'] as const)('rejects database substitution after %s', async (boundary) => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), 1);
    const binding = createBinding(1);
    const generationsRoot = path.join(root, 'generations');
    const options = { previousDatabase: source, generationsRoot, binding };
    const executor = new TransactionalSqliteDataGenerationExecutor();
    try {
      await expect(executor.execute({
        ...options,
        onDurableBoundary: (phase) => {
          if (phase === boundary) throw new Error('interrupted');
        },
      })).rejects.toThrow('interrupted');
      const candidate = new DatabaseSync(path.join(generationsRoot, binding.transactionId,
        binding.candidateDataGenerationId, 'data.sqlite'));
      try {
        candidate.prepare('UPDATE settings SET value = ? WHERE key = ?').run('substituted', 'user.theme');
      } finally {
        candidate.close();
      }
      await expect(executor.execute(options)).rejects.toThrow('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
      expect(schemaVersion(source)).toBe(1);
    } finally {
      source.close();
    }
  });

  it('rejects a structurally valid target-schema substitution after migration intent without matching provenance', async () => {
    const root = await makeRoot();
    const sourcePath = path.join(root, 'previous.sqlite');
    const source = createSchemaFixture(sourcePath, 1);
    source.close();
    const binding = createBinding(1);
    const generationsRoot = path.join(root, 'generations');
    const child = await spawnMigrationChild(root, sourcePath, generationsRoot, binding, 'migration-intent');
    const exited = once(child, 'exit');
    try {
      expect(await waitForMigrationChildBoundary(child, 'migration-intent')).toBe(true);
      expect(child.kill('SIGKILL')).toBe(true);
      await exited;
      const candidatePath = path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId, 'data.sqlite');
      const substituted = new SqliteDatabase(candidatePath);
      substituted.close();
      const target = new DatabaseSync(candidatePath, { readOnly: true });
      try {
        expect(schemaVersion(target)).toBe(APPLICATION_DATA_SCHEMA_VERSION);
        expect(target.prepare('PRAGMA integrity_check;').get()).toEqual({ integrity_check: 'ok' });
        expect(target.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'aion_update_migration_provenance'").get())
          .toBeUndefined();
      } finally {
        target.close();
      }
      const previous = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        await expect(new TransactionalSqliteDataGenerationExecutor().execute({
          previousDatabase: previous,
          generationsRoot,
          binding,
        })).rejects.toThrow('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
        expect(schemaVersion(previous)).toBe(1);
      } finally {
        previous.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  it('rejects source writes on the same SQLite connection during snapshot creation', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), 1);
    const binding = createBinding(1);

    await expect(new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding,
      onDurableBoundary: (phase) => {
        if (phase === 'intent') {
          source.prepare('UPDATE settings SET value = ? WHERE key = ?').run('changed-during-snapshot', 'user.theme');
        }
      },
    })).rejects.toThrow('AION_UPDATE_MIGRATION_SOURCE_CHANGED');
    expect(schemaVersion(source)).toBe(1);
    source.close();
  });

  it('does not repeat a completed migration and rejects transaction identity reuse', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION - 1);
    const binding = createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1);
    const options = { previousDatabase: source, generationsRoot: path.join(root, 'generations'), binding };
    const executor = new TransactionalSqliteDataGenerationExecutor();

    const first = await executor.execute(options);
    const replay = await executor.execute(options);
    expect(replay).toEqual(first);

    await expect(executor.execute({
      ...options,
      binding: { ...binding, requestId: randomUUID() },
    })).rejects.toThrow('AION_UPDATE_MIGRATION_TRANSACTION_BINDING_MISMATCH');
    source.close();
  });

  it('coalesces concurrent duplicate migration requests into one generation execution', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION - 1);
    const binding = createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1);
    const executor = new TransactionalSqliteDataGenerationExecutor();
    const phases: TransactionalSqliteMigrationPhase[] = [];
    const options = {
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding,
      onDurableBoundary: (phase: TransactionalSqliteMigrationPhase): void => { phases.push(phase); },
    };

    const [first, duplicate] = await Promise.all([executor.execute(options), executor.execute(options)]);
    expect(duplicate).toEqual(first);
    expect(phases.filter((phase) => phase === 'migration-intent')).toHaveLength(1);
    expect(phases.filter((phase) => phase === 'migration-applied')).toHaveLength(1);
    source.close();
  });

  it('serializes distinct transaction owners sharing one previous data generation across hard process termination', async () => {
    const root = await makeRoot();
    const sourcePath = path.join(root, 'previous.sqlite');
    const source = createSchemaFixture(sourcePath, 1);
    source.close();
    const binding = createBinding(1);
    const competingBinding = createBinding(1, { overrides: { previousDataGenerationId: binding.previousDataGenerationId } });
    const generationsRoot = path.join(root, 'generations');
    const child = await spawnMigrationChild(root, sourcePath, generationsRoot, binding, 'intent');
    const exited = once(child, 'exit');
    try {
      expect(await waitForMigrationChildBoundary(child, 'intent')).toBe(true);
      const contenderSource = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        const executor = new TransactionalSqliteDataGenerationExecutor();
        await expect(executor.execute({
          previousDatabase: contenderSource,
          generationsRoot,
          binding: competingBinding,
        })).rejects.toThrow('AION_UPDATE_MIGRATION_OWNERSHIP_BUSY');
        const created = await readdir(generationsRoot);
        expect(created).not.toContain(competingBinding.transactionId);
        expect(child.kill('SIGKILL')).toBe(true);
        await exited;
        const result = await executor.execute({
          previousDatabase: contenderSource,
          generationsRoot,
          binding: competingBinding,
        });
        expect(result.transactionId).toBe(competingBinding.transactionId);
        expect(result.applicationToSchema).toBe(APPLICATION_DATA_SCHEMA_VERSION);
        expect(schemaVersion(contenderSource)).toBe(1);
      } finally {
        contenderSource.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  it.each(['snapshot-verified', 'migration-intent', 'migration-committed-unpublished', 'migration-applied', 'manifest-published'] as const)(
    'reconciles actual subprocess termination at durable boundary %s without replaying completed migrations', async (boundary) => {
      const root = await makeRoot();
      const sourcePath = path.join(root, 'previous.sqlite');
      const source = createSchemaFixture(sourcePath, 1);
      source.close();
      const binding = createBinding(1);
      const generationsRoot = path.join(root, 'generations');
      const child = await spawnMigrationChild(root, sourcePath, generationsRoot, binding, boundary);
      const exited = once(child, 'exit');
      try {
        const ready = await waitForMigrationChildBoundary(child, boundary);
        expect(ready).toBe(true);
        expect(child.kill('SIGKILL')).toBe(true);
        await exited;

        const statePath = path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId, 'migration-state.json');
        const interrupted = JSON.parse(await readFile(statePath, 'utf8')) as {
          readonly executionAttemptId: string;
          readonly ownerAttemptId: string;
          readonly ownerProcessId: number;
          readonly databaseSha256?: string;
          readonly resultOwnerAttemptId?: string;
          readonly phase: string;
        };
        if (boundary === 'migration-applied' || boundary === 'manifest-published') {
          expect(interrupted.databaseSha256).toMatch(/^[a-f0-9]{64}$/);
        }
        const manifestPath = path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId, 'generation-manifest.json');
        const publishedManifestBeforeRecovery = boundary === 'manifest-published'
          ? await readFile(manifestPath, 'utf8') : undefined;

        const recoveredSource = new DatabaseSync(sourcePath, { readOnly: true });
        try {
          const recovered = await new TransactionalSqliteDataGenerationExecutor().execute({
            previousDatabase: recoveredSource,
            generationsRoot,
            binding,
          });
          expect(recovered.applicationToSchema).toBe(APPLICATION_DATA_SCHEMA_VERSION);
          expect(recovered.executionAttemptId).toBe(interrupted.executionAttemptId);
          const completedState = JSON.parse(await readFile(statePath, 'utf8')) as {
            readonly ownerAttemptId: string;
            readonly resultOwnerAttemptId: string;
            readonly resultOwnerProcessId: number;
          };
          expect(completedState.ownerAttemptId).not.toBe(interrupted.ownerAttemptId);
          expect(recovered.ownerAttemptId).toBe(completedState.resultOwnerAttemptId);
          expect(recovered.ownerProcessId).toBe(completedState.resultOwnerProcessId);
          if (publishedManifestBeforeRecovery !== undefined) {
            expect(await readFile(manifestPath, 'utf8')).toBe(publishedManifestBeforeRecovery);
          }
          if (boundary === 'migration-applied' || boundary === 'manifest-published') {
            expect(recovered.databaseSha256).toBe(interrupted.databaseSha256);
          }
          expect(schemaVersion(recoveredSource)).toBe(1);
        } finally {
          recoveredSource.close();
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    }, 30_000,
  );

  it('fails closed after hard process termination inside SQLite online backup', async () => {
    const root = await makeRoot();
    const sourcePath = path.join(root, 'previous.sqlite');
    const source = createSchemaFixture(sourcePath, 1);
    source.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('synthetic.backup_payload', 'x'.repeat(8 * 1024 * 1024));
    source.close();
    const binding = createBinding(1);
    const generationsRoot = path.join(root, 'generations');
    const child = await spawnMigrationChild(root, sourcePath, generationsRoot, binding, 'backup-progress');
    const exited = once(child, 'exit');
    try {
      expect(await waitForMigrationChildBoundary(child, 'backup-progress')).toBe(true);
      expect(child.kill('SIGKILL')).toBe(true);
      await exited;
      const generationDirectory = path.join(generationsRoot, binding.transactionId, binding.candidateDataGenerationId);
      const partialFiles = (await readdir(generationDirectory)).filter((name) => name.startsWith('.data.sqlite.partial-'));
      expect(partialFiles.length).toBeGreaterThan(0);
      const sourceAfterCrash = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        expect(schemaVersion(sourceAfterCrash)).toBe(1);
        expect(sourceAfterCrash.prepare('SELECT value FROM settings WHERE key = ?').get('synthetic.backup_payload'))
          .toEqual({ value: 'x'.repeat(8 * 1024 * 1024) });
        await expect(new TransactionalSqliteDataGenerationExecutor().execute({
          previousDatabase: sourceAfterCrash,
          generationsRoot,
          binding,
        })).rejects.toThrow('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
      } finally {
        sourceAfterCrash.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  it('reconciles a completed migration when the child process exits before returning its result', async () => {
    const root = await makeRoot();
    const sourcePath = path.join(root, 'previous.sqlite');
    const source = createSchemaFixture(sourcePath, 1);
    source.close();
    const binding = createBinding(1);
    const generationsRoot = path.join(root, 'generations');
    const child = await spawnMigrationChild(root, sourcePath, generationsRoot, binding, 'complete');
    const exited = once(child, 'exit');
    try {
      expect(await waitForMigrationChildBoundary(child, 'complete')).toBe(true);
      expect(child.kill('SIGKILL')).toBe(true);
      await exited;
      const recoveredSource = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        const recovered = await new TransactionalSqliteDataGenerationExecutor().execute({
          previousDatabase: recoveredSource,
          generationsRoot,
          binding,
        });
        expect(recovered.applicationToSchema).toBe(APPLICATION_DATA_SCHEMA_VERSION);
        expect(recovered.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(schemaVersion(recoveredSource)).toBe(1);
      } finally {
        recoveredSource.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  it('rejects source schema and unsupported target mismatches before creating a generation', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION - 1);
    const executor = new TransactionalSqliteDataGenerationExecutor();
    const generationsRoot = path.join(root, 'generations');

    await expect(executor.execute({
      previousDatabase: source,
      generationsRoot,
      binding: createBinding(APPLICATION_DATA_SCHEMA_VERSION - 2),
    })).rejects.toThrow('AION_UPDATE_MIGRATION_SOURCE_SCHEMA_MISMATCH');
    await expect(executor.execute({
      previousDatabase: source,
      generationsRoot,
      binding: createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1, { applicationToSchema: APPLICATION_DATA_SCHEMA_VERSION + 1 }),
    })).rejects.toThrow('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_UNSUPPORTED');
    source.close();
  });

  it('requires an explicit V3-to-application schema map bound to the signed migration digest and registry', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION - 1);
    const generationsRoot = path.join(root, 'generations');
    const base = createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1);
    const digestMismatch: TransactionalSqliteMigrationBinding = {
      ...base,
      schemaMapping: { ...base.schemaMapping, applicationToMigrationId: APPLICATION_MIGRATIONS.at(-2)!.id },
    };
    const wrongRegistryMap = { ...base.schemaMapping, applicationMigrationRegistrySha256: '0'.repeat(64) };
    const wrongRegistry: TransactionalSqliteMigrationBinding = {
      ...base,
      schemaMapping: wrongRegistryMap,
      migrationContractSha256: mappingDigest(wrongRegistryMap),
    };

    try {
      await expect(new TransactionalSqliteDataGenerationExecutor().execute({
        previousDatabase: source, generationsRoot, binding: digestMismatch,
      })).rejects.toThrow('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_DIGEST_MISMATCH');
      await expect(new TransactionalSqliteDataGenerationExecutor().execute({
        previousDatabase: source, generationsRoot, binding: wrongRegistry,
      })).rejects.toThrow('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_UNSUPPORTED');
      await expect(readdir(generationsRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      source.close();
    }
  });

  it('rejects a source whose application migration identity is unsupported before creating a generation', async () => {
    const root = await makeRoot();
    const generationsRoot = path.join(root, 'generations');
    const sourcePath = path.join(root, 'unsupported.sqlite');
    const source = new DatabaseSync(sourcePath);
    source.exec('CREATE TABLE malformed (value TEXT);');
    const databasePath = path.join(root, 'generations', 'corrupt.sqlite');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(generationsRoot, { recursive: true }));
    const corrupt = new DatabaseSync(databasePath);
    corrupt.exec('CREATE TABLE malformed (value TEXT);');
    corrupt.close();

    // A database with no recorded application migrations is rejected before a snapshot is made.
    await expect(new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot,
      binding: createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1),
    })).rejects.toThrow('AION_UPDATE_MIGRATION_SOURCE_SCHEMA_MISMATCH');
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(generationsRoot))).toEqual(['corrupt.sqlite']);
    source.close();
  });

  it('rejects a non-prefix migration ledger instead of inferring schema from its highest number', async () => {
    const root = await makeRoot();
    const source = new DatabaseSync(path.join(root, 'non-prefix.sqlite'));
    source.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY NOT NULL); INSERT INTO schema_migrations (id) VALUES ('001_initial'), ('026_goal_events');");
    await expect(new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding: createBinding(APPLICATION_DATA_SCHEMA_VERSION),
    })).rejects.toThrow('AION_UPDATE_MIGRATION_SCHEMA_INVALID');
    source.close();
  });

  it('records migration failure without publishing a candidate generation result', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION - 1, true);
    const binding = createBinding(APPLICATION_DATA_SCHEMA_VERSION - 1);
    const executor = new TransactionalSqliteDataGenerationExecutor();

    await expect(executor.execute({
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding,
    })).rejects.toThrow('AION_UPDATE_MIGRATION_FAILED');
    await expect(executor.execute({
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding,
    })).rejects.toThrow('AION_UPDATE_MIGRATION_FAILED');
    expect(schemaVersion(source)).toBe(APPLICATION_DATA_SCHEMA_VERSION - 1);
    source.close();
  });

  it('supports a same-schema generation without applying an older or unsupported migration', async () => {
    const root = await makeRoot();
    const source = createSchemaFixture(path.join(root, 'previous.sqlite'), APPLICATION_DATA_SCHEMA_VERSION);
    const binding = createBinding(APPLICATION_DATA_SCHEMA_VERSION);
    const result = await new TransactionalSqliteDataGenerationExecutor().execute({
      previousDatabase: source,
      generationsRoot: path.join(root, 'generations'),
      binding,
    });
    expect(result.applicationFromSchema).toBe(result.applicationToSchema);
    expect(result.integrityCheck).toBe('ok');
    source.close();
  });
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-transaction-data-generation-'));
  temporaryRoots.push(root);
  return root;
}

function createSchemaFixture(filename: string, schemaVersion: number, conflictingFinalMigration = false): DatabaseSync {
  const database = new DatabaseSync(filename);
  configureGoalContractConnection(database);
  database.exec('PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations (id TEXT PRIMARY KEY NOT NULL);');
  for (const migration of APPLICATION_MIGRATIONS.slice(0, schemaVersion)) {
    database.exec('BEGIN;');
    try {
      database.exec(migration.sql);
      database.prepare('INSERT INTO schema_migrations (id) VALUES (?)').run(migration.id);
      database.exec('COMMIT;');
    } catch (error) {
      database.exec('ROLLBACK;');
      database.close();
      throw error;
    }
  }
  database.prepare('INSERT INTO workspaces (id, display_name, root_path, real_root_path, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('synthetic-workspace', 'Synthetic workspace', path.resolve(path.dirname(filename), 'workspace'),
      path.resolve(path.dirname(filename), 'workspace'), '2026-12-29T00:00:00.000Z');
  database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('user.theme', 'dark');
  database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('permission.profile', '{"mode":"synthetic"}');
  database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('full_bypass.enabled', 'true');
  if (conflictingFinalMigration) database.exec('CREATE TABLE goal_commit_events (legacy_fixture TEXT);');
  return database;
}

function createBinding(applicationFromSchema: number, options: {
  readonly applicationToSchema?: number;
  readonly v3FromDataSchema?: number;
  readonly v3ToDataSchema?: number;
  readonly overrides?: Partial<Omit<TransactionalSqliteMigrationBinding, 'schemaMapping' | 'migrationContractSha256'>>;
} = {}): TransactionalSqliteMigrationBinding {
  const applicationToSchema = options.applicationToSchema ?? APPLICATION_DATA_SCHEMA_VERSION;
  const mapping: TransactionalSqliteApplicationSchemaMappingV1 = {
    version: 1,
    v3FromDataSchema: options.v3FromDataSchema ?? 1,
    v3ToDataSchema: options.v3ToDataSchema ?? 2,
    applicationFromMigrationId: migrationIdForSchema(applicationFromSchema),
    applicationToMigrationId: migrationIdForSchema(applicationToSchema),
    applicationMigrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
    runtimeBuildIdentitySha256: 'f'.repeat(64),
    strategy: 'dual-read-then-commit',
  };
  const migrationContractSha256 = mappingDigest(mapping);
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
    migrationContractSha256,
    schemaMapping: mapping,
    fromDataSchema: mapping.v3FromDataSchema,
    toDataSchema: mapping.v3ToDataSchema,
    previousDataGenerationId: randomUUID(),
    candidateDataGenerationId: randomUUID(),
    strategy: mapping.strategy,
    ...options.overrides,
  };
}

function mappingDigest(mapping: TransactionalSqliteApplicationSchemaMappingV1): string {
  return createHash('sha256').update(JSON.stringify(mapping), 'utf8').digest('hex');
}

function migrationIdForSchema(schema: number): string {
  return APPLICATION_MIGRATIONS[schema - 1]?.id ?? `999_unsupported_${schema}`;
}

async function spawnMigrationChild(root: string, sourcePath: string, generationsRoot: string,
  binding: TransactionalSqliteMigrationBinding,
  boundary: 'backup-progress' | 'intent' | 'snapshot-verified' | 'migration-intent' | 'migration-committed-unpublished'
    | 'migration-applied' | 'manifest-published' | 'complete'): Promise<ChildProcessWithoutNullStreams> {
  const desktopRequire = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
  const esbuild = desktopRequire('esbuild') as { build(options: Record<string, unknown>): Promise<unknown> };
  const executorBundle = path.join(root, 'transactional-data-generation-child.mjs');
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL('./transactional-data-generation.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile: executorBundle,
    external: ['node:*'],
    banner: { js: "import { createRequire as __aionCreateRequire } from 'node:module'; const require = __aionCreateRequire(import.meta.url);" },
  });
  const executorModuleUrl = pathToFileURL(executorBundle).href;
  const boundaryHook = boundary === 'backup-progress'
    ? "onBackupProgress: () => { process.stdout.write('AION_MIGRATION_BOUNDARY_REACHED\\\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }"
    : `onDurableBoundary: async (phase) => { if (phase === ${JSON.stringify(boundary)}) { process.stdout.write('AION_MIGRATION_BOUNDARY_REACHED\\\\n'); await new Promise((resolve) => process.stdin.once('data', resolve)); } }`;
  const childSource = [
    "import { DatabaseSync } from 'node:sqlite';",
    `const { TransactionalSqliteDataGenerationExecutor } = await import(${JSON.stringify(executorModuleUrl)});`,
    `const source = new DatabaseSync(${JSON.stringify(sourcePath)}, { readOnly: true });`,
    `await new TransactionalSqliteDataGenerationExecutor().execute({ previousDatabase: source, generationsRoot: ${JSON.stringify(generationsRoot)}, binding: ${JSON.stringify(binding)}, ${boundaryHook} });`,
  ].join('\n');
  return spawn(process.execPath, ['--input-type=module', '-e', childSource], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function waitForMigrationChildBoundary(child: ReturnType<typeof spawn>, boundary: string): Promise<boolean> {
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { output += chunk; });
  child.stderr.on('data', (chunk: string) => { errors += chunk; });
  const outcome = await Promise.race([
    once(child.stdout, 'data').then(() => 'stdout'),
    once(child, 'exit').then(([code, signal]) => `exit:${String(code)}:${String(signal)}`),
    new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
  ]);
  if (outcome === 'timeout') throw new Error(`Migration child timed out before ${boundary} boundary`);
  if (outcome !== 'stdout') throw new Error(`Migration child failed before ${boundary} boundary (${outcome}): ${errors}`);
  // The child writes only this fixed marker after its durable state publication.
  await new Promise((resolve) => setImmediate(resolve));
  if (!output.includes('AION_MIGRATION_BOUNDARY_REACHED')) throw new Error(`Migration child did not report ${boundary}: ${errors}`);
  return true;
}

function schemaVersion(database: DatabaseSync): number {
  const rows = database.prepare('SELECT id FROM schema_migrations').all() as unknown as Array<{ id: string }>;
  return rows.reduce((highest, row) => Math.max(highest, Number(/^(\d{3})/.exec(row.id)?.[1] ?? 0)), 0);
}
