import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { APPLICATION_DATA_SCHEMA_VERSION, APPLICATION_MIGRATIONS, SqliteDatabase, type SqliteMigrationProvenance } from './database.js';

const STATE_FILE = 'migration-state.json';
const DATABASE_FILE = 'data.sqlite';
const PARTIAL_DATABASE_PREFIX = '.data.sqlite.partial-';
const MIGRATION_STATE_SCHEMA = 3;
export const APPLICATION_MIGRATION_REGISTRY_SHA256 = sha256(canonicalJson(APPLICATION_MIGRATIONS));
const EXECUTOR_IDENTITY = `aion-storage.sqlite-application-migrations/v1/${APPLICATION_MIGRATION_REGISTRY_SHA256}`;
const activeGenerations = new Map<string, { bindingSha256: string; promise: Promise<TransactionalDataGenerationResult> }>();

export interface TransactionalSqliteMigrationBinding {
  readonly transactionId: string;
  readonly requestId: string;
  readonly callerSid: string;
  readonly receiptSha256: string;
  readonly authorityIdentitySha256: string;
  readonly releaseIdentitySha256: string;
  readonly sourceCommit: string;
  readonly packageSha256: string;
  readonly runtimeBuildIdentitySha256: string;
  readonly migrationContractSha256: string;
  readonly packageSizeBytes: number;
  readonly nativeExecutionAttemptId: string;
  readonly nativeOwnerAttemptId: string;
  /** Explicitly maps the signed V3 schema namespace to this application's migration registry. */
  readonly schemaMapping: TransactionalSqliteApplicationSchemaMappingV1;
  readonly fromDataSchema: number;
  readonly toDataSchema: number;
  readonly previousDataGenerationId: string;
  readonly candidateDataGenerationId: string;
  readonly strategy: 'manual-bootstrap' | 'dual-read-then-commit';
}

export interface TransactionalSqliteApplicationSchemaMappingV1 {
  readonly version: 1;
  readonly v3FromDataSchema: number;
  readonly v3ToDataSchema: number;
  readonly applicationFromMigrationId: string;
  readonly applicationToMigrationId: string;
  readonly applicationMigrationRegistrySha256: string;
  readonly runtimeBuildIdentitySha256: string;
  readonly strategy: 'manual-bootstrap' | 'dual-read-then-commit';
}

export interface TransactionalSqliteMigrationOptions {
  /** The application's already-open canonical connection, read by SQLite's online backup API. */
  readonly previousDatabase: DatabaseSync;
  /** Service/application-owned directory that contains transaction-owned data generations. */
  readonly generationsRoot: string;
  readonly binding: TransactionalSqliteMigrationBinding;
  /** Test/diagnostic observation after a durable phase publication. It must not mutate generation files. */
  readonly onDurableBoundary?: (phase: TransactionalSqliteMigrationPhase) => void | Promise<void>;
  /** Test-only crash injection at the native SQLite online-backup progress boundary. */
  readonly onBackupProgress?: (progress: { readonly totalPages: number; readonly remainingPages: number }) => void;
}

export type TransactionalSqliteMigrationPhase = 'intent' | 'snapshot-verified' | 'migration-intent' | 'migration-applied' | 'migration-committed-unpublished' | 'manifest-published' | 'complete' | 'failed';

export interface TransactionalDataGenerationResult {
  readonly executorIdentity: string;
  readonly executionAttemptId: string;
  readonly ownerAttemptId: string;
  readonly ownerProcessId: number;
  readonly migrationOwnerAttemptId?: string;
  readonly migrationOwnerProcessId?: number;
  readonly resultOwnerAttemptId?: string;
  readonly resultOwnerProcessId?: number;
  readonly applicationMigrationRegistrySha256: string;
  readonly schemaMappingSha256: string;
  readonly applicationFromSchema: number;
  readonly applicationToSchema: number;
  readonly transactionId: string;
  readonly requestId: string;
  readonly callerSid: string;
  readonly receiptSha256: string;
  readonly authorityIdentitySha256: string;
  readonly releaseIdentitySha256: string;
  readonly sourceCommit: string;
  readonly packageSha256: string;
  readonly packageSizeBytes: number;
  readonly nativeExecutionAttemptId: string;
  readonly nativeOwnerAttemptId: string;
  readonly runtimeBuildIdentitySha256: string;
  readonly migrationContractSha256: string;
  readonly previousDataGenerationId: string;
  readonly candidateDataGenerationId: string;
  readonly fromDataSchema: number;
  readonly toDataSchema: number;
  readonly observedSourceDataSchema: number;
  readonly databaseFilename: typeof DATABASE_FILE;
  readonly databaseSha256: string;
  readonly databaseSizeBytes: number;
  readonly integrityCheck: 'ok';
  readonly manifestSha256: string;
}

