import { describe, expect, it } from 'vitest';
import { DesktopStartupIntents, shouldHoldSingleInstanceLock, wantsMcpStdio } from '../src/main/instance-lock.js';

describe('instance lock', () => {
  it('skips the single-instance lock for --mcp-stdio so tunnel can launch beside the dashboard', () => {
    expect(wantsMcpStdio(['aion-mcp-gateway.exe', '--mcp-stdio'])).toBe(true);
    expect(shouldHoldSingleInstanceLock(['aion-mcp-gateway.exe', '--mcp-stdio'])).toBe(false);
  });

  it('keeps the lock for the dashboard and log viewer', () => {
    expect(shouldHoldSingleInstanceLock(['aion-mcp-gateway.exe'])).toBe(true);
    expect(shouldHoldSingleInstanceLock(['aion-mcp-gateway.exe', '--log-viewer'])).toBe(true);
  });

  it('keeps both second-instance actions until admission and runtime are ready', () => {
    const received: string[] = [];
    const intents = new DesktopStartupIntents((intent) => received.push(intent));
    intents.receive(['aion-mcp-gateway.exe', '--log-viewer']);
    intents.receive(['aion-mcp-gateway.exe']);
    intents.receive(['aion-mcp-gateway.exe', '--log-viewer']);
    expect(received).toEqual([]);
    intents.ready();
    expect(received).toEqual(['log-viewer', 'show']);
    intents.ready();
    intents.receive(['aion-mcp-gateway.exe']);
    expect(received).toEqual(['log-viewer', 'show', 'show']);
  });

  it('discards queued and future actions when admission or startup fails', () => {
    const received: string[] = [];
    const intents = new DesktopStartupIntents((intent) => received.push(intent));
    intents.receive(['aion-mcp-gateway.exe', '--log-viewer']);
    intents.cancel();
    intents.ready();
    intents.receive(['aion-mcp-gateway.exe']);
    expect(received).toEqual([]);
  });
});
