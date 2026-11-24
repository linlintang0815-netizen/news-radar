# news-radar-engine

选股王 / 快讯雷达的**端侧数据引擎**：快讯、行情、板块、热点池、情绪、题材、AI 上下文。

- **零运行时依赖**，只用 Node 内置 `fetch` / `TextDecoder`
- **无后端**：直连腾讯、新浪、同花顺、东财等公开源，不连任何自建服务器
- **一套代码三处用**：Electron 桌面版、npm CLI、React Native 安卓版

## 安装

```bash
npm install news-radar-engine
```

## CLI

```bash
npx news-radar feed --limit 10           # 最新快讯（跨源去重）
npx news-radar quotes sh600000 sz000001  # 实时行情（腾讯优先，新浪补漏）
npx news-radar codes 浦发银行             # 代码 / 名称 / 拼音首字母搜索
npx news-radar sector concept --limit 20  # 概念板块排行
npx news-radar hotpool                    # 涨停池 / 龙虎榜 / 热榜
npx news-radar version
```

## 作为库使用

```js
const engine = require('news-radar-engine');

// 行情
const q = await engine.quotes.fetchQuotes(
  [{ key: 'sh600000', market: 'sh', code: '600000' }],
  { timeoutMs: 5000 },
);

// 快讯
const feed = engine.feed.createFeed({ cacheDir: '/tmp/my-cache' });
await feed.poll();
console.log(feed.list({ limit: 10 }).items);

// 板块（工厂已自动装配缓存 / 字典 / 资金流）
const sector = engine.sector.create({ cacheDir: '/tmp/my-cache' });
await sector.poll();
console.log((await sector.list({ kind: 'concept', limit: 20 })).tab.rows);
```

所有模块都遵守同一条约定：**取不到就返回 `null` 或抛中文错误，绝不编造 0 / 空数组冒充正常数据**。

## React Native 适配

RN 没有 Node 的 `fs` / `path` / `Buffer`，引擎通过 `storage.setBackend()` 注入平台实现，业务代码不用改：

```js
import engine from 'news-radar-engine';
import AsyncStorage from '@react-native-async-storage/async-storage';

engine.storage.setBackend({
  fs: {
    // 用同步 API 的壳包一层内存缓存，启动时先把 AsyncStorage 读进内存
    existsSync: (file) => memory.has(file),
    readFileSync: (file) => memory.get(file),
    writeFileSync: (file, body) => memory.set(file, body),
    renameSync: (from, to) => { memory.set(to, memory.get(from)); memory.delete(from); },
    mkdirSync: () => {},
    statSync: (file) => ({ size: String(memory.get(file) || '').length, mtimeMs: Date.now() }),
    unlinkSync: (file) => memory.delete(file),
  },
  path: {
    join: (...parts) => parts.join('/'),
    dirname: (p) => p.slice(0, p.lastIndexOf('/')),
    basename: (p) => p.slice(p.lastIndexOf('/') + 1),
  },
  byteLength: (s) => unescape(encodeURIComponent(String(s))).length,
});
```

RN 的 `fetch` 走原生层，没有浏览器 CORS 限制，这是选 RN 而不是 WebView 方案的关键原因。

## 数据来源与合规

行情：腾讯 `qt.gtimg.cn` / 新浪 `hq.sinajs.cn`；快讯：金十 / 同花顺 / 东财 / 新浪；板块：腾讯板块字典 + 同花顺；热点池：东财涨停池 / 龙虎榜 / 同花顺热榜。

公开分发时请注意：大量客户端直连公共接口可能触发上游限流；商业用途请先确认各数据源的使用条款。

## 构建

`packages/engine/lib/` 是生成物，由仓库根的 `node scripts/sync-engine.cjs` 从 `src/main/` 同步而来。改引擎逻辑请改 `src/main/`，再跑同步脚本。

## License

Apache-2.0
