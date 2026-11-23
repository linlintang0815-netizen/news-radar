# 选股王桌面版（news-radar-desktop）

Windows 桌面盯盘小工具：一个可半透明、置顶、可鼠标穿透的行情浮窗，外加一条「贴」在任务栏边上的紧凑行情条。数据源直连腾讯/新浪行情接口，不依赖任何服务端。

- Electron 45.4.1 / electron-builder 26.18.0 / Node 22+
- A 股 / 港股 / 美股代码表共 25247 条（含拼音搜索）
- 无后端：行情走腾讯 `qt.gtimg.cn` / `web.szse.cn` 与新浪 `hq.sinajs.cn` 公共接口

---

## 一、快速开始（开发）

```bash
npm install
npm start            # 启动开发实例
npm run capture      # 截图验证（见「验证」一节）
npm run build        # electron-builder --win 出安装包 / 绿色版
```

产物在 `dist/`：`选股王桌面版-<version>-setup.exe` 与 `选股王桌面版-<version>-portable.exe`。

---

## 二、功能清单

| 功能 | 说明 |
| --- | --- |
| 置顶透明浮窗 | `frame:false` + `transparent:true` + `alwaysOnTop:'screen-saver'`，无边框、无阴影、直角（避免 Windows 自动直角边框与 CSS 边框叠加出双重边框） |
| 自选股行情 | 腾讯优先、新浪补漏；现价 / 涨跌 / 涨幅 / 成交量 / 成交额 |
| 多市场 | A 股（sh/sz）、港股（hk）、美股（us），代码表内置 |
| 代码搜索 | 管理窗口支持代码、名称、拼音首字母（`pfyh` → 浦发银行） |
| 透明度调整 | 托盘菜单「透明度」→ 100% / 90% / 80% / 70% / 50%（radio），整窗 `setOpacity`，范围 0.2–1，默认 0.94 |
| 任务栏行情条 | 30px 厚的细长条，贴屏幕某条边的内侧（见第四节），指数或自选前 N 只 |
| 全局快捷键 | `Ctrl+Alt+F` 显示/隐藏浮窗；`Ctrl+Alt+C` 切换鼠标穿透 |
| 托盘菜单 | 显示/隐藏、刷新、透明度、任务栏条、开机自启、退出 |
| 开机自启 | 复用 Electron `app.setLoginItemSettings` |
| 单实例锁 | 第二个实例自动退出，避免重复托盘 |
| 鼠标穿透 | 开着也能正常操作下面的窗口 |
| 显示列配置 | 管理窗口「浮窗显示列」可勾选 名称/现价/涨跌/涨幅/成交量/成交额，默认只显示 名称/现价/涨幅 三列 |

---

## 三、配置文件

路径：`%APPDATA%\news-radar-desktop\config.json`（可用环境变量 `NR_CONFIG_PATH` 覆盖，截图脚本就用的这个）。

写入采用「临时文件 + rename」原子替换；文件损坏时自动备份为 `config.json.broken-<时间戳>` 并回退默认值，不会把应用卡死在启动阶段。

```jsonc
{
  "version": 2,
  "codes": ["sh600000", "sz000001"],      // 自选代码键
  "bounds": { "x": 1200, "y": 60, "width": 451, "height": 197 },
  "refreshMs": 2000,                        // 刷新间隔，夹在 500–60000
  "clickThrough": false,
  "startOnBoot": false,
  "hidden": false,
  "opacity": 0.94,                         // 0.2–1，整窗 setOpacity
  "columns": ["name", "price", "changePct"],
  "taskbar": {
    "enabled": false,
    "edge": "auto",                        // auto | top | bottom | left | right
    "source": "index",                     // index（主要指数）| watch（我的自选）
    "count": 5,                            // 1–20
    "scroll": true,                        // 超出宽度自动横向滚动
    "width": 0,                            // 沿边长度 px，0 = 铺满可用区
    "displayId": null                      // 目标显示器 id，null = 主显示器
  }
}
```

`bounds` 为 `null` 时按默认尺寸与屏幕居中放置。

---

## 四、任务栏行情条：贴边仿真

### 4.1 它是什么

第二条 `BrowserWindow`：`frame:false` / `transparent:true` / `resizable:false` / `movable:false` / `skipTaskbar:true` / `alwaysOnTop:true('screen-saver')` / `hasShadow:false` / `roundedCorners:false` / `backgroundColor:'#00000000'`，厚度固定 30px。

它**不是**塞进任务栏内部，而是贴在该边内侧，视觉上像嵌在任务栏里。

### 4.2 定位逻辑

任务栏在哪条边由 `screen.getAllDisplays()` 的 `display.bounds`（完整屏幕）与 `display.workArea`（可用区）之差判定：

```
上边差 = workArea.y - bounds.y
下边差 = (bounds.y + bounds.height) - (workArea.y + workArea.height)
左边差 = workArea.x - bounds.x
右边差 = (bounds.x + bounds.width) - (workArea.x + workArea.width)
```

