# 桌面端浮窗 UI 对齐 StockWidget —— 设计规范

来源：`D:\deepseek\_stockwidget_src`（https://github.com/sbr0574/StockWidget，Apache-2.0，PySide6）。
下文所有数值都是从它的源码里逐行读出来的，不是猜的。**照抄这些数值，不要自己发明。**

---

## 1. 设计语言（先理解，再动手）

StockWidget 是一个**极简覆盖层**：一块半透明圆角面板浮在桌面上，面板里是一张**完全透明、无边框、默认无表头、默认无网格线**的表格，字很小、行很紧、内容驱动高度。它不追求「App 界面感」，追求「像操作系统贴上去的一小块信息」。

我们现在的问题正好相反：实心底 + 顶栏 + 蓝色市场标签 + 3 列在 451px 里显得空 + 粉彩配色。这套语言和 StockWidget 是两套。

**本次目标：把视觉语言换成 StockWidget 那一套，但保留我们的功能（顶栏控制、管理窗口、任务栏条、红涨绿跌）。**

---

## 2. 精确数值（直接照抄）

### 2.1 面板
| 项 | StockWidget 值 | 出处 |
|---|---|---|
| 背景 | `rgba(r,g,b,a)`，默认 `{r:0,g:0,b:0,a:191}`（= **75% 黑**） | `ui/floating/widget.py:236` |
| 圆角 | **5px** | `widget.py:409` 附近 `QWidget#panel { ... border-radius: 5px; }` |
| 边框 | **无**（透明窗口自带 1px 系统边，不要自己画 border） | 同上 |
| 底板 | `background: transparent`（表格区域完全透明，透出面板底色） | `widget.py` `QTableView { background: transparent; border: none; }` |

⚠️ 不要再用 `backdrop-filter: blur(...)`。Electron 透明窗口上它经常不生效或掉帧，而 StockWidget 根本不用模糊 —— 它的「通透感」来自半透明底色本身。

### 2.2 表格
| 项 | StockWidget 值 | 出处 |
|---|---|---|
| 网格线 | **默认关闭**（`grid_visible` 默认 `False`） | `widget.py:229`、`:408` |
| 表头 | **默认隐藏**（`header_visible` 默认 `False`） | `widget.py:228`、`:292` |
| 表头样式（显示时） | `background: transparent; border: none; border-bottom: 1px solid rgba(fg, 80); font-weight: 600; padding: 2px 4px;` | `widget.py` `QHeaderView::section { ... }` |
| 行高 | `fontMetrics().height() + line_extra_px`，`line_extra_px` 默认 **1** → **内容驱动、极紧** | `widget.py:439`、`:233` |

**怎么落地**：我们保留表头（否则用户看不出列是什么），但**样式照抄**：透明底、无边框、底部 1px `rgba(255,255,255,0.31)` 细分隔线、`font-weight:600`、`padding: 2px 4px`。**网格线默认关**（用行间距而非横线分隔），但要在管理窗口给一个「显示网格线」开关。

### 2.3 字体
| 项 | StockWidget 值 | 出处 |
|---|---|---|
| 字族 | `default_font_family()` → Windows = **`Microsoft YaHei`**，macOS = `PingFang SC` | `platform/capabilities.py:125-127` |
| 字号 | 默认 **10pt**，夹在 `MIN_FONT_PT=5` ~ `MAX_FONT_PT=15` | `widget.py:231-232`、`core/view_options.py:11-12` |
| 行高 | 见 2.2 | |

**落地**：`font-family: "Microsoft YaHei"`，`font-size: 12px`（≈9pt，10pt 在 96dpi 下是 13.3px，取 12px 是为了中文小字可读性，偏差要写进报告），行高 `19px`，表头 `18px`。

### 2.4 颜色
| 角色 | StockWidget 值 | 出处 |
|---|---|---|
| 涨 | **`#dd2100`** | `ui/controls/quote_view.py:48` |
| 跌 | **`#019933`** | `quote_view.py:49` |
| 平 | **`#494949`** | `quote_view.py:50` |
| 文字（默认） | **`#FFFFFF`** | `quote_view.py:47` |

⚠️ `#494949` 是给浅色底用的中性灰；直接用在 75% 黑底上几乎看不见。**落地取值 `#8a9199`**（保持「灰、不抢眼」的语义，提高对比），并在报告里注明这是一处有意偏离。

