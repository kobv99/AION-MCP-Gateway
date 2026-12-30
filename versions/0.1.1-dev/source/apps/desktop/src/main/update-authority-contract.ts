export type WindowsUpdateRoute = 'transactional' | 'manual-release' | 'blocked';

export const AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED = false;
export const AION_DESKTOP_TRANSACTION_COORDINATOR_INTEGRATED = false;

export interface WindowsUpdateRouteInput {
  readonly packaged: boolean;
  readonly releaseMetadataVerified: boolean;
  readonly nativeAuthorityAvailable: boolean;
  readonly transactionCoordinatorIntegrated: boolean;
}

export interface WindowsUpdateAuthorityGateInput {
  readonly packaged: boolean;
  readonly bootstrapCapabilityVerified: boolean;
  readonly serviceCapabilityAvailable: boolean;
  readonly transactionCoordinatorIntegrated: boolean;
}

export function hasTransactionalWindowsUpdateAuthority(input: WindowsUpdateAuthorityGateInput): boolean {
  return input.packaged && input.bootstrapCapabilityVerified && input.serviceCapabilityAvailable
    && input.transactionCoordinatorIntegrated;
}

/**
 * A package may enter the in-app transaction only when the packaged runtime has
 * verified release metadata and the native transaction authority is available.
 * The manual route only opens the exact verified GitHub release page. It never
 * downloads, installs, or claims rollback support.
 */
export function resolveWindowsUpdateRoute(input: WindowsUpdateRouteInput): WindowsUpdateRoute {
  if (!input.packaged || !input.releaseMetadataVerified) return 'blocked';
  return input.nativeAuthorityAvailable && input.transactionCoordinatorIntegrated ? 'transactional' : 'manual-release';
}
