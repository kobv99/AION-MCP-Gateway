import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configureLinuxAutostart } from '../src/main/linux-autostart.js';

describe('Linux XDG autostart', () => {
  it('writes only the AION entry atomically and escapes executable paths', async (): Promise<void> => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lnwjud-autostart-'));
    try {
      const file = await configureLinuxAutostart({ configDirectory: root, executablePath: '/opt/aion-mcp-gateway path/aion-mcp-gateway', enabled: true });
      await expect(readFile(file, 'utf8')).resolves.toContain('Exec=/opt/aion-mcp-gateway\\spath/aion-mcp-gateway');
      await expect(readFile(file, 'utf8')).resolves.toContain('TryExec=/opt/aion-mcp-gateway\\spath/aion-mcp-gateway');
      await configureLinuxAutostart({ configDirectory: root, executablePath: '/opt/aion-mcp-gateway path/aion-mcp-gateway', enabled: false });
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
