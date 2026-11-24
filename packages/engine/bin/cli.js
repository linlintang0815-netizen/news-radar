#!/usr/bin/env node
'use strict';

/**
 * news-radar-engine 命令行入口。
 *
 * 直接吃引擎层，不碰 Electron、不碰 Key、不连自建服务器。
 * 例：
 *   news-radar feed --limit 10
 *   news-radar quotes sh600519 hk00700 usAAPL
 *   news-radar codes 浦发银行
 *   news-radar sector concept --limit 20
 *   news-radar hotpool
 */

const engine = require('..');

function parseArgv(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (!part.startsWith('--')) {
      opts._.push(part);
      continue;
    }
    const key = part.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      opts[key] = next;
      i += 1;
    } else {
      opts[key] = true;
    }
  }
  return opts;
}

function cacheDirOf(opts) {
  return opts['cache-dir'] || process.env.NR_CACHE_DIR || null;
}

function logger(level, msg) {
  if (process.env.NR_CLI_DEBUG === '1') process.stderr.write(`[${level}] ${msg}\n`);
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(msg) {
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
}

async function cmdFeed(opts) {
  const limit = Number(opts.limit) || 20;
  const feed = engine.feed.createFeed({ cacheDir: cacheDirOf(opts), logger });
  if (opts.force) {
    const r = await feed.poll();
    if (!r || r.ok === false) fail(`快讯抓取失败：${(r && r.errorDetail) || (r && r.error) || '未知原因'}`);
  }
  print(feed.list({ limit }));
}

async function cmdQuotes(opts) {
  const keys = opts._.slice(1);
  if (!keys.length) return fail('用法：news-radar quotes <代码...>，例：news-radar quotes sh600519 hk00700');
  const entries = keys.map((key) => {
    const m = /^(sh|sz|bj|hk|us)(.+)$/i.exec(key);
    return m ? { key, market: m[1].toLowerCase(), code: m[2] } : { key };
  });
  const r = await engine.quotes.fetchQuotes(entries, { timeoutMs: Number(opts.timeout) || 5000 });
  print(r);
  if (!r.ok) process.exitCode = 1;
}

function cmdCodes(opts) {
  const query = opts._.slice(1).join(' ');
  if (!query) return fail('用法：news-radar codes <关键词>，支持代码/名称/拼音首字母');
  const limit = Number(opts.limit) || 20;
  print(engine.codetable.search(query, limit));
}

async function cmdSector(opts) {
  const kind = opts._[1] || 'concept';
  const limit = Number(opts.limit) || 30;
  const sector = engine.sector.create({ cacheDir: cacheDirOf(opts), logger });
  await sector.poll({ force: opts.force === true });
  const r = await sector.list({ kind, limit });
  print(r);
  if (!r.ok) process.exitCode = 1;
}

async function cmdHotpool(opts) {
  const hot = engine.hotpool.create({ cacheDir: cacheDirOf(opts), logger });
  await hot.poll({ force: true });
  print(hot.list({}));
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));
  const cmd = opts._[0] || 'help';
  switch (cmd) {
    case 'feed': return cmdFeed(opts);
    case 'quotes': return cmdQuotes(opts);
    case 'codes': return cmdCodes(opts);
    case 'sector': return cmdSector(opts);
    case 'hotpool': return cmdHotpool(opts);
    case 'version': return print({ engine: engine.version, node: process.version });
    case 'help':
    default:
      process.stdout.write(
        [
          'news-radar-engine —— A股端侧数据引擎',
          '',
          '用法：',
          '  news-radar feed [--limit 20] [--force] [--cache-dir DIR]   拉取最新快讯',
          '  news-radar quotes <代码...> [--timeout 5000]              实时行情',
          '  news-radar codes <关键词> [--limit 20]                    代码表搜索',
          '  news-radar sector [concept|industry] [--limit 30]         板块排行',
          '  news-radar hotpool                                         涨停池/龙虎榜/热榜',
          '  news-radar version                                         版本信息',
          '',
        ].join('\n'),
      );
      return undefined;
  }
}

main().catch((e) => fail(`执行失败：${(e && e.message) || e}`));
