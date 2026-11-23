'use strict';

/**
 * 截图脚本（仅用于交付验证，不参与正常运行）。
 *
 * 用法：NR_CAPTURE=1 NR_CAPTURE_MODE=all electron .
 *   NR_CAPTURE_MODE = empty | quotes | search | tb-top | tb-left | tb-bottom |
 *                     tb-right | opacity50 | all
 *   NR_SHOTS_DIR     = 输出目录，默认 <项目根>/_shots
 *   NR_CAPTURE_CODES = quotes 模式使用的代码，逗号分隔
 *
 * 通过 win.webContents.capturePage() 存 PNG，并把可断言的状态写进 verify.json，然后退出。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { screen } = require('electron');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function shot(win, file) {
  if (!win || win.isDestroyed()) throw new Error('window is not available');
  const image = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  return file;
}

/**
 * 真实屏幕抓取。
 *
 * webContents.capturePage() 只抓窗口自身内容，**不反映 win.setOpacity()**
 * （实测：同一窗口 opacity 1.0 / 0.5 / 0.2 三次 capturePage 输出逐像素相同）。
 * 所以「透明度 50%」必须抓屏，才能拍到窗口与桌面的合成结果。
 */
async function screenGrab(deps, win, file, pad = 24) {
  if (!win || win.isDestroyed()) throw new Error('window is not available');
  const script = path.join(deps.app.getAppPath(), 'scripts', 'screen-grab.ps1');
  if (!fs.existsSync(script)) throw new Error(`screen-grab.ps1 not found: ${script}`);
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const dip = display.bounds;
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-Out',
      file,
      '-BoundsX',
      String(bounds.x),
      '-BoundsY',
      String(bounds.y),
      '-BoundsW',
      String(bounds.width),
      '-BoundsH',
      String(bounds.height),
      '-DipW',
      String(dip.width),
      '-DipH',
      String(dip.height),
      '-Pad',
      String(pad),
    ],
    { encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return file;
}

