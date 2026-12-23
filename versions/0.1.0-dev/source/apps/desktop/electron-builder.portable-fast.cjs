const localPortableConfig = require('./electron-builder.portable-local.cjs');

module.exports = {
  ...localPortableConfig,
  directories: {
    ...localPortableConfig.directories,
    output: 'dist/portable-fast',
  },
  win: {
    ...localPortableConfig.win,
    target: [{ target: 'dir', arch: ['x64'] }],
    artifactName: 'AION-MCP-Gateway-Portable-Folder-${version}',
  },
};
