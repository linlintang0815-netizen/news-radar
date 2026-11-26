# 选股王（news-radar）

端侧直连公开行情源的选股 / 盯盘工具，**无自建后端**。一个代码库，三种交付形态：

| 形态 | 位置 | 状态 |
| --- | --- | --- |
| Windows 桌面版（exe） | 仓库根 | ✅ 可构建，`npm run build` 出安装包 + 绿色版 |
| npm 数据引擎 + CLI | `packages/engine/` | ✅ 可安装、可运行，零运行时依赖 |
| 公开安卓版（React Native） | `apps/mobile/` | ✅ APK 已构建，见 GitHub Releases；构建需 JDK 17 + Android SDK 37 |

- Electron 45.4.1 / electron-builder 26.18.0 / Node 22+
- 代码表 25247 条（A 股 / 港股 / 美股 / 基金 / 指数 / 期货，含拼音首字母搜索）
- 数据源：腾讯 `qt.gtimg.cn`、新浪 `hq.sinajs.cn`、金十 / 同花顺 / 东财 / 新浪快讯、腾讯板块字典 + 同花顺、东财涨停池 / 龙虎榜
- 缺失数据一律显示 `—` / `null`，**不写 0 兜底、不编造数据**

---

## 一、快速开始

```bash
npm install
npm start            # 启动桌面版
npm run build        # 出 dist/选股王桌面版-<version>-setup.exe 与 -portable.exe
npm run build:dir    # 只出免安装目录
```

桌面版首次运行会创建 `%APPDATA%\news-radar-desktop\config.json`。

npm 引擎与 CLI：

```bash
cd packages/engine
npm test                      # 离线自测（不联网、不碰 Key）
npx news-radar quotes sh600000 sz000001
npx news-radar feed --limit 10
npx news-radar sector concept --limit 20
npx news-radar hotpool
npx news-radar codes 浦发银行   # 也支持 pfyh / 600000
```

安卓版见 `apps/mobile/README.md`。

---

## 二、功能清单

### 行情与浮窗

| 功能 | 说明 |
| --- | --- |
| 置顶透明浮窗 | 无边框、可半透明、可鼠标穿透，置顶显示自选行情 |
| 自选股行情 | 腾讯优先、新浪补漏；现价 / 涨跌 / 涨幅 / 成交量 / 成交额 / 委比 / 均价 / 量比 / 五档 |
| 多市场 | sh / sz / bj / hk / us，代码表内置，名称 / 代码 / 拼音首字母搜索 |
| 显示列配置 | 10 个指标按需勾选，默认 名称 / 现价 / 涨幅 |
| 排序与分页 | 点表头按指标排序；`floatMaxRows` + 手动 / 自动翻页 |
| 逐只显隐 | `visibleCodes` 白名单控制哪几只上浮窗（不再只是全显/全隐） |
| 透明度 | 整窗 `setOpacity`，0.2–1，默认 0.9 |
| 任务栏行情条 | 贴屏幕上/下/左/右内侧，指数或自选，超宽无缝滚动 |
| 全局快捷键 | `Ctrl+Alt+F` 显隐浮窗；`Ctrl+Alt+C` 切换鼠标穿透 |
| 托盘菜单 | 显隐、刷新、透明度、任务栏条、开机自启、退出；单实例锁 |

### 数据面板

| 窗口 | 内容 |
| --- | --- |
| 快讯雷达 | 金十 / 同花顺 / 东财 / 新浪多源抓取、跨源事件去重、利好个股关联 |
| 板块 · 题材 | 腾讯板块字典 + 同花顺行业/概念/风格/地区排行，领涨股、资金流，题材扩散链路 |
| 热点池 | 涨停池 / 炸板 / 跌停 / 龙虎榜 / 同花顺热榜，合并计数、市场情绪评分 |
| AI 汇总 | OpenAI 兼容接口，把快讯 / 板块 / 热点池打包成上下文生成摘要；**配置里的模型列表可见可点选** |

所有详情页都保留 AI 对话入口。接口失败显示中文错误；取不到的字段显示「—」。

### 主题

浅色系为底，四套强调色：**蓝 / 绿 / 橙 / 紫**。桌面版在管理窗口切换，安卓版在「设置」页切换，选择持久化。

---

## 三、配置文件（v8）

路径：`%APPDATA%\news-radar-desktop\config.json`，可用 `NR_CONFIG_PATH` 覆盖。
写入是「临时文件 + rename」原子替换；文件损坏时备份为 `config.json.broken-<时间戳>` 并回退默认值。

