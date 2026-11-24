# 置顶浮窗对齐 StockWidget —— 实施报告

时间：2026-11-24　仓库：`D:\deepseek\stock-radar-desktop`
依据：`D:\deepseek\_spec\float-stockwidget-parity.md` + `_stockwidget_src\stockwidget\core\quote_presentation.py`（443 行）/ `view_options.py`。

---

## 1. 结论摘要

五项要求全部落地并实机验证：列可配（10 指标）、点表头排序（缺失沉底）、StockWidget 口径的行数/翻页、补齐数据列（涨跌/成交量/成交额/均价/委比/买一卖一/量比）、百分数不再 ×100。
唯一需要他人在 `src/main.js` 接线的只有一处：**运行中改变列数时窗口宽度不实时生效**（见 §6 patch）。`preload.js` 无需改动。

默认行为变化（现有 104 只自选会自动套用）：`floatMaxRows=3` + `floatPaging='manual'` → 浮窗由「全部行 + 滚动」改为 **3 行 + 翻页条**（StockWidget 的固定小窗口径，正对用户此前「占用空间太大」的抱怨）。把 `floatMaxRows` 设为 0 即恢复原来的全显示 + 滚动，能力没丢。

---

## 2. 改动清单（全部在独占文件内）

| 文件 | 改动 |
| --- | --- |
| `src/main/config-store.js` | `CONFIG_VERSION` 4→5；新增 `COLUMN_KEYS`（10 项有序）、`SORTABLE_COLUMNS`、`FLOAT_PAGING_MODES`；DEFAULTS 新增 `floatMaxRows:3` / `floatPaging:'manual'` / `floatPageInterval:5` / `sortKey:null` / `sortDescending:true`；新增对应 sanitizer（clamp：rows 0–20、interval 1–60s、sortKey 必须可排序否则 null）。无破坏性迁移。 |
| `src/main/quotes-tencent.js` | `buildQuote` 纯加法：`avgPrice`(f51)、`volumeRatio`(f49)、`turnoverRate`(f38)、`fiveLevels{buyPrice,buyVol,sellPrice,sellVol}`(f9–f28)。抓取门槛仍为 `fields.length>=35`。 |
| `src/renderer/app.js` | 重写呈现/排序/翻页层：`presentQuote()`、`metricCell()`、`sortRows()`、`pageSlice()`、`renderHead()`（可点表头）、`renderPager()`、`startPaging()`、`__nrFloatSnapshot()`、`__nrFloatOrder()`。 |
| `src/renderer/index.html` | 新增 `#pager`（`#page-prev` / `#page-label` / `#page-next`）。 |
| `src/renderer/manage.html` / `manage.js` | 静态 6 复选框 → 动态 `#col-list`（勾选 + ↑↓ 排序，名称固定首位）；新增浮窗行数 / 翻页模式 / 翻页间隔设置；修复 `columnsFromBoxes()` 顺序 bug。 |
| `src/renderer/styles.css` | `.sortable` 表头、`#pager`/`.pg-btn`、`#col-list`/`.col-item`/`.col-order`/`.set-num`/`.set-note`。 |
| `scripts/probe-float.cjs` | 新增零依赖 CDP 取证脚本（`--scenario default|wide`）。 |

未新增 npm 依赖；未触碰 `src/main.js` / `src/preload.js` / theme / sector / hotpool / feed / `package.json` 等禁区。

---

## 3. 语义对照与实现要点

### 3.1 指标（`METRIC_DEFS`，10 个）

`name / price / change / changePct / b1s1 / commi / volume / amount / average / volumeRatio`
默认可见仍是 `name / price / changePct`。`profit`、`kline` 不在列表（原因见 §5）。

### 3.2 算法（照 `format_quote`）