**统一颜色开关**：StockWidget 的 `unicolor` 默认 **True**（`widget.py:238`），含义是「所有指标使用文字颜色；关闭后按涨跌分别着色」（`ui/generated/ui_settings.py:3263` 的原文）。
**落地**：我们**默认按涨跌着色**（`unicolor=false`），因为这是选股王既有的用户预期；但在管理窗口加一个「统一颜色」开关，打开后全部用 `--text`。

### 2.5 透明度
| 项 | StockWidget 值 | 出处 |
|---|---|---|
| 整窗透明度 | 默认 **90%**，范围 `MIN_OPACITY_PCT=10` ~ 100 | `widget.py:237`、`view_options.py:10` |
| 面板底色 alpha | 默认 **191/255 ≈ 75%**，范围 `MIN_BG_ALPHA_PCT=1` ~ 255 | `widget.py:236`、`view_options.py:9` |

**落地**：沿用已实现的 `win.setOpacity()`（0.2–1，默认 0.94）。**把默认改成 0.90** 与 StockWidget 一致；并新增「面板底色」配置项（rgba 四个分量，默认 `0,0,0,191`），因为 StockWidget 把这两个透明度分开调。

---

## 3. 必须改掉的 5 个具体问题

### 3.1 删掉蓝色市场标签 chip
现在每行左侧有一个蓝底 `SH`/`SZ`/`HK` 圆片（ASCII 读图里是成串的 `BBB`）。**StockWidget 没有这个东西**，它靠代码前缀或代码列区分市场。
→ 移除 chip。如需保留市场信息，在管理窗口给一个「显示市场标签」开关，**默认关**，且改成**纯文字灰色小字**（不做底色 chip）。

### 3.2 修列宽：现在中间一大片空白
ASCII 读图（788×419 → 100 列）：名称占 0–16，**17–47 全空**，数字挤在 48–95。
→ `table-layout: fixed` + 显式 `<colgroup>`：**名称 46% / 现价 26% / 涨幅 28%**。现价与涨幅**右对齐**，名称左对齐。
→ 新增列时按同一规则分配（名称列固定 40%，其余均分剩余 60%）。

### 3.3 顶栏改成 StockWidget 式极简
现状：实心底 + 「名称/现价/涨幅」重复一遍 + 关闭/隐藏按钮。
→ 顶栏**透明**（不再 `var(--bg)` 实心）、无文字（表头已经说明了列）、高度压到 **20px**，只留一个拖拽区。
→ **关闭 / 隐藏 / 编辑** 三个动作移入**托盘右键菜单**（托盘已有），顶栏只在 `:hover` 时淡入显示图标按钮。
→ 这样静止时窗口就是「纯信息」，符合 StockWidget 的语言。

### 3.4 面板与行高
→ `#widget` 背景改 `rgba(0,0,0,0.75)` + `border-radius:5px`，去掉 `--bg` 实心 `#0d1117`。
→ 行高 `--row-h: 30px` → **19px**；表头 `18px`。
→ 删 `backdrop-filter`。
→ `border` → `box-shadow: inset 0 0 0 1px rgba(255,255,255,0.06)`（保留一圈极淡的边界，否则透明窗口在浅色桌面上会失去轮廓）。

### 3.5 空态/错误态
→ 现在三种状态（空 / 错误 / 缺失）用 `.miss-badge`。保留，但样式改为 StockWidget 语义：**不画 badge**，直接用 `--text-dim` 小字居中一行（如「暂无自选」「新浪：未返回有效行情」），行高与正常行一致。

---

## 4. 任务栏行情条同步

任务栏条（`tb-top`/`tb-left`）**共用同一套 token**：同样的字体、颜色、透明底、圆角。它已经很细（37px），不要再加内边距。
`padding` 参考 StockWidget `ui/floating/taskbar.py`：`padding = max(2, round(5*scale))`。

---

## 5. 硬约束

