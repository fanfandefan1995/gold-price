#!/usr/bin/env node
/**
 * 金价监控 + 到价提醒（由 GitHub Actions 定时执行）
 *
 * 设计要点：
 *  1. 多数据源依次尝试，任一成功即可；全部失败则不做任何判断（宁可不提醒，也不误报）
 *  2. 每个源的成败与耗时都打印到 Actions 日志，用于诊断 GitHub 服务器上的真实可达性
 *  3. 多个源同时成功时做价差互校，偏离 >1% 视为口径异常，跳过本次提醒
 *  4. 同方向触发后在 dedupHours 小时内不重复推送
 *  5. 密钥仅从环境变量读取，绝不打印到日志
 */
import fs from 'fs';
import path from 'path';

const CFG_FILE = 'alert-config.json';
const STATE_DIR = '.alert-state';
const STATE_FILE = path.join(STATE_DIR, 'state.json');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function grab(url, ms = 12000, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal, ...opts });
  } finally {
    clearTimeout(timer);
  }
}

// ===== 数据源 =====
// 源 1：东方财富 —— 上金所 Au99.99 实盘
async function srcEastmoney() {
  const url = 'https://push2.eastmoney.com/api/qt/stock/get?secid=118.AU9999'
    + '&fields=f43,f44,f45,f46,f57,f58,f59,f60,f86,f169,f170';
  const r = await grab(url, 12000, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' }
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const d = j && j.data;
  if (!d || !d.f43) throw new Error('no data field');
  const scale = Math.pow(10, typeof d.f59 === 'number' ? d.f59 : 2);
  return {
    cnyPerG: d.f43 / scale,
    cnyOpen: d.f46 / scale,
    cnyChange: (d.f170 || 0) / 100,
    label: '上金所Au9999实盘(东财)'
  };
}

// 源 2：新浪 —— 上金所 Au99.99
async function srcSina() {
  const r = await grab('https://hq.sinajs.cn/list=gds_AU9999', 12000, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn/' }
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const text = await r.text();
  const m = text.match(/"([^"]+)"/);
  if (!m || !m[1]) throw new Error('empty quote');
  const p = m[1].split(',');
  const price = parseFloat(p[0]);
  if (!(price > 0)) throw new Error('bad price: ' + p[0]);
  return {
    cnyPerG: price,
    cnyOpen: parseFloat(p[8]) || 0,
    cnyPrevClose: parseFloat(p[7]) || 0,
    label: '上金所Au9999实盘(新浪)'
  };
}

// 源 3：国际盘换算（gold-api + er-api）
async function srcIntlCalc() {
  const [xau, fx] = await Promise.all([
    grab('https://api.gold-api.com/price/XAU').then(r => r.json()),
    grab('https://open.er-api.com/v6/latest/USD').then(r => r.json())
  ]);
  const usd = xau && xau.price;
  const rate = fx && fx.rates && fx.rates.CNY;
  if (!(usd > 0)) throw new Error('no XAU price');
  // 汇率不可用就判定失败，绝不套硬编码值（那会凭空造出 8% 的错价）
  if (!(rate > 6 && rate < 9)) throw new Error('fx unavailable');
  return {
    cnyPerG: (usd * rate) / 31.1035,
    usdPerOz: usd,
    fx: rate,
    label: '国际盘换算'
  };
}

// ===== 主流程 =====
const cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));

const sources = [
  ['eastmoney', srcEastmoney],
  ['sina', srcSina],
  ['intl-calc', srcIntlCalc]
];

const diag = [];
let picked = null;

for (const [name, fn] of sources) {
  const t0 = Date.now();
  try {
    const v = await fn();
    diag.push({ source: name, ok: true, ms: Date.now() - t0, price: +v.cnyPerG.toFixed(2), label: v.label });
    if (!picked) picked = v;
  } catch (e) {
    diag.push({ source: name, ok: false, ms: Date.now() - t0, error: e.message });
  }
}

log('=== 数据源可达性诊断（GitHub 服务器视角）===');
diag.forEach(d => {
  log(d.ok
    ? `  OK   ${d.source.padEnd(10)} ${String(d.ms).padStart(5)}ms  ${d.price} 元/克  [${d.label}]`
    : `  FAIL ${d.source.padEnd(10)} ${String(d.ms).padStart(5)}ms  ${d.error}`);
});