取差值最大的那条边；四边差值全为 0（例如任务栏设为「自动隐藏」，或系统 API 没暴露）时默认 `bottom`。

确定边之后：

- 贴 **上**：`y = workArea.y`，高 30，长 = `workArea.width`（或 `taskbar.width`，水平居中）
- 贴 **下**：`y = workArea.y + workArea.height - 30`，长同上
- 贴 **左**：`x = workArea.x`，宽 30，长 = `workArea.height`（或 `taskbar.width`，垂直居中）
- 贴 **右**：`x = workArea.x + workArea.width - 30`，长同上

左右边时内容用 CSS 旋转 90°（`.rotator`：`width:100vh; height:100vw; margin-left:-50vh; margin-top:-50vw; transform: rotate(±90deg)`），让文字仍然横排而不是竖排。

显示器热插拔 / 分辨率变化（`display-added` / `display-removed` / `display-metrics-changed`）时会自动重新贴边并重推行情。

### 4.3 内容

- `source: 'index'`：主要指数，固定 7 个键 `sh000001 / sz399001 / sz399006 / sh000688 / sh000300 / sh000016 / sz399005`，按 `count` 截取。
- `source: 'watch'`：我的自选前 `count` 只。
- 每条 = 名称 + 现价 + 涨幅；超出可用长度且 `scroll:true` 时复制一份内容做无缝横向滚动（`translateX(0 → -half)`，时长 `clamp(8000, half*40, 32000)` ms）。
- 空态显示「暂无行情」；请求失败显示 `⚠ <错误>`，不会拿假数据充数。

浮窗与任务条**共用同一次行情请求**：`refreshNow()` 把两边条目合并成一次 `fetchQuotes`，再按 key 拆回两个 payload，避免双倍请求和两处数据不一致。

### 4.4 已知限制 / 后续

1. **不是真嵌入。** 任务栏条只是贴在任务栏内侧的透明窗口：
   - 任务栏**自动隐藏**时，细条不会跟着收起；
   - 任务栏被其它置顶窗口遮挡时，细条可能被盖住；
   - 细条与任务栏之间可能有 1px 级的缝隙或重叠，随 DPI 缩放 / 任务栏高度变化而变；
   - 无法像原生任务栏工具那样被任务栏的溢出 / 折叠逻辑管理。
2. **真嵌入方案（本次未做）。** 可行做法是 Win32 原生窗口 + `SetParent`：
   - `FindWindowW("Shell_TrayWnd", null)` 拿到任务栏 HWND（Win11 上可能还需要 `Shell_SecondaryTrayWnd` 处理多显示器）；
   - `CreateWindowExW` 建一个 `WS_EX_LAYERED | WS_EX_TOOLWINDOW` 的子窗口；
   - `SetParent(hwnd, trayHwnd)` 挂到任务栏下；
   - `UpdateLayeredWindow` 提交带 per-pixel alpha 的位图。
   - Electron 没有现成能力，需要 `koffi`（或 `node-ffi-napi`）调 Win32，并处理 DPI 感知、任务栏高度变化、多显示器、Win10/Win11 差异，工作量不小。
   - 可参考实现：**StockWidget**（Apache-2.0），本机源码 `stockwidget/platform/taskbar.py`。它的思路正是上面这套 `FindWindowW` + `CreateWindowExW` + `SetParent` + `UpdateLayeredWindow`。
   - 本次选择贴边仿真，是因为它跨平台、无原生依赖、不会因系统升级失效，代价是上述视觉/层级限制。
3. 数据源为第三方公共接口，存在限流 / 变更风险；接口不可用时浮窗与任务条都会显示错误态而不是假数据。
4. `backdrop-filter` 在 Windows 的 Electron 透明窗口上经常不生效或掉帧，已整体移除，改为实心背景 + 整窗 `setOpacity`。
5. 后续可做：真嵌入、任务条分页/手动滚动、多显示器分别记忆、K 线迷你图。

---

## 五、透明度方案选型

用户点名要「透明度调整」。两种做法：

- **A. 整窗 `win.setOpacity(v)`**（采用）
- B. 只调 CSS 背景透明度（`rgba` 背景 + 文字保持不透明）

选 A 的理由：

1. 用户预期就是「整个窗口变淡」，包括文字和数字，B 会导致「背景透了但字还实心」，反而更像没做。
2. A 是 Electron 原生能力，一行调用，且不额外引入图层合成开销；B 需要同时改 `--bg`、`#widget`、`#grid`、`#empty` 等一堆颜色，且透明窗口下 CSS alpha 与 `transparent:true` 的组合在 Windows 上偶发发白/发灰。
3. 保留 B 作为将来「只透背景」的可选项（配置里加 `opacityMode`）成本很低，但当前不做，避免过度设计。

