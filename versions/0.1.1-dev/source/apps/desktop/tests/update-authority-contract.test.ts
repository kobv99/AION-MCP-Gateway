import { describe, expect, it } from 'vitest';
import { resolveWindowsUpdateRoute } from '../src/main/update-authority-contract.js';

describe('Windows update authority contract', () => {
  it('blocks un-packaged or unsigned release metadata before either route', () => {
    expect(resolveWindowsUpdateRoute({ packaged: false, releaseMetadataVerified: true,
      nativeAuthorityAvailable: true, transactionCoordinatorIntegrated: true })).toBe('blocked');
    expect(resolveWindowsUpdateRoute({ packaged: true, releaseMetadataVerified: false,
      nativeAuthorityAvailable: true, transactionCoordinatorIntegrated: true })).toBe('blocked');
  });

  it('requires the integrated transaction coordinator before transactional installation', () => {
    expect(resolveWindowsUpdateRoute({ packaged: true, releaseMetadataVerified: true, nativeAuthorityAvailable: true,
      transactionCoordinatorIntegrated: true })).toBe('transactional');
    expect(resolveWindowsUpdateRoute({ packaged: true, releaseMetadataVerified: true, nativeAuthorityAvailable: true,
      transactionCoordinatorIntegrated: false })).toBe('manual-release');
    expect(resolveWindowsUpdateRoute({ packaged: true, releaseMetadataVerified: true, nativeAuthorityAvailable: false,
      transactionCoordinatorIntegrated: true })).toBe('manual-release');
  });
});