interface PersistedMigrationState {
  readonly schemaVersion: typeof MIGRATION_STATE_SCHEMA;
  readonly phase: TransactionalSqliteMigrationPhase;
  readonly executorIdentity: typeof EXECUTOR_IDENTITY;
  /** Stable identity for this transaction-owned migration, retained across recovery. */
  readonly executionAttemptId: string;
  /** Per-process owner attempt, replaced only after the OS lock is reacquired. */
  readonly ownerAttemptId: string;
  readonly ownerProcessId: number;
  readonly migrationOwnerAttemptId?: string;
  readonly migrationOwnerProcessId?: number;
  readonly resultOwnerAttemptId?: string;
  readonly resultOwnerProcessId?: number;
  readonly bindingSha256: string;
  readonly binding: TransactionalSqliteMigrationBinding;
  readonly observedSourceDataSchema: number;
  readonly candidateDataSchema?: number;
  readonly databaseSha256?: string;
  readonly databaseSizeBytes?: number;
  readonly manifestSha256?: string;
  readonly failureCode?: string;
}

/**
 * Creates a transaction-owned SQLite generation using the exact online backup
 * mechanism used by SqliteBackupService, then migrates that copy by opening it
 * through SqliteDatabase. The previous connection is never opened for writes.
 *
 * This component does not authorize or commit an update. Until the native
 * service journal consumes and verifies this result, production migration
 * execution must remain fail-closed.
 */
export class TransactionalSqliteDataGenerationExecutor {
  public async execute(options: TransactionalSqliteMigrationOptions): Promise<TransactionalDataGenerationResult> {
    const binding = validateBinding(options.binding);
    const bindingSha256 = sha256(canonicalJson(binding));
    const key = [path.resolve(options.generationsRoot), binding.transactionId, binding.candidateDataGenerationId].join('|');
    const active = activeGenerations.get(key);
    if (active !== undefined) {
      if (active.bindingSha256 !== bindingSha256) throw migrationRefusal('AION_UPDATE_MIGRATION_TRANSACTION_BINDING_MISMATCH');
      return active.promise;
    }
    const promise = Promise.resolve().then(() => this.executeExclusive(options, binding, bindingSha256));
    activeGenerations.set(key, { bindingSha256, promise });
    const clear = (): void => {
      if (activeGenerations.get(key)?.promise === promise) activeGenerations.delete(key);
    };
    void promise.then(clear, clear);
    return promise;
  }

