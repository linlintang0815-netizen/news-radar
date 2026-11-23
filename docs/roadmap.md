# 选股王桌面版 —— 端侧化路线图

本仓库是**独立项目**，从 `news-radar/desktop/` 迁出（2026-11-23）。目标是让桌面端**脱离服务器**，自己抓数据。

## 硬约束（每个 agent 都要遵守）

1. **只在本仓库工作**。禁止修改 `/opt/news-radar` 的 `web/`、`server/`、`core/`、`docs/`（那是安卓端 + 服务器的家，用户明确要求互不影响）。
2. **禁止 `git add -A`**，只显式 add 自己的文件。提交前 `git status --short` 确认没带上 `node_modules/`、`dist/`、`_shots/`、`_probe/`、`_srvtmp/`。
3. **禁止引入新 npm 依赖**。用 Node 内置 `fetch`/`fs`/`path`。
4. **缺失一律 `null`，渲染成「—」**。绝不写 0 兜底、绝不返回假空。
5. **去重窗口必须锚在条目自身时间**，不是本轮 tick 时刻（线上修过的锚点 bug，锚错会严重漏合并）。
6. **不连 `101.43.77.105:8900`**。全部直连公开源。
7. 代码风格与提交信息沿用现有仓库：Conventional Commits、中文描述、显式路径。

## 只读参考

`D:\deepseek\_nr-core-ref\core\` —— 线上 `/opt/news-radar/core/` 的完整副本。**只读**，不要改、不要提交。

| 文件 | 大小 | 内容 |
|---|---|---|
| `radar.js` | 37637 | 轮询主循环、题材排行、快讯去重、digest |
| `sources.js` | 12100 | 5 源快讯抓取 + 解析 |
| `quotes.js` | 10984 | 腾讯行情批处理 + 限速 |
| `http-utils.js` | 10680 | fetchText/decodeGbk/feedError/userMessage |
| `themes.js` | 52584 | 38 个题材 + 种子共现扩池 |
| `hotpool.js` | 25057 | 涨停池/龙虎榜/热榜 |
| `market-hours.js` | 4873 | 交易时段判定 |
| `sentiment.js` | 11235 | 情绪温度计（涨/跌/涨停/炸板/连板高度） |
| `sectors/` | — | 板块扫描、成分股、排行、强度/热度 |

## 分期

### ① 快讯数据层（进行中）

- 搬 `sources.js` + `radar.js` 的快讯部分 + `http-utils.js` → `src/main/`
- 5 源：新浪财经直播 / 东方财富 7x24 / 华尔街见闻 / 金十 / 同花顺
- 落盘缓存到 `app.getPath('userData')`，原子写
- 主进程轮询 + `ipcMain.handle('feed:list')`
- 最简「快讯」窗口（沿用 `--panel-bg`/`--text`/`--text-dim`/`--up`/`--down`/`--radius`）
- 验证：5 源状态 / 总条数 / 去重前后对比 / 单源挂掉其它照常 / 缓存命中

### ② 板块 / 热点池 / 连板 / 龙虎榜 / 情绪

- 腾讯 `proxy.finance.qq.com`（A1 行业排行、A2 资金流、A4 成分股、A5 板块字典）
- `push2ex.eastmoney.com` 的 `getTopicZTPool`/`getTopicZBPool`/`getTopicDTPool`/`getTopicZDFenBu`
- 同花顺 v token（一个 token 只能用约 9 次，需轮换）
- 静态数据：板块成分股 126,898 行（3.3MB）需要打包或落盘

### ③ 桌面 UI

- 复用 `news-radar/web/src` 的 React 组件，或按桌面重新布局
- 参考 StockWidget 的设计语言（`../_spec/ui-align-stockwidget.md` 有对齐规范）

### ④ AI 端侧

- LongCat 反射任意 Origin（已实测：`http://localhost`/`capacitor://localhost`/`null` 全部回显 `access-control-allow-origin`），**普通 fetch 就能直连，不需要原生 HTTP 插件绕 CORS**
- 用户自己填 baseURL / apiKey / model，存 Keychain / EncryptedSharedPreferences
- 生成时机：打开 App 时 + 手动刷新（实测一次约 34s）

## 报告

每阶段写 `docs/reports/<阶段名>.md`：源文件行数、抓了哪些源、字段映射、缓存策略、实测数字、已知限制。