if (!picked) {
  log('全部数据源失败，本次不做阈值判断');
  process.exit(0);
}

// 多源价差互校：口径不一致时不提醒，避免用错价触发
const prices = diag.filter(d => d.ok && d.price > 0).map(d => d.price);
if (prices.length >= 2) {
  const spread = (Math.max(...prices) - Math.min(...prices)) / Math.min(...prices);
  log(`多源价差: ${(spread * 100).toFixed(2)}%（样本 ${prices.join(' / ')}）`);
  if (spread > 0.01) {
    log('价差超过 1%，判定口径异常，跳过本次提醒');
    process.exit(0);
  }
}

if (!cfg.enabled) {
  log('alert-config.json 中 enabled=false，仅诊断模式，不判断阈值');
  process.exit(0);
}

// 招行口径：买入价=你抄底实际要付的价，卖出价=你赎回实际能拿的价
const spread = typeof cfg.cmbSpread === 'number' ? cfg.cmbSpread : 2.5;
const cmbBuy = picked.cnyPerG + spread;
const cmbSell = picked.cnyPerG - spread;
const judgePrice = cfg.basis === 'spot' ? picked.cnyPerG : cmbBuy;
const basisName = cfg.basis === 'spot' ? '上金所实盘价' : '招行买入价';

log(`口径汇总：实盘 ${picked.cnyPerG.toFixed(2)} | 招行买入 ${cmbBuy.toFixed(2)} | 招行卖出 ${cmbSell.toFixed(2)}（单边点差 ${spread}）`);

let hit = null;
if (cfg.lower != null && judgePrice <= cfg.lower) hit = 'lower';
if (cfg.upper != null && judgePrice >= cfg.upper) hit = 'upper';

if (!hit) {
  log(`当前 ${basisName} ${judgePrice.toFixed(2)}，未触发（下限 ${cfg.lower} / 上限 ${cfg.upper}）`);
  process.exit(0);
}

// 去重
const dedupMs = (cfg.dedupHours || 6) * 3600000;
let state = {};
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { /* 首次运行 */ }

const last = state[hit];
if (last && Date.now() - last.ts < dedupMs) {
  log(`已触发过 ${hit}（${last.price} 元/克），${cfg.dedupHours} 小时内不重复提醒`);
  process.exit(0);
}

const threshold = hit === 'lower' ? cfg.lower : cfg.upper;
const title = hit === 'lower'
  ? `招行黄金买入价跌破 ${threshold}（当前 ${judgePrice.toFixed(2)}）`
  : `金价涨破 ${threshold}（当前 ${judgePrice.toFixed(2)}）`;
const desp = [
  `**${basisName}：${judgePrice.toFixed(2)} 元/克**`,
  `招行买入（抄底要付）：${cmbBuy.toFixed(2)} 元/克`,
  `招行卖出（赎回能拿）：${cmbSell.toFixed(2)} 元/克`,
  `上金所实盘：${picked.cnyPerG.toFixed(2)} 元/克`,
  `数据口径：${picked.label}`,
  hit === 'lower' ? `方向：下跌，已跌破你设的 ${threshold} 抄底线` : `方向：上涨，已突破你设的 ${threshold} 线`,
  picked.usdPerOz ? `国际金价：$${picked.usdPerOz.toFixed(1)}/oz` : '',
  `[打开实时金价页面](https://fanfandefan1995.github.io/gold-price/)`
].filter(x => x).join('\n\n');

log('触发提醒: ' + title);

if (!process.env.SCT_KEY) {
  log('未配置 SCT_KEY secret，跳过推送。消息内容预览：');
  log('----------\n' + desp + '\n----------');
  process.exit(0);
}

const resp = await grab(
  `https://sctapi.ftqq.com/${encodeURIComponent(process.env.SCT_KEY)}.send`,
  15000,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, desp }).toString()
  }
);
const txt = await resp.text();
log('Server酱 响应 HTTP ' + resp.status + ': ' + txt.substring(0, 200));

// 仅在推送成功后记录状态，失败则下次重试
let parsed = null;
try { parsed = JSON.parse(txt); } catch (e) {}
if (resp.ok && (!parsed || parsed.code === 0 || parsed.data)) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  state[hit] = { ts: Date.now(), price: +judgePrice.toFixed(2) };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  log('已写入去重状态');
} else {
  log('推送未成功，不写状态，下次将重试');
}
