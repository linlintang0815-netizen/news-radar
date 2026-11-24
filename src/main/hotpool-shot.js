'use strict';

/**
 * 交付验证用截图（不参与正常运行）：打开热点池窗口，逐 tab 截一张图，
 * 同时把 DOM 文本与窗口尺寸落盘，供 ASCII 自检与尺寸核对。
 *
 * 只在 NR_CAPTURE=1 且设置了 NR_CAPTURE_HOTPOOL 时由 main.js 调用。
 * NR_CAPTURE_HOTPOOL = 逗号分隔的 tab 列表，默认四个全截。
 */

const fs = require('fs');
const path = require('path');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run(deps) {
  const outDir = process.env.NR_SHOTS_DIR || path.join(deps.app.getAppPath(), '_shots');
  fs.mkdirSync(outDir, { recursive: true });

  const tabs = String(process.env.NR_CAPTURE_HOTPOOL || 'pool,ladder,billboard,sentiment')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const written = [];
  let waited = false;
  for (const tab of tabs) {
    deps.openHotpool(tab);
    const win = deps.getHotpoolWindow();
    if (!win || win.isDestroyed()) throw new Error(`热点池窗口未打开（tab=${tab}）`);

    // 首轮等引擎把龙虎榜 / 池子 / 情绪都拿到（最多 45s）；之后只是切 tab。
    if (!waited && !deps.hasHotpoolData()) {
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline && !deps.hasHotpoolData()) await sleep(500);
    }
    waited = true;

    // 给渲染层留出切 tab + 画表的时间。
    await sleep(900);

    const image = await win.webContents.capturePage();
    const file = path.join(outDir, `hotpool-${tab}.png`);
    fs.writeFileSync(file, image.toPNG());

    let dom = '';
    try {
      dom = await win.webContents.executeJavaScript('document.body ? document.body.innerText : ""', true);
    } catch (_) {
      /* ignore */
    }
    fs.writeFileSync(path.join(outDir, `dom-hotpool-${tab}.txt`), String(dom), 'utf8');
    fs.writeFileSync(
      path.join(outDir, `hotpool-${tab}-bounds.json`),
      JSON.stringify({ tab, bounds: win.getBounds() }, null, 2),
      'utf8',
    );
    written.push(file);
  }
  return written;
}

module.exports = { run };
