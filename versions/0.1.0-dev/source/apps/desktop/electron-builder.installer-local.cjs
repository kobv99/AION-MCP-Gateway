// Local Windows installer without the upstream-bound automatic update worker.
// The installer remains per-machine by default for the protected Windows service.
const local = require('./electron-builder.portable-local.cjs');

module.exports = {
  ...local,
  directories: {
    ...local.directories,
    output: 'dist/installer-local',
  },
  win: {
    ...local.win,
    target: [{ target: 'nsis', arch: ['x64'] }],
    artifactName: 'AION-MCP-Gateway-Setup-${version}.${ext}',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    selectPerMachineByDefault: true,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    createStartMenuShortcut: false,
    installerIcon: 'build/icon.ico',
    uninstallerIcon: 'build/icon.ico',
    uninstallDisplayName: '${productName}',
    include: 'build/installer.nsh',
  },
};
