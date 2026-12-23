// Local AION portable package. The AION release updater remains disabled until
// its own trust root exists, so this package deliberately excludes its launcher,
// worker, and release-evidence hooks.
module.exports = {
  appId: 'local.aion.mcp.gateway',
  productName: 'AION MCP Gateway',
  asar: true,
  npmRebuild: false,
  directories: {
    output: 'dist/portable-local',
    buildResources: 'build',
  },
  files: [
    'dist/main/**/*',
    'dist/preload/**/*',
    'dist/renderer/**/*',
    'build/icon.ico',
    'build/icon.png',
    'package.json',
  ],
  publish: null,
  extraResources: [
    { from: '../../LICENSE', to: 'LICENSE' },
    { from: '../../THIRD_PARTY_NOTICES.md', to: 'THIRD_PARTY_NOTICES.md' },
    { from: 'build/native-containment', to: 'native-containment' },
    { from: 'build/tunnel-client', to: 'tunnel-client' },
    { from: 'build/runtime-tools', to: 'runtime-tools' },
    { from: 'build/ecc-runtime', to: 'ecc-runtime' },
    { from: '../../.agents/skills/aion-scheduled-continuation', to: 'agent-skills/aion-scheduled-continuation' },
    { from: '../../.agents/skills/ponytail', to: 'agent-skills/ponytail' },
    { from: '../../.agents/skills/ponytail-review', to: 'agent-skills/ponytail-review' },
    { from: '../../.agents/skills/ponytail-audit', to: 'agent-skills/ponytail-audit' },
    { from: '../../.agents/skills/ponytail-debt', to: 'agent-skills/ponytail-debt' },
    { from: '../../.agents/skills/ponytail-gain', to: 'agent-skills/ponytail-gain' },
    { from: '../../.agents/skills/ponytail-help', to: 'agent-skills/ponytail-help' },
  ],
  win: {
    executableName: 'aion-mcp-gateway',
    icon: 'build/icon.ico',
    target: [{ target: 'portable', arch: ['x64'] }],
    artifactName: 'AION-MCP-Gateway-Portable-${version}.${ext}',
    signAndEditExecutable: true,
    extraFiles: [
      { from: 'build/aion-mcp-stdio.cmd', to: 'aion-mcp-stdio.cmd' },
      { from: 'build/aion-mcp-stdio-bridge.cjs', to: 'aion-mcp-stdio-bridge.cjs' },
    ],
    extraResources: [
      { from: 'build/capability-bridge/windows-capability-bridge.ps1', to: 'windows-capability-bridge.ps1' },
      { from: 'build/capability-bridge/windows-capability-bridge.sha256', to: 'windows-capability-bridge.sha256' },
      { from: 'build/capability-bridge/windows-capability-bridge.integrity.json', to: 'windows-capability-bridge.integrity.json' },
      { from: '../../native/windows-ocr/bin/aion-windows-ocr.exe', to: 'windows-ocr/aion-windows-ocr.exe' },
      { from: '../../native/windows-secret-migrator/bin/win-x64', to: 'windows-secret-migrator' },
    ],
  },
  portable: {
    artifactName: 'AION-MCP-Gateway-Portable-${version}.${ext}',
    splashImage: 'build/portable-splash.bmp',
  },
};