- **禁止引入新依赖**。
- **禁止改 `src/main/quotes*.js`**（数据层已稳定），只动 `src/renderer/**`（`index.html`/`app.js`/`styles.css`，必要时 `manage.html`/`manage.js`）与 `src/main/config-store.js` 的**配置 schema 默认值**。
- **禁止 `git add -A`**；只 add `desktop/` 与 `docs/agent-handoff/`。
- **禁止 `git stash` / `git checkout --` / `git reset` / `git clean`**（会冲掉别人在飞的文件）。
- 服务器 `/opt/news-radar/desktop/` 是 canonical 落点，**必须在服务器上提交**；本机 `D:\deepseek\nr-desktop\` 是构建/截图场。
- 构建：`corepack pnpm build`（若走 Electron 则 `npm run build`）；electron 镜像用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

---

## 6. 验收（必须贴证据）

1. **截图 6 张**，存 `D:\deepseek\nr-desktop\_shots\`，文件名：
   - `ui-01-floating.png` 浮窗静止态（有行情）
   - `ui-02-hover.png` 顶栏 hover 淡入
   - `ui-03-opacity50.png` 透明度 50%（**必须用 `scripts/screen-grab.ps1` 真实抓屏**，`win.capturePage()` 不反映 `setOpacity`）
   - `ui-04-taskbar-top.png` 任务栏条贴上边
   - `ui-05-taskbar-left.png` 任务栏条贴左边
   - `ui-06-empty.png` 空态
2. **ASCII 自检**：用 `python scripts\ascii_view.py _shots\ui-01-floating.png` 自读，确认：
   - 名称/现价/涨幅三列**连续填满**窗口宽度，中间无大片空白；
   - 左侧**不再有 `BBB` 色块**；
   - 红涨绿跌的 `R`/`G` 分布与行情一致。
   把 ASCII 输出**贴进报告**。
3. **尺寸断言**：浮窗高度 ≈ `表头 18 + 行高 19 × 行数 + 内边距`；任务栏条仍 ≤ 40px 高。
4. **回归**：任务栏条定位（`detectedEdge`、position 精确到 1px）、透明度持久化、托盘菜单新增三项、快捷键 `Ctrl+Alt+F` / `Ctrl+Alt+C` 全部仍可用。
5. **并发**：开工前查 `desktop/src/renderer/**`、`desktop/src/main/config-store.js`、`desktop/src/main.js` 的 mtime；15 分钟内动过就每 60s 重查，最多等 30 分钟；超时只提交 `_spec` 与报告。

---

## 7. 尺寸目标（用户明确反馈「UI 太大了，调小」——硬指标）

实测对比：
- 我们的浮窗：**451 × 239**，5 只股票 → 约 **48px/行**
- StockWidget 实机：**271 × 92**（窗口矩形 `(103,827) 271x92`），5 只股票 → 约 **16px/行**

**我们的窗口是它的 2.7 倍高、1.7 倍宽。这是「丑」的主要来源之一。**

落地硬指标（5 只股票时）：

| 项 | 目标值 |
|---|---|
| 窗口宽度 | **300px** |
| 顶栏高 | **18px**（hover 才显示按钮图标） |
| 表头高 | **16px** |
| 行高 | **17px** |
| 面板内边距 | 上下 **4px**、左右 **8px** |
| 5 只股票总高 | **≈ 127px**（= 18 + 16 + 17×5 + 4×2） |

窗口高度必须**由内容撑开**（行数 × 行高 + 固定部分），不要写死高度；股票数量变化时高度跟着变。

列宽（300px）：**名称 46% = 138px / 现价 26% = 78px / 涨幅 28% = 84px**。
校验：`12px` 字号下 `1,234.56` ≈ 55px（放得进 78），`+10.00%` ≈ 60px（放得进 84），4 个汉字 ≈ 48px（放得进 138）。

字号做成可配置 **10–13px**，默认 **12px**（StockWidget 是 10pt ≈ 13.3px，夹在 5–15pt）。
字号变小时行高按比例跟随：`rowHeight = round(fontSize * 1.42)`（12px → 17px）。

---

## 8. 报告要求

写到 `docs/agent-handoff/reports/桌面端UI对齐StockWidget.md`，必须包含：
- 每条改动 → 对应 StockWidget 的哪一行源码（路径:行号）
- 6 张截图路径 + ASCII 自检输出
- 尺寸断言数字
- 与本规范的有意偏离（例如 `--neutral` 用 `#8a9199`、字号 12px、默认按涨跌着色）及理由
- 提交哈希 + `git show --stat` 输出
