import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { WindowsUpdateServiceRequest } from './windows-update-service-contract.js';

export const AION_UPDATE_WORKER_PROTOCOL = 1;
export const AION_UPDATE_SERVICE_PROTOCOL = 3;
export const AION_UPDATE_AUTHORIZATION_PROTOCOL = 3;
// Leave headroom over the native authority's 180-second helper-process deadline.
export const AION_UPDATE_PREPARE_TIMEOUT_MS = 190_000;

export interface AionUpdateServiceTransport {
  requestUpdate(request: WindowsUpdateServiceRequest): Promise<unknown>;
}

export interface AionUpdateProtocolNegotiation {
  readonly workerProtocol: number;
  readonly serviceProtocol: number;
  readonly authorizationProtocol: number;
  readonly schemaSupported: boolean;
  readonly receiptVerified: boolean;
  readonly authorityTrusted: boolean;
  readonly transactionAdmitted: boolean;
  readonly executionAvailable: boolean;
  readonly operationallyQualified: boolean;
}

export type AionUpdateServiceCapability =
  | { readonly kind: 'available'; readonly version: string; readonly installationId: string; readonly releaseIdentity: string;
      readonly negotiation: AionUpdateProtocolNegotiation }
  | { readonly kind: 'unavailable'; readonly reason: string; readonly negotiation?: AionUpdateProtocolNegotiation }
  | { readonly kind: 'manual-bootstrap'; readonly reason: string; readonly negotiation: AionUpdateProtocolNegotiation };

export interface AionUpdatePrepareRequest {
  readonly packageDirectory: string;
  readonly requestId: string;
  readonly tunnel: { readonly enabled: boolean; readonly wasConnected: boolean; readonly profileDigest: string };
}

export interface AionPreparedTransaction {
  readonly kind: 'prepared';
  readonly transactionId: string;
  readonly requestId: string;
  readonly version: string;
  readonly artifactSha256: string;
  readonly previousReleaseIdentity: string;
  readonly receiptEnvelopeSha256: string;
  readonly releaseIdentitySha256: string;
  readonly transactionBindingSha256: string;
  readonly sourceCommit: string;
  readonly workerProtocol: 1;
  readonly serviceProtocol: 3;
  readonly migrationContractSha256: string;
  readonly authorizationProtocol: 3;
  readonly challenge: string;
  readonly generation: string;
  readonly revision: string;
}

export interface AionUpdateTransactionStatus {
  readonly kind: 'status';
  readonly transactionId: string;
  readonly requestId?: string;
  readonly version: string;
  readonly phase: string;
  readonly generation: string;
  readonly revision: string;
  readonly safeToStart: boolean;
  readonly reason: string | null;
}

export type AionUpdateExecuteResult =
  | { readonly kind: 'accepted'; readonly transactionId: string }
  | { readonly kind: 'reconciled'; readonly status: AionUpdateTransactionStatus };

interface RequestRecord<T> {
  readonly fingerprint: string;
  readonly promise: Promise<T>;
  state: 'pending' | 'complete' | 'uncertain' | 'failed';
  value?: T;
  error?: Error;
}

const DIGEST = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/;
const TRANSACTION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const POSITION = /^(?:0|[1-9][0-9]{0,19})$/;
const REASON = /^[A-Z][A-Z0-9_]{0,127}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

function reason(value: unknown): value is string {
  return typeof value === 'string' && REASON.test(value);
}

function serviceError(code: string): Error {
  return new Error(code);
}

function definitivePrepareRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || error.message === 'AION_UPDATE_SERVICE_TIMEOUT'
    || error.message === 'AION_UPDATE_SERVICE_RESPONSE_INVALID') return false;
  return /^(?:AION_UPDATE_|AION_RELEASE_|UPDATE_|SERVICE_UPDATE_)[A-Z0-9_]+$/.test(error.message);
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function timeout<T>(promise: Promise<T>, milliseconds: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(serviceError(code)), milliseconds);
    timer.unref?.();
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function parseCapabilities(value: unknown): AionUpdateServiceCapability {
  if (!record(value)) throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  if (value.kind === 'unavailable' && exactKeys(value, ['kind', 'reason']) && reason(value.reason)) {
    return { kind: 'unavailable', reason: value.reason };
  }
  if (value.kind === 'held' && exactKeys(value, ['kind', 'reason']) && reason(value.reason)) {
    return { kind: 'unavailable', reason: value.reason };
  }
  if (value.kind === 'unavailable' && exactKeys(value, ['kind', 'reason', 'workerProtocol', 'serviceProtocol', 'authorizationProtocol'])
    && reason(value.reason) && Number.isInteger(value.workerProtocol) && Number.isInteger(value.serviceProtocol)
    && Number.isInteger(value.authorizationProtocol)) {
    return { kind: 'unavailable', reason: value.reason };
  }
  if (value.kind === 'held' && exactKeys(value, ['kind', 'reason', 'workerProtocol', 'serviceProtocol', 'authorizationProtocol'])
    && reason(value.reason) && Number.isInteger(value.workerProtocol) && Number.isInteger(value.serviceProtocol)
    && Number.isInteger(value.authorizationProtocol)) {
    return { kind: 'unavailable', reason: value.reason };
  }
  const protocolKeys = ['workerProtocol', 'serviceProtocol', 'authorizationProtocol'] as const;
  const admissionKeys = ['schemaSupported', 'receiptVerified', 'authorityTrusted', 'transactionAdmitted',
    'executionAvailable', 'operationallyQualified'] as const;
  const negotiation = (candidate: Record<string, unknown>): AionUpdateProtocolNegotiation | undefined => {
    if (!protocolKeys.every((key) => Number.isInteger(candidate[key]))
      || !admissionKeys.every((key) => typeof candidate[key] === 'boolean')) return undefined;
    return {
      workerProtocol: candidate.workerProtocol as number,
      serviceProtocol: candidate.serviceProtocol as number,
      authorizationProtocol: candidate.authorizationProtocol as number,
      schemaSupported: candidate.schemaSupported as boolean,
      receiptVerified: candidate.receiptVerified as boolean,
      authorityTrusted: candidate.authorityTrusted as boolean,
      transactionAdmitted: candidate.transactionAdmitted as boolean,
      executionAvailable: candidate.executionAvailable as boolean,
      operationallyQualified: candidate.operationallyQualified as boolean,
    };
  };
  const manualReason = (selected: AionUpdateProtocolNegotiation): string => {
    if (selected.workerProtocol !== AION_UPDATE_WORKER_PROTOCOL) return 'AION_UPDATE_WORKER_PROTOCOL_MISMATCH';
    if (selected.serviceProtocol !== AION_UPDATE_SERVICE_PROTOCOL) return 'AION_UPDATE_SERVICE_PROTOCOL_MISMATCH';
    if (selected.authorizationProtocol !== AION_UPDATE_AUTHORIZATION_PROTOCOL) return 'AION_UPDATE_AUTHORIZATION_PROTOCOL_UNSUPPORTED';
    if (!selected.schemaSupported) return 'AION_UPDATE_AUTHORIZATION_SCHEMA_UNSUPPORTED';
    if (!selected.authorityTrusted) return reason(value.reason) ? value.reason : 'AION_UPDATE_AUTHORITY_UNAVAILABLE';
    if (!selected.receiptVerified) return 'AION_UPDATE_RECEIPT_UNVERIFIED';
    if (!selected.transactionAdmitted) return 'AION_UPDATE_TRANSACTION_NOT_ADMITTED';
    if (!selected.executionAvailable) return 'AION_UPDATE_EXECUTION_UNAVAILABLE';
    if (!selected.operationallyQualified) return 'AION_UPDATE_OPERATIONAL_QUALIFICATION_REQUIRED';
    return 'AION_UPDATE_SERVICE_NOT_AVAILABLE';
  };
  const statusKeys = ['kind', 'reason', ...protocolKeys, ...admissionKeys];
  if ((value.kind === 'unavailable' || value.kind === 'held') && exactKeys(value, statusKeys)
    && reason(value.reason)) {
    const selected = negotiation(value);
    if (selected === undefined) throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
    return value.kind === 'held'
      ? { kind: 'unavailable', reason: value.reason, negotiation: selected }
      : { kind: 'manual-bootstrap', reason: manualReason(selected), negotiation: selected };
  }
  const legacyAvailableKeys = [
    'kind', 'version', 'installationId', 'releaseIdentity', 'workerProtocol', 'serviceProtocol', 'authorizationProtocol',
  ];
  if (value.kind === 'available' && exactKeys(value, legacyAvailableKeys)
    && typeof value.version === 'string' && VERSION.test(value.version) && digest(value.installationId) && digest(value.releaseIdentity)
    && Number.isInteger(value.workerProtocol) && Number.isInteger(value.serviceProtocol) && Number.isInteger(value.authorizationProtocol)) {
    const oldNegotiation: AionUpdateProtocolNegotiation = {
      workerProtocol: value.workerProtocol as number,
      serviceProtocol: value.serviceProtocol as number,
      authorizationProtocol: value.authorizationProtocol as number,
      schemaSupported: false, receiptVerified: false, authorityTrusted: false, transactionAdmitted: false,
      executionAvailable: false, operationallyQualified: false,
    };
    const mismatch = oldNegotiation.workerProtocol !== AION_UPDATE_WORKER_PROTOCOL
      ? 'AION_UPDATE_WORKER_PROTOCOL_MISMATCH'
      : oldNegotiation.serviceProtocol !== AION_UPDATE_SERVICE_PROTOCOL
        ? 'AION_UPDATE_SERVICE_PROTOCOL_MISMATCH'
        : oldNegotiation.authorizationProtocol !== AION_UPDATE_AUTHORIZATION_PROTOCOL
          ? 'AION_UPDATE_AUTHORIZATION_PROTOCOL_UNSUPPORTED' : 'AION_UPDATE_SERVICE_NEGOTIATION_REQUIRED';
    return { kind: 'manual-bootstrap', reason: mismatch, negotiation: oldNegotiation };
  }
  if (value.kind !== 'available' || !exactKeys(value, [
    ...legacyAvailableKeys, ...admissionKeys,
  ]) || typeof value.version !== 'string' || !VERSION.test(value.version) || !digest(value.installationId) || !digest(value.releaseIdentity)
    || !Number.isInteger(value.workerProtocol) || !Number.isInteger(value.serviceProtocol) || !Number.isInteger(value.authorizationProtocol)
    || !admissionKeys.every((key) => typeof value[key] === 'boolean')) {
    throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  }
  const selected = negotiation(value);
  if (selected === undefined) throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  if (selected.workerProtocol !== AION_UPDATE_WORKER_PROTOCOL || selected.serviceProtocol !== AION_UPDATE_SERVICE_PROTOCOL
    || selected.authorizationProtocol !== AION_UPDATE_AUTHORIZATION_PROTOCOL || !selected.schemaSupported || !selected.receiptVerified
    || !selected.authorityTrusted || !selected.transactionAdmitted || !selected.executionAvailable || !selected.operationallyQualified) {
    return { kind: 'manual-bootstrap', reason: manualReason(selected), negotiation: selected };
  }
  return { kind: 'available', version: value.version as string, installationId: value.installationId as string,
    releaseIdentity: value.releaseIdentity as string, negotiation: selected };
}