  /**
   * Read-only native-journal reconciliation. It never resumes or repeats a migration.
   * Only a durably completed storage state with a matching database and manifest is returned.
   */
  public async reconcile(options: TransactionalSqliteMigrationOptions): Promise<TransactionalDataGenerationResult> {
    const binding = validateBinding(options.binding);
    const bindingSha256 = sha256(canonicalJson(binding));
    const mapping = validateSchemaMapping(binding);
    const sourceSchema = readDataSchemaVersion(options.previousDatabase);
    if (sourceSchema !== mapping.applicationFromSchema) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_SCHEMA_MISMATCH');
    }
    if (integrityCheck(options.previousDatabase) !== 'ok') {
      throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_INTEGRITY_FAILED');
    }
    const generationsRoot = await resolveExistingGenerationsRoot(options.generationsRoot);
    const { generationDirectory, statePath } = await resolveExistingGenerationDirectory(
      generationsRoot, binding.transactionId, binding.candidateDataGenerationId,
    );
    const stateInfo = await lstat(statePath);
    if (!stateInfo.isFile() || stateInfo.isSymbolicLink() || stateInfo.nlink !== 1) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
    }
    const ownershipPath = path.join(generationsRoot, '.migration-owner-' + sha256(binding.previousDataGenerationId) + '.sqlite');
    if (!(await exists(ownershipPath))) throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
    const ownership = await acquireMigrationOwnership(generationsRoot, binding.previousDataGenerationId);
    try {
      const state = await readState(statePath);
      if (state === null) throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
      requireMatchingState(state, binding, bindingSha256, sourceSchema);
      if (state.phase !== 'complete') throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
      return await verifyCompletedGeneration(generationDirectory, state);
    } finally {
      ownership.close();
    }
  }

  private async executeExclusive(options: TransactionalSqliteMigrationOptions,
    binding: TransactionalSqliteMigrationBinding, bindingSha256: string): Promise<TransactionalDataGenerationResult> {
    const mapping = validateSchemaMapping(binding);
    const sourceSchema = readDataSchemaVersion(options.previousDatabase);
    if (sourceSchema !== mapping.applicationFromSchema) throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_SCHEMA_MISMATCH');
    if (mapping.applicationToSchema !== APPLICATION_DATA_SCHEMA_VERSION || sourceSchema > mapping.applicationToSchema) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_TARGET_SCHEMA_UNSUPPORTED');
    }
    if (integrityCheck(options.previousDatabase) !== 'ok') throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_INTEGRITY_FAILED');

    const sourceDataVersion = readDataVersion(options.previousDatabase);
    const sourceTotalChanges = readTotalChanges(options.previousDatabase);
    const generationsRoot = await resolveGenerationsRoot(options.generationsRoot);
    // The lock is keyed by the previous data generation, not the transaction id,
    // so distinct transactions cannot concurrently fork and migrate the same base.
    // SQLite releases this OS-backed lock on process death. Never reclaim by PID or age.
    const ownership = await acquireMigrationOwnership(generationsRoot, binding.previousDataGenerationId);
    try {
      const { generationDirectory, statePath } = await resolveGenerationDirectory(
        generationsRoot, binding.transactionId, binding.candidateDataGenerationId,
      );
      return await this.executeOwned(options, binding, bindingSha256, sourceSchema,
        mapping, sourceDataVersion, sourceTotalChanges, generationDirectory, statePath);
    } finally {
      ownership.close();
    }
  }

  private async executeOwned(options: TransactionalSqliteMigrationOptions,
    binding: TransactionalSqliteMigrationBinding, bindingSha256: string, sourceSchema: number,
    mapping: ValidatedApplicationSchemaMapping,
    sourceDataVersion: number, sourceTotalChanges: number, generationDirectory: string,
    statePath: string): Promise<TransactionalDataGenerationResult> {
    let state = await readState(statePath);

    if (state === null) {
      if (await directoryHasUnclaimedContents(generationDirectory)) {
        throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
      }
      state = makeState('intent', binding, bindingSha256, sourceSchema);
      await writeState(statePath, state);
      await options.onDurableBoundary?.('intent');
      state = await createOrReconcileSnapshot(options.previousDatabase, generationDirectory, state, sourceDataVersion,
        sourceTotalChanges, options.onBackupProgress);
      await writeState(statePath, state);
      await options.onDurableBoundary?.('snapshot-verified');
    } else {
      requireMatchingState(state, binding, bindingSha256, sourceSchema);
      if (state.phase === 'failed') throw migrationRefusal(state.failureCode ?? 'AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
      if (state.phase === 'complete') return verifyCompletedGeneration(generationDirectory, state);
      state = { ...state, ownerAttemptId: randomUUID(), ownerProcessId: process.pid };
      await writeState(statePath, state);
      state = await reconcileExistingSnapshot(generationDirectory, state);
      await writeState(statePath, state);
    }

    if (state.phase === 'intent') {
      state = await reconcileExistingSnapshot(generationDirectory, state);
      await writeState(statePath, state);
    }
    if (state.phase !== 'snapshot-verified' && state.phase !== 'migration-intent' && state.phase !== 'migration-applied') {
      throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
    }

    const beforeMigration = await inspectDatabase(path.join(generationDirectory, DATABASE_FILE));
    if (beforeMigration.integrityCheck !== 'ok' || beforeMigration.schemaVersion < mapping.applicationFromSchema
      || beforeMigration.schemaVersion > mapping.applicationToSchema) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
    }

    if (state.phase === 'snapshot-verified') {
      state = {
        ...state,
        phase: 'migration-intent',
        migrationOwnerAttemptId: state.ownerAttemptId,
        migrationOwnerProcessId: state.ownerProcessId,
      };
      await writeState(statePath, state);
      await options.onDurableBoundary?.('migration-intent');
    }

    if (state.phase !== 'migration-applied') {
      try {
        // SqliteDatabase applies the authoritative ordered migration registry and
        // consults schema_migrations before every operation during recovery.
        const migrationOwnerAttemptId = state.migrationOwnerAttemptId;
        const migrationOwnerProcessId = state.migrationOwnerProcessId;
        if (!isCanonicalUuid(migrationOwnerAttemptId) || !Number.isSafeInteger(migrationOwnerProcessId) || migrationOwnerProcessId! <= 0) {
          throw migrationRefusal('AION_UPDATE_MIGRATION_JOURNAL_INVALID');
        }
        const candidate = new SqliteDatabase(path.join(generationDirectory, DATABASE_FILE), {
          migrationProvenance: {
            transactionId: binding.transactionId,
            requestId: binding.requestId,
            bindingSha256,
            executionAttemptId: state.executionAttemptId,
            migrationOwnerAttemptId,
            migrationOwnerProcessId: migrationOwnerProcessId!,
            executorIdentity: EXECUTOR_IDENTITY,
            migrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
            schemaMappingSha256: mapping.mappingSha256,
            sourceSchema,
            targetSchema: mapping.applicationToSchema,
          },
        });
        try {
          candidate.connection.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } finally {
          candidate.close();
        }
      } catch {
        await writeState(statePath, { ...state, phase: 'failed', failureCode: 'AION_UPDATE_MIGRATION_FAILED' });
        throw migrationRefusal('AION_UPDATE_MIGRATION_FAILED');
      }
    }

    const afterMigration = await inspectDatabase(path.join(generationDirectory, DATABASE_FILE));
    if (afterMigration.integrityCheck !== 'ok' || afterMigration.schemaVersion !== mapping.applicationToSchema) {
      await writeState(statePath, { ...state, phase: 'failed', failureCode: 'AION_UPDATE_MIGRATION_RESULT_INVALID' });
      throw migrationRefusal('AION_UPDATE_MIGRATION_RESULT_INVALID');
    }
    await options.onDurableBoundary?.('migration-committed-unpublished');
    state = {
      ...state,
      phase: 'migration-applied',
      candidateDataSchema: afterMigration.schemaVersion,
      databaseSha256: afterMigration.databaseSha256,
      databaseSizeBytes: afterMigration.databaseSizeBytes,
      resultOwnerAttemptId: state.migrationOwnerAttemptId ?? state.ownerAttemptId,
      resultOwnerProcessId: state.migrationOwnerProcessId ?? state.ownerProcessId,
    };
    await writeState(statePath, state);
    await options.onDurableBoundary?.('migration-applied');

    const manifest = buildResultManifest(binding, mapping, sourceSchema, afterMigration,
      state.executionAttemptId, state.resultOwnerAttemptId ?? state.ownerAttemptId,
      state.resultOwnerProcessId ?? state.ownerProcessId);
    const manifestSha256 = sha256(canonicalJson(manifest));
    const manifestPath = path.join(generationDirectory, 'generation-manifest.json');
    const manifestText = canonicalJson({ ...manifest, manifestSha256 }) + '\n';
    try {
      const handle = await open(manifestPath, 'wx');
      try {
        await handle.writeFile(manifestText, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error: unknown) {
      if (!isCode(error, 'EEXIST')) throw error;
    }
    if (await readFile(manifestPath, 'utf8') !== manifestText) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
    }
    await options.onDurableBoundary?.('manifest-published');
    const completed: PersistedMigrationState = {
      ...state,
      phase: 'complete',
      candidateDataSchema: afterMigration.schemaVersion,
      databaseSha256: afterMigration.databaseSha256,
      databaseSizeBytes: afterMigration.databaseSizeBytes,
      manifestSha256,
    };
    await writeState(statePath, completed);
    await options.onDurableBoundary?.('complete');
    return verifyCompletedGeneration(generationDirectory, completed);
  }
}

