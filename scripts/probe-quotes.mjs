/**
 * 数据源对照探针（纯 Node，可脱离 Electron 运行）：
 *   npm run probe
 *
 * 输出 3 只股票「腾讯原始字段 → 解析结果」的对照，并附新浪备用源的对照。
 * 同时把腾讯原始报文字段按索引展开，便于核对字段位置。
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tencent = require('../src/main/quotes-tencent.js');
const sina = require('../src/main/quotes-sina.js');

const CODES = [
  { key: 'sh600000', code: '600000', market: 'sh', type: '沪', name: '浦发银行' },
  { key: 'sz000001', code: '000001', market: 'sz', type: '深', name: '平安银行' },
  { key: 'sz300750', code: '300750', market: 'sz', type: '创', name: '宁德时代' },
];

async function rawTencent(entries) {
  const labels = entries.map((e) => tencent.tencentLabel(e));
  const url = `${tencent.HOSTS[0]}/q=${labels.join(',')}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': tencent.UA, Referer: 'https://gu.qq.com/' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = tencent.decodeGbk(await res.arrayBuffer());
  return tencent.parsePayload(text);
}

async function rawSina(entries) {
  const labels = entries.map((e) => sina.sinaLabel(e));
  const res = await fetch(`https://hq.sinajs.cn/list=${labels.join(',')}`, {
    headers: sina.SINA_HEADERS,
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const decoder = new TextDecoder('gbk');
  const text = decoder.decode(await res.arrayBuffer());
  return { text, payloads: sina.parseResponse(text) };
}

function line(char = '=', n = 78) {
  return char.repeat(n);
}

async function main() {
  const out = [];
  const log = (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    console.log(text);
    out.push(text);
  };

  log(line());
  log('选股王桌面版 · 数据源对照探针', new Date().toISOString());
  log('腾讯主源：https://qt.gtimg.cn   备用源：https://hq.sinajs.cn');
  log(line());

  const tResult = await tencent.fetchTencent(CODES, { timeoutMs: 5000 });
  const tPayloads = await rawTencent(CODES);

  log('## 一、腾讯原始字段 → 解析结果');
  log('');
  for (const entry of CODES) {
    const label = tencent.tencentLabel(entry).toLowerCase();
    const raw = tPayloads.get(label) || '';
    const f = raw.split('~');
    log(`### ${entry.key}  ${entry.name}`);
    log(`标签: v_${label}   字段数: ${f.length}`);
    log(`原始报文: ${raw}`);
    log(
      `关键字段索引: f[1]名称=${f[1]} | f[3]现价=${f[3]} | f[4]昨收=${f[4]} | f[31]涨跌=${f[31]} | f[32]涨幅=${f[32]}% | f[6]成交量=${f[6]} | f[37]成交额=${f[37]} | f[30]时间=${f[30]}`,
    );
    const quote = tResult.quotes.find((q) => q.key === entry.key) || null;
    if (quote) {
      log(
        `解析结果: 名称=${quote.name} | 现价=${quote.price} | 涨跌=${quote.change} | 涨幅=${quote.changePct}% | 成交量=${quote.volume}${quote.volumeUnit} | 成交额=${quote.amount}${quote.amountUnit} | 币别=${quote.currency} | 时间=${quote.time} | 源=${quote.source}`,
      );
    } else {
      log('解析结果: （未返回）');
    }
    log('');
  }

  log('## 二、腾讯聚合层结果');
  log(`ok=${tResult.ok} error=${tResult.error} missing=${JSON.stringify(tResult.missing)}`);
  for (const q of tResult.quotes) log(q);
  log('');

  const sRaw = await rawSina(CODES).catch((err) => ({ error: String(err), payloads: new Map(), text: '' }));
  const sResult = await sina.fetchSina(CODES, { timeoutMs: 4000 });
  log('## 三、新浪备用源对照');
  if (sRaw.error) log(`新浪抓取失败: ${sRaw.error}`);
  else {
    for (const entry of CODES) {
      const label = sina.sinaLabel(entry);
      log(`${entry.key} 标签=${label} 原始=${sRaw.payloads.get(label) || '(空)'}`);
    }
  }
  log(`ok=${sResult.ok} error=${sResult.error}`);
  for (const q of sResult.quotes) log(q);
  log('');

  const fs = await import('node:fs');
  const path = await import('node:path');
  const file = path.join(process.cwd(), '_shots', 'probe-tencent.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.join('\n'), 'utf8');
  log(`原始对照已写入: ${file}`);
}

main().catch((err) => {
  console.error('probe 失败:', err);
  process.exit(1);
});