async function waitFor(predicate, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function settle(win, ms) {
  if (!win || win.isDestroyed()) return;
  await waitFor(
    () =>
      new Promise((resolve) => {
        win.webContents
          .executeJavaScript('document.readyState === "complete"', true)
          .then(resolve)
          .catch(() => resolve(true));
      }),
    8000,
  );
  await sleep(ms || 900);
}

async function dumpDom(win, file) {
  if (!win || win.isDestroyed()) return;
  let text = '';
  try {
    text = await win.webContents.executeJavaScript('document.body ? document.body.innerText : ""', true);
  } catch (err) {
    text = `<dump failed: ${err}>`;
  }
  try {
    fs.writeFileSync(file, String(text), 'utf8');
  } catch (_) {
    /* ignore */
  }
}

/** 等任务栏条拿到至少一条行情 */
async function waitForTaskbarItems(win, timeoutMs = 25000) {
  return waitFor(
    () =>
      new Promise((resolve) => {
        if (!win || win.isDestroyed()) return resolve(false);
        win.webContents
          .executeJavaScript('document.querySelectorAll(".tk-item").length', true)
          .then((n) => resolve(Number(n) > 0))
          .catch(() => resolve(false));
      }),
    timeoutMs,
    500,
  );
}

async function run(deps) {
  const mode = String(process.env.NR_CAPTURE_MODE || 'all');
  const outDir = process.env.NR_SHOTS_DIR || path.join(deps.app.getAppPath(), '_shots');
  fs.mkdirSync(outDir, { recursive: true });
  const modes =
    mode === 'all' ? ['empty', 'quotes', 'search', 'tb-top', 'tb-left', 'opacity50'] : [mode];
  const written = [];
  const assertions = {};

  // 穿透会挡住截图脚本点击，先关掉
  deps.setClickThrough(false);

  try {
    for (const current of modes) {
    if (current === 'empty') {
      deps.setConfig({ codes: [] });
      await deps.refreshNow(); // 清掉上一轮残留的行情，保证「空自选」截图是真的空
      deps.hideWidget && (await sleep(10));
      const win = deps.getWidget();
      if (win) {
        win.show();
        await settle(win, 1200);
        const file = path.join(outDir, '1-empty-widget.png');
        await shot(win, file);
        await dumpDom(win, path.join(outDir, 'dom-1-empty.txt'));
        written.push(file);
        assertions['empty-widget'] = { hasRows: null, bounds: win.getBounds() };
      }
    }

    if (current === 'quotes') {
      const codes = String(
        process.env.NR_CAPTURE_CODES || 'sh600000,sz000001,sz300750,sh601919,hk00700',
      )
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      deps.setConfig({ codes });
      const win = deps.getWidget();
      if (win) {
        win.show();
        await settle(win, 400);
        let payload = await deps.refreshNow();
        const deadline = Date.now() + 25000;
        while ((!payload.quotes || payload.quotes.length < 3) && Date.now() < deadline) {
          await sleep(800);
          payload = await deps.refreshNow();
        }
        await settle(win, 700);
        const file = path.join(outDir, '2-quotes.png');
        await shot(win, file);
        await dumpDom(win, path.join(outDir, 'dom-2-quotes.txt'));
        written.push(file);
        assertions['quotes-widget'] = {
          quoteCount: (payload.quotes || []).length,
          missing: payload.missing || [],
          error: payload.error || null,
          bounds: win.getBounds(),
        };
      }
    }

    if (current === 'search') {
      deps.openManage(true);
      await sleep(600);
      const manage = deps.getManage();
      console.log(
        `[capture] manage=${manage ? manage.id : 'null'} destroyed=${manage ? manage.isDestroyed() : '-'}`,
      );
      if (manage) {
        await settle(manage, 1200);
        try {
          await manage.webContents.executeJavaScript(
            'window.__nrCaptureSearch ? window.__nrCaptureSearch("pfyh") : -1',
            true,
          );
        } catch (_) {
          /* ignore */
        }
        await settle(manage, 900);
        const file = path.join(outDir, '3-search.png');
        await shot(manage, file);
        await dumpDom(manage, path.join(outDir, 'dom-3-search.txt'));
        written.push(file);
      }
    }

    if (current === 'tb-top' || current === 'tb-left' || current === 'tb-bottom' || current === 'tb-right') {
      const edge = current.slice(3);
      deps.setConfig({
        taskbar: { enabled: true, edge, source: 'index', count: 5, scroll: true, width: 0, displayId: null },
      });
      const win = deps.getTaskbar();
      if (win) {
        win.show();
        await settle(win, 500);
        await deps.refreshNow();
        await waitForTaskbarItems(win);
        await sleep(600);
        const file = path.join(outDir, `4-taskbar-${edge}.png`);
        await shot(win, file);
        await dumpDom(win, path.join(outDir, `dom-4-taskbar-${edge}.txt`));
        written.push(file);
        const expected = deps.taskbarExpected();
        const actual = win.getBounds();
        // 贴边位置（x/y）必须精确；厚度受 Windows 最小跟踪尺寸限制，允许几 px 偏差。
        const SIZE_TOLERANCE = 8;
        const positionMatches = actual.x === expected.bounds.x && actual.y === expected.bounds.y;
        const sizeDelta = {
          width: actual.width - expected.bounds.width,
          height: actual.height - expected.bounds.height,
        };
        const sizeMatches =
          Math.abs(sizeDelta.width) <= SIZE_TOLERANCE && Math.abs(sizeDelta.height) <= SIZE_TOLERANCE;
        assertions[`taskbar-${edge}`] = {
          expected,
          actual,
          positionMatches,
          sizeMatches,
          sizeDelta,
          sizeTolerance: SIZE_TOLERANCE,
          matches: positionMatches && sizeMatches,
          vertical: expected.vertical,
          detectedEdge: expected.detectedEdge,
        };
      }
    }

    if (current === 'opacity50') {
      deps.setConfig({ opacity: 0.5 });
      const win = deps.getWidget();
      if (win) {
        win.show();
        await settle(win, 900);
        const file = path.join(outDir, '5-opacity-50.png');
        // 抓屏失败不能拖死整个流程（否则 app.quit() 永远不执行）
        try {
          await screenGrab(deps, win, file, 24);
          await shot(win, path.join(outDir, '5-opacity-50-window.png'));
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('[capture] screen grab failed:', err && err.message ? err.message : err);
          assertions.opacityError = String(err && err.message ? err.message : err);
          await shot(win, file);
        }
        await dumpDom(win, path.join(outDir, 'dom-5-opacity.txt'));
        written.push(file);
        assertions.opacity = {
          requested: 0.5,
          actual: win.getOpacity(),
          method: 'real screen grab (capturePage ignores window opacity)',
        };
      }
    }
    }
  } catch (loopError) {
    // 任何一个 mode 炸掉都要留下证据并退出，不能把 electron 挂死
    assertions.loopError = String(loopError && loopError.stack ? loopError.stack : loopError);
    // eslint-disable-next-line no-console
    console.error('[capture] loop error:', loopError);
  }

  // 记录可断言的运行时状态，作为穿透 / 快捷键 / 托盘的验证证据
  let debug = null;
  try {
    debug = await deps.getWidget().webContents.executeJavaScript('window.nrDesktop.debugState()', true);
  } catch (err) {
    debug = { error: String(err) };
  }
  fs.writeFileSync(path.join(outDir, 'state.json'), JSON.stringify(debug, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'verify.json'),
    JSON.stringify({ mode, written, assertions, debug }, null, 2),
    'utf8',
  );

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ mode, written, assertions }, null, 2));

  await sleep(300);
  deps.app.quit();
}

module.exports = { run };