async function acquireMigrationOwnership(generationsRoot: string, previousDataGenerationId: string): Promise<DatabaseSync> {
  const ownershipKey = sha256(previousDataGenerationId);
  const filename = path.join(generationsRoot, `.migration-owner-${ownershipKey}.sqlite`);
  if (await exists(filename)) {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
    }
  }
  const ownership = new DatabaseSync(filename);
  try {
    ownership.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
    return ownership;
  } catch (error: unknown) {
    ownership.close();
    if (typeof error === 'object' && error !== null && 'errcode' in error
      && typeof error.errcode === 'number' && (error.errcode & 255) === 5) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_OWNERSHIP_BUSY');
    }
    throw error;
  }
}

function validateBinding(value: TransactionalSqliteMigrationBinding): TransactionalSqliteMigrationBinding {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const identifier = /^[A-Za-z0-9._-]{1,128}$/;
  const digest = /^[0-9a-f]{64}$/;
  const expectedFields = ['authorityIdentitySha256', 'candidateDataGenerationId', 'callerSid', 'fromDataSchema',
    'migrationContractSha256', 'nativeExecutionAttemptId', 'nativeOwnerAttemptId', 'packageSha256', 'packageSizeBytes', 'previousDataGenerationId', 'receiptSha256', 'releaseIdentitySha256',
    'requestId', 'runtimeBuildIdentitySha256', 'schemaMapping', 'sourceCommit', 'strategy', 'toDataSchema', 'transactionId'];
  if (!uuid.test(value.transactionId) || !identifier.test(value.requestId) || !uuid.test(value.previousDataGenerationId)
    || !uuid.test(value.candidateDataGenerationId) || !uuid.test(value.nativeExecutionAttemptId) || !uuid.test(value.nativeOwnerAttemptId)
    || value.previousDataGenerationId === value.candidateDataGenerationId
    || !/^S-1-(?:[0-9]+-){1,14}[0-9]+$/.test(value.callerSid)
    || !digest.test(value.receiptSha256) || !digest.test(value.authorityIdentitySha256)
    || !digest.test(value.releaseIdentitySha256) || !digest.test(value.packageSha256)
    || !Number.isSafeInteger(value.packageSizeBytes) || value.packageSizeBytes <= 0 || value.packageSizeBytes > 2_147_483_648
    || !digest.test(value.runtimeBuildIdentitySha256) || !digest.test(value.migrationContractSha256)
    || Object.keys(value).sort().join('|') !== expectedFields.sort().join('|')
    || !/^[a-f0-9]{40}$/.test(value.sourceCommit) || !Number.isSafeInteger(value.fromDataSchema)
    || !Number.isSafeInteger(value.toDataSchema) || value.fromDataSchema < 1 || value.toDataSchema <= value.fromDataSchema) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_BINDING_INVALID');
  }
  if (value.strategy !== 'dual-read-then-commit') throw migrationRefusal('AION_UPDATE_MIGRATION_MANUAL_BOOTSTRAP_REQUIRED');
  validateSchemaMapping(value);
  return value;
}

interface ValidatedApplicationSchemaMapping {
  readonly applicationFromSchema: number;
  readonly applicationToSchema: number;
  readonly mappingSha256: string;
}