- 盘前填充：`price==0 → prevClose`；`open==0 → open=high=low=price`。
- 现价精度 `3` 仅「基」或美股，其余 `2`（实测：ETF `4.051`、AAPL `349.080`、A股 `228.72`、港股 `341.20`）。
- 箭头：`high>low` 且 `price==high → ↑` / `==low → ↓`（实测万科 `2.82↓`）。
- `change = price - prevClose`，`pct = (price/prevClose-1)*100`（自算，绝不复用上游百分数再乘除）。
- 单位缩写 `formatValue(value, lotSize)`：`<1e4` 原样 / `<1e8` `.2f万` / `<1e12` `.2f亿` / 否则 `.2f万亿`（`Math.trunc` 后比较，负数走第一条）。
- 成交量：腾讯 A 股已是「手」、港美是「股」，与 StockWidget `lot_size=1` 同口径，直接 `formatValue(vol,1)`；**不再除 100**。
- 成交额：A 股 f37 是万元 → `×1e4` 还原成元后再缩写；港美 f37 本身即元。
- 均价：优先 `amountYuan / (volume×(cn?100:1))` 自算，失败才回退上游 `avgPrice`；指数强制 `-`（实测茅台 `1438.79`、AAPL `349.240`、HK `346.47`）。
- 委比：`100×(Σ买五-Σ卖五)/(Σ买五+Σ卖五)`，分母 0 或指数 → `-`；只有 A 股（sh/sz/bj）计算。
- 买一/卖一：指数 `-`；连续竞价有量才显示，`marker=◀`（现价==买一）/ `▶`（现价==卖一）；集合竞价取 `seller_vol[0]` 与 `buy_vol[1] or -sell_vol[1]`（带符号）；数量 `abs>10000 → x.xx万`（实测 `5590 ◀ 1.08万`）。
- 量比：仅 A 股显示（f49），非有限/<0 → `-`。
- 颜色角色：价/涨/跌跟 `change`；委比跟自身符号；均值跟 `avg-prevClose`；量比跟 `vr-1`；名称/买一卖一/量/额一律文字色（与源码 `color_roles` 一致）。
- 缺失一律 `-`，禁止 0 兜底（修复了 `asNumber(null)===0` 的坑，否则缺失值会在排序里变成有效值 0）。

### 3.3 排序（照 `sorted_quote_indices`）

`valid.sort(reverse=descending)` 后拼接 `missing`；稳定排序、不改自选原始顺序、缺失永远沉底。再次点击表头翻转方向；`sortKey/sortDescending` 持久化在 config。
实测（委比降序，完整 12 行，来自 `i-wide-sort-commi-order.json`）：

```
0:sz300750=69.05  1:sh600000=51.80  2:sh600519=4.00  3:sz000002=-10.00
4:sz000001=-20.87  5:sh510300=-29.15  6:sh601398=-34.40
7:sh000001=null  8:sz399001=null  9:bj899050=null 10:hk00700=null 11:usaapl=null
```

### 3.4 行数 / 翻页（照 `page_slice`）

`floatMaxRows<=0` → 全显示不分页（滚动回退）；否则 `count=ceil(total/limit)`，`mode=='first'` 停在第 1 页且不出翻页条；`controls = mode!='first' && count>1`；auto 每 `floatPageInterval` 秒 `(index+1)%count`。
实测：默认场景 `page 1/4 → 手动点 #page-next → 2/4 → setConfig(auto,2s) → 3/4`；`floatMaxRows=0` 时 12 行全显示、`controls=false`、高度 213px。

---

## 4. 实机证据

隔离配置（`_shots/float/config-{default,wide}.json`，`NR_CONFIG_PATH`），12 只样本：
`sh000001 sz399001 bj899050 sh600519 sz300750 sh600000 sz000001 hk00700 usaapl sh510300 sh601398 sz000002`。

产物目录 `D:\deepseek\stock-radar-desktop\_shots\float\`（gitignore 已含 `_shots/`）：
PNG 截图、`*.json`（`__nrFloatSnapshot()`）、`*.ascii.txt`（灰度+彩色）、`*.table.txt`（DOM 状态渲染的等宽表）、`allrows-wide.txt`、`manage-ui.png`。

### 4.1 三张要求的 ASCII 图

- 默认浮窗：[a-default.png](../../_shots/float/a-default.png) / [ASCII](../../_shots/float/a-default.ascii.txt) / [等宽表](../../_shots/float/a-default.table.txt)
- 点表头排序后（涨幅降序）：[b-sort-changePct-desc.png](../../_shots/float/b-sort-changePct-desc.png) / [ASCII](../../_shots/float/b-sort-changePct-desc.ascii.txt) / [等宽表](../../_shots/float/b-sort-changePct-desc.table.txt)
- 翻页第 2 页：[d-page2.png](../../_shots/float/d-page2.png) / [ASCII](../../_shots/float/d-page2.ascii.txt) / [等宽表](../../_shots/float/d-page2.table.txt)

```
# a-default   rows=3 total=12 page=1/4 sort={"key":null}
名称                  现价      涨幅
上证指数000001        3555.49   +0.47%
深证成指399001        10550.87  +0.92%
北证50899050          809.93    +1.83%

# b-sort-changePct-desc  rows=3 page=1/4 sort={"key":"changePct","descending":true}
苹果aapl              349.080   +1.90%
北证50899050          809.93    +1.83%
深证成指399001        10550.87  +0.92%

