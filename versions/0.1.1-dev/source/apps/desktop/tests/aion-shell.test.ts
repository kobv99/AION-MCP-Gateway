import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { EMPTY_TUNNEL_STATUS, type DashboardSnapshot } from '@aion/ipc-contracts';
import { ControlCenterPage } from '../src/renderer/features/home/ControlCenterPage.js';

const baseDashboard: DashboardSnapshot = {
  selectedWorkspace: null,
  activeWorkspaces: [],
  gitSummary: { branch: null, changedFiles: 0, stagedFiles: 0, message: '' },
  mcp: { running: false, url: null, workspaceId: null },
  codex: { installed: false, version: null },
  managedProcessCount: 0,
  auditEventCount: 0,
  recentAuditEvents: [],
  permissionProfile: 'balanced',
  capabilities: [],
  agentState: 'idle',
  mode: 'WORK',
  locale: 'en',
  unrestricted: false,
  allowAiDelete: false,
  stdioPermissionProfile: 'balanced',
  stdioStrictRoots: true,
  stdioAllowedRoots: ['C:\\workspace'],
  backups: [],
  connectionModes: { httpUrl: null, stdioCommand: 'AION MCP Gateway' },
  workLog: [],
  inFlight: [],
  tunnel: EMPTY_TUNNEL_STATUS,
  appVersion: '0.1.1-dev',
};

function render(dashboard: DashboardSnapshot, locale: 'th' | 'en' = 'en', tunnelStartPending = false): string {
  return renderToStaticMarkup(createElement(ControlCenterPage, {
    dashboard,
    locale,
    workspaces: [],
    mcpBusy: false,
    tunnelBusy: false,
    tunnelStartPending,
    onRefresh: async () => undefined,
    onStopMcp: async () => undefined,
    onRestartMcp: async () => undefined,
    onSelectWorkspace: async () => undefined,
    onSetWorkspaceActive: async () => undefined,
    onAddWorkspace: async () => true,
    onStartTunnel: async () => undefined,
    onStopTunnel: async () => undefined,
    onOpenTunnelSetup: () => undefined,
    onCaptureIncident: async () => undefined,
    incidentBusy: false,
    incidentClassification: null,
    incidentCapturedAt: null,
    incidentNotice: null,
  }));
}


import { AppShell } from '../src/renderer/features/shell/AppShell.js';
import { writeFileSync } from 'node:fs';
for(const locale of ['th','en'] as const) it('renders independent shell '+locale,()=>{
 const html=renderToStaticMarkup(createElement(AppShell,{
   locale,appVersion:'0.1.1-dev',screen:'home',hostPlatform:'win32',mcpRunning:false,desktopFullBypassOn:false,stdioFullBypassOn:false,updateStatus:null,
   onNavigate:()=>{},onLocaleChange:()=>{},onUpdateAction:()=>{},
   children:createElement('div',{dangerouslySetInnerHTML:{__html:render({...baseDashboard,locale},locale)}})
 }));
 expect(html).toContain('AION MCP Gateway');
 expect(html).not.toMatch(/lnwjud/i);
 expect(html.match(/class="[^"]* nav-item/g)).toHaveLength(9);
 writeFileSync('aion-shell-'+locale+'.html',html);
});
