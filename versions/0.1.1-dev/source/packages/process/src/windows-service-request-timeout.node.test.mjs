import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WINDOWS_UPDATE_SERVICE_LONG_REQUEST_TIMEOUT_MS,
  windowsContainmentRequestTimeoutMs,
} from './windows-service-request-timeout.ts';

test('keeps Update Prepare and enrollment parent-process budgets beyond the service deadline', () => {
  assert.equal(WINDOWS_UPDATE_SERVICE_LONG_REQUEST_TIMEOUT_MS, 180_000);
  assert.equal(windowsContainmentRequestTimeoutMs('update_prepare'), 180_000);
  assert.equal(windowsContainmentRequestTimeoutMs('update_enroll'), 180_000);
});

test('keeps short update observation and existing process-control budgets unchanged', () => {
  assert.equal(windowsContainmentRequestTimeoutMs('update_status'), 15_000);
  assert.equal(windowsContainmentRequestTimeoutMs('control'), 120_000);
  assert.equal(windowsContainmentRequestTimeoutMs('run'), 40_000);
  assert.equal(windowsContainmentRequestTimeoutMs('mcp_close_child'), 40_000);
  assert.equal(windowsContainmentRequestTimeoutMs('other'), 15_000);
});