# d-page2  rows=3 page=2/4（排序跨页保持）
沪深300ETF华泰柏瑞510300  4.051     +0.70%
宁德时代300750            228.72    +0.58%
贵州茅台600519            1446.29   +0.51%
```

自动翻页：`e-auto-advance.json` `page index=2`（3/4），证明 2s 间隔生效。
尺寸：默认 `290×93`（截图 DPI 1.75 → 508×163）；10 列 `848×93`；全显示 `850×213`。

### 4.2 宽表全行证据（`allrows-wide.txt`，floatMaxRows=0）

```
sz399001  深证成指399001 | 10550.87 | +96.50 | +0.92% | -  | -  | 3.91亿   | 6088.26亿 | -  | 1.44
sh000001  上证指数000001 | 3555.49  | +16.54 | +0.47% | -  | -  | 3.16亿   | 5121.34亿 | -  | 1.38
sh510300  沪深300ETF…  | 4.051    | +0.03  | +0.70% | 1269 ◀ 2866 | -29.15% | 1054.59万 | 42.86亿 | 4.064 | 0.84
bj899050  北证50899050   | 809.93   | +14.55 | +1.83% | -  | -  | 477.71万 | 93.60亿   | -  | 1.65
sh601398  工商银行601398 | 9.16     | +0.01  | +0.11% | 2700 ◀ 1461 | -34.40% | 336.74万 | 30.40亿 | 9.03 | 1.75
sz000001  平安银行000001 | 12.28    | -0.06  | -0.49% | 641 ▶ 190  | -20.87% | 108.64万 | 13.29亿 | 12.24 | 1.18
sz000002  万  科Ａ000002 | 2.82↓    | -0.01  | -0.35% | 5590 ◀ 1.08万 | -10.00% | 63.74万 | 1.82亿 | 2.85 | 0.96
usaapl    苹果aapl       | 349.080  | +6.52  | +1.90% | 40 80 | -  | 5858.87万 | 204.61亿 | 349.240 | -
sh600000  浦发银行600000 | 10.66    | -0.09  | -0.84% | 3878 ◀ 542 | +51.80% | 37.26万 | 3.96亿 | 10.64 | 0.92
sz300750  宁德时代300750 | 228.72   | +1.33  | +0.58% | 40 2  | +69.05% | 34.45万 | 79.34亿 | 230.29 | 1.89
hk00700   腾讯控股00700  | 341.20   | -2.80  | -0.81% | -  | -  | 1625.62万 | 56.32亿 | 346.47 | -
sh600519  贵州茅台600519 | 1446.29  | +7.29  | +0.51% | 1 6  | +4.00% | 2.17万 | 31.16亿 | 1438.79 | 0.93
```

可读出：指数三列 `-`；港/美量比/委比/买一 `-`（上游只给一档残量，禁止拼凑）；`万/亿` 缩写；ETF/美股 3 位小数；`↓` 箭头；`◀/▶` 盘口 marker。

### 4.3 成交量排序（手/股归一）

点击成交量表头后的完整排序值（归一到「股」）：
`sz399001=391.5亿股 > sh000001=315.6亿股 > sh510300=1054.6万股 > bj899050=477.7万股 > sh601398=336.7万股 > sz000001=108.6万股 > sz000002=63.7万股 > usaapl=5858.9万股 > sh600000=372.6万股 > sz300750=344.5万股 > hk00700=1621.5万股 > sh600519=216.6万股`。
（注：`usaapl` 等港美与 A 股同为「股」口径，无需换算；A 股从手 ×100。）

### 4.4 管理窗口自检（临时 CDP 脚本，不入库）

- 初始 `#col-list` 渲染 10 项，`名称` 无移动按钮且 checked，`现价/涨幅` checked；三个浮窗设置读到 `max=3 / mode=… / interval=…`。
- 勾选「委比」→ `config.columns=["name","price","changePct","commi"]`（追加末尾，顺序不乱）。
- 勾选「成交量」再上移两次 → `["name","price","volume","changePct","commi"]`。
- `float-max-rows` 输入 0 → `config.floatMaxRows=0`，浮窗立即全显示（12 行、`controls:false`、无翻页条）。
- 截图：`manage-ui.png`。
- 期间发现并修复：`columnsFromBoxes()` 原来按 DOM 声明序输出，会把用户排好的列顺序打回声明序；现改为按 `currentColumns()` 过滤勾选集合。

### 4.5 复现命令

```powershell
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
node scripts/probe-float.cjs --scenario default --port 9333
node scripts/probe-float.cjs --scenario wide   --port 9333
```

---

## 5. 没做哪几项及原因

1. **`profit` 浮盈**：需要自选股成本价，项目没有该数据源（也不在本轮范围）。StockWidget 无语义可抄，故整列不做，`COLUMN_KEYS` 中不存在。
2. **`kline` 迷你图**：规范确认要做 `k_payload{k:(open,current,high,low,prev_close)}` 与 `kline|trend|amplitude` 三种渲染，本轮明确延后。数据已在 `presentQuote` 里备齐（`open/high/low/prevClose`），后续只需加列定义 + 渲染。
3. **任务栏行情条**：不在本次浮窗范围内，未改。
4. **集合竞价的实盘验证**：当前为非竞价时段，`buy1==sell1` 分支只能靠代码审查 + 源码比对确认；盘中无法造数据。已按源码实现价格覆盖。
5. **运行中改列宽的实时生效**：需要 `main.js` 接线（§6），本轮按约束未自行修改。