function parsePrepared(value: unknown, requestId: string): AionPreparedTransaction {
  if (!record(value) || !exactKeys(value, ['kind', 'transactionId', 'requestId', 'version', 'artifactSha256',
    'previousReleaseIdentity', 'receiptEnvelopeSha256', 'releaseIdentitySha256', 'transactionBindingSha256',
    'sourceCommit', 'workerProtocol', 'serviceProtocol', 'migrationContractSha256', 'authorizationProtocol',
    'challenge', 'generation', 'revision'])
    || value.kind !== 'prepared' || typeof value.transactionId !== 'string' || !TRANSACTION_ID.test(value.transactionId)
    || value.requestId !== requestId || typeof value.version !== 'string' || !VERSION.test(value.version)
    || !digest(value.artifactSha256) || !digest(value.previousReleaseIdentity) || !digest(value.receiptEnvelopeSha256)
    || !digest(value.releaseIdentitySha256) || !digest(value.transactionBindingSha256) || value.authorizationProtocol !== 3
    || typeof value.sourceCommit !== 'string' || !/^[a-f0-9]{40}$/.test(value.sourceCommit)
    || value.workerProtocol !== AION_UPDATE_WORKER_PROTOCOL || value.serviceProtocol !== AION_UPDATE_SERVICE_PROTOCOL
    || !digest(value.migrationContractSha256)
    || typeof value.challenge !== 'string' || !/^[a-f0-9]{64}$/.test(value.challenge)
    || typeof value.generation !== 'string' || !POSITION.test(value.generation)
    || typeof value.revision !== 'string' || !POSITION.test(value.revision)) throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  return value as unknown as AionPreparedTransaction;
}

