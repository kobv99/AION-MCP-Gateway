const localPortableConfig = require('./electron-builder.portable-local.cjs');

module.exports = {
  ...localPortableConfig,
  directories: {
    ...localPortableConfig.directories,
    output: 'dist/portable-updated',
  },
};