function validateSchemaMapping(binding: TransactionalSqliteMigrationBinding): ValidatedApplicationSchemaMapping {
  const mapping = binding.schemaMapping as TransactionalSqliteApplicationSchemaMappingV1 | undefined;
  const expectedKeys = ['applicationFromMigrationId', 'applicationMigrationRegistrySha256', 'applicationToMigrationId',
    'runtimeBuildIdentitySha256', 'strategy', 'v3FromDataSchema', 'v3ToDataSchema', 'version'];
  if (mapping === undefined || mapping === null || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.keys(mapping).sort().join('|') !== expectedKeys.sort().join('|')
    || mapping.version !== 1 || mapping.v3FromDataSchema !== binding.fromDataSchema
    || mapping.v3ToDataSchema !== binding.toDataSchema || mapping.strategy !== binding.strategy
    || !/^[a-f0-9]{64}$/.test(mapping.applicationMigrationRegistrySha256)
    || mapping.runtimeBuildIdentitySha256 !== binding.runtimeBuildIdentitySha256
    || !/^[a-f0-9]{64}$/.test(mapping.runtimeBuildIdentitySha256)
    || !/^[0-9]{3}_[a-z0-9_]+$/.test(mapping.applicationFromMigrationId)
    || !/^[0-9]{3}_[a-z0-9_]+$/.test(mapping.applicationToMigrationId)) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_INVALID');
  }
  const mappingSha256 = sha256(canonicalJson(mapping));
  if (mappingSha256 !== binding.migrationContractSha256) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_DIGEST_MISMATCH');
  }
  if (mapping.applicationMigrationRegistrySha256 !== APPLICATION_MIGRATION_REGISTRY_SHA256) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_UNSUPPORTED');
  }
  const applicationFromSchema = applicationSchemaForMigration(mapping.applicationFromMigrationId);
  const applicationToSchema = applicationSchemaForMigration(mapping.applicationToMigrationId);
  if (applicationFromSchema === null || applicationToSchema === null || applicationFromSchema > applicationToSchema
    || applicationToSchema !== APPLICATION_DATA_SCHEMA_VERSION) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_MAPPING_UNSUPPORTED');
  }
  return { applicationFromSchema, applicationToSchema, mappingSha256 };
}

function applicationSchemaForMigration(migrationId: string): number | null {
  const index = APPLICATION_MIGRATIONS.findIndex((migration) => migration.id === migrationId);
  if (index < 0) return null;
  const match = /^([0-9]{3})_/.exec(APPLICATION_MIGRATIONS[index]!.id);
  if (match === null || Number(match[1]) !== index + 1) return null;
  return Number(match[1]);
}