实现细节：`applyOpacity()` 只对**浮窗**生效，任务栏条保持不透明（细条本身只有 30px，半透明会明显降低可读性）。范围 0.2–1，默认 0.94，持久化在 `config.json`，重启后恢复。

---

## 六、UI 打磨清单（改了什么 / 为什么）

| 位置 | 改动 | 原因 |
| --- | --- | --- |
| `#widget` | 删除 `backdrop-filter: blur(6px)` | Windows Electron 透明窗口上经常不生效或掉帧，视觉上就是一块死色；透明度交给 `setOpacity` |
| `--bg` | `rgba(12,16,22,0.94)` → 实心 `#0d1117` | 配合整窗 `setOpacity`，避免「背景 alpha × 窗口 alpha」双重衰减导致的发灰；颜色本身不变，只是不再自带 alpha |
| `#grid thead th` | 背景 `rgba(12,16,22,0.001)` → `var(--bg)` | 原值几乎全透明，滚动时表头文字与行内容叠在一起，是「丑」的主要来源之一 |
| `#widget` | 去掉 CSS `border`，改 `box-shadow: inset 0 0 0 1px var(--line-strong)` | `roundedCorners:false` 时 Windows 会自己加直角边框，再叠 CSS border 会出现双重边框 / 白边 |
| `#grid` | 增加 `table-layout: fixed` + 动态 `<colgroup>` | 之前列宽靠浏览器猜，名称列被数字列挤压；固定布局下名称列弹性、数字列等宽右对齐 |
| 默认显示列 | 6 列 → 3 列（名称/现价/涨幅），其余在管理窗口勾选 | 451px 宽塞 6 列（名称/现价/涨跌/涨幅/成交量/成交额）过于拥挤 |
| `--row-h` | 27px → 30px | 30px 是触控与鼠标都舒服的最低行高，也让数字有更多呼吸空间 |
| `--up` / `--down` | `#ff5a52` / `#26c281` → `#e8665f` / `#2fb98b` | 原色饱和度过高，在深色底上刺眼；新色仍明显区分涨跌，但更柔 |
| 空态 | 新增 `.empty`（图标 + 标题 + 提示 + 「＋ 添加自选」按钮），并区分 `.is-error` | 之前空态只有一行小字，看不出「没自选」和「取数失败」的区别 |
| 缺失态 | 新增 `.miss-badge`「未取到」 | 代码存在但接口没返回时，之前只显示一排 `—`，用户不知道是没数据还是没取到 |
| `#settings` | 管理窗口新增「浮窗显示列」勾选条 | 列的可配置入口 |
| 行高/字号/间距 | 统一 `--row-h` / 行内 `gap` / 表头 `padding` | 让表格在 451×197 下仍有清晰层级 |

`reportHeight()` 从写死常量改为实测 DOM 高度（`barH + headH + footH + 行数 × rowH + 2`），列数变化时窗口高度不会算错。

---

## 七、验证

```bash
npm run capture        # 截图 + 断言，输出到 _shots/
python scripts/flatten_shots.py   # 把透明 PNG 压平到深色背景，便于查看
python scripts/analyze_shots.py   # 像素级客观校验（四角 alpha、白边、包围盒）
```

`npm run capture` 会跑 6 个模式并写 `_shots/verify.json`：

| 文件 | 内容 |
| --- | --- |
| `1-empty-widget.png` | 浮窗空态 |
| `2-quotes.png` | 浮窗有行情（≥5 只） |
| `3-search.png` | 管理窗口搜索（拼音 `pfyh`） |
| `4-taskbar-top.png` / `4-taskbar-left.png` | 任务栏条贴上边 / 贴左边 |
| `5-opacity-50.png` | 透明度 50% 的浮窗 |

`verify.json` 里的断言：

- `opacity`：`win.getOpacity()` === 0.5；
- `taskbar-top` / `taskbar-left`：`win.getBounds()` 四值与 `taskbarExpected().bounds` 全等（贴边正确）；
- `quotes-widget.quoteCount` ≥ 3。

---

## 八、代码结构

```
src/
  main.js                 主进程：窗口、托盘、快捷键、刷新循环、IPC
  preload.js              白名单 contextBridge
  main/
    config-store.js       配置读写（原子写、损坏回退、字段清洗）
    codetable.js          25247 条代码表 + 拼音搜索
    quotes.js             行情聚合（腾讯优先、新浪补漏）
    quotes-tencent.js     腾讯源
    quotes-sina.js        新浪源
    taskbar.js            任务栏行情条窗口（贴边定位）
    capture.js            截图 / 断言脚本（仅 NR_CAPTURE=1 时启用）
  renderer/
    index.html            浮窗
    app.js                浮窗渲染（动态列、空态/错误态、高度上报）
    taskbar.html/js       任务条渲染（横排、无缝滚动）
    manage.html/js        管理窗口（搜索、自选、显示列）
    styles.css            全部样式
resources/                代码表等运行所需数据
scripts/                  图标生成 / 截图 / 像素校验
```
