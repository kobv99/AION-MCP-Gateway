import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED,
  AION_DESKTOP_TRANSACTION_COORDINATOR_INTEGRATED,
  hasTransactionalWindowsUpdateAuthority,
  resolveWindowsUpdateRoute,
} from '../src/main/update-authority-contract.ts';

test('requires packaged runtime, verified bootstrap and V3 service protocol for transactional authority', () => {
  const eligible = {
    packaged: true,
    bootstrapCapabilityVerified: true,
    serviceCapabilityAvailable: true,
    transactionCoordinatorIntegrated: true,
  };

  assert.equal(hasTransactionalWindowsUpdateAuthority(eligible), true);
  assert.equal(hasTransactionalWindowsUpdateAuthority({ ...eligible, serviceCapabilityAvailable: false }), false);
  assert.equal(hasTransactionalWindowsUpdateAuthority({ ...eligible, bootstrapCapabilityVerified: false }), false);
  assert.equal(hasTransactionalWindowsUpdateAuthority({ ...eligible, packaged: false }), false);
});

test('routes a verified release to manual handoff when service capability is not V3-ready', () => {
  const serviceCapabilityAvailable = false;
  const route = resolveWindowsUpdateRoute({
    packaged: true,
    releaseMetadataVerified: true,
    nativeAuthorityAvailable: hasTransactionalWindowsUpdateAuthority({
      packaged: true,
      bootstrapCapabilityVerified: true,
      serviceCapabilityAvailable,
      transactionCoordinatorIntegrated: true,
    }),
    transactionCoordinatorIntegrated: true,
  });

  assert.equal(route, 'manual-release');
});

test('keeps the Candidate Desktop production transaction execution gate closed', () => {
  assert.equal(AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED, false);
  assert.equal(AION_DESKTOP_TRANSACTION_COORDINATOR_INTEGRATED, false);
  const authority = hasTransactionalWindowsUpdateAuthority({
    packaged: true,
    bootstrapCapabilityVerified: true,
    serviceCapabilityAvailable: true,
    transactionCoordinatorIntegrated: AION_DESKTOP_TRANSACTION_COORDINATOR_INTEGRATED,
  });
  assert.equal(AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED && authority, false);
  assert.equal(resolveWindowsUpdateRoute({ packaged: true, releaseMetadataVerified: true,
    nativeAuthorityAvailable: true, transactionCoordinatorIntegrated: false }), 'manual-release');
});

