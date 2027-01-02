export type WindowsUpdateServiceRequest = { readonly protocol: 3 } & (
  | { readonly command: 'update_capabilities'; readonly update: Record<string, never> }
  | { readonly command: 'update_enroll'; readonly update: { readonly packageDirectory: string } }
  | { readonly command: 'update_prepare'; readonly update: {
    readonly packageDirectory: string; readonly requestId: string;
    readonly tunnel: { readonly enabled: boolean; readonly wasConnected: boolean; readonly profileDigest: string };
  } }
  | { readonly command: 'update_execute' | 'update_abort'; readonly update: {
    readonly transactionId: string; readonly requestId: string; readonly challenge: string;
  } }
  | { readonly command: 'update_status'; readonly update: { readonly transactionId: string; readonly requestId?: string } | { readonly requestId: string } }
  | { readonly command: 'update_boot'; readonly update: { readonly launchId: string; readonly challenge: string } }
  | { readonly command: 'update_health'; readonly update: {
    readonly transactionId: string; readonly challenge: string; readonly version: string; readonly dataGenerationId: string;
    readonly tunnelConnected: boolean; readonly profileDigest: string; readonly migrationReady: boolean; readonly runtimeReady: boolean;
  } }
);
