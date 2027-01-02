import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  APPLICATION_DATA_SCHEMA_VERSION,
  APPLICATION_MIGRATIONS,
  INITIAL_MIGRATION_SQL,
} from './database.js';
import {
  APPLICATION_MIGRATION_REGISTRY_SHA256,
  TransactionalSqliteDataGenerationExecutor,
  type TransactionalSqliteMigrationBinding,
} from './transactional-data-generation.js';

const MAX_REQUEST_BYTES = 131_072;
const MAX_RESPONSE_BYTES = 131_072;
const protocol = 1;
const writeFenceName = '.aion-test-write-fence.json';

interface RequestEnvelope {
  readonly protocol: 1;
  readonly command: 'describe' | 'seed-synthetic-v1' | 'write-synthetic-setting'
    | 'acquire-synthetic-write-fence' | 'execute-migration' | 'reconcile-migration'
    | 'inspect-test-generation';
  readonly [key: string]: unknown;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).sort().join('|') === [...expected].sort().join('|');
}

function requireText(value: Record<string, unknown>, key: string): string {
  const result = value[key];
  if (typeof result !== 'string' || result.length === 0 || result.length > 32_768 || result.includes('\0')) {
    throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
  }
  return result;
}

function requireIdentifier(value: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
  return value;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative);
}

function requireTestRoot(value: Record<string, unknown>): string {
  if (process.env.AION_NATIVE_TEST_HARNESS !== '1') throw new Error('AION_UPDATE_MIGRATION_TEST_COMMAND_DENIED');
  const expectedRoot = process.env.AION_NATIVE_TEST_ROOT;
  const suppliedRoot = requireText(value, 'testRoot');
  if (expectedRoot === undefined || path.resolve(suppliedRoot) !== path.resolve(expectedRoot)) {
    throw new Error('AION_UPDATE_MIGRATION_TEST_ROOT_MISMATCH');
  }
  const root = path.resolve(expectedRoot);
  try {
    const rootStat = lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(root) !== root) {
      throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
    }
  } catch {
    throw new Error('AION_UPDATE_MIGRATION_TEST_ROOT_INVALID');
  }
  return root;
}

function requireContainedPath(root: string, filename: string, mustExist: boolean,
  expectedKind: 'file' | 'directory' | 'any' = 'any'): string {
  if (!path.isAbsolute(filename) || filename.split(/[\\/]+/).includes('..')) {
    throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
  }
  const resolvedRoot = path.resolve(root);
  const canonicalRoot = realpathSync(resolvedRoot);
  const resolvedFile = path.resolve(filename);
  if (!isWithin(resolvedRoot, resolvedFile)) throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');

  const relative = path.relative(resolvedRoot, resolvedFile);
  const parts = relative.split(path.sep).filter(Boolean);
  let current = resolvedRoot;
  let missingAncestor = false;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    if (missingAncestor) continue;
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
      if (index < parts.length - 1 && !stat.isDirectory()) {
        throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
      }
      const canonical = realpathSync(current);
      if (canonical !== current && !isWithin(canonicalRoot, canonical)) {
        throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
      }
      if (canonical !== current) throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !mustExist) {
        missingAncestor = true;
        continue;
      }
      if (code === 'ENOENT') throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
      throw error;
    }
  }

  if (mustExist) {
    const stat = lstatSync(resolvedFile);
    if (stat.isSymbolicLink()
      || (expectedKind === 'file' && !stat.isFile())
      || (expectedKind === 'directory' && !stat.isDirectory())) {
      throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
    }
  } else if (existsSync(resolvedFile)) {
    const stat = lstatSync(resolvedFile);
    if (stat.isSymbolicLink()
      || (expectedKind === 'file' && !stat.isFile())
      || (expectedKind === 'directory' && !stat.isDirectory())) {
      throw new Error('AION_UPDATE_MIGRATION_PATH_INVALID');
    }
  }
  return resolvedFile;
}

function requireContainedFile(root: string, filename: string): string {
  return requireContainedPath(root, filename, true, 'file');
}

function hashFile(filename: string): string {
  return createHash('sha256').update(readFileSync(filename)).digest('hex');
}

function fencePathFor(databasePath: string): string {
  return path.join(path.dirname(databasePath), writeFenceName);
}

function requireWriteFence(root: string, previousDatabasePath: string, transactionId: string): string {
  const fencePath = requireContainedPath(root, fencePathFor(previousDatabasePath), true, 'file');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fencePath, 'utf8')) as unknown;
  } catch {
    throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_FENCE_INVALID');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_FENCE_INVALID');
  }
  const fence = parsed as Record<string, unknown>;
  if (!exactKeys(fence, ['protocol', 'transactionId', 'databaseSha256'])
    || fence.protocol !== protocol || fence.transactionId !== transactionId
    || fence.databaseSha256 !== hashFile(previousDatabasePath)) {
    throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_FENCE_INVALID');
  }
  return fencePath;
}