async function resolveGenerationsRoot(rootInput: string): Promise<string> {
  if (!path.isAbsolute(rootInput)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  await mkdir(rootInput, { recursive: true });
  const rootInfo = await lstat(rootInput);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  return realpath(rootInput);
}

async function resolveExistingGenerationsRoot(rootInput: string): Promise<string> {
  if (!path.isAbsolute(rootInput)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const rootInfo = await lstat(rootInput);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  return realpath(rootInput);
}

async function resolveExistingGenerationDirectory(root: string, transactionId: string, generationId: string): Promise<{
  generationDirectory: string;
  statePath: string;
}> {
  const transactionDirectory = path.join(root, transactionId);
  const transactionInfo = await lstat(transactionDirectory);
  if (!transactionInfo.isDirectory() || transactionInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const canonicalTransaction = await realpath(transactionDirectory);
  if (!isChildPath(root, canonicalTransaction)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const generationDirectory = path.join(canonicalTransaction, generationId);
  const generationInfo = await lstat(generationDirectory);
  if (!generationInfo.isDirectory() || generationInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const canonicalGeneration = await realpath(generationDirectory);
  if (!isChildPath(root, canonicalGeneration)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  return { generationDirectory: canonicalGeneration, statePath: path.join(canonicalGeneration, STATE_FILE) };
}

async function resolveGenerationDirectory(root: string, transactionId: string, generationId: string): Promise<{
  generationDirectory: string;
  statePath: string;
}> {
  const transactionDirectory = path.join(root, transactionId);
  try { await mkdir(transactionDirectory); } catch (error) {
    if (!isCode(error, 'EEXIST')) throw error;
  }
  const transactionInfo = await lstat(transactionDirectory);
  if (!transactionInfo.isDirectory() || transactionInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const canonicalTransaction = await realpath(transactionDirectory);
  if (!isChildPath(root, canonicalTransaction)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const generationDirectory = path.join(canonicalTransaction, generationId);
  try { await mkdir(generationDirectory); } catch (error) {
    if (!isCode(error, 'EEXIST')) throw error;
  }
  const generationInfo = await lstat(generationDirectory);
  if (!generationInfo.isDirectory() || generationInfo.isSymbolicLink()) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  const canonicalGeneration = await realpath(generationDirectory);
  if (!isChildPath(root, canonicalGeneration)) throw migrationRefusal('AION_UPDATE_MIGRATION_PATH_INVALID');
  return { generationDirectory: canonicalGeneration, statePath: path.join(canonicalGeneration, STATE_FILE) };
}

async function createOrReconcileSnapshot(source: DatabaseSync, directory: string, state: PersistedMigrationState,
  initialDataVersion: number, initialTotalChanges: number,
  onBackupProgress?: (progress: { readonly totalPages: number; readonly remainingPages: number }) => void): Promise<PersistedMigrationState> {
  const finalPath = path.join(directory, DATABASE_FILE);
  const partialPath = path.join(directory, PARTIAL_DATABASE_PREFIX + randomUUID() + '.sqlite');
  if (await exists(finalPath)) return reconcileExistingSnapshot(directory, state);
  if ((await readdir(directory)).some((name) => name.startsWith(PARTIAL_DATABASE_PREFIX))) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
  }

  await backup(source, partialPath, { progress: onBackupProgress });
  const sourceSchemaAfter = readDataSchemaVersion(source);
  if (sourceSchemaAfter !== state.observedSourceDataSchema || readDataVersion(source) !== initialDataVersion
    || readTotalChanges(source) !== initialTotalChanges) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_CHANGED');
  }
  const snapshot = await inspectDatabase(partialPath);
  if (snapshot.integrityCheck !== 'ok' || snapshot.schemaVersion !== state.observedSourceDataSchema) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SNAPSHOT_INVALID');
  }
  await rename(partialPath, finalPath);
  const finalSnapshot = await inspectDatabase(finalPath);
  return {
    ...state,
    phase: 'snapshot-verified',
    databaseSha256: finalSnapshot.databaseSha256,
    databaseSizeBytes: finalSnapshot.databaseSizeBytes,
  };
}

async function reconcileExistingSnapshot(directory: string, state: PersistedMigrationState): Promise<PersistedMigrationState> {
  const finalPath = path.join(directory, DATABASE_FILE);
  if (!(await exists(finalPath)) || (await readdir(directory)).some((name) => name.startsWith(PARTIAL_DATABASE_PREFIX))) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
  }
  const mapping = validateSchemaMapping(state.binding);
  const snapshot = await inspectDatabase(finalPath);
  if (snapshot.integrityCheck !== 'ok' || snapshot.schemaVersion < state.observedSourceDataSchema
    || snapshot.schemaVersion > mapping.applicationToSchema) throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
  // Do not downgrade a durable phase or replace its recorded digest with the
  // digest of a substituted (but structurally valid) database.
  if (state.phase === 'migration-applied' || state.phase === 'snapshot-verified') {
    const expectedSchema = state.phase === 'migration-applied'
      ? mapping.applicationToSchema : state.observedSourceDataSchema;
    if (snapshot.schemaVersion !== expectedSchema || snapshot.databaseSha256 !== state.databaseSha256
      || snapshot.databaseSizeBytes !== state.databaseSizeBytes) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
    }
    return state;
  }
  if (state.phase === 'migration-intent') {
    // Only an unchanged snapshot or a fully applied migration is eligible
    // for reconciliation. A partially advanced ledger requires recovery.
    if (snapshot.schemaVersion === state.observedSourceDataSchema
      && (snapshot.databaseSha256 !== state.databaseSha256 || snapshot.databaseSizeBytes !== state.databaseSizeBytes)) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
    }
    if (snapshot.schemaVersion !== state.observedSourceDataSchema
      && snapshot.schemaVersion !== mapping.applicationToSchema) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
    }
    if (snapshot.schemaVersion === mapping.applicationToSchema) {
      assertDatabaseMigrationProvenance(finalPath, migrationProvenanceFor(state, mapping));
    }
    return state;
  }
  if (state.phase !== 'intent' || snapshot.schemaVersion !== state.observedSourceDataSchema) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_RECOVERY_REQUIRED');
  }
  return {
    ...state,
    phase: 'snapshot-verified',
    candidateDataSchema: snapshot.schemaVersion,
    databaseSha256: snapshot.databaseSha256,
    databaseSizeBytes: snapshot.databaseSizeBytes,
  };
}

function migrationProvenanceFor(state: PersistedMigrationState,
  mapping: ValidatedApplicationSchemaMapping): SqliteMigrationProvenance {
  if (!isCanonicalUuid(state.migrationOwnerAttemptId)
    || !Number.isSafeInteger(state.migrationOwnerProcessId) || state.migrationOwnerProcessId! <= 0) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_JOURNAL_INVALID');
  }
  return {
    transactionId: state.binding.transactionId,
    requestId: state.binding.requestId,
    bindingSha256: state.bindingSha256,
    executionAttemptId: state.executionAttemptId,
    migrationOwnerAttemptId: state.migrationOwnerAttemptId,
    migrationOwnerProcessId: state.migrationOwnerProcessId!,
    executorIdentity: EXECUTOR_IDENTITY,
    migrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
    schemaMappingSha256: mapping.mappingSha256,
    sourceSchema: state.observedSourceDataSchema,
    targetSchema: mapping.applicationToSchema,
  };
}

function assertDatabaseMigrationProvenance(filename: string, expected: SqliteMigrationProvenance): void {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    const table = database.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'aion_update_migration_provenance'",
    ).get();
    if (table === undefined) throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
    const row = database.prepare(
      'SELECT contract_json FROM aion_update_migration_provenance WHERE singleton = 1',
    ).get() as { contract_json?: unknown } | undefined;
    if (row?.contract_json !== canonicalJson(expected)) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
    }
  } finally {
    database.close();
  }
}

