import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveLnwjudDataPath } from './data-path.js';

describe('resolveLnwjudDataPath', () => {
  it('uses the same explicit override for Desktop and MCP', () => {
    expect(resolveLnwjudDataPath({ AION_DATA_PATH: 'D:\\agent-data', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, undefined, 'win32')).toBe(path.win32.resolve('D:\\agent-data'));
  });

  it('defaults to the per-user roaming AppData AION-MCP-Gateway directory', () => {
    expect(resolveLnwjudDataPath({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, undefined, 'win32')).toBe(path.win32.resolve('C:\\Users\\u\\AppData\\Roaming\\AION-MCP-Gateway'));
  });

  it('accepts Electron appData as a fallback without embedding a build-machine profile', () => {
    expect(resolveLnwjudDataPath({}, 'C:\\Users\\end-user\\AppData\\Roaming', 'win32')).toBe(path.win32.resolve('C:\\Users\\end-user\\AppData\\Roaming\\AION-MCP-Gateway'));
  });

  it.each([
    ['darwin', '/Users/alice/Library/Application Support/AION-MCP-Gateway'],
    ['linux', '/home/alice/.local/share/AION-MCP-Gateway'],
  ] as const)('uses host-native default data paths on %s', (platform, expected) => {
    expect(resolveLnwjudDataPath({ HOME: platform === 'darwin' ? '/Users/alice' : '/home/alice' }, undefined, platform)).toBe(expected);
  });

  it('prefers the Electron appData path in packaged macOS/Linux mode', () => {
    expect(resolveLnwjudDataPath({ HOME: '/Users/alice' }, '/Users/alice/Library/Application Support', 'darwin')).toBe('/Users/alice/Library/Application Support/AION-MCP-Gateway');
    expect(resolveLnwjudDataPath({ HOME: '/home/alice' }, '/home/alice/.config', 'linux')).toBe('/home/alice/.config/AION-MCP-Gateway');
  });

  it('uses an absolute XDG data directory on Linux and ignores a relative one', () => {
    expect(resolveLnwjudDataPath({ HOME: '/home/alice', XDG_DATA_HOME: '/mnt/data' }, undefined, 'linux')).toBe('/mnt/data/AION-MCP-Gateway');
    expect(resolveLnwjudDataPath({ HOME: '/home/alice', XDG_DATA_HOME: 'relative' }, undefined, 'linux')).toBe('/home/alice/.local/share/AION-MCP-Gateway');
  });

  it('ignores relative explicit data-path overrides instead of resolving them against the process cwd', () => {
    expect(resolveLnwjudDataPath({ AION_DATA_PATH: 'relative-data', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, undefined, 'win32'))
      .toBe('C:\\Users\\u\\AppData\\Roaming\\AION-MCP-Gateway');
    expect(resolveLnwjudDataPath({ AION_DATA_PATH: 'relative-data', HOME: '/home/alice' }, undefined, 'linux'))
      .toBe('/home/alice/.local/share/AION-MCP-Gateway');
  });

  it('ignores relative Electron appData values on every platform', () => {
    expect(resolveLnwjudDataPath({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'relative-appdata', 'win32'))
      .toBe('C:\\Users\\u\\AppData\\Roaming\\AION-MCP-Gateway');
    expect(resolveLnwjudDataPath({ HOME: '/Users/alice' }, 'relative-appdata', 'darwin'))
      .toBe('/Users/alice/Library/Application Support/AION-MCP-Gateway');
    expect(resolveLnwjudDataPath({ HOME: '/home/alice' }, 'relative-appdata', 'linux'))
      .toBe('/home/alice/.local/share/AION-MCP-Gateway');
  });
});