function requireBinding(value: unknown): TransactionalSqliteMigrationBinding {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('AION_UPDATE_MIGRATION_BINDING_INVALID');
  const binding = value as Record<string, unknown>;
  const keys = [
    'authorityIdentitySha256', 'candidateDataGenerationId', 'callerSid', 'fromDataSchema',
    'migrationContractSha256', 'nativeExecutionAttemptId', 'nativeOwnerAttemptId', 'packageSha256', 'packageSizeBytes', 'previousDataGenerationId', 'receiptSha256',
    'releaseIdentitySha256', 'requestId', 'runtimeBuildIdentitySha256', 'schemaMapping', 'sourceCommit',
    'strategy', 'toDataSchema', 'transactionId',
  ];
  if (!exactKeys(binding, keys)) throw new Error('AION_UPDATE_MIGRATION_BINDING_INVALID');
  requireIdentifier(String(binding.transactionId));
  return binding as unknown as TransactionalSqliteMigrationBinding;
}

function readRequest(): RequestEnvelope {
  const bytes = readFileSync(0);
  if (bytes.length === 0 || bytes.length > MAX_REQUEST_BYTES) throw new Error('AION_UPDATE_MIGRATION_REQUEST_TOO_LARGE');
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
  const envelope = parsed as Record<string, unknown>;
  if (envelope.protocol !== protocol || typeof envelope.command !== 'string') throw new Error('AION_UPDATE_MIGRATION_PROTOCOL_UNSUPPORTED');
  return envelope as unknown as RequestEnvelope;
}

