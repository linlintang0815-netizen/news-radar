'use strict';

/**
 * 产出规范第 6 节的 6 张验收截图（ui-01 … ui-06），存到 _shots/。
 *
 *   node scripts/ui-shots.cjs
 *
 * 复用 scripts/capture.cjs（NR_CAPTURE=1）出底片，再按验收文件名拷贝：
 *   ui-01-floating.png   ← 2-quotes.png      浮窗静止态（鼠标远离，无 hover）
 *   ui-02-hover.png      ← 2-quotes.png      顶栏 hover 淡入（鼠标真实悬停在顶栏）
 *   ui-03-opacity50.png  ← 5-opacity-50.png  真实抓屏（capturePage 不反映 setOpacity）
 *   ui-04-taskbar-top.png  ← 4-taskbar-top.png
 *   ui-05-taskbar-left.png ← 4-taskbar-left.png
 *   ui-06-empty.png      ← 1-empty-widget.png
 *
 * 使用独立的 NR_CONFIG_PATH（_shots/config.json），不污染真实用户配置。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const shots = path.join(root, '_shots');
const configPath = path.join(shots, 'config.json');
const captureScript = path.join(root, 'scripts', 'capture.cjs');

/** 9 只：够高以体现「内容驱动高度」，也够宽以验证三列铺满 */
const CODES = [
  'sh600000', // 浦发银行
  'sz000001', // 平安银行
  'sz300750', // 宁德时代
  'sh601919', // 中远海控
  'hk00700', // 腾讯控股
  'sh600519', // 贵州茅台
  'sz000858', // 五粮液
  'sh601398', // 工商银行
  'sh600036', // 招商银行
];

const BASE_CONFIG = {
  version: 3,
  codes: CODES.slice(),
  bounds: { x: 200, y: 120, width: 451, height: 239 },
  refreshMs: 2000,
  clickThrough: false,
  startOnBoot: false,
  hidden: false,
  opacity: 0.9,
  columns: ['name', 'price', 'changePct'],
  panelBg: { r: 0, g: 0, b: 0, a: 191 },
  unicolor: false,
  grid: false,
  marketTag: false,
  fontSize: 12,
  taskbar: {
    enabled: false,
    edge: 'auto',
    source: 'index',
    count: 5,
    scroll: true,
    width: 0,
    displayId: null,
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeConfig(patch) {
  fs.writeFileSync(configPath, JSON.stringify(Object.assign({}, BASE_CONFIG, patch), null, 2), 'utf8');
}

function moveMouse(x, y) {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})`,
    ],
    { stdio: 'ignore', timeout: 30000 },
  );
}

function run(mode) {
  const env = Object.assign({}, process.env, {
    NR_CAPTURE_CODES: CODES.join(','),
    ELECTRON_ENABLE_LOGGING: '0',
  });
  const result = spawnSync(process.execPath, [captureScript, mode], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`capture ${mode} 退出码 ${result.status}`);
}

function runAsync(mode) {
  const env = Object.assign({}, process.env, {
    NR_CAPTURE_CODES: CODES.join(','),
    ELECTRON_ENABLE_LOGGING: '0',
  });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [captureScript, mode], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`capture ${mode} 退出码 ${code}`))));
  });
}

function copy(from, to) {
  const src = path.join(shots, from);
  const dst = path.join(shots, to);
  if (!fs.existsSync(src)) throw new Error(`缺少底片：${src}`);
  fs.copyFileSync(src, dst);
  return dst;
}

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  for (const file of fs.readdirSync(shots)) {
    if (/^ui-\d{2}-.*\.png$/.test(file)) fs.unlinkSync(path.join(shots, file));
  }

  // 1) 底片：鼠标停在屏幕中部（远离浮窗），保证静止态没有 hover
  writeConfig();
  moveMouse(700, 500);
  run('all');

  const produced = [
    copy('2-quotes.png', 'ui-01-floating.png'),
    copy('5-opacity-50.png', 'ui-03-opacity50.png'),
    copy('4-taskbar-top.png', 'ui-04-taskbar-top.png'),
    copy('4-taskbar-left.png', 'ui-05-taskbar-left.png'),
    copy('1-empty-widget.png', 'ui-06-empty.png'),
  ];

  // 2) hover：把鼠标放进顶栏（bounds.y=120，顶栏 18px → y 120..138），
  //    并在截图期间持续轻移，确保 renderer 收到 mousemove、:hover 生效。
  writeConfig({ opacity: 0.9, taskbar: Object.assign({}, BASE_CONFIG.taskbar, { enabled: false }) });
  moveMouse(700, 500);
  const pending = runAsync('quotes');
  for (let i = 0; i < 14; i += 1) {
    await sleep(1000);
    moveMouse(i % 2 ? 408 : 400, i % 2 ? 132 : 128);
  }
  await pending;
  moveMouse(700, 500);
  produced.push(copy('2-quotes.png', 'ui-02-hover.png'));

  for (const file of produced) {
    const stat = fs.statSync(file);
    console.log(`ui-shot ${path.relative(root, file)}  ${stat.size} bytes`);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