function parseStatus(value: unknown, transactionId: string, requestId?: string): AionUpdateTransactionStatus {
  const keys = requestId === undefined
    ? ['kind', 'transactionId', 'version', 'phase', 'generation', 'revision', 'safeToStart', 'reason']
    : ['kind', 'transactionId', 'requestId', 'version', 'phase', 'generation', 'revision', 'safeToStart', 'reason'];
  if (!record(value) || !exactKeys(value, keys)
    || value.kind !== 'status' || value.transactionId !== transactionId
    || (requestId !== undefined && value.requestId !== requestId) || typeof value.version !== 'string' || !VERSION.test(value.version)
    || typeof value.phase !== 'string' || typeof value.generation !== 'string' || !POSITION.test(value.generation)
    || typeof value.revision !== 'string' || !POSITION.test(value.revision)
    || typeof value.safeToStart !== 'boolean' || !(value.reason === null || reason(value.reason))) {
    throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  }
  return value as unknown as AionUpdateTransactionStatus;
}

function parseRequestStatus(value: unknown, requestId: string): AionUpdateTransactionStatus {
  if (!record(value) || typeof value.transactionId !== 'string' || !TRANSACTION_ID.test(value.transactionId)) {
    throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
  }
  return parseStatus(value, value.transactionId, requestId);
}

function parseTransactionResult(value: unknown, kind: 'accepted' | 'aborted' | 'healthy', transactionId: string): void {
  if (!record(value) || !exactKeys(value, ['kind', 'transactionId']) || value.kind !== kind || value.transactionId !== transactionId)
    throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
}

export class AionUpdateServiceAdapter {
  private readonly transport: AionUpdateServiceTransport;
  private readonly requestTimeoutMs: number;
  private readonly prepareTimeoutMs: number;
  private capabilityRequest: Promise<AionUpdateServiceCapability> | undefined;
  private readonly preparations = new Map<string, RequestRecord<AionPreparedTransaction>>();
  private readonly executions = new Map<string, RequestRecord<AionUpdateExecuteResult>>();
  private readonly aborts = new Map<string, RequestRecord<void>>();
  private readonly healthChecks = new Map<string, RequestRecord<void>>();
  private readonly transactionBindings = new Map<string, Pick<AionPreparedTransaction,
    'challenge' | 'requestId' | 'receiptEnvelopeSha256' | 'releaseIdentitySha256' | 'transactionBindingSha256'
    | 'sourceCommit' | 'workerProtocol' | 'serviceProtocol' | 'migrationContractSha256'>>();

