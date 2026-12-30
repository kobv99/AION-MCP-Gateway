export interface NativeUpdateWorkerNegotiation {
  readonly bridgeProtocol: number;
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

const REASON = /^[A-Z][A-Z0-9_]{0,127}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactFields(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => keys.includes(key));
}

function position(value: unknown): boolean {
  return value === null || typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value)
    && BigInt(value) <= 18_446_744_073_709_551_615n;
}

/** Parses only the Native Worker capability payload. Envelope identity is checked by the caller. */
export function parseNativeUpdateCapabilityResult(value: unknown): Record<string, unknown> {
  if (!record(value) || value.kind !== 'capabilities') throw new Error('UPDATE_WORKER_RESPONSE_INVALID');
  if (exactFields(value, ['kind', 'platform', 'architecture', 'automaticInstallation', 'reason'])
    && value.platform === 'windows' && value.architecture === 'x64'
    && value.automaticInstallation === 'unavailable' && value.reason === 'TRANSACTION_BOOTSTRAP_ONLY') {
    return { kind: 'unavailable', reason: 'TRANSACTION_BOOTSTRAP_ONLY' };
  }
  const bridgeKeys = [
    'kind', 'platform', 'architecture', 'bridgeProtocol', 'workerProtocol', 'serviceProtocol', 'authorizationProtocol',
    'schemaSupported', 'receiptVerified', 'authorityTrusted', 'transactionAdmitted', 'executionAvailable',
    'operationallyQualified', 'automaticInstallation', 'reason',
  ] as const;
  if (exactFields(value, bridgeKeys)
    && value.platform === 'windows' && value.architecture === 'x64'
    && Number.isInteger(value.bridgeProtocol) && Number.isInteger(value.workerProtocol)
    && Number.isInteger(value.serviceProtocol) && Number.isInteger(value.authorizationProtocol)
    && ['schemaSupported', 'receiptVerified', 'authorityTrusted', 'transactionAdmitted', 'executionAvailable', 'operationallyQualified']
      .every((key) => typeof value[key] === 'boolean')
    && value.automaticInstallation === 'unavailable' && typeof value.reason === 'string' && REASON.test(value.reason)) {
    const negotiation: NativeUpdateWorkerNegotiation = {
      bridgeProtocol: value.bridgeProtocol as number,
      workerProtocol: value.workerProtocol as number,
      serviceProtocol: value.serviceProtocol as number,
      authorizationProtocol: value.authorizationProtocol as number,
      schemaSupported: value.schemaSupported as boolean,
      receiptVerified: value.receiptVerified as boolean,
      authorityTrusted: value.authorityTrusted as boolean,
      transactionAdmitted: value.transactionAdmitted as boolean,
      executionAvailable: value.executionAvailable as boolean,
      operationallyQualified: value.operationallyQualified as boolean,
    };
    const reason = negotiation.bridgeProtocol !== 1 || negotiation.workerProtocol !== 1
      ? 'AION_UPDATE_WORKER_PROTOCOL_UNSUPPORTED'
      : negotiation.serviceProtocol !== 3 || negotiation.authorizationProtocol !== 3
        ? 'AION_UPDATE_SERVICE_PROTOCOL_UNSUPPORTED'
        : value.reason;
    return { kind: 'unavailable', reason, negotiation };
  }
  const availableKeys = [
    'kind', 'platform', 'architecture', 'automaticInstallation', 'authorityEnrollment', 'packageAuthentication',
    'consentBinding', 'applicationDataActivation', 'independentHealthCheck', 'rollback', 'tunnelRestoration',
    'silentInstall', 'automaticRelaunch',
  ] as const;
  if (exactFields(value, availableKeys)
    && value.platform === 'windows' && value.architecture === 'x64' && value.automaticInstallation === 'available'
    && value.authorityEnrollment === 'verified' && value.packageAuthentication === 'verified'
    && value.consentBinding === 'version-and-predecessor' && value.applicationDataActivation === 'atomic'
    && value.independentHealthCheck === 'verified' && value.rollback === 'verified' && value.tunnelRestoration === 'verified'
    && value.silentInstall === true && value.automaticRelaunch === true) {
    return {
      kind: 'available', platform: 'win32', architecture: 'x64', authorityEnrollment: 'verified',
      packageAuthentication: 'verified', consentBinding: 'version-and-predecessor',
      applicationDataActivation: 'atomic', independentHealthCheck: 'verified', rollback: 'verified',
      tunnelRestoration: 'verified', silentInstall: true, automaticRelaunch: true,
    };
  }
  throw new Error('UPDATE_WORKER_RESPONSE_INVALID');
}

/** Validates the pinned Worker envelope before parsing its versioned capability payload. */
export function parseNativeUpdateWorkerCapabilityReply(value: unknown,
  expected: { readonly installationId: string; readonly requestId: string }, buildId: string): Record<string, unknown> {
  if (!record(value) || !exactFields(value, ['protocol', 'buildId', 'installationId', 'requestId', 'generation', 'revision', 'result'])
    || value.protocol !== 1 || value.buildId !== buildId || value.installationId !== expected.installationId
    || value.requestId !== expected.requestId || !position(value.generation) || !position(value.revision)
    || (value.generation === null) !== (value.revision === null) || !record(value.result)
    || value.result.kind !== 'capabilities') {
    throw new Error('UPDATE_WORKER_RESPONSE_INVALID');
  }
  return parseNativeUpdateCapabilityResult(value.result);
}