function seedSyntheticV1(request: Record<string, unknown>): Record<string, unknown> {
  const root = requireTestRoot(request);
  const filename = requireContainedPath(root, requireText(request, 'databasePath'), false, 'file');
  if (existsSync(filename)) throw new Error('AION_UPDATE_MIGRATION_TEST_FIXTURE_EXISTS');
  mkdirSync(path.dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  try {
    database.exec('PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations (id TEXT PRIMARY KEY NOT NULL);');
    database.exec('BEGIN IMMEDIATE;');
    database.exec(INITIAL_MIGRATION_SQL);
    database.prepare('INSERT INTO schema_migrations (id) VALUES (?)').run(APPLICATION_MIGRATIONS[0]!.id);
    database.prepare('INSERT INTO workspaces (id, display_name, root_path, real_root_path, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('synthetic-workspace', 'Synthetic workspace', path.join(root, 'workspace'), path.join(root, 'workspace'),
        '2026-12-29T00:00:00.000Z');
    database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('user.theme', 'dark');
    database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('permission.profile', '{"mode":"synthetic"}');
    database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('full_bypass.enabled', 'true');
    database.exec('COMMIT;');
    const check = database.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    if (check?.integrity_check !== 'ok') throw new Error('AION_UPDATE_MIGRATION_TEST_FIXTURE_INVALID');
  } finally {
    database.close();
  }
  return { protocol, command: 'seed-synthetic-v1', schemaVersion: 1 };
}

function writeSyntheticSetting(request: Record<string, unknown>): Record<string, unknown> {
  const root = requireTestRoot(request);
  const filename = requireContainedFile(root, requireText(request, 'databasePath'));
  const key = requireText(request, 'key');
  const value = requireText(request, 'value');
  if (!key.startsWith('m4c-r3.') || key.length > 128 || value.length > 512) {
    throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_INVALID');
  }
  const fencePath = requireContainedPath(root, fencePathFor(filename), false, 'file');
  if (existsSync(fencePath)) throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_FENCED');
  const database = new DatabaseSync(filename);
  try {
    database.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;');
    database.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
    database.exec('COMMIT;');
    const check = database.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    if (check?.integrity_check !== 'ok') throw new Error('AION_UPDATE_MIGRATION_DATABASE_INTEGRITY_FAILED');
  } finally {
    database.close();
  }
  return { protocol, command: 'write-synthetic-setting', written: true };
}

function acquireSyntheticWriteFence(request: Record<string, unknown>): Record<string, unknown> {
  const root = requireTestRoot(request);
  const filename = requireContainedFile(root, requireText(request, 'databasePath'));
  const transactionId = requireIdentifier(requireText(request, 'transactionId'));
  const fencePath = requireContainedPath(root, fencePathFor(filename), false, 'file');
  const contents = JSON.stringify({ protocol, transactionId, databaseSha256: hashFile(filename) });
  let handle: number;
  try {
    handle = openSync(fencePath, 'wx', 0o600);
  } catch {
    throw new Error('AION_UPDATE_MIGRATION_TEST_WRITE_FENCE_CONFLICT');
  }
  try {
    writeFileSync(handle, contents, 'utf8');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  const evidenceSha256 = hashFile(fencePath);
  return { protocol, command: 'acquire-synthetic-write-fence', transactionId, evidenceSha256 };
}

function inspectTestGeneration(request: Record<string, unknown>): Record<string, unknown> {
  const root = requireTestRoot(request);
  const filename = requireContainedFile(root, requireText(request, 'databasePath'));
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    const foreignKeys = database.prepare('PRAGMA foreign_key_check').all();
    const count = database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as { count?: unknown } | undefined;
    const workspace = database.prepare('SELECT id FROM workspaces WHERE id = ?').get('synthetic-workspace');
    const theme = database.prepare('SELECT value FROM settings WHERE key = ?').get('user.theme') as { value?: unknown } | undefined;
    const permission = database.prepare('SELECT value FROM settings WHERE key = ?').get('permission.profile') as { value?: unknown } | undefined;
    const bypass = database.prepare('SELECT value FROM settings WHERE key = ?').get('full_bypass.enabled') as { value?: unknown } | undefined;
    const preQuiescenceWrite = database.prepare('SELECT value FROM settings WHERE key = ?').get('m4c-r3.pre-quiescence') as { value?: unknown } | undefined;
    if (integrity?.integrity_check !== 'ok' || foreignKeys.length !== 0 || typeof count?.count !== 'number') {
      throw new Error('AION_UPDATE_MIGRATION_DATABASE_INTEGRITY_FAILED');
    }
    return {
      protocol,
      command: 'inspect-test-generation',
      integrity: integrity.integrity_check,
      schemaRows: count.count,
      workspacePreserved: workspace !== undefined,
      settingsPreserved: theme?.value === 'dark' && permission?.value === '{"mode":"synthetic"}',
      fullBypassFixturePreserved: bypass?.value === 'true',
      preQuiescenceWritePreserved: preQuiescenceWrite?.value === 'accepted',
    };
  } finally {
    database.close();
  }
}

async function run(): Promise<Record<string, unknown>> {
  const request = readRequest() as unknown as Record<string, unknown>;
  if (request.protocol !== protocol || typeof request.command !== 'string') {
    throw new Error('AION_UPDATE_MIGRATION_PROTOCOL_UNSUPPORTED');
  }
  if (request.command === 'describe') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot'])) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    requireTestRoot(request);
    return {
      protocol,
      command: 'describe',
      applicationDataSchemaVersion: APPLICATION_DATA_SCHEMA_VERSION,
      applicationMigrationRegistrySha256: APPLICATION_MIGRATION_REGISTRY_SHA256,
      firstMigrationId: APPLICATION_MIGRATIONS[0]!.id,
      latestMigrationId: APPLICATION_MIGRATIONS.at(-1)!.id,
      applicationMigrationIds: APPLICATION_MIGRATIONS.map((migration) => migration.id),
      executorIdentity: 'aion-storage.sqlite-application-migrations/v1/' + APPLICATION_MIGRATION_REGISTRY_SHA256,
    };
  }
  if (request.command === 'seed-synthetic-v1') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot', 'databasePath'])) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    return seedSyntheticV1(request);
  }
  if (request.command === 'write-synthetic-setting') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot', 'databasePath', 'key', 'value'])) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    return writeSyntheticSetting(request);
  }
  if (request.command === 'acquire-synthetic-write-fence') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot', 'databasePath', 'transactionId'])) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    return acquireSyntheticWriteFence(request);
  }
  if (request.command === 'inspect-test-generation') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot', 'databasePath'])) throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    return inspectTestGeneration(request);
  }
  if (request.command === 'execute-migration' || request.command === 'reconcile-migration') {
    if (!exactKeys(request, ['protocol', 'command', 'testRoot', 'binding', 'previousDatabasePath', 'generationsRoot'])) {
      throw new Error('AION_UPDATE_MIGRATION_REQUEST_INVALID');
    }
    const root = requireTestRoot(request);
    const binding = requireBinding(request.binding);
    const previousDatabasePath = requireContainedFile(root, requireText(request, 'previousDatabasePath'));
    const generationsRoot = requireContainedPath(root, requireText(request, 'generationsRoot'), false, 'directory');
    requireWriteFence(root, previousDatabasePath, binding.transactionId);
    const previousDatabase = new DatabaseSync(previousDatabasePath, { readOnly: true });
    try {
      const executor = new TransactionalSqliteDataGenerationExecutor();
      const result = request.command === 'execute-migration'
        ? await executor.execute({ previousDatabase, generationsRoot, binding })
        : await executor.reconcile({ previousDatabase, generationsRoot, binding });
      return { protocol, command: request.command, result };
    } finally {
      previousDatabase.close();
    }
  }
  throw new Error('AION_UPDATE_MIGRATION_COMMAND_UNSUPPORTED');
}

try {
  const response = await run();
  const output = JSON.stringify(response);
  if (Buffer.byteLength(output, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('AION_UPDATE_MIGRATION_RESPONSE_TOO_LARGE');
  process.stdout.write(output + '\n');
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const code = /^AION_UPDATE_MIGRATION_[A-Z0-9_]+$/.test(message) ? message : 'AION_UPDATE_MIGRATION_EXECUTOR_FAILED';
  process.stdout.write(JSON.stringify({ protocol, error: code }) + '\n');
  process.exitCode = 1;
}
