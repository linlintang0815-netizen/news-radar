'use strict';

/**
 * 把 src/main 里与界面无关的数据引擎同步到 packages/engine/lib/。
 *
 * 为什么要同步而不是直接引用：
 *   npm 包必须是自包含的（发布后不能依赖 ../../src/main），React Native 也一样。
 *   但源码只有一个真相：src/main。所以 packages/engine/lib 是**生成物**，
 *   由本脚本从 src/main 复制而来；改引擎请改 src/main，然后重跑本脚本。
 *
 * 用法：node scripts/sync-engine.cjs
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'main');
const DEST = path.join(ROOT, 'packages', 'engine', 'lib');
const RES_SRC = path.join(ROOT, 'resources', 'codetable');
const RES_DEST = path.join(ROOT, 'packages', 'engine', 'resources', 'codetable');

/** 与桌面窗口 / Electron 外壳无关、可在纯 Node 与 RN 里跑的模块。 */
const ENGINE_FILES = [
  'ai-context.js',
  'ai.js',
  'billboard-seats.js',
  'billboard.js',
  'codetable.js',
  'feed-dedup.js',
  'feed-sources.js',
  'feed.js',
  'hotpool-cache.js',
  'hotpool-dates.js',
  'hotpool-engine.js',
  'hotpool-pool.js',
  'hotpool-push2ex.js',
  'hotpool-ths-vendor.js',
  'hotpool-ths.js',
  'http-utils.js',
  'market-hours.js',
  'quotes-sina.js',
  'quotes-tencent.js',
  'quotes.js',
  'sector-cache.js',
  'sector-clock.js',
  'sector-engine.js',
  'sector-net.js',
  'sector-rank.js',
  'sector-sources.js',
  'sector-ths.js',
  'sentiment.js',
  'theme-cache.js',
  'theme-expand.js',
  'theme-rank.js',
  'theme-themes.js',
];

/** 明确排除：这些是 Electron 桌面外壳，不属于引擎包。 */
const EXCLUDED = [
  'ai-window.js',
  'capture.js',
  'config-store.js',
  'feed-window.js',
  'hotpool-shot.js',
  'hotpool-window.js',
  'sector-window.js',
  'taskbar.js',
];

function sync() {
  fs.mkdirSync(DEST, { recursive: true });
  const copied = [];
  for (const name of ENGINE_FILES) {
    const from = path.join(SRC, name);
    const to = path.join(DEST, name);
    if (!fs.existsSync(from)) throw new Error(`缺少引擎源文件：${from}`);
    let body = fs.readFileSync(from, 'utf8');

    // 把 Node 的 fs/path 引用改到平台适配层，RN 注入 backend 即可复用同一份代码。
    body = body.replace(/require\(['"]node:fs['"]\)/g, "require('./storage').fs");
    body = body.replace(/require\(['"]fs['"]\)/g, "require('./storage').fs");
    body = body.replace(/require\(['"]node:path['"]\)/g, "require('./storage').path");
    body = body.replace(/require\(['"]path['"]\)/g, "require('./storage').path");
    body = body.replace(/Buffer\.byteLength\(/g, "require('./storage').byteLength(");
    body = body.replace(/Buffer\.from\(/g, "require('./storage').buffer.from(");

    // codetable 在桌面版里从仓库根 resources/codetable 读；
    // 引擎包里代码表跟着包走，改成 packages/engine/resources/codetable。
    if (name === 'codetable.js') {
      const before = "path.join(__dirname, '..', '..', 'resources', 'codetable')";
      const after =
        "(process.env.NR_CODETABLE_DIR || path.join(__dirname, '..', 'resources', 'codetable'))";
      if (!body.includes(before)) {
        throw new Error('codetable.js 的资源路径与预期不符，请人工确认后再同步');
      }
      body = body.replace(before, after);
    }

    fs.writeFileSync(to, body, 'utf8');
    copied.push(name);
  }

  // 代码表数据（约 5.5MB）随包分发，CLI 的 codes 命令直接可用。
  fs.mkdirSync(RES_DEST, { recursive: true });
  let dataFiles = 0;
  for (const name of fs.readdirSync(RES_SRC)) {
    if (!name.endsWith('.json')) continue;
    fs.copyFileSync(path.join(RES_SRC, name), path.join(RES_DEST, name));
    dataFiles += 1;
  }

  // 生成物说明，防止有人直接改 lib/ 后被下一次同步覆盖。
  fs.writeFileSync(
    path.join(DEST, 'README.md'),
    [
      '# 生成目录，请勿直接修改',
      '',
      '本目录的 32 个引擎模块由 `node scripts/sync-engine.cjs` 从 `src/main/` 同步而来。',
      '要改引擎逻辑请改 `src/main/`，然后重跑同步脚本。',
      '',
      '例外（手写维护，同步脚本不会覆盖）：storage.js 平台适配层、factories.js 装配工厂。',
      '',
      `- 同步模块：${copied.length} 个`,
      `- 排除模块：${EXCLUDED.join(', ')}`,
      `- 代码表：${dataFiles} 个 JSON`,
      '',
    ].join('\n'),
    'utf8',
  );

  console.log(`[sync-engine] 同步 ${copied.length} 个模块、${dataFiles} 个代码表文件 → packages/engine/`);
}

sync();