```jsonc
{
  "version": 8,
  "codes": ["sh600000", "sz000001"],   // 自选代码键
  "visibleCodes": null,                 // null=全部可见；[]=全不选；数组=白名单
  "bounds": { "x": 1200, "y": 60, "width": 451, "height": 197 },
  "refreshMs": 2000,                    // 500–60000
  "clickThrough": false,
  "startOnBoot": false,
  "hidden": false,
  "opacity": 0.9,                       // 0.2–1
  "columns": ["name", "price", "changePct"],
  "floatMaxRows": 3,                    // <=0 = 不分页、全显示
  "floatPaging": "manual",              // first | manual | auto
  "floatPageInterval": 5,               // 秒
  "sortKey": null,                      // null = 按自选顺序
  "sortDescending": true,
  "panelBg": { "r": 255, "g": 255, "b": 255, "a": 230 },
  "theme": "blue",                      // blue | green | orange | purple
  "unicolor": false,
  "grid": false,
  "marketTag": false,
  "fontSize": 11,                       // 10–13
  "taskbar": {
    "enabled": false,
    "edge": "auto",                     // auto | top | bottom | left | right
    "source": "index",                  // index | watch
    "count": 5,
    "scroll": true,
    "width": 0,                         // 0 = 铺满可用区
    "displayId": null
  },
  "ai": {
    "baseUrl": "https://api.openai.com/v1",
    "model": "gpt-4o-mini",
    "temperature": 0.2,
    "timeoutMs": 300000,
    "auto": false
  }
}
```

> **API Key 不写在这里。** `config.json` 会通过 `config:get` 广播给所有窗口，所以 Key 只存在 `userData/secrets.json` 的 `AI_API_KEY`，可用 Electron `safeStorage` 加密。不要用环境变量或命令行传 Key。

---

## 四、npm 引擎（`packages/engine`）

`news-radar-engine` 是自包含的纯 JS 数据层，零运行时依赖，只用 Node 内置 `fetch` / `TextDecoder`：

```js
const engine = require('news-radar-engine');

const q = await engine.quotes.fetchQuotes(
  [{ key: 'sh600000', market: 'sh', code: '600000' }],
  { timeoutMs: 5000 },
);

const feed = engine.feed.createFeed({ cacheDir: '/tmp/my-cache' });
await feed.poll();
console.log(feed.list({ limit: 10 }).items);

const sector = engine.sector.create({ cacheDir: '/tmp/my-cache' });
await sector.poll();
console.log((await sector.list({ kind: 'concept', limit: 20 })).tab.rows);
```

模块清单：`feed` / `quotes` / `codetable` / `sector` / `hotpool` / `sentiment` / `billboard` / `theme` / `ai` / `http` / `storage`。

### 一份源码，三处使用

```
src/main/               唯一真相（桌面版引擎）
   │  node scripts/sync-engine.cjs
   ▼
packages/engine/lib/    生成物：32 个模块 + 11 个代码表 JSON
   ├── CLI（bin/cli.js）
   ├── Electron 桌面版（直接 require src/main）
   └── React Native 安卓版（require lib 子模块 + 注入存储后端）
```

改引擎逻辑请改 `src/main/`，再跑 `node scripts/sync-engine.cjs`。`lib/storage.js` 与 `lib/factories.js` 是手写的适配层，不在同步列表里。

### React Native 适配

RN 没有 `fs` / `path` / `Buffer`，`storage.setBackend()` 注入平台实现即可，业务代码不用改。安卓版用 AsyncStorage 做内存镜像（详见 `packages/engine/README.md`）。RN 的 `fetch` 走原生层，没有浏览器 CORS 限制——这是选 RN 而不是 WebView 的关键原因。

---

## 五、目录结构

```
src/
  main.js                 主进程：窗口、托盘、快捷键、刷新循环、IPC
  preload.js              白名单 contextBridge
  main/                   数据引擎 + 桌面外壳（config-store / feed / sector / hotpool / ai / quotes / codetable / taskbar / capture …）
  renderer/               浮窗、任务条、管理、快讯、板块、热点池、AI 七个界面
resources/codetable/      代码表数据源
packages/engine/          npm 数据引擎 + CLI（lib/ 为生成物）
apps/mobile/              公开安卓版（React Native，复用 packages/engine）
scripts/                  同步、图标、截图、像素校验、探针
docs/reports/             设计与验证报告
```

---

## 六、验证

```bash
node packages/engine/test/smoke.cjs   # 引擎离线自测 6/6
cd packages/engine && npm pack --dry-run
npm run probe                         # 行情探针
npm run probe:feed                    # 快讯探针
npm run probe:sectors                 # 板块探针
npm run capture                       # 桌面截图 + 断言，输出 _shots/
python scripts/flatten_shots.py       # 透明 PNG 压平
python scripts/analyze_shots.py       # 像素级校验（四角 alpha、白边、包围盒）
```

`npm run capture` 跑 6 个模式并写 `_shots/verify.json`，断言透明度、任务栏贴边坐标、行情条数。

---

## 七、已知限制

1. 数据源都是第三方公共接口，可能限流或变更；接口不可用时显示错误态，不拿假数据充数。华尔街见闻快讯源目前抓取失败，已知问题，不影响其它源。
2. 板块资金流字段有缺失时，`tokenOk=false` / `fundMissing` 会在内部标记，排序仍可用但资金列显示「—」。
3. 任务栏条是**贴边仿真**（贴任务栏内侧的透明窗口），不是真嵌入：任务栏自动隐藏时不会跟着收起，可能被其它置顶窗口遮挡。真嵌入需要 Win32 `SetParent` + 原生依赖，本次未做。
4. 安卓 APK 需要 JDK 17 + Android SDK 35；本机 Java 11 且无 SDK，代码已就位但未在此机出包。
5. 公开分发直连腾讯 / 新浪 / 东财等接口，用户量上来可能触发限流；商业用途请先确认各源使用条款，上架应用商店需要相应资质。

---

## License

Apache-2.0
