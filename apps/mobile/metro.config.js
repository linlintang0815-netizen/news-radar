const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const path = require('path');

/**
 * 安卓公开版是 monorepo 里的一个 app，引擎包在 ../../packages/engine。
 * 除了 watch 根目录，还要把引擎里用到的 Node 内置模块映射成空 shim：
 * 引擎通过 storage.setBackend 注入 AsyncStorage 实现，这些 Node 模块在 RN 里用不到。
 */
const root = path.resolve(__dirname, '../..');
const shim = path.resolve(__dirname, 'src/empty-shim.js');
const NODE_ONLY = new Set(['fs', 'path', 'electron', 'crypto', 'child_process']);

const config = {
  watchFolders: [root],
  resolver: {
    nodeModulesPaths: [
      path.resolve(__dirname, 'node_modules'),
      path.resolve(root, 'node_modules'),
    ],
    resolveRequest(context, moduleName, platform) {
      if (NODE_ONLY.has(moduleName)) {
        return { type: 'sourceFile', filePath: shim };
      }
      return context.resolveRequest(context, moduleName, platform);
    },
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