async function inspectDatabase(filename: string): Promise<{ schemaVersion: number; integrityCheck: 'ok'; databaseSha256: string; databaseSizeBytes: number }> {
  const database = new DatabaseSync(filename, { readOnly: true });
  let schemaVersion: number;
  try {
    const integrity = integrityCheck(database);
    if (integrity !== 'ok') throw migrationRefusal('AION_UPDATE_MIGRATION_DATABASE_INTEGRITY_FAILED');
    const foreignKeys = database.prepare('PRAGMA foreign_key_check;').all();
    if (foreignKeys.length !== 0) throw migrationRefusal('AION_UPDATE_MIGRATION_DATABASE_INTEGRITY_FAILED');
    schemaVersion = readDataSchemaVersion(database);
  } finally {
    database.close();
  }
  const [databaseSha256, info] = await Promise.all([hashFile(filename), stat(filename)]);
  return { schemaVersion, integrityCheck: 'ok', databaseSha256, databaseSizeBytes: info.size };
}

function integrityCheck(database: DatabaseSync): 'ok' | 'failed' {
  try {
    const rows = database.prepare('PRAGMA integrity_check;').all() as unknown as Array<{ integrity_check?: unknown }>;
    return rows.length === 1 && rows[0]?.integrity_check === 'ok' ? 'ok' : 'failed';
  } catch {
    return 'failed';
  }
}

function readDataSchemaVersion(database: DatabaseSync): number {
  const table = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (table === undefined) return 0;
  const rows = database.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as unknown as Array<{ id?: unknown }>;
  if (rows.length > APPLICATION_MIGRATIONS.length) throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_INVALID');
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.id !== APPLICATION_MIGRATIONS[index]?.id) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_SCHEMA_INVALID');
    }
  }
  return rows.length === 0 ? 0 : Number(/^(\d{3})/.exec(APPLICATION_MIGRATIONS[rows.length - 1]!.id)?.[1]);
}

function readDataVersion(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA data_version;').get() as { data_version?: unknown } | undefined;
  if (typeof row?.data_version !== 'number' || !Number.isSafeInteger(row.data_version)) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_STATE_UNAVAILABLE');
  }
  return row.data_version;
}

function readTotalChanges(database: DatabaseSync): number {
  const row = database.prepare('SELECT total_changes() AS total_changes').get() as { total_changes?: unknown } | undefined;
  if (typeof row?.total_changes !== 'number' || !Number.isSafeInteger(row.total_changes)) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_SOURCE_STATE_UNAVAILABLE');
  }
  return row.total_changes;
}

function requireMatchingState(state: PersistedMigrationState, binding: TransactionalSqliteMigrationBinding,
  bindingSha256: string, sourceSchema: number): void {
  if (state.schemaVersion !== MIGRATION_STATE_SCHEMA || state.executorIdentity !== EXECUTOR_IDENTITY
    || !isCanonicalUuid(state.executionAttemptId) || !isCanonicalUuid(state.ownerAttemptId)
    || !Number.isSafeInteger(state.ownerProcessId) || state.ownerProcessId <= 0
    || state.bindingSha256 !== bindingSha256
    || sha256(canonicalJson(validateBinding(state.binding))) !== state.bindingSha256
    || state.observedSourceDataSchema !== sourceSchema
    || state.binding.transactionId !== binding.transactionId || state.binding.requestId !== binding.requestId
    || state.binding.candidateDataGenerationId !== binding.candidateDataGenerationId) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_TRANSACTION_BINDING_MISMATCH');
  }
}

async function readState(filename: string): Promise<PersistedMigrationState | null> {
  try {
    const state = JSON.parse(await readFile(filename, 'utf8')) as PersistedMigrationState;
    if (state === null || typeof state !== 'object' || state.schemaVersion !== MIGRATION_STATE_SCHEMA
      || state.executorIdentity !== EXECUTOR_IDENTITY
      || !['intent', 'snapshot-verified', 'migration-intent', 'migration-applied', 'complete', 'failed'].includes(state.phase)
      || !isCanonicalUuid(state.executionAttemptId) || !isCanonicalUuid(state.ownerAttemptId)
      || !Number.isSafeInteger(state.ownerProcessId) || state.ownerProcessId <= 0
      || typeof state.bindingSha256 !== 'string' || state.binding === undefined
      || (state.phase === 'migration-intent' || state.phase === 'migration-applied' || state.phase === 'complete')
        && (!isCanonicalUuid(state.migrationOwnerAttemptId)
          || !Number.isSafeInteger(state.migrationOwnerProcessId) || state.migrationOwnerProcessId! <= 0)
      || (state.phase === 'migration-applied' || state.phase === 'complete')
        && (!isCanonicalUuid(state.resultOwnerAttemptId)
          || !Number.isSafeInteger(state.resultOwnerProcessId) || state.resultOwnerProcessId! <= 0)) {
      throw migrationRefusal('AION_UPDATE_MIGRATION_JOURNAL_INVALID');
    }
    return state;
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw error;
  }
}

function makeState(phase: TransactionalSqliteMigrationPhase, binding: TransactionalSqliteMigrationBinding,
  bindingSha256: string, observedSourceDataSchema: number): PersistedMigrationState {
  return {
    schemaVersion: MIGRATION_STATE_SCHEMA,
    phase,
    executorIdentity: EXECUTOR_IDENTITY,
    executionAttemptId: randomUUID(),
    ownerAttemptId: randomUUID(),
    ownerProcessId: process.pid,
    bindingSha256,
    binding,
    observedSourceDataSchema,
  };
}