---

## 6. 待接线清单（仅需 `src/main.js` 一处）

`onConfigChanged(patch)`（`src/main.js:589-621`）目前不处理 `columns`，因此运行中改列数时窗口宽度不变（新建窗口时才按 `resolveBounds()` 算宽）。在 `hidden` 分支之后追加：

```js
  if (Object.prototype.hasOwnProperty.call(patch, 'columns')) {
    // 列数决定宽度，与 resolveBounds() 同一公式；renderer 只负责内容高度。
    const win = getWidget();
    if (win) {
      const cols = Array.isArray(config.columns) && config.columns.length
        ? config.columns.length
        : 3;
      const width = Math.max(
        WIDGET_MIN_WIDTH,
        WIDGET_BASE_WIDTH + WIDGET_COL_WIDTH * (cols - 3),
      );
      const bounds = win.getBounds();
      if (Math.abs(bounds.width - width) > 1) {
        win.setBounds({ x: bounds.x, y: bounds.y, width, height: bounds.height });
      }
    }
  }
```

`preload.js` 不需要改：`config`/`quotes` 推送、`setConfig(patch)`、`contentHeight()`、`debugState()` 已够用。

---

## 7. 与规范/上游现实不符之处（如实记录）

1. **规范字段错位（重要）**：规范写「量比 `f[50]`」。实测 `f[50]` 是**委差**（浦发 `18875` = Σ买五 24935 − Σ卖五 6060，精确吻合），`f[49]` 才是量比（浦发 0.99 / 平安 1.28 / 茅台 0.91 / 宁德 2.04）。实现采用 `f[49]`。
2. **港/美的 `f[49]/f[51]` 不是量比/均价**：HK00700 `f49=333`、`f51=13.2`；AAPL `f49=242.57`、`f51=45.26`。因此港/美量比一律 `-`；均价改用 `amountYuan/(volume×(cn?100:1))` 自算（A 股该式 == f51，茅台 `2683314170/1866200=1437.85`）。
3. **成交量不能再除 100**：腾讯 A 股 `f6` 单位是「手」，StockWidget 的 `lot_size=100` 是对「股」的换算。再除 100 会让 A 股量缩小 100 倍。实现：显示 `formatValue(vol,1)`；**排序值**统一到「股」（`vol×(cn?100:1)`），否则 A 股与港美同屏排序不可比。
4. **规范漏了集合竞价改价**：源码 `:285-287` 在 `pur_1==sell_1>0` 时把 `current_price` 覆盖为 `sell_1`。已按此实现（用撮合价重算涨跌/涨幅）。
5. **集合竞价「有量」守卫**：源码条件只有 `pur_1==sell_1>0`；港/美上游五档价 341 但量全 0，照抄会显示 `0 0`。按 m00001 硬约束「拿不到显示 `-`，禁止 0 兜底」加了 `(sellVol1>0 || buyVol2>0)` 守卫；港/美因此显示 `-`。
6. **未配对量符号**：源码 `_format_book_volume(unpaired,1,signed=True)` 会输出 `+x.xx万/-x.xx万/+n`。已补 signed 版本；配对量不带符号（与源码一致）。
7. **b1s1 颜色**：源码 `color_roles` 把「买一/卖一」覆盖为文字色（`:387`），即使 BidAskCell 内部算了 sign。实现固定文字色，不跟未配对符号变红绿。
8. **指数特例**：规范与源码一致（b1s1/浮盈/委比/均价 `-`，量为 0 时排序值 None）。实现一致；指数的**量比仍显示**（上游有值且规范未列入特例）。
9. **`columnsFromBoxes` 顺序 bug**：见 §4.4，属本轮新发现并修复（不在规范内）。
10. **管理窗口即时生效**：`floatMaxRows` 等通过既有 `config:patch` → renderer `onConfig` 推送即时重渲染，实测生效；只有**窗口宽度**需要 §6 的 `main.js` patch。

---

## 8. 其它说明

- 现有真实配置（version 3）normalize 后获得 `floatMaxRows=3 / floatPaging='manual'`，旧自选顺序不受影响；`columns=['name','price','changePct']` 继续合法。
- 提交请显式路径 `git add`：`src/main/config-store.js src/main/quotes-tencent.js src/renderer/app.js src/renderer/index.html src/renderer/manage.html src/renderer/manage.js src/renderer/styles.css scripts/probe-float.cjs docs/reports/浮窗对齐StockWidget.md`（`_shots/` 已被 gitignore）。
