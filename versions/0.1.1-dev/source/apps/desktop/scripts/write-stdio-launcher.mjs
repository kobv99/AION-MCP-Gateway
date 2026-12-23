import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(desktopRoot, 'build');
const cmdPath = path.join(buildDir, 'aion-mcp-stdio.cmd');
const shellPath = path.join(buildDir, 'aion-mcp-stdio.sh');
const bridgeSourcePath = path.join(desktopRoot, 'scripts', 'mcp-stdio-bridge.cjs');
const bridgeBuildPath = path.join(buildDir, 'aion-mcp-stdio-bridge.cjs');
const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);

if (nodeMajor !== 24) throw new Error(`AION packaged stdio requires the build runtime to be Node.js 24.x; got ${process.versions.node}`);

const windowsContents = `@echo off
setlocal
set "BASE=%~dp0"
set "APP=%BASE%aion-mcp-gateway.exe"
if not exist "%APP%" (
  echo aion-mcp-stdio: packaged Electron executable missing: %APP% 1>&2
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE=1"
"%APP%" "%BASE%aion-mcp-stdio-bridge.cjs" %*
exit /b %ERRORLEVEL%
`;

const shellContents = `#!/bin/sh
set -eu
BASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP=""
for candidate in \
  "$BASE/aion-mcp-gateway" \
  "$BASE/AION MCP Gateway.app/Contents/MacOS/aion-mcp-gateway" \
  "$BASE/MacOS/aion-mcp-gateway" \
  "$BASE/../MacOS/aion-mcp-gateway" \
  "$BASE/../lib/aion-mcp-gateway/aion-mcp-gateway" \
  "$BASE/../opt/aion-mcp-gateway/aion-mcp-gateway"; do
  if [ -x "$candidate" ]; then APP="$candidate"; break; fi
done
if [ -z "$APP" ]; then
  echo "aion-mcp-stdio: packaged Electron executable was not found beside the launcher" >&2
  exit 1
fi
exec "$APP" --mcp-stdio "$@"
`;

mkdirSync(buildDir, { recursive: true });
writeFileSync(cmdPath, windowsContents.replace(/\n/g, '\r\n'), 'utf8');
copyFileSync(bridgeSourcePath, bridgeBuildPath);
writeFileSync(shellPath, shellContents, { encoding: 'utf8', mode: 0o755 });
try { chmodSync(shellPath, 0o755); } catch { /* Windows checkout does not expose POSIX mode bits. */ }
process.stdout.write(`Generated packaged Electron STDIO launchers: ${cmdPath}, ${shellPath}\n`);