async function writeState(filename: string, state: PersistedMigrationState): Promise<void> {
  const temporary = path.join(path.dirname(filename), '.migration-state.' + process.pid + '.' + randomUUID() + '.tmp');
  const handle = await open(temporary, 'wx');
  try {
    await handle.writeFile(canonicalJson(state) + '\n', 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, filename);
}

async function verifyCompletedGeneration(directory: string, state: PersistedMigrationState): Promise<TransactionalDataGenerationResult> {
  const filename = path.join(directory, DATABASE_FILE);
  const actual = await inspectDatabase(filename);
  const mapping = validateSchemaMapping(state.binding);
  if (state.phase !== 'complete' || state.candidateDataSchema !== actual.schemaVersion
    || actual.schemaVersion !== mapping.applicationToSchema
    || state.databaseSha256 !== actual.databaseSha256 || state.databaseSizeBytes !== actual.databaseSizeBytes
    || state.manifestSha256 === undefined) throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
  assertDatabaseMigrationProvenance(filename, migrationProvenanceFor(state, mapping));
  const expected = buildResultManifest(state.binding, mapping, state.observedSourceDataSchema, actual,
    state.executionAttemptId, state.resultOwnerAttemptId ?? state.ownerAttemptId,
    state.resultOwnerProcessId ?? state.ownerProcessId);
  if (sha256(canonicalJson(expected)) !== state.manifestSha256) throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
  const persistedManifest = JSON.parse(await readFile(path.join(directory, 'generation-manifest.json'), 'utf8')) as unknown;
  if (canonicalJson(persistedManifest) !== canonicalJson({ ...expected, manifestSha256: state.manifestSha256 })) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_GENERATION_SUBSTITUTED');
  }
  return resultFromState(state);
}

function buildResultManifest(binding: TransactionalSqliteMigrationBinding, mapping: ValidatedApplicationSchemaMapping,
  observedSourceDataSchema: number, actual: { schemaVersion: number; databaseSha256: string; databaseSizeBytes: number }, executionAttemptId: string,
  ownerAttemptId: string, ownerProcessId: number): Omit<TransactionalDataGenerationResult, 'manifestSha256'> {
  return {
    executorIdentity: EXECUTOR_IDENTITY,
    executionAttemptId,
    ownerAttemptId,
    ownerProcessId,
    applicationMigrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
    schemaMappingSha256: mapping.mappingSha256,
    applicationFromSchema: mapping.applicationFromSchema,
    applicationToSchema: mapping.applicationToSchema,
    transactionId: binding.transactionId,
    requestId: binding.requestId,
    callerSid: binding.callerSid,
    receiptSha256: binding.receiptSha256,
    authorityIdentitySha256: binding.authorityIdentitySha256,
    releaseIdentitySha256: binding.releaseIdentitySha256,
    sourceCommit: binding.sourceCommit,
    packageSha256: binding.packageSha256,
    packageSizeBytes: binding.packageSizeBytes,
    nativeExecutionAttemptId: binding.nativeExecutionAttemptId,
    nativeOwnerAttemptId: binding.nativeOwnerAttemptId,
    runtimeBuildIdentitySha256: binding.runtimeBuildIdentitySha256,
    migrationContractSha256: binding.migrationContractSha256,
    previousDataGenerationId: binding.previousDataGenerationId,
    candidateDataGenerationId: binding.candidateDataGenerationId,
    fromDataSchema: binding.fromDataSchema,
    toDataSchema: binding.toDataSchema,
    observedSourceDataSchema,
    databaseFilename: DATABASE_FILE,
    databaseSha256: actual.databaseSha256,
    databaseSizeBytes: actual.databaseSizeBytes,
    integrityCheck: 'ok',
  };
}

function resultFromState(state: PersistedMigrationState): TransactionalDataGenerationResult {
  if (state.phase !== 'complete' || state.candidateDataSchema === undefined || state.databaseSha256 === undefined
    || state.databaseSizeBytes === undefined || state.manifestSha256 === undefined
    || !isCanonicalUuid(state.executionAttemptId) || !isCanonicalUuid(state.ownerAttemptId)) {
    throw migrationRefusal('AION_UPDATE_MIGRATION_RESULT_INVALID');
  }
  return {
    ...buildResultManifest(state.binding, validateSchemaMapping(state.binding), state.observedSourceDataSchema, {
      schemaVersion: state.candidateDataSchema,
      databaseSha256: state.databaseSha256,
      databaseSizeBytes: state.databaseSizeBytes,
    }, state.executionAttemptId, state.resultOwnerAttemptId ?? state.ownerAttemptId,
    state.resultOwnerProcessId ?? state.ownerProcessId),
    manifestSha256: state.manifestSha256,
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

async function hashFile(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function directoryHasUnclaimedContents(directory: string): Promise<boolean> {
  const files = await readdir(directory);
  return files.length !== 0;
}

async function exists(filename: string): Promise<boolean> {
  try { await lstat(filename); return true; } catch (error) { if (isCode(error, 'ENOENT')) return false; throw error; }
}

function isChildPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function migrationRefusal(code: string): Error {
  return new Error(code);
}
