'use strict';

/**
 * 启动一个「截图专用」Electron 实例：
 *   npm run capture            # 三张图全截
 *   npm run capture -- quotes  # 只截行情列表
 *
 * 使用独立的 NR_CONFIG_PATH（_shots/config.json），不会污染真实用户配置。
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const mode = String(process.argv[2] || process.env.NR_CAPTURE_MODE || 'all');
const shotsDir = path.join(root, '_shots');
const configPath = path.join(shotsDir, 'config.json');

fs.mkdirSync(shotsDir, { recursive: true });

const electronBin = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!fs.existsSync(electronBin)) {
  console.error('找不到 electron 可执行文件，请先执行 npm install：', electronBin);
  process.exit(1);
}

const env = Object.assign({}, process.env, {
  NR_CAPTURE: '1',
  NR_CAPTURE_MODE: mode,
  NR_SHOTS_DIR: shotsDir,
  NR_CONFIG_PATH: configPath,
  ELECTRON_ENABLE_LOGGING: '0',
});

const result = spawnSync(electronBin, [root], {
  cwd: root,
  env,
  stdio: 'inherit',
  windowsHide: false,
});

process.exit(result.status == null ? 1 : result.status);
