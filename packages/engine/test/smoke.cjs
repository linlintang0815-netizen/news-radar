'use strict';

/** 离线自测：不抓网络、不碰 Key，验证引擎包可安装可运行。 */

const assert = require('assert');
const path = require('path');
const engine = require('..');

const LIB = path.join(__dirname, '..', 'lib');
const modules = [
  'storage', 'http-utils', 'feed-dedup', 'feed-sources', 'feed',
  'quotes-tencent', 'quotes-sina', 'quotes', 'codetable',
  'hotpool-dates', 'hotpool-cache', 'hotpool-push2ex', 'hotpool-pool',
  'hotpool-ths-vendor', 'hotpool-ths', 'billboard-seats', 'billboard',
  'sentiment', 'hotpool-engine', 'market-hours',
  'sector-net', 'sector-clock', 'sector-sources', 'sector-cache',
  'sector-rank', 'sector-ths', 'sector-engine', 'factories',
  'theme-themes', 'theme-expand', 'theme-cache', 'theme-rank',
  'ai-context', 'ai',
];

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('news-radar-engine 离线自测');

ok('所有引擎模块可在纯 Node 加载', () => {
  for (const name of modules) {
    assert.doesNotThrow(() => require(path.join(LIB, `${name}.js`)), name);
  }
});

ok('公共 API 暴露完整', () => {
  for (const key of ['storage', 'http', 'feed', 'quotes', 'codetable', 'sector', 'hotpool', 'sentiment', 'billboard', 'theme', 'ai']) {
    assert.ok(engine[key], `缺少 ${key}`);
  }
  assert.equal(typeof engine.sector.create, 'function');
  assert.equal(typeof engine.hotpool.create, 'function');
});

ok('代码表搜到浦发银行（名称 + 拼音首字母）', () => {
  for (const query of ['浦发银行', 'pfyh', '600000']) {
    const { items } = engine.codetable.search(query, 3);
    assert.ok(items.length >= 1, `没有命中：${query}`);
    assert.equal(items[0].key, 'sh600000');
  }
});

ok('快讯去重判据可用', () => {
  const { isSameNewsEvent, parseLocalTime } = engine.feed.dedup;
  assert.equal(typeof isSameNewsEvent, 'function');
  assert.equal(typeof parseLocalTime, 'function');
});

ok('GBK 解码不抛异常', () => {
  const bytes = Uint8Array.from([0xc6, 0xd6, 0xb7, 0xa2, 0xd2, 0xb6, 0xd0, 0xd0]); // 浦发银行
  const text = engine.http.decodeGbk(bytes);
  assert.equal(typeof text, 'string');
});

ok('存储后端可注入（RN 适配入口）', () => {
  const calls = [];
  const fake = {
    fs: {
      existsSync: (f) => { calls.push(f); return false; },
      mkdirSync: () => {},
      readFileSync: () => '{}',
      writeFileSync: () => {},
      renameSync: () => {},
      statSync: () => ({ size: 2, mtimeMs: 0 }),
      unlinkSync: () => {},
    },
    path: {
      join: (...p) => p.join('/'),
      dirname: (p) => p.slice(0, p.lastIndexOf('/')),
      basename: (p) => p.slice(p.lastIndexOf('/') + 1),
    },
    byteLength: (s) => String(s).length,
  };
  engine.storage.setBackend(fake);
  assert.equal(engine.storage.fs.existsSync('x'), false);
  assert.equal(calls.length, 1);
  assert.equal(engine.storage.path.basename('a/b.json'), 'b.json');
  engine.storage.resetBackend();
});

console.log(`\n全部通过：${passed}/${passed}`);
