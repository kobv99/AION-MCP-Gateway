// The authenticated helper caps Update Prepare/enrollment at 175 seconds.
// Keep the parent process alive slightly longer so it can receive that result.
export const WINDOWS_UPDATE_SERVICE_LONG_REQUEST_TIMEOUT_MS = 180_000;

export function windowsContainmentRequestTimeoutMs(command: string): number {
  if (command === 'control') return 120_000;
  if (command === 'update_prepare' || command === 'update_enroll') return WINDOWS_UPDATE_SERVICE_LONG_REQUEST_TIMEOUT_MS;
  if (command === 'run' || command === 'mcp_close_child' || command === 'mcp_close_connection') return 40_000;
  return 15_000;
}