  public constructor(transport: AionUpdateServiceTransport, requestTimeoutMs = 15_000,
    prepareTimeoutMs = AION_UPDATE_PREPARE_TIMEOUT_MS) {
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 180_000
      || !Number.isInteger(prepareTimeoutMs) || prepareTimeoutMs < 100 || prepareTimeoutMs > 190_000) {
      throw serviceError('AION_UPDATE_SERVICE_TIMEOUT_INVALID');
    }
    this.transport = transport;
    this.requestTimeoutMs = requestTimeoutMs;
    this.prepareTimeoutMs = prepareTimeoutMs;
  }

  public capabilities(): Promise<AionUpdateServiceCapability> {
    if (this.capabilityRequest !== undefined) return this.capabilityRequest;
    const request = this.send({ protocol: 3, command: 'update_capabilities', update: {} })
      .then(parseCapabilities).catch((error: unknown) => ({
      kind: 'unavailable' as const,
      reason: error instanceof Error && reason(error.message) ? error.message : 'AION_UPDATE_SERVICE_UNAVAILABLE',
    }));
    this.capabilityRequest = request;
    void request.then((capability) => {
      if (capability.kind !== 'available' && this.capabilityRequest === request) this.capabilityRequest = undefined;
    });
    return request;
  }

  public async prepare(input: AionUpdatePrepareRequest): Promise<AionPreparedTransaction> {
    if (!record(input) || !isAbsolute(input.packageDirectory) || !IDENTIFIER.test(input.requestId)
      || !record(input.tunnel) || typeof input.tunnel.enabled !== 'boolean' || typeof input.tunnel.wasConnected !== 'boolean'
      || !digest(input.tunnel.profileDigest)) {
      throw serviceError('AION_UPDATE_REQUEST_INVALID');
    }
    const key = input.requestId;
    const identity = fingerprint({ packageDirectory: input.packageDirectory, requestId: input.requestId,
      tunnel: { enabled: input.tunnel.enabled, wasConnected: input.tunnel.wasConnected, profileDigest: input.tunnel.profileDigest } });
    const existing = this.preparations.get(key);
    if (existing !== undefined) {
      if (existing.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (existing.state === 'uncertain') throw existing.error ?? serviceError('AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN');
      if (existing.state === 'failed') throw existing.error ?? serviceError('AION_UPDATE_PREPARE_FAILED');
      return existing.value ?? existing.promise;
    }
    await this.requireV3Authority();
    const concurrent = this.preparations.get(key);
    if (concurrent !== undefined) {
      if (concurrent.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (concurrent.state === 'uncertain') throw concurrent.error ?? serviceError('AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN');
      if (concurrent.state === 'failed') throw concurrent.error ?? serviceError('AION_UPDATE_PREPARE_FAILED');
      return concurrent.value ?? concurrent.promise;
    }
    const request: WindowsUpdateServiceRequest = { protocol: 3, command: 'update_prepare', update: input };
    const entry: RequestRecord<AionPreparedTransaction> = {
      fingerprint: identity,
      state: 'pending',
      promise: this.send(request)
        .then((value) => parsePrepared(value, input.requestId))
        .then((value) => {
          entry.state = 'complete'; entry.value = value;
          this.transactionBindings.set(value.transactionId, {
            challenge: value.challenge, requestId: value.requestId,
            receiptEnvelopeSha256: value.receiptEnvelopeSha256, releaseIdentitySha256: value.releaseIdentitySha256,
            transactionBindingSha256: value.transactionBindingSha256,
            sourceCommit: value.sourceCommit, workerProtocol: value.workerProtocol,
            serviceProtocol: value.serviceProtocol, migrationContractSha256: value.migrationContractSha256,
          });
          return value;
        })
        .catch(async (error: unknown) => {
          if (!definitivePrepareRefusal(error)) {
            entry.state = 'uncertain';
            try {
              await this.reconcileRequest(input.requestId);
              entry.error = serviceError('AION_UPDATE_PREPARE_STATE_ADVANCED');
            } catch {
              entry.error = serviceError('AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN');
            }
          } else {
            entry.state = 'failed';
            entry.error = error instanceof Error ? error : serviceError('AION_UPDATE_PREPARE_FAILED');
          }
          throw entry.error;
        }),
    };
    this.preparations.set(key, entry);
    return entry.promise;
  }

  public async execute(transactionId: string, challenge: string): Promise<AionUpdateExecuteResult> {
    if (!TRANSACTION_ID.test(transactionId) || !/^[a-f0-9]{64}$/.test(challenge)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    const binding = this.transactionBindings.get(transactionId);
    if (binding === undefined) throw serviceError('AION_UPDATE_TRANSACTION_BINDING_MISSING');
    if (binding.challenge !== challenge) throw serviceError('AION_UPDATE_TRANSACTION_BINDING_MISMATCH');
    if (this.aborts.has(transactionId)) throw serviceError('AION_UPDATE_ABORT_ALREADY_REQUESTED');
    const identity = fingerprint({ transactionId, challenge });
    const existing = this.executions.get(transactionId);
    if (existing !== undefined) {
      if (existing.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (existing.state === 'uncertain') return this.reconcileUncertainExecution(transactionId, existing);
      if (existing.state === 'failed') throw existing.error ?? serviceError('AION_UPDATE_EXECUTE_FAILED');
      return existing.value ?? existing.promise;
    }
    await this.requireV3Authority();
    if (this.aborts.has(transactionId)) throw serviceError('AION_UPDATE_ABORT_ALREADY_REQUESTED');
    const concurrent = this.executions.get(transactionId);
    if (concurrent !== undefined) {
      if (concurrent.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (concurrent.state === 'uncertain') return this.reconcileUncertainExecution(transactionId, concurrent);
      if (concurrent.state === 'failed') throw concurrent.error ?? serviceError('AION_UPDATE_EXECUTE_FAILED');
      return concurrent.value ?? concurrent.promise;
    }
    const entry: RequestRecord<AionUpdateExecuteResult> = {
      fingerprint: identity,
      state: 'pending',
      promise: this.invoke('update_execute', { transactionId, requestId: binding.requestId, challenge }).then((value) => {
        parseTransactionResult(value, 'accepted', transactionId);
        const result: AionUpdateExecuteResult = { kind: 'accepted', transactionId };
        entry.state = 'complete'; entry.value = result; return result;
      }).catch(async (error: unknown) => {
        entry.state = 'uncertain';
        entry.error = error instanceof Error ? error : serviceError('AION_UPDATE_EXECUTION_OUTCOME_UNCERTAIN');
        try {
          const status = await this.status(transactionId);
          const result: AionUpdateExecuteResult = { kind: 'reconciled', status };
          entry.state = 'complete'; entry.value = result; return result;
        } catch {
          throw serviceError('AION_UPDATE_EXECUTION_OUTCOME_UNCERTAIN');
        }
      }),
    };
    this.executions.set(transactionId, entry);
    return entry.promise;
  }

  public async abort(transactionId: string, challenge: string): Promise<void> {
    if (!TRANSACTION_ID.test(transactionId) || !/^[a-f0-9]{64}$/.test(challenge)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    const binding = this.transactionBindings.get(transactionId);
    if (binding === undefined) throw serviceError('AION_UPDATE_TRANSACTION_BINDING_MISSING');
    if (binding.challenge !== challenge) throw serviceError('AION_UPDATE_TRANSACTION_BINDING_MISMATCH');
    if (this.executions.has(transactionId)) throw serviceError('AION_UPDATE_EXECUTION_ALREADY_REQUESTED');
    const identity = fingerprint({ transactionId, challenge });
    const existing = this.aborts.get(transactionId);
    if (existing !== undefined) {
      if (existing.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (existing.state === 'uncertain') throw serviceError('AION_UPDATE_ABORT_OUTCOME_UNCERTAIN');
      if (existing.state === 'failed') throw existing.error ?? serviceError('AION_UPDATE_ABORT_FAILED');
      return existing.value ?? existing.promise;
    }
    await this.requireV3Authority();
    if (this.executions.has(transactionId)) throw serviceError('AION_UPDATE_EXECUTION_ALREADY_REQUESTED');
    const concurrent = this.aborts.get(transactionId);
    if (concurrent !== undefined) {
      if (concurrent.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (concurrent.state === 'uncertain') throw serviceError('AION_UPDATE_ABORT_OUTCOME_UNCERTAIN');
      if (concurrent.state === 'failed') throw concurrent.error ?? serviceError('AION_UPDATE_ABORT_FAILED');
      return concurrent.value ?? concurrent.promise;
    }
    const entry: RequestRecord<void> = {
      fingerprint: identity,
      state: 'pending',
      promise: this.invoke('update_abort', { transactionId, requestId: binding.requestId, challenge }).then((value) => {
        parseTransactionResult(value, 'aborted', transactionId); entry.state = 'complete'; return undefined;
      }).catch((error: unknown) => {
        entry.state = 'uncertain'; entry.error = error instanceof Error ? error : serviceError('AION_UPDATE_ABORT_OUTCOME_UNCERTAIN'); throw entry.error;
      }),
    };
    this.aborts.set(transactionId, entry);
    return entry.promise;
  }

  public async status(transactionId: string, requestId?: string): Promise<AionUpdateTransactionStatus> {
    if (!TRANSACTION_ID.test(transactionId)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    const boundRequestId = requestId ?? this.transactionBindings.get(transactionId)?.requestId;
    if (boundRequestId !== undefined && !IDENTIFIER.test(boundRequestId)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    await this.requireV3Authority();
    const update = boundRequestId === undefined ? { transactionId } : { transactionId, requestId: boundRequestId };
    return parseStatus(await this.invoke('update_status', update), transactionId, boundRequestId);
  }

  /** Reconciles an uncertain Prepare by its original request identity. It never retries Prepare. */
  public async reconcileRequest(requestId: string): Promise<AionUpdateTransactionStatus> {
    if (!IDENTIFIER.test(requestId)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    await this.requireV3Authority();
    return parseRequestStatus(await this.invoke('update_status', { requestId }), requestId);
  }

  public async boot(launchId: string, challenge: string): Promise<Record<string, unknown>> {
    if (!TRANSACTION_ID.test(launchId) || !/^[a-f0-9]{64}$/.test(challenge)) throw serviceError('AION_UPDATE_REQUEST_INVALID');
    await this.requireV3Authority();
    const value = await this.invoke('update_boot', { launchId, challenge });
    if (!record(value) || value.kind !== 'managed_ready' || value.safeToStart !== true
      || typeof value.installationId !== 'string' || !digest(value.installationId) || typeof value.version !== 'string'
      || typeof value.dataGenerationId !== 'string' || !TRANSACTION_ID.test(value.dataGenerationId)
      || typeof value.mode !== 'string' || typeof value.dataPath !== 'string' || typeof value.healthRequired !== 'boolean'
      || !exactKeys(value, ['kind', 'safeToStart', 'installationId', 'version', 'dataGenerationId', 'mode', 'dataPath', 'healthRequired'])) {
      throw serviceError('AION_UPDATE_SERVICE_RESPONSE_INVALID');
    }
    return value;
  }

  public async health(input: { readonly transactionId: string; readonly challenge: string; readonly version: string;
    readonly dataGenerationId: string; readonly tunnelConnected: boolean; readonly profileDigest: string;
    readonly migrationReady: boolean; readonly runtimeReady: boolean }): Promise<void> {
    if (!record(input) || !TRANSACTION_ID.test(input.transactionId) || !/^[a-f0-9]{64}$/.test(input.challenge)
      || !TRANSACTION_ID.test(input.dataGenerationId) || !digest(input.profileDigest) || typeof input.version !== 'string'
      || !VERSION.test(input.version) || typeof input.tunnelConnected !== 'boolean'
      || typeof input.migrationReady !== 'boolean' || typeof input.runtimeReady !== 'boolean') {
      throw serviceError('AION_UPDATE_REQUEST_INVALID');
    }
    const identity = fingerprint(input);
    const existing = this.healthChecks.get(input.transactionId);
    if (existing !== undefined) {
      if (existing.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (existing.state === 'uncertain') throw serviceError('AION_UPDATE_HEALTH_OUTCOME_UNCERTAIN');
      if (existing.state === 'failed') throw existing.error ?? serviceError('AION_UPDATE_HEALTH_FAILED');
      return existing.value ?? existing.promise;
    }
    await this.requireV3Authority();
    const concurrent = this.healthChecks.get(input.transactionId);
    if (concurrent !== undefined) {
      if (concurrent.fingerprint !== identity) throw serviceError('AION_UPDATE_DUPLICATE_REQUEST_CONFLICT');
      if (concurrent.state === 'uncertain') throw serviceError('AION_UPDATE_HEALTH_OUTCOME_UNCERTAIN');
      if (concurrent.state === 'failed') throw concurrent.error ?? serviceError('AION_UPDATE_HEALTH_FAILED');
      return concurrent.value ?? concurrent.promise;
    }
    const entry: RequestRecord<void> = {
      fingerprint: identity,
      state: 'pending',
      promise: this.invoke('update_health', input).then((value) => {
        parseTransactionResult(value, 'healthy', input.transactionId); entry.state = 'complete'; return undefined;
      }).catch((error: unknown) => {
        entry.state = 'uncertain'; entry.error = error instanceof Error ? error : serviceError('AION_UPDATE_HEALTH_OUTCOME_UNCERTAIN');
        throw entry.error;
      }),
    };
    this.healthChecks.set(input.transactionId, entry);
    return entry.promise;
  }

  private async requireV3Authority(): Promise<void> {
    const capability = await this.capabilities();
    if (capability.kind !== 'available') throw serviceError(capability.reason);
  }

  private async reconcileUncertainExecution(transactionId: string,
    entry: RequestRecord<AionUpdateExecuteResult>): Promise<AionUpdateExecuteResult> {
    try {
      const result: AionUpdateExecuteResult = { kind: 'reconciled', status: await this.status(transactionId,
        this.transactionBindings.get(transactionId)?.requestId) };
      entry.state = 'complete';
      entry.value = result;
      delete entry.error;
      return result;
    } catch {
      entry.state = 'uncertain';
      entry.error = serviceError('AION_UPDATE_EXECUTION_OUTCOME_UNCERTAIN');
      throw entry.error;
    }
  }

  private send(request: WindowsUpdateServiceRequest): Promise<unknown> {
    const requestTimeoutMs = request.command === 'update_prepare' ? this.prepareTimeoutMs : this.requestTimeoutMs;
    return timeout(Promise.resolve().then(() => this.transport.requestUpdate(request)),
      requestTimeoutMs, 'AION_UPDATE_SERVICE_TIMEOUT').catch((error: unknown) => {
      if (request.command !== 'update_capabilities') this.capabilityRequest = undefined;
      throw error;
    });
  }

  private invoke(command: 'update_execute' | 'update_abort' | 'update_status' | 'update_boot' | 'update_health', update: Record<string, unknown>): Promise<unknown> {
    const request = { protocol: 3, command, update } as WindowsUpdateServiceRequest;
    return this.send(request);
  }
}

export const AION_WINDOWS_UPDATE_BRIDGE_PROTOCOL = 1;

export type NativeUpdateWorkerCapabilityProbe = () => Promise<unknown>;
export type NativeUpdateWorkerCapabilityVerifier = (capability: unknown) => boolean;

export type AionWindowsUpdateBridgeCapability =
  | { readonly kind: 'available'; readonly bridgeProtocol: 1; readonly workerVerified: true;
      readonly serviceCapability: Extract<AionUpdateServiceCapability, { readonly kind: 'available' }> }
  | { readonly kind: 'manual-bootstrap'; readonly bridgeProtocol: 1; readonly workerVerified: boolean;
      readonly reason: string; readonly serviceCapability: AionUpdateServiceCapability }
  | { readonly kind: 'unavailable'; readonly bridgeProtocol: 1; readonly workerVerified: boolean;
      readonly reason: string; readonly serviceCapability: AionUpdateServiceCapability };

function capabilityReason(value: unknown): string | undefined {
  if (!record(value) || !reason(value.reason)) return undefined;
  return value.reason;
}

/**
 * Bridges the verified Native Worker capability probe to the existing service adapter.
 * The service transport remains the existing Desktop IPC and named-pipe path. This class
 * owns no transaction state machine and creates no privileged endpoint.
 */
export class AionWindowsUpdateTransactionBridge {
  private readonly workerCapability: NativeUpdateWorkerCapabilityProbe;
  private readonly workerVerified: NativeUpdateWorkerCapabilityVerifier;
  private readonly service: AionUpdateServiceAdapter;

  public constructor(
    workerCapability: NativeUpdateWorkerCapabilityProbe,
    workerVerified: NativeUpdateWorkerCapabilityVerifier,
    service: AionUpdateServiceAdapter,
  ) {
    this.workerCapability = workerCapability;
    this.workerVerified = workerVerified;
    this.service = service;
  }

  public async capabilities(): Promise<AionWindowsUpdateBridgeCapability> {
    let worker: unknown;
    try {
      worker = await this.workerCapability();
    } catch {
      worker = undefined;
    }
    let verified = false;
    try {
      verified = this.workerVerified(worker);
    } catch {
      verified = false;
    }
    const serviceCapability = await this.service.capabilities();
    if (!verified) {
      return {
        kind: 'manual-bootstrap',
        bridgeProtocol: AION_WINDOWS_UPDATE_BRIDGE_PROTOCOL,
        workerVerified: false,
        reason: capabilityReason(worker) ?? 'AION_UPDATE_WORKER_UNAVAILABLE',
        serviceCapability,
      };
    }
    if (serviceCapability.kind !== 'available') {
      return {
        kind: serviceCapability.kind,
        bridgeProtocol: AION_WINDOWS_UPDATE_BRIDGE_PROTOCOL,
        workerVerified: true,
        reason: serviceCapability.reason,
        serviceCapability,
      };
    }
    return {
      kind: 'available',
      bridgeProtocol: AION_WINDOWS_UPDATE_BRIDGE_PROTOCOL,
      workerVerified: true,
      serviceCapability,
    };
  }

  public async prepare(input: AionUpdatePrepareRequest): Promise<AionPreparedTransaction> {
    await this.requireAvailable();
    return this.service.prepare(input);
  }

  public async execute(transactionId: string, challenge: string): Promise<AionUpdateExecuteResult> {
    await this.requireAvailable();
    return this.service.execute(transactionId, challenge);
  }

  public async abort(transactionId: string, challenge: string): Promise<void> {
    await this.requireAvailable();
    return this.service.abort(transactionId, challenge);
  }

  public async status(transactionId: string): Promise<AionUpdateTransactionStatus> {
    await this.requireAvailable();
    return this.service.status(transactionId);
  }

  public async reconcileRequest(requestId: string): Promise<AionUpdateTransactionStatus> {
    await this.requireAvailable();
    return this.service.reconcileRequest(requestId);
  }

  public async boot(launchId: string, challenge: string): Promise<Record<string, unknown>> {
    await this.requireAvailable();
    return this.service.boot(launchId, challenge);
  }

  public async health(input: Parameters<AionUpdateServiceAdapter['health']>[0]): Promise<void> {
    await this.requireAvailable();
    return this.service.health(input);
  }

  private async requireAvailable(): Promise<void> {
    const capability = await this.capabilities();
    if (capability.kind !== 'available') throw serviceError(capability.reason);
  }
}
