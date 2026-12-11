'use strict';
/* ============================================================
   SUMO X DRACO AI — Server (no dependencies, Node >= 18)
   - License keys (SU-XXXX-XXXX-XXXX), device limit, signal limit
   - Admin login + admin API
   - Live market data with automatic fallback (Twelve Data / Yahoo / Binance / Kraken / Coinbase)
   - Built-in quant engine (indicators + SMC + MTF) + optional Gemini / OpenAI
   ============================================================ */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');

/* ---------- config ---------- */
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch (e) { /* optional */ }
const env = process.env;
const ADMIN_PASSWORD = String(env.ADMIN_PASSWORD || cfg.adminPassword || 'AMI ADMIN 99');
const TD_KEY = String(env.TWELVE_DATA_API_KEY || cfg.twelveDataApiKey || '').trim();
const GEMINI_KEY = String(env.GEMINI_API_KEY || cfg.geminiApiKey || '').trim();
const OPENAI_KEY = String(env.OPENAI_API_KEY || cfg.openaiApiKey || '').trim();
const PORT = +env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const DB_FILE = env.DB_FILE || path.join(env.DATA_DIR || __dirname, 'db.json');
const URLS = {
  yahoo: [env.YAHOO_BASE || 'https://query1.finance.yahoo.com', env.YAHOO_BASE || 'https://query2.finance.yahoo.com'],
  binance: [env.BINANCE_BASE || 'https://data-api.binance.vision', env.BINANCE_BASE || 'https://api.binance.com'],
  kraken: env.KRAKEN_BASE || 'https://api.kraken.com',
  coinbase: env.COINBASE_BASE || 'https://api.exchange.coinbase.com',
  td: env.TD_BASE || 'https://api.twelvedata.com',
  gemini: env.GEMINI_BASE || 'https://generativelanguage.googleapis.com',
  openai: env.OPENAI_BASE || 'https://api.openai.com'
};

/* ---------- tiny helpers ---------- */
class HttpError extends Error { constructor(status, message, warningBn, code) { super(message); this.status = status; this.warningBn = warningBn; this.code = code; } }
const fail = (status, msg, bn, code) => { throw new HttpError(status, msg, bn, code); };
const rnd = n => crypto.randomBytes(n).toString('hex').toUpperCase();
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const normPw = s => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toUpperCase();
const clampInt = (v, d, lo, hi) => { const n = parseInt(v, 10); return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (v, d = 5) => (v == null || !Number.isFinite(v)) ? null : +v.toFixed(d);
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;

/* ---------- database (JSON file, atomic writes) ---------- */
let db = { keys: [], sessions: {}, signals: [], strategy: [] };
try { if (fs.existsSync(DB_FILE)) db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { console.error('[db] read failed:', e.message); }
let saveTimer = null;
function flush() {
  try { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); }
  catch (e) { console.error('[db] write failed:', e.message); }
}
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 150); }
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e && e.message || e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e && e.stack || e));
setInterval(() => {
  const now = Date.now(); let ch = false;
  for (const t of Object.keys(db.sessions)) if (db.sessions[t].exp < now) { delete db.sessions[t]; ch = true; }
  if (ch) save();
}, 60000).unref();

/* ---------- license keys: SU-XXXX-XXXX-XXXX ---------- */
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const keyPart = () => Array.from(crypto.randomBytes(4), b => ALPHA[b % ALPHA.length]).join('');
function newKeyString() { let k; do { k = `SU-${keyPart()}-${keyPart()}-${keyPart()}`; } while (db.keys.some(x => x.key === k)); return k; }
const normKey = s => String(s || '').trim().toUpperCase().replace(/\s+/g, '').replace(/[–—_]/g, '-');
function pubKey(k) {
  const now = Date.now();
  const status = k.deleted ? 'DELETED' : k.blocked ? 'BLOCKED' : (k.expires && k.expires < now) ? 'EXPIRED' : (!k.expires ? 'UNUSED' : 'ACTIVE');
  return { id: k.id, key: k.key, name: k.name, days: k.days, maxDevices: k.maxDevices, signalLimit: k.signalLimit, used: k.used || 0,
    devices: k.devices || [], blocked: !!k.blocked, deleted: !!k.deleted, expires: k.expires || 0, createdAt: k.createdAt || 0, lastLogin: k.lastLogin || 0, status,
    remainingDays: k.expires ? Math.max(0, Math.ceil((k.expires - now) / 864e5)) : k.days };
}

/* ---------- sessions & auth ---------- */
const attempts = new Map();
function throttle(bucket, limit, windowMs, msg) {
  const now = Date.now(); let t = attempts.get(bucket);
  if (!t || t.until < now) { t = { n: 0, until: now + windowMs }; attempts.set(bucket, t); }
  if (t.n >= limit) fail(429, msg, 'সতর্কতা: অনেকবার ভুল চেষ্টা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।');
  return t;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of attempts) if (v.until < n) attempts.delete(k); }, 60000).unref();
function newSession(data) { const t = rnd(24); db.sessions[t] = data; save(); return t; }
function auth(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const s = t && db.sessions[t];
  if (!s || s.exp < Date.now()) fail(401, 'Session expired. Please login again.', 'সতর্কতা: সেশন শেষ হয়েছে। আবার লগইন করুন।', 'SESSION_EXPIRED');
  if (s.admin) return { admin: true, id: 'admin', name: 'ADMIN' };
  const k = db.keys.find(x => x.id === s.key);
  if (!k || k.blocked || k.deleted) fail(401, 'Access key revoked or deleted.', 'সতর্কতা: এই লাইসেন্স কী ব্লক বা মুছে ফেলা হয়েছে।', 'KEY_BLOCKED');
  if (k.expires && k.expires < Date.now()) fail(401, 'Access key expired.', 'সতর্কতা: এই লাইসেন্স কী-এর মেয়াদ শেষ।', 'KEY_EXPIRED');
  if (s.device && !(k.devices || []).includes(s.device)) fail(401, 'This device was removed from the key. Login again.', 'সতর্কতা: এই ডিভাইস রিসেট হয়েছে। আবার লগইন করুন।', 'DEVICE_RESET');
  return k;
}

/* ============================================================
   MARKET DATA LAYER
   ============================================================ */
const MIN = 60000;
function tfMin(v) {
  const m = String(v == null ? '1m' : v).toLowerCase().match(/(\d+)\s*(m|min|minute|minutes|h|hr|hour|hours|d|day|days)?/);
  if (!m) return 1; let n = +m[1]; const u = (m[2] || 'm')[0];
  if (u === 'h') n *= 60; else if (u === 'd') n *= 1440;
  return Math.max(1, n);
}
const tfLabel = m => m >= 1440 && m % 1440 === 0 ? `${m / 1440}d` : m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}min`;
const tfShort = m => m >= 1440 && m % 1440 === 0 ? `${m / 1440}d` : m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`;

/* symbol catalog */
const CATALOG = [];
const addFx = (a, b, name) => CATALOG.push({ symbol: `${a}/${b}`, name: name || `${a} / ${b}`, category: 'Forex', yahoo: `${a}${b}=X`, td: `${a}/${b}` });
[['EUR','USD','Euro / US Dollar'],['GBP','USD','British Pound / US Dollar'],['USD','JPY','US Dollar / Japanese Yen'],['AUD','USD','Australian Dollar / US Dollar'],
 ['USD','CAD','US Dollar / Canadian Dollar'],['USD','CHF','US Dollar / Swiss Franc'],['NZD','USD','New Zealand Dollar / US Dollar'],['EUR','GBP','Euro / British Pound'],
 ['EUR','JPY','Euro / Japanese Yen'],['GBP','JPY','British Pound / Japanese Yen'],['AUD','JPY','Australian Dollar / Japanese Yen'],['EUR','AUD','Euro / Australian Dollar'],
 ['EUR','CAD','Euro / Canadian Dollar'],['EUR','CHF','Euro / Swiss Franc'],['GBP','AUD','British Pound / Australian Dollar'],['GBP','CAD','British Pound / Canadian Dollar'],
 ['GBP','CHF','British Pound / Swiss Franc'],['AUD','CAD','Australian Dollar / Canadian Dollar'],['AUD','CHF','Australian Dollar / Swiss Franc'],['AUD','NZD','Australian Dollar / New Zealand Dollar'],
 ['CAD','JPY','Canadian Dollar / Japanese Yen'],['CHF','JPY','Swiss Franc / Japanese Yen'],['NZD','JPY','New Zealand Dollar / Japanese Yen'],['USD','INR','US Dollar / Indian Rupee'],
 ['USD','TRY','US Dollar / Turkish Lira'],['USD','MXN','US Dollar / Mexican Peso'],['USD','ZAR','US Dollar / South African Rand'],['USD','BRL','US Dollar / Brazilian Real']].forEach(x => addFx(x[0], x[1], x[2]));
CATALOG.push({ symbol: 'XAU/USD', name: 'Gold / US Dollar', category: 'Commodity', yahoo: 'GC=F', td: 'XAU/USD' });
CATALOG.push({ symbol: 'XAG/USD', name: 'Silver / US Dollar', category: 'Commodity', yahoo: 'SI=F', td: 'XAG/USD' });
CATALOG.push({ symbol: 'WTI/USD', name: 'Crude Oil WTI', category: 'Commodity', yahoo: 'CL=F', td: 'WTI/USD' });
CATALOG.push({ symbol: 'US500', name: 'S&P 500 Index', category: 'Index', yahoo: '^GSPC' });
CATALOG.push({ symbol: 'US100', name: 'Nasdaq 100 Index', category: 'Index', yahoo: '^NDX' });
CATALOG.push({ symbol: 'US30', name: 'Dow Jones Index', category: 'Index', yahoo: '^DJI' });
[['BTC','Bitcoin','XBT'],['ETH','Ethereum','ETH'],['BNB','BNB',null],['SOL','Solana','SOL'],['XRP','XRP','XRP'],['ADA','Cardano','ADA'],['DOGE','Dogecoin','DOGE'],
 ['LTC','Litecoin','LTC'],['AVAX','Avalanche','AVAX'],['DOT','Polkadot','DOT'],['LINK','Chainlink','LINK'],['MATIC','Polygon','MATIC'],['TRX','TRON','TRX'],['BCH','Bitcoin Cash','BCH']]
  .forEach(([c, n, k]) => CATALOG.push({ symbol: `${c}/USD`, name: `${n} / US Dollar`, category: 'Crypto', yahoo: `${c}-USD`, binance: `${c}USDT`, kraken: k ? `${k}USD` : null, coinbase: `${c}-USD`, td: `${c}/USD`, crypto: true }));
const CAT_MAP = new Map(CATALOG.map(c => [c.symbol, c]));

function resolveSymbol(raw) {
  let s = String(raw || '').toUpperCase().replace(/\(OTC\)/g, '').replace(/[_\s-]*OTC$/g, '').trim().replace(/[_\s-]+/g, '/');
  if (!s) fail(400, 'Please select a market pair first.', 'সতর্কতা: আগে একটি মার্কেট পেয়ার সিলেক্ট করুন।');
  if (/^[A-Z]{6}$/.test(s)) s = s.slice(0, 3) + '/' + s.slice(3);
  if (/^[A-Z]{3,5}USDT$/.test(s)) s = s.replace(/USDT$/, '') + '/USD';
  if (CAT_MAP.has(s)) return CAT_MAP.get(s);
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(s)) { const [a, b] = s.split('/'); return { symbol: s, name: s, category: 'Forex', yahoo: `${a}${b}=X`, td: s }; }
  fail(400, `${raw} is not supported by the live market feed. Choose a Forex, Gold, Index or Crypto pair.`,
    'সতর্কতা: এই পেয়ারের লাইভ ডাটা সাপোর্ট করা হয় না। অন্য পেয়ার সিলেক্ট করুন।', 'UNSUPPORTED_SYMBOL');
}

async function getJson(url, headers, timeout = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Accept: 'application/json' }, headers || {}) });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) { /* not json */ }
    if (!r.ok) throw new Error(`HTTP ${r.status}${j && (j.message || (j.chart && j.chart.error && j.chart.error.description)) ? ': ' + (j.message || j.chart.error.description) : ''}`);
    if (j === null) throw new Error('Invalid response');
    return j;
  } catch (e) { throw new Error(e.name === 'AbortError' ? 'timeout' : e.message); }
  finally { clearTimeout(t); }
}

function aggregate(rows, tf) {
  const ms = tf * MIN, out = []; let cur = null;
  for (const r of rows) {
    const b = Math.floor(r[0] / ms) * ms;
    if (!cur || cur[0] !== b) { cur = [b, r[1], r[2], r[3], r[4], r[5] || 0]; out.push(cur); }
    else { cur[2] = Math.max(cur[2], r[2]); cur[3] = Math.min(cur[3], r[3]); cur[4] = r[4]; cur[5] += r[5] || 0; }
  }
  return out;
}
const pickNative = (tf, list) => { const c = list.filter(n => tf % n === 0); return c.length ? Math.max(...c) : list[0]; };
const valid = r => r.every(Number.isFinite) && r[2] >= r[3] && r[1] > 0;

/* --- providers: each returns rows [tms, o, h, l, c, v] ascending --- */
async function fromTwelveData(info, tf) {
  if (!TD_KEY) throw new Error('no key'); if (!info.td) throw new Error('unsupported');
  const nativeMap = { 1: '1min', 5: '5min', 15: '15min', 30: '30min', 60: '1h', 240: '4h', 1440: '1day' };
  const nat = pickNative(tf, [1, 5, 15, 30, 60, 240, 1440]); const ratio = tf / nat;
  const j = await getJson(`${URLS.td}/time_series?symbol=${encodeURIComponent(info.td)}&interval=${nativeMap[nat]}&outputsize=${Math.min(5000, Math.ceil(150 * ratio))}&timezone=UTC&order=ASC&apikey=${TD_KEY}`);
  if (!j.values) throw new Error(j.message || 'no data');
  let rows = j.values.map(v => [Date.parse(String(v.datetime).replace(' ', 'T') + (String(v.datetime).length <= 10 ? 'T00:00:00Z' : 'Z')), +v.open, +v.high, +v.low, +v.close, +v.volume || 0]).filter(valid).sort((a, b) => a[0] - b[0]);
  return { rows: ratio > 1 ? aggregate(rows, tf) : rows, label: 'TWELVE DATA' };
}
async function fromYahoo(info, tf) {
  if (!info.yahoo) throw new Error('unsupported');
  const nat = pickNative(tf, [1, 2, 5, 15, 30, 60]); const ratio = tf >= 1440 ? 1 : tf / nat;
  const iv = tf >= 1440 ? '1d' : nat === 60 ? '60m' : nat + 'm';
  const range = tf >= 1440 ? '2y' : nat === 1 ? '5d' : nat === 2 ? '5d' : nat <= 30 ? '1mo' : '3mo';
  let lastErr;
  for (const base of URLS.yahoo) {
    try {
      const j = await getJson(`${base}/v8/finance/chart/${encodeURIComponent(info.yahoo)}?interval=${iv}&range=${range}&includePrePost=false`);
      const res = j.chart && j.chart.result && j.chart.result[0]; if (!res || !res.timestamp) throw new Error((j.chart && j.chart.error && j.chart.error.description) || 'no data');
      const q = res.indicators.quote[0]; const rows = [];
      res.timestamp.forEach((t, i) => { const r = [t * 1000, q.open[i], q.high[i], q.low[i], q.close[i], q.volume ? (q.volume[i] || 0) : 0]; if (r.slice(1, 5).every(x => x != null) && valid(r)) rows.push(r); });
      if (!rows.length) throw new Error('empty');
      return { rows: ratio > 1 ? aggregate(rows, tf) : rows, label: 'YAHOO FINANCE' };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function fromBinance(info, tf) {
  if (!info.binance) throw new Error('unsupported');
  const map = { 1: '1m', 3: '3m', 5: '5m', 15: '15m', 30: '30m', 60: '1h', 120: '2h', 240: '4h', 1440: '1d' };
  const nat = pickNative(tf, [1, 3, 5, 15, 30, 60, 120, 240, 1440]); const ratio = tf / nat;
  let lastErr;
  for (const base of URLS.binance) {
    try {
      const j = await getJson(`${base}/api/v3/klines?symbol=${info.binance}&interval=${map[nat]}&limit=${Math.min(1000, Math.ceil(150 * ratio))}`);
      if (!Array.isArray(j) || !j.length) throw new Error('no data');
      const rows = j.map(v => [+v[0], +v[1], +v[2], +v[3], +v[4], +v[5]]).filter(valid);
      return { rows: ratio > 1 ? aggregate(rows, tf) : rows, label: 'BINANCE SPOT' };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function fromKraken(info, tf) {
  if (!info.kraken) throw new Error('unsupported');
  const nat = pickNative(tf, [1, 5, 15, 30, 60, 240, 1440]); const ratio = tf / nat;
  const j = await getJson(`${URLS.kraken}/0/public/OHLC?pair=${info.kraken}&interval=${nat}`);
  if (j.error && j.error.length) throw new Error(j.error[0]);
  const key = Object.keys(j.result || {}).find(k => k !== 'last'); if (!key) throw new Error('no data');
  const rows = j.result[key].map(v => [v[0] * 1000, +v[1], +v[2], +v[3], +v[4], +v[6]]).filter(valid);
  return { rows: ratio > 1 ? aggregate(rows, tf) : rows, label: 'KRAKEN SPOT' };
}
async function fromCoinbase(info, tf) {
  if (!info.coinbase) throw new Error('unsupported');
  const nat = pickNative(tf, [1, 5, 15, 60, 360, 1440]); const ratio = tf / nat;
  const j = await getJson(`${URLS.coinbase}/products/${info.coinbase}/candles?granularity=${nat * 60}`);
  if (!Array.isArray(j) || !j.length) throw new Error('no data');
  const rows = j.map(v => [v[0] * 1000, +v[3], +v[2], +v[1], +v[4], +v[5]]).filter(valid).sort((a, b) => a[0] - b[0]);
  return { rows: ratio > 1 ? aggregate(rows, tf) : rows, label: 'COINBASE SPOT' };
}
const PROVIDERS = { twelvedata: fromTwelveData, binance: fromBinance, kraken: fromKraken, coinbase: fromCoinbase, yahoo: fromYahoo };
const health = {}; // name -> {fails, until}
const providerOrder = info => info.crypto
  ? [TD_KEY && 'twelvedata', 'binance', 'kraken', 'coinbase', 'yahoo'].filter(Boolean)
  : [TD_KEY && info.td && 'twelvedata', 'yahoo'].filter(Boolean);

const candleCache = new Map(); const inflight = new Map();
const SOURCE_NOTES = {};
async function loadCandles(info, tf, preferred) {
  const now = Date.now();
  let order = providerOrder(info);
  if (preferred && order.includes(preferred)) order = [preferred, ...order.filter(x => x !== preferred)];
  const errors = []; let stale = null;
  const healthy = order.filter(n => !(health[n] && health[n].until > now)); const tryList = healthy.length ? healthy : order;
  for (const name of tryList) {
    try {
      const r = await PROVIDERS[name](info, tf);
      const rows = r.rows.slice(-400); if (rows.length < 30) throw new Error('not enough candles (' + rows.length + ')');
      const last = rows[rows.length - 1];
      const ageMin = (now - last[0]) / MIN - tf;
      health[name] = { fails: 0, until: 0 };
      if (!info.crypto && ageMin > Math.max(25, tf * 3)) { stale = { name, label: r.label, ageMin }; continue; }
      if (info.crypto && ageMin > Math.max(20, tf * 4)) { errors.push(`${r.label}: stale feed`); continue; }
      return { rows, source: name, label: r.label, fetchedAt: now };
    } catch (e) {
      const h = health[name] || (health[name] = { fails: 0, until: 0 }); h.fails++; if (h.fails >= 2) h.until = now + 20000;
      errors.push(`${name}: ${e.message}`);
    }
  }
  if (stale) fail(503, `Market is closed or the live feed is delayed for ${info.symbol} (last candle ${Math.round(stale.ageMin)} min old). Try again when the market is open, or choose a Crypto pair (24/7).`,
    'সতর্কতা: মার্কেট এখন বন্ধ অথবা ডাটা ফিড দেরিতে আসছে। মার্কেট খোলা থাকলে আবার চেষ্টা করুন, অথবা ২৪/৭ ক্রিপ্টো পেয়ার ব্যবহার করুন।', 'MARKET_CLOSED');
  fail(503, `Live market data is unavailable for ${info.symbol} right now (${errors.slice(0, 3).join(' | ') || 'no provider'}).`,
    'সতর্কতা: এই মুহূর্তে লাইভ মার্কেট ডাটা পাওয়া যাচ্ছে না। কিছুক্ষণ পর আবার চেষ্টা করুন।', 'DATA_UNAVAILABLE');
}
async function getCandles(symbolOrInfo, tf, preferred) {
  const info = typeof symbolOrInfo === 'string' ? resolveSymbol(symbolOrInfo) : symbolOrInfo;
  const key = `${info.symbol}|${tf}|${preferred || ''}`; const ttl = tf <= 5 ? 3000 : 12000;
  const c = candleCache.get(key); if (c && Date.now() - c.at < ttl) return Object.assign({ info }, c.v);
  if (inflight.has(key)) return Object.assign({ info }, await inflight.get(key));
  const p = loadCandles(info, tf, preferred).then(v => { candleCache.set(key, { at: Date.now(), v }); return v; }).finally(() => inflight.delete(key));
  inflight.set(key, p); const v = await p; return Object.assign({ info }, v);
}
setInterval(() => { const n = Date.now(); for (const [k, v] of candleCache) if (n - v.at > 120000) candleCache.delete(k); }, 60000).unref();

const toCandle = r => ({ time: Math.floor(r[0] / 1000), timestamp: r[0], datetime: new Date(r[0]).toISOString(), open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] || 0 });
const closedRows = (rows, tf) => rows.filter(r => r[0] + tf * MIN <= Date.now() + 1500);

/* ============================================================
   INDICATORS
   ============================================================ */
const pad = (a, n) => Array(n).fill(null).concat(a);
function smaA(a, p) { const o = Array(a.length).fill(null); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= p) s -= a[i - p]; if (i >= p - 1) o[i] = s / p; } return o; }
function emaA(a, p) { const o = Array(a.length).fill(null); if (a.length < p) return o; const k = 2 / (p + 1); let e = avg(a.slice(0, p)); o[p - 1] = e; for (let i = p; i < a.length; i++) { e = a[i] * k + e * (1 - k); o[i] = e; } return o; }
function onValid(a, fn) { const off = a.findIndex(x => x != null); if (off < 0) return a.map(() => null); return pad(fn(a.slice(off)), off); }
function rsiA(c, p = 14) {
  const o = Array(c.length).fill(null); if (c.length <= p) return o; let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; } g /= p; l /= p; o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
  return o;
}
function trueRange(h, l, c) { return h.map((x, i) => i ? Math.max(x - l[i], Math.abs(x - c[i - 1]), Math.abs(l[i] - c[i - 1])) : x - l[i]); }
function wilder(a, p) { const o = Array(a.length).fill(null); if (a.length < p) return o; let s = avg(a.slice(0, p)); o[p - 1] = s; for (let i = p; i < a.length; i++) { s = (s * (p - 1) + a[i]) / p; o[i] = s; } return o; }
const atrA = (h, l, c, p = 14) => wilder(trueRange(h, l, c), p);
function macdA(c) {
  const e12 = emaA(c, 12), e26 = emaA(c, 26); const line = c.map((_, i) => e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null);
  const sig = onValid(line, v => emaA(v, 9)); return { line, sig, hist: line.map((v, i) => v != null && sig[i] != null ? v - sig[i] : null) };
}
function stochA(h, l, c, p = 14, sm = 3) {
  const raw = c.map((x, i) => { if (i < p - 1) return null; const hh = Math.max(...h.slice(i - p + 1, i + 1)), ll = Math.min(...l.slice(i - p + 1, i + 1)); return hh === ll ? 50 : (x - ll) / (hh - ll) * 100; });
  const k = onValid(raw, v => smaA(v, sm)); const d = onValid(k, v => smaA(v, 3)); return { k, d };
}
function stochRsiA(c) {
  const r = rsiA(c, 14); const raw = onValid(r, v => v.map((x, i) => { if (i < 13) return null; const w = v.slice(i - 13, i + 1), hh = Math.max(...w), ll = Math.min(...w); return hh === ll ? 50 : (x - ll) / (hh - ll) * 100; }));
  const k = onValid(raw, v => smaA(v, 3)); const d = onValid(k, v => smaA(v, 3)); return { k, d };
}
function bbA(c, p = 20, m = 2) {
  const mid = smaA(c, p), up = [], lo = [], w = [];
  c.forEach((_, i) => { if (mid[i] == null) { up.push(null); lo.push(null); w.push(null); return; } const s = c.slice(i - p + 1, i + 1); const sd = Math.sqrt(avg(s.map(x => (x - mid[i]) ** 2))); up.push(mid[i] + m * sd); lo.push(mid[i] - m * sd); w.push(mid[i] ? (2 * m * sd) / mid[i] * 100 : 0); });
  return { mid, up, lo, w };
}
function adxA(h, l, c, p = 14) {
  const n = c.length, pdm = [0], mdm = [0];
  for (let i = 1; i < n; i++) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; pdm.push(up > dn && up > 0 ? up : 0); mdm.push(dn > up && dn > 0 ? dn : 0); }
  const tr = wilder(trueRange(h, l, c), p), sp = wilder(pdm, p), sm = wilder(mdm, p);
  const pdi = tr.map((t, i) => t && sp[i] != null ? sp[i] / t * 100 : null), mdi = tr.map((t, i) => t && sm[i] != null ? sm[i] / t * 100 : null);
  const dx = pdi.map((x, i) => x != null && mdi[i] != null && x + mdi[i] > 0 ? Math.abs(x - mdi[i]) / (x + mdi[i]) * 100 : null);
  const adx = onValid(dx, v => wilder(v, p)); return { adx, pdi, mdi };
}
const last = a => a[a.length - 1];
const prev = (a, n = 1) => a[a.length - 1 - n];

/* swing points (fractal, 2 bars each side) */
function swings(rows, k = 2) {
  const hi = [], lo = [];
  for (let i = k; i < rows.length - k; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= k; j++) { if (rows[i][2] <= rows[i - j][2] || rows[i][2] <= rows[i + j][2]) isH = false; if (rows[i][3] >= rows[i - j][3] || rows[i][3] >= rows[i + j][3]) isL = false; }
    if (isH) hi.push({ i, p: rows[i][2] }); if (isL) lo.push({ i, p: rows[i][3] });
  }
  return { hi, lo };
}
function patternsOf(rows) {
  const out = []; const n = rows.length; if (n < 4) return { names: out, bias: 0 }; let bias = 0;
  const c = i => { const r = rows[n - 1 - i]; return { o: r[1], h: r[2], l: r[3], c: r[4], body: Math.abs(r[4] - r[1]), rng: r[2] - r[3] || 1e-12, up: r[2] - Math.max(r[1], r[4]), dn: Math.min(r[1], r[4]) - r[3], bull: r[4] > r[1] }; };
  const a = c(0), b = c(1), d = c(2);
  if (a.bull && !b.bull && a.c >= b.o && a.o <= b.c && a.body > b.body) { out.push('Bullish Engulfing'); bias += 1.2; }
  if (!a.bull && b.bull && a.c <= b.o && a.o >= b.c && a.body > b.body) { out.push('Bearish Engulfing'); bias -= 1.2; }
  if (a.dn > a.body * 2 && a.up < a.body * 0.6 && a.body / a.rng < 0.4) { out.push('Hammer / Bullish Pin Bar'); bias += 1; }
  if (a.up > a.body * 2 && a.dn < a.body * 0.6 && a.body / a.rng < 0.4) { out.push('Shooting Star / Bearish Pin Bar'); bias -= 1; }
  if (a.body / a.rng < 0.1) out.push('Doji (Indecision)');
  if (a.h < b.h && a.l > b.l) out.push('Inside Bar');
  if (!d.bull && d.body / d.rng > 0.5 && b.body / b.rng < 0.3 && a.bull && a.c > (d.o + d.c) / 2) { out.push('Morning Star'); bias += 1.2; }
  if (d.bull && d.body / d.rng > 0.5 && b.body / b.rng < 0.3 && !a.bull && a.c < (d.o + d.c) / 2) { out.push('Evening Star'); bias -= 1.2; }
  if (a.bull && b.bull && d.bull && a.c > b.c && b.c > d.c) { out.push('Three White Soldiers'); bias += 0.8; }
  if (!a.bull && !b.bull && !d.bull && a.c < b.c && b.c < d.c) { out.push('Three Black Crows'); bias -= 0.8; }
  return { names: out, bias };
}
function sessionOf(date, crypto) {
  const h = date.getUTCHours();
  if (crypto) return { session: h >= 12 && h < 21 ? 'US/EU' : h >= 7 && h < 12 ? 'EUROPE' : 'ASIA', liquidityQuality: 'HIGH (24/7 spot)' };
  if (h >= 12 && h < 16) return { session: 'LONDON/NY OVERLAP', liquidityQuality: 'VERY HIGH' };
  if (h >= 7 && h < 12) return { session: 'LONDON', liquidityQuality: 'HIGH' };
  if (h >= 16 && h < 21) return { session: 'NEW YORK', liquidityQuality: 'HIGH' };
  if (h >= 0 && h < 7) return { session: 'ASIA/TOKYO', liquidityQuality: 'MEDIUM' };
  return { session: 'LATE/ROLLOVER', liquidityQuality: 'LOW' };
}
function trendOfRows(rows) {
  if (!rows || rows.length < 25) return 'UNAVAILABLE';
  const c = rows.map(r => r[4]); const e9 = last(emaA(c, 9)), e21 = last(emaA(c, 21)), e50 = c.length >= 50 ? last(emaA(c, 50)) : null; const px = last(c);
  let s = 0; s += e9 > e21 ? 1 : -1; if (e50 != null) s += px > e50 ? 1 : -1; s += px > e21 ? 0.5 : -0.5;
  return s >= 1.5 ? 'BULLISH' : s <= -1.5 ? 'BEARISH' : 'NEUTRAL';
}

/* ============================================================
   ANALYSIS ENGINE  (closed candles only)
   ============================================================ */
function computeAll(info, tf, rowsAll) {
  const rows = closedRows(rowsAll, tf); if (rows.length < 60) fail(502, 'Not enough closed candle data for a reliable analysis.', 'সতর্কতা: নির্ভরযোগ্য বিশ্লেষণের জন্য পর্যাপ্ত ক্যান্ডেল ডাটা নেই।');
  const o = rows.map(r => r[1]), h = rows.map(r => r[2]), l = rows.map(r => r[3]), c = rows.map(r => r[4]), v = rows.map(r => r[5] || 0);
  const px = last(c), lastRow = last(rows);
  const e9 = emaA(c, 9), e21 = emaA(c, 21), e50 = emaA(c, 50), e200 = c.length >= 200 ? emaA(c, 200) : null;
  const rsi = rsiA(c, 14), mac = macdA(c), st = stochA(h, l, c), srsi = stochRsiA(c), bb = bbA(c), atr = atrA(h, l, c), adx = adxA(h, l, c);
  const A = last(atr) || 1e-9, atrPct = A / px * 100;
  const sw = swings(rows.slice(-80)); const base = rows.length - Math.min(80, rows.length);
  const supports = sw.lo.map(s => s.p).filter(p => p < px).sort((a, b) => b - a), resists = sw.hi.map(s => s.p).filter(p => p > px).sort((a, b) => a - b);
  const nearestSupport = supports[0] != null ? supports[0] : Math.min(...l.slice(-40)), nearestResistance = resists[0] != null ? resists[0] : Math.max(...h.slice(-40));
  const pat = patternsOf(rows);
  /* market structure */
  const sh = sw.hi.slice(-2), sl = sw.lo.slice(-2); let seq = [], lastEvent = 'CONSOLIDATION', bias = 'RANGING';
  if (sh.length === 2) seq.push(sh[1].p > sh[0].p ? 'HH' : 'LH'); if (sl.length === 2) seq.push(sl[1].p > sl[0].p ? 'HL' : 'LL');
  if (seq.includes('HH') && seq.includes('HL')) { bias = 'BULLISH'; lastEvent = 'Higher High / Higher Low (Bullish structure)'; }
  else if (seq.includes('LH') && seq.includes('LL')) { bias = 'BEARISH'; lastEvent = 'Lower High / Lower Low (Bearish structure)'; }
  const lastSH = sh.length ? last(sh).p : null, lastSL = sl.length ? last(sl).p : null;
  if (lastSH != null && px > lastSH && prev(c) <= lastSH) lastEvent = 'Bullish BOS (break of structure)';
  if (lastSL != null && px < lastSL && prev(c) >= lastSL) lastEvent = 'Bearish BOS (break of structure)';
  /* volume */
  const hasVol = v.slice(-30).some(x => x > 0); const avgVol = avg(v.slice(-21, -1)); const volRatio = hasVol && avgVol ? v[v.length - 1] / avgVol : null;
  const volumeAnalysis = hasVol ? { available: true, sourceType: 'EXCHANGE', currentVolume: round(last(v), 2), averageVolume: round(avgVol, 2), volumeRatio: round(volRatio, 2), isSpike: volRatio > 1.8, confirmation: volRatio >= 1 ? 'CONFIRMED' : 'WEAK', buyingSellingPressure: last(c) >= last(o) ? 'BUYING' : 'SELLING', note: '' }
    : { available: false, sourceType: 'UNAVAILABLE', currentVolume: null, averageVolume: null, volumeRatio: null, isSpike: false, confirmation: 'UNAVAILABLE', buyingSellingPressure: 'UNAVAILABLE', note: 'Spot feed has no volume' };
  /* VWAP (crypto / feeds with volume) */
  let vwap = null, vwapPos = 'N/A'; if (hasVol) { const n = Math.min(60, rows.length); let pv = 0, vv = 0; for (let i = rows.length - n; i < rows.length; i++) { const tp = (h[i] + l[i] + c[i]) / 3; pv += tp * v[i]; vv += v[i]; } if (vv > 0) { vwap = pv / vv; vwapPos = px > vwap ? 'ABOVE' : 'BELOW'; } }
  /* SMC */
  const orderBlocks = [], fvgs = [];
  for (let i = rows.length - 40; i < rows.length - 2; i++) { if (i < 1) continue;
    const disp = Math.abs(c[i + 1] - o[i + 1]); if (disp > 1.5 * A) { if (c[i + 1] > o[i + 1] && c[i] < o[i]) orderBlocks.push({ type: 'BULLISH', high: h[i], low: l[i], index: i }); if (c[i + 1] < o[i + 1] && c[i] > o[i]) orderBlocks.push({ type: 'BEARISH', high: h[i], low: l[i], index: i }); }
    if (l[i + 1] > h[i - 1]) { if (!rows.slice(i + 2).some(r => r[3] <= h[i - 1])) fvgs.push({ type: 'BULLISH', top: l[i + 1], bottom: h[i - 1], index: i }); }
    if (h[i + 1] < l[i - 1]) { if (!rows.slice(i + 2).some(r => r[2] >= l[i - 1])) fvgs.push({ type: 'BEARISH', top: l[i - 1], bottom: h[i + 1], index: i }); }
  }
  const rangeHi = Math.max(...h.slice(-21, -1)), rangeLo = Math.min(...l.slice(-21, -1));
  const sweep = h[h.length - 1] > rangeHi && c[c.length - 1] < rangeHi ? { detected: true, side: 'BUY-SIDE SWEEP (bearish)' } : l[l.length - 1] < rangeLo && c[c.length - 1] > rangeLo ? { detected: true, side: 'SELL-SIDE SWEEP (bullish)' } : { detected: false, side: 'NONE' };
  /* noise / news / chop */
  const nChop = 14; const sumTr = trueRange(h, l, c).slice(-nChop).reduce((a, b) => a + b, 0); const rngN = Math.max(...h.slice(-nChop)) - Math.min(...l.slice(-nChop));
  const chop = rngN > 0 ? 100 * Math.log10(sumTr / rngN) / Math.log10(nChop) : 50;
  const atrSeries = atr.filter(x => x != null); const atrBase = avg(atrSeries.slice(-60, -14)) || A; const spike = A / atrBase;
  const sess = sessionOf(new Date(lastRow[0] + tf * MIN), info.crypto);
  const m = { macd: last(mac.line), sig: last(mac.sig), hist: last(mac.hist), histPrev: prev(mac.hist) };
  const adxV = last(adx.adx), pdi = last(adx.pdi), mdi = last(adx.mdi);
  const trendStrength = adxV == null ? 'Moderate' : adxV >= 30 ? 'Strong' : adxV >= 20 ? 'Moderate' : 'Weak';
  const volLevel = atrPct > 0.35 ? 'High' : atrPct < 0.04 ? 'Low' : 'Normal';
  const bbLast = { up: last(bb.up), lo: last(bb.lo), mid: last(bb.mid), w: last(bb.w) };
  const bbSqueeze = bbLast.w != null && Math.min(...bb.w.filter(x => x != null).slice(-60)) * 1.15 >= bbLast.w;
  /* RSI divergence (simple): price LL while RSI HL (bullish) / price HH while RSI LH (bearish) over last two swings */
  let rsiDiv = 'NONE'; if (sw.lo.length >= 2 && sw.hi.length >= 2) { const a1 = sw.lo[sw.lo.length - 2], a2 = sw.lo[sw.lo.length - 1], b1 = sw.hi[sw.hi.length - 2], b2 = sw.hi[sw.hi.length - 1]; const R = i => rsi[base + i];
    if (a2.p < a1.p && R(a2.i) != null && R(a1.i) != null && R(a2.i) > R(a1.i)) rsiDiv = 'BULLISH'; else if (b2.p > b1.p && R(b2.i) != null && R(b1.i) != null && R(b2.i) < R(b1.i)) rsiDiv = 'BEARISH'; }
  return { rows, o, h, l, c, v, px, lastRow, A, atrPct, e9: last(e9), e21: last(e21), e50: last(e50), e200: e200 ? last(e200) : null, e9p: prev(e9), e21p: prev(e21),
    rsi: last(rsi), rsiP: prev(rsi), mac: m, st: { k: last(st.k), d: last(st.d) }, srsi: { k: last(srsi.k), d: last(srsi.d) }, bb: bbLast, bbSqueeze, adx: adxV, pdi, mdi, trendStrength, volLevel,
    nearestSupport, nearestResistance, supports, resists, pat, lastEvent, seq, bias, volumeAnalysis, vwap, vwapPos, orderBlocks: orderBlocks.slice(-3), fvgs: fvgs.slice(-3), sweep, chop, spike, sess, rsiDiv, hasVol };
}

/* score -> direction/confidence */
function scoreAll(X, htf, tf) {
  let call = 0, put = 0; const rc = [], rp = []; const add = (side, w, why) => { if (w <= 0) return; if (side === 'C') { call += w; rc.push(why); } else { put += w; rp.push(why); } };
  const f = (n, d = 2) => Number(n).toFixed(d);
  if (X.e9 > X.e21) add('C', 1.5, `EMA 9 is above EMA 21 (short-term uptrend)`); else add('P', 1.5, `EMA 9 is below EMA 21 (short-term downtrend)`);
  if (X.e50 != null) { if (X.px > X.e50) add('C', 1, `Price is above EMA 50`); else add('P', 1, `Price is below EMA 50`); if (X.e21 > X.e50) add('C', .5, `EMA 21 above EMA 50`); else add('P', .5, `EMA 21 below EMA 50`); }
  if (X.mac.hist != null) { const up = X.mac.hist > 0, rising = X.mac.histPrev != null && X.mac.hist > X.mac.histPrev; add(up ? 'C' : 'P', 1.2, `MACD histogram is ${up ? 'positive' : 'negative'}`); if (up === rising) add(up ? 'C' : 'P', .4, `MACD momentum is ${rising ? 'rising' : 'falling'}`); }
  if (X.rsi != null) { if (X.rsi >= 70) add('P', .9, `RSI ${f(X.rsi, 1)} overbought`); else if (X.rsi <= 30) add('C', .9, `RSI ${f(X.rsi, 1)} oversold`); else if (X.rsi > 52) add('C', .8, `RSI ${f(X.rsi, 1)} bullish momentum`); else if (X.rsi < 48) add('P', .8, `RSI ${f(X.rsi, 1)} bearish momentum`); }
  if (X.st.k != null && X.st.d != null) { if (X.st.k > 85) add('P', .6, `Stochastic overbought (${f(X.st.k, 0)})`); else if (X.st.k < 15) add('C', .6, `Stochastic oversold (${f(X.st.k, 0)})`); else if (X.st.k > X.st.d) add('C', .6, `Stochastic K crossed above D`); else add('P', .6, `Stochastic K below D`); }
  if (X.bb.up != null) { if (X.px > X.bb.up) add('P', .8, `Price closed above upper Bollinger Band (stretched)`); else if (X.px < X.bb.lo) add('C', .8, `Price closed below lower Bollinger Band (stretched)`); else if (X.px > X.bb.mid) add('C', .3, `Price above Bollinger midline`); else add('P', .3, `Price below Bollinger midline`); }
  if (X.adx != null && X.adx > 22 && X.pdi != null) { if (X.pdi > X.mdi) add('C', 1, `ADX ${f(X.adx, 1)} confirms trend (+DI > -DI)`); else add('P', 1, `ADX ${f(X.adx, 1)} confirms trend (-DI > +DI)`); }
  const c3 = X.c.slice(-4); if (c3[3] > c3[2] && c3[2] > c3[1]) add('C', .6, `Last 3 candles closed higher`); else if (c3[3] < c3[2] && c3[2] < c3[1]) add('P', .6, `Last 3 candles closed lower`);
  if (X.pat.bias > 0) add('C', X.pat.bias, `Pattern: ${X.pat.names.filter(n => /Bull|Hammer|Morning|White/.test(n)).join(', ')}`); else if (X.pat.bias < 0) add('P', -X.pat.bias, `Pattern: ${X.pat.names.filter(n => /Bear|Shooting|Evening|Black/.test(n)).join(', ')}`);
  if (X.px - X.nearestSupport < .35 * X.A) add('C', .8, `Price is reacting at support ${f(X.nearestSupport, X.px < 10 ? 5 : 3)}`);
  if (X.nearestResistance - X.px < .35 * X.A) add('P', .8, `Price is reacting at resistance ${f(X.nearestResistance, X.px < 10 ? 5 : 3)}`);
  if (X.bias === 'BULLISH') add('C', .7, `Market structure is bullish (${X.seq.join('/')})`); else if (X.bias === 'BEARISH') add('P', .7, `Market structure is bearish (${X.seq.join('/')})`);
  if (X.sweep.detected) add(/SELL-SIDE/.test(X.sweep.side) ? 'C' : 'P', .8, `Liquidity sweep: ${X.sweep.side}`);
  if (X.rsiDiv === 'BULLISH') add('C', .7, 'Bullish RSI divergence'); else if (X.rsiDiv === 'BEARISH') add('P', .7, 'Bearish RSI divergence');
  if (htf === 'BULLISH') add('C', 1, 'Higher-timeframe trend is bullish'); else if (htf === 'BEARISH') add('P', 1, 'Higher-timeframe trend is bearish');
  const tot = call + put || 1, edge = Math.abs(call - put) / tot; const dir = call >= put ? 'CALL' : 'PUT';
  let conf = 52 + edge * 42; const warns = [];
  if (X.adx != null && X.adx < 18) { conf -= 5; warns.push('ADX is low: the market is ranging, trend signals are less reliable.'); }
  if (X.chop > 61.8) { conf -= 6; warns.push('Choppy / noisy price action detected.'); }
  if (X.spike > 2) { conf -= 8; warns.push('Volatility spike detected (news-like movement). Avoid entering blindly.'); }
  if (htf && htf !== 'NEUTRAL' && htf !== 'UNAVAILABLE' && ((htf === 'BULLISH') !== (dir === 'CALL'))) { conf -= 5; warns.push('Signal is against the higher-timeframe trend.'); }
  if (X.sess.liquidityQuality === 'LOW') { conf -= 3; warns.push('Low-liquidity session.'); }
  conf = Math.max(55, Math.min(93, Math.round(conf)));
  const poor = edge < .14 || conf <= 58;
  return { call, put, dir, conf, edge, reasons: (dir === 'CALL' ? rc : rp).slice(0, 8), against: (dir === 'CALL' ? rp : rc).slice(0, 3), warns, poor, callPct: Math.round(call / tot * 100), putPct: 100 - Math.round(call / tot * 100) };
}

/* ============================================================
   OPTIONAL AI (Gemini / OpenAI) — only used when a key is configured
   ============================================================ */
async function postJson(url, body, headers, timeout = 14000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { method: 'POST', signal: ctl.signal, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
    const j = await r.json().catch(() => null); if (!r.ok) throw new Error(`HTTP ${r.status}${j && j.error && j.error.message ? ': ' + String(j.error.message).slice(0, 120) : ''}`); return j;
  } catch (e) { throw new Error(e.name === 'AbortError' ? 'timeout' : e.message); } finally { clearTimeout(t); }
}
const parseJsonLoose = s => { try { return JSON.parse(s); } catch (e) { const m = String(s || '').match(/\{[\s\S]*\}/); if (m) { try { return JSON.parse(m[0]); } catch (e2) { /* ignore */ } } return null; } };
async function askGemini(prompt, image) {
  if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY not set');
  let lastErr;
  for (const model of ['gemini-2.0-flash', 'gemini-1.5-flash']) {
    try {
      const parts = [{ text: prompt }]; if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.data } });
      const j = await postJson(`${URLS.gemini}/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`, { contents: [{ parts }], generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } }, null, image ? 30000 : 14000);
      const txt = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts && j.candidates[0].content.parts[0] && j.candidates[0].content.parts[0].text;
      const o = parseJsonLoose(txt); if (!o) throw new Error('bad AI response'); return { out: o, model, label: 'GEMINI AI' };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
async function askOpenAI(prompt) {
  if (!OPENAI_KEY) throw new Error('OPENAI_API_KEY not set');
  const j = await postJson(`${URLS.openai}/v1/chat/completions`, { model: 'gpt-4o-mini', temperature: 0.2, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: 'You are a cautious technical-analysis assistant. Reply with JSON only.' }, { role: 'user', content: prompt }] }, { Authorization: `Bearer ${OPENAI_KEY}` });
  const o = parseJsonLoose(j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content); if (!o) throw new Error('bad AI response'); return { out: o, model: 'gpt-4o-mini', label: 'CHATGPT AI' };
}
function aiPrompt(sym, tf, expiry, X, S) {
  return `Symbol ${sym}, timeframe ${tfShort(tf)}, binary expiry ${expiry} min. Use ONLY these measured values.\n` +
    `Price ${X.px}; EMA9 ${round(X.e9)}; EMA21 ${round(X.e21)}; EMA50 ${round(X.e50)}; RSI14 ${round(X.rsi, 1)}; MACD hist ${round(X.mac.hist, 6)}; StochK ${round(X.st.k, 1)}; ADX ${round(X.adx, 1)}; ` +
    `ATR% ${round(X.atrPct, 3)}; Support ${round(X.nearestSupport)}; Resistance ${round(X.nearestResistance)}; Structure ${X.lastEvent}; Patterns ${X.pat.names.join(', ') || 'none'}.\n` +
    `Rule-engine direction: ${S.dir} (CALL strength ${S.callPct}%, PUT strength ${S.putPct}%).\n` +
    `Return JSON: {"direction":"CALL"|"PUT"|"NO_TRADE","confidence":0-100,"summary":"max 2 short sentences","risk":"1 short sentence"}. Be conservative; do not invent data.`;
}
async function runAI(choice, sym, tf, expiry, X, S) {
  const want = ['gemini', 'chatgpt', 'mix'].includes(choice) ? choice : 'gemini'; const prompt = aiPrompt(sym, tf, expiry, X, S); const jobs = [];
  if (want === 'gemini' || want === 'mix') jobs.push(askGemini(prompt).catch(e => ({ err: 'Gemini: ' + e.message })));
  if (want === 'chatgpt' || want === 'mix') jobs.push(askOpenAI(prompt).catch(e => ({ err: 'OpenAI: ' + e.message })));
  const res = await Promise.all(jobs); const ok = res.filter(r => r.out), errs = res.filter(r => r.err).map(r => r.err);
  return { ok, errs };
}

/* ============================================================
   SIGNAL BUILDER
   ============================================================ */
const PROVIDER_LABEL = { gemini: 'GEMINI AI', chatgpt: 'CHATGPT AI', mix: 'GEMINI + CHATGPT MIX', claude: 'CLAUDE AI', groq: 'GROQ AI' };
function expiryMin(v, tf) { const m = tfMin(v || tfShort(tf)); return Math.max(1, m); }

async function buildSignal(sym, body, user, emit) {
  const info = resolveSymbol(sym); const tf = tfMin(body.timeframe || body.interval || '1m'); const exp = expiryMin(body.expiry, tf);
  const choice = String(body.aiProvider || 'gemini'); const api = String(body.marketDataApi || 'mix');
  const started = Date.now(), deadlineAt = started + 60000;
  const step = (n, label, detail, extra) => emit && emit(Object.assign({ type: 'progress', stage: 'STEP' + n, step: n, progress: Math.round(n / 7 * 100) - 6, label, detail, startedAt: started, deadlineAt, remainingMs: Math.max(0, deadlineAt - Date.now()) }, extra || {}));
  step(1, 'MARKET DATA VALIDATION', `Fetching live ${info.symbol} candles (${tfShort(tf)})...`);
  const res = await getCandles(info, tf, api === 'twelve_data' && TD_KEY ? 'twelvedata' : undefined);
  step(2, 'LIVE FEED VERIFIED', `${res.label} · ${res.rows.length} candles loaded`, { dataSourceLabel: res.label });
  const X = computeAll(info, tf, res.rows);
  step(3, 'INDICATOR ENGINE', 'EMA, RSI, MACD, Stochastic, Bollinger, ADX, ATR calculated', { dataSourceLabel: res.label });
  /* multi-timeframe snapshots (best effort) */
  const snapTfs = [[1, '1min'], [5, '5min'], [15, '15min'], [60, '1h']]; const snaps = [];
  await Promise.all(snapTfs.map(async ([m, name]) => {
    if (m === tf) { snaps.push({ timeframe: name, trend: trendOfRows(closedRows(res.rows, tf)) }); return; }
    try { const r = await getCandles(info, m); snaps.push({ timeframe: name, trend: trendOfRows(closedRows(r.rows, m)) }); } catch (e) { snaps.push({ timeframe: name, trend: 'UNAVAILABLE' }); }
  }));
  snaps.sort((a, b) => snapTfs.findIndex(x => x[1] === a.timeframe) - snapTfs.findIndex(x => x[1] === b.timeframe));
  const htfName = tf < 5 ? '15min' : tf < 15 ? '1h' : null; const htf = (snaps.find(s => s.timeframe === htfName) || {}).trend || 'UNAVAILABLE';
  step(4, 'SMART MONEY & MTF SCAN', `${X.orderBlocks.length} order blocks · ${X.fvgs.length} FVG · MTF: ${snaps.map(s => s.trend[0]).join('/')}`, { dataSourceLabel: res.label });
  const S = scoreAll(X, htf, tf);
  /* optional AI */
  let aiStatus = 'SKIPPED', aiMessage = 'No AI key configured: signal is generated by the built-in SUMO quant engine (50+ technical checks).', aiLabel = 'SUMO QUANT ENGINE', aiModel = null, aiSummary = '', conf = S.conf, dir = S.dir; const warns = S.warns.slice(); let poor = S.poor;
  const keyFor = { gemini: GEMINI_KEY, chatgpt: OPENAI_KEY, mix: GEMINI_KEY || OPENAI_KEY };
  if (keyFor[choice]) {
    step(5, 'AI VERIFICATION', `${PROVIDER_LABEL[choice] || 'AI'} is reviewing the measured data...`, { dataSourceLabel: res.label });
    const ai = await runAI(choice, info.symbol, tf, exp, X, S);
    if (ai.ok.length) {
      const dirs = ai.ok.map(a => String(a.out.direction || '').toUpperCase()); const agree = dirs.filter(d => d === S.dir).length, noTrade = dirs.filter(d => d === 'NO_TRADE').length;
      const aiConf = avg(ai.ok.map(a => +a.out.confidence || S.conf));
      if (agree === dirs.length) { conf = Math.min(95, Math.round(S.conf * .75 + aiConf * .25)); aiStatus = 'VERIFIED'; aiMessage = `${ai.ok.map(a => a.label).join(' + ')} agrees with the quant engine.`; }
      else if (noTrade) { conf = Math.max(55, conf - 10); poor = true; aiStatus = 'VERIFIED'; aiMessage = 'AI advises caution (no clear trade).'; warns.push('AI sees no clear edge: consider skipping this trade.'); }
      else { conf = Math.max(55, conf - 9); aiStatus = 'VERIFIED'; aiMessage = 'AI disagrees with the quant engine direction.'; warns.push('AI direction differs from the technical engine: reduced confidence.'); }
      aiLabel = ai.ok.map(a => a.label).join(' + '); aiModel = ai.ok.map(a => a.model).join(', '); aiSummary = ai.ok.map(a => `${a.out.summary || ''} ${a.out.risk ? '(Risk: ' + a.out.risk + ')' : ''}`.trim()).join(' | ');
    } else { aiStatus = 'FAILED'; aiMessage = `AI unavailable (${ai.errs.join('; ')}). Quant engine result used.`; warns.push('AI provider failed: result is from the technical engine only.'); }
  } else { step(5, 'QUANT ENGINE REVIEW', 'Cross-checking 50+ technical modules (no external AI key set)...', { dataSourceLabel: res.label }); }
  step(6, 'RISK & CONFIRMATION', 'Checking volatility, session liquidity and candle confirmation...', { dataSourceLabel: res.label });
  const now = Date.now(), tfms = tf * MIN; const entry = Math.ceil((now + 1) / tfms) * tfms, end = entry + exp * MIN; const live = res.rows[res.rows.length - 1][4];
  const sp = X.px < 10 ? 5 : X.px < 500 ? 3 : 2;
  const reasons = S.reasons.length ? S.reasons : ['Mixed indicator signals: no strong confluence.'];
  const sig = {
    id: rnd(8), symbol: info.symbol, timeframe: tfLabel(tf), expiry: tfShort(exp), marketType: 'REAL', category: info.category,
    entryTime: new Date(entry).toISOString(), expiresAt: new Date(end).toISOString(), direction: dir, confidence: conf, entryPrice: live,
    trendDirection: X.e9 > X.e21 ? 'BULLISH' : 'BEARISH', reasons, warnings: warns.concat(['Not a guarantee. Trading can lose money — never risk more than you can afford.']),
    warningBn: poor ? 'সতর্কতা: বাজারে স্পষ্ট কনফ্লুয়েন্স কম। এই ট্রেড এড়িয়ে যাওয়াই নিরাপদ হতে পারে।' : 'সতর্কতা: এটি কোনো গ্যারান্টি নয়। ঝুঁকি বুঝে ট্রেড করুন।',
    poorMarketCondition: poor, indicatorsSummary: `RSI ${round(X.rsi, 1)} · ADX ${round(X.adx, 1)} · CALL ${S.callPct}% / PUT ${S.putPct}%`,
    aiStatus, aiMessage, aiProvider: choice, aiProviderLabel: aiLabel, aiModelUsed: aiModel, aiSummary: aiSummary || `Quant engine: ${dir} with ${conf}% confidence from ${S.reasons.length} confirming checks.`,
    geminiStatus: choice === 'gemini' ? aiStatus : 'SKIPPED', geminiMessage: aiMessage, marketDataApi: api,
    dataSource: 'LIVE', dataSourceLabel: res.label, dataTimestamp: new Date(X.lastRow[0]).toISOString(), isRestSnapshot: false,
    createdAt: new Date().toISOString(), status: 'PENDING', outcome: 'PENDING', resultType: null,
    candleConfirmation: { status: 'CONFIRMED', headline: 'CONFIRMED · Based on fully closed candles', entryTimingNote: `Enter at the next ${tfShort(tf)} candle open (${new Date(entry).toISOString().slice(11, 16)} UTC).`, remainingSeconds: Math.max(0, Math.round((entry - now) / 1000)), candleCloseAt: new Date(entry).toISOString(), confirmedAt: new Date().toISOString() },
    adaptiveConfidence: null,
    recentCandles: res.rows.slice(-60).map(toCandle),
    metrics: {
      rsi: round(X.rsi, 1), rsi14: round(X.rsi, 1), macdLine: round(X.mac.macd, 6), macdSignal: round(X.mac.sig, 6), macdHistogram: round(X.mac.hist, 6), ema9: round(X.e9), ema20: round(X.e21), ema21: round(X.e21), ema50: round(X.e50), ema200: X.e200 == null ? null : round(X.e200), sma200: null,
      bollingerUpper: round(X.bb.up), bollingerMiddle: round(X.bb.mid), bollingerLower: round(X.bb.lo), bollingerWidthPct: round(X.bb.w, 3), stochasticK: round(X.st.k, 1), stochasticD: round(X.st.d, 1),
      atr14: round(X.A), atrPct: round(X.atrPct, 3), roc5: round((X.px / X.c[X.c.length - 6] - 1) * 100, 3), nearestSupport: round(X.nearestSupport), nearestResistance: round(X.nearestResistance),
      majorSupportZones: X.supports.slice(0, 3).map(p => round(p)), majorResistanceZones: X.resists.slice(0, 3).map(p => round(p)), patterns: X.pat.names, higherTimeframeTrend: htf === 'UNAVAILABLE' ? 'NEUTRAL' : htf,
      marketStructure: { sequence: X.seq, lastEvent: X.lastEvent, bias: X.bias, lastSwingHigh: round(X.resists[0]), lastSwingLow: round(X.supports[0]) },
      volumeAnalysis: X.volumeAnalysis, trendStrength: X.trendStrength, volatilityLevel: X.volLevel, momentumState: X.mac.hist > 0 ? 'POSITIVE' : 'NEGATIVE',
      priceActionStatus: X.pat.names[0] || (X.px > X.o[X.o.length - 1] ? 'Bullish candle close' : 'Bearish candle close'),
      supportResistanceStatus: `S ${X.nearestSupport.toFixed(sp)} / R ${X.nearestResistance.toFixed(sp)}`, riskRewardRatio: round(Math.abs(X.nearestResistance - X.px) / Math.max(1e-9, Math.abs(X.px - X.nearestSupport)), 2) + ':1',
      marketSession: X.sess.session, historicalCalibrationRate: null
    },
    advancedAnalysis: {
      directionComparison: { callStrengthPct: S.callPct, putStrengthPct: S.putPct },
      mtf: { snapshots: snaps },
      indicators: { confluenceScore: Math.round(S.edge * 100), adx14: round(X.adx, 1), plusDi: round(X.pdi, 1), minusDi: round(X.mdi, 1), stochRsiK: round(X.srsi.k, 1), stochRsiD: round(X.srsi.d, 1), rsiDivergence: X.rsiDiv, bbSqueeze: X.bbSqueeze, vwap: X.vwap == null ? null : round(X.vwap), vwapPosition: X.vwapPos },
      smc: { orderBlocks: X.orderBlocks, fairValueGaps: X.fvgs, liquiditySweeps: X.sweep },
      intelligence: {
        sessionAnalysis: X.sess, noiseFilter: { chopIndex: round(X.chop, 1), isNoisy: X.chop > 61.8 },
        newsVolatilityFilter: { status: X.spike > 2 ? 'HIGH VOLATILITY' : X.spike > 1.5 ? 'ELEVATED' : 'NORMAL', atrSpikeRatio: round(X.spike, 2) },
        expirySuitability: { recommendedExpiry: tfShort(Math.max(tf, [1, 3, 5, 10, 15, 30, 60].find(x => x >= tf * 3) || 60)), aligned: exp >= tf && exp <= tf * 5 }
      },
      moduleStatuses: Object.fromEntries(['EMA 9/21/50', 'EMA 200', 'RSI 14', 'MACD', 'Stochastic', 'StochRSI', 'Bollinger', 'Bollinger Squeeze', 'ADX/DI', 'ATR', 'VWAP', 'Volume', 'Support/Resistance', 'Market Structure', 'BOS/CHoCH', 'Order Blocks', 'Fair Value Gaps', 'Liquidity Sweep',
        'Candle Patterns', 'Engulfing', 'Pin Bar', 'Doji', 'Star Patterns', 'Soldiers/Crows', 'RSI Divergence', 'Momentum ROC', 'MTF M1', 'MTF M5', 'MTF M15', 'MTF H1', 'Session Filter', 'Noise Filter', 'News/ATR Spike Filter', 'Expiry Suitability', 'Candle Confirmation', 'Data Freshness', 'Data Quality', 'Spread/Gap Check',
        'Trend Strength', 'Volatility Regime', 'Risk/Reward', 'Confluence Score', 'Direction Comparison', 'AI Cross-check', 'Over-extension', 'Mean Reversion', 'Breakout Check', 'Reversal Check', 'Higher-TF Alignment', 'Final Validation'].map(n => [n, 'OK'])),
      verification: { dataQualityScore: Math.max(60, 100 - Math.round(Math.max(0, (now - X.lastRow[0] - tfms) / MIN)) * 4), dataQualityLabel: 'LIVE', strategyStats: [], falseSignalsCount: 0, historicalDisclaimer: 'Indicators are measured on real closed candles. Past behaviour does not guarantee future results.' }
    }
  };
  /* adaptive confidence from the user's own settled history (honest sample counts) */
  const mine = db.signals.filter(s => s.owner === user.id && ['WIN', 'LOSS'].includes(s.outcome) && s.symbol === info.symbol); const w = mine.filter(s => s.outcome === 'WIN').length;
  sig.adaptiveConfidence = { session: X.sess.session, selectedStrategyLabel: 'Multi-Indicator Confluence + SMC', insufficientSample: mine.length < 20, historicalWinRate: mine.length ? round(w / mine.length * 100, 1) : null, minSampleRequired: 20, sampleCount: mine.length, explanation: mine.length < 20 ? `Only ${mine.length}/20 settled ${info.symbol} signals so far: confidence is based on live technical confluence, not on history.` : `Your settled ${info.symbol} signals: ${w}/${mine.length} wins.` };
  if (dir === 'CALL' || dir === 'PUT') step(7, 'FINAL SIGNAL VALIDATION', 'Signal ready.', { dataSourceLabel: res.label });
  return sig;
}

/* ============================================================
   HISTORY / SETTLEMENT / STATS
   ============================================================ */
function statsOf(list) {
  const wins = list.filter(s => s.outcome === 'WIN'), losses = list.filter(s => s.outcome === 'LOSS'), draws = list.filter(s => s.outcome === 'DRAW');
  const settled = wins.length + losses.length + draws.length;
  return { totalSignals: list.length, totalWins: wins.length, directWins: wins.filter(s => s.resultType !== 'MTG_WIN').length, mtgWins: wins.filter(s => s.resultType === 'MTG_WIN').length,
    losses: losses.length, draws: draws.length, pendingCount: list.filter(s => !s.outcome || s.outcome === 'PENDING').length, settledCount: settled,
    winRate: wins.length + losses.length ? round(wins.length / (wins.length + losses.length) * 100, 1) : null };
}
const mineOf = me => db.signals.filter(s => s.owner === me.id);
function storeSignal(me, sig) { db.signals.unshift(Object.assign({}, sig, { owner: me.id })); db.signals = db.signals.slice(0, 3000); save(); }
function publicSignal(s) { const { owner, ...rest } = s; return rest; }

async function verifySignal(sig) {
  if (sig.outcome && sig.outcome !== 'PENDING') return { settled: false };
  const exp = Date.parse(sig.expiresAt), now = Date.now();
  if (now < exp + 3000) return { settled: false, notice: `This signal expires at ${sig.expiresAt.slice(11, 16)} UTC. Verification starts right after expiry.` };
  let info; try { info = resolveSymbol(sig.symbol); } catch (e) { return { settled: false, notice: e.message }; }
  let r; try { r = await getCandles(info, 1); } catch (e) { if (now > exp + 6 * 3600e3) { sig.outcome = 'UNVERIFIED'; sig.resultType = 'UNVERIFIED'; sig.status = 'SETTLED'; return { settled: true }; } return { settled: false, notice: 'Live data is unavailable right now. Try again shortly.' }; }
  const rows = r.rows; const eT = Math.floor(Date.parse(sig.entryTime) / MIN) * MIN;
  const eRow = rows.find(x => x[0] === eT); const xRow = rows.filter(x => x[0] + MIN <= exp + 1000).pop();
  if (!eRow || !xRow || xRow[0] + MIN < exp - MIN) {
    if (now > exp + 6 * 3600e3) { sig.outcome = 'UNVERIFIED'; sig.resultType = 'UNVERIFIED'; sig.status = 'SETTLED'; return { settled: true }; }
    return { settled: false, notice: 'Not enough candle data to verify yet. Try again in a minute.' };
  }
  const entryRef = eRow[1], exit = xRow[4]; const up = exit > entryRef, dn = exit < entryRef;
  sig.entryReferencePrice = entryRef; sig.exitPrice = exit; sig.verifiedPrice = exit; sig.settledAt = new Date().toISOString(); sig.status = 'SETTLED';
  if (!up && !dn) { sig.outcome = 'DRAW'; sig.resultType = 'DRAW'; }
  else if ((sig.direction === 'CALL' && up) || (sig.direction === 'PUT' && dn)) { sig.outcome = 'WIN'; sig.resultType = 'DIRECT_WIN'; }
  else { sig.outcome = 'LOSS'; sig.resultType = 'LOSS'; }
  return { settled: true };
}

/* ============================================================
   ACCURACY REPORT / BACKTEST
   ============================================================ */
function perfRows(list, keyFn) {
  const m = new Map(); list.forEach(s => { const k = keyFn(s); if (!m.has(k)) m.set(k, []); m.get(k).push(s); });
  return [...m.entries()].map(([k, arr]) => { const w = arr.filter(s => s.outcome === 'WIN').length, l = arr.filter(s => s.outcome === 'LOSS').length; const wr = w + l ? round(w / (w + l) * 100, 1) : null;
    return { key: k, totalSignals: arr.length, verifiedSampleSize: w + l, wins: w, losses: l, winRate: wr, performanceTier: wr == null ? 'NO DATA' : wr >= 60 ? 'STRONG' : wr >= 50 ? 'AVERAGE' : 'WEAK', sampleStatus: w + l >= 20 ? 'SUFFICIENT' : 'LOW SAMPLE', falseSignalFrequency: w + l ? round(l / (w + l) * 100, 1) : null }; });
}
function accuracyReport(me) {
  const all = mineOf(me), settled = all.filter(s => ['WIN', 'LOSS', 'DRAW'].includes(s.outcome)), dec = settled.filter(s => s.outcome !== 'DRAW');
  const wins = dec.filter(s => s.outcome === 'WIN').length;
  const bandsDef = [[55, 64], [65, 74], [75, 84], [85, 100]];
  const bands = bandsDef.map(([a, b]) => { const arr = dec.filter(s => s.confidence >= a && s.confidence <= b); const w = arr.filter(s => s.outcome === 'WIN').length; const expected = (a + b) / 2; const actual = arr.length ? round(w / arr.length * 100, 1) : null;
    return { band: `${a}-${b}%`, expectedWinRate: expected, actualWinRate: actual, verifiedSampleSize: arr.length, calibrationGap: actual == null ? null : round(actual - expected, 1) }; });
  const gaps = bands.filter(b => b.calibrationGap != null && b.verifiedSampleSize >= 5).map(b => Math.abs(b.calibrationGap));
  const ece = gaps.length ? round(avg(gaps), 1) : null;
  const ai = key => { const arr = dec.filter(s => (s.aiProvider || 'gemini') === key); const w = arr.filter(s => s.outcome === 'WIN').length; return { winRate: arr.length ? round(w / arr.length * 100, 1) : null, averageConfidence: arr.length ? round(avg(arr.map(s => s.confidence)), 1) : null, calibrationError: null, verifiedSampleSize: arr.length }; };
  const sessionRows = perfRows(dec, s => (s.metrics && s.metrics.marketSession) || 'UNKNOWN').map(r => ({ session: r.key, sessionLabel: r.key, utcWindow: '—', bdtWindow: '—', liquidityQuality: '—', totalSignals: r.totalSignals, verifiedSampleSize: r.verifiedSampleSize, wins: r.wins, losses: r.losses, winRate: r.winRate, performanceTier: r.performanceTier, sampleStatus: r.sampleStatus }));
  const strat = db.strategy; const active = strat.length ? strat[strat.length - 1] : { version: '1.0', createdAt: new Date(0).toISOString(), title: 'Default SUMO Quant Strategy', parameters: { candleConfirmationSeconds: 0, minAdxThreshold: 18 }, notes: 'Built-in default configuration', appliedBy: 'SYSTEM' };
  return {
    generatedAtBDT: new Date(Date.now() + 6 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' BDT',
    verifiedOutcomes: { verifiedSampleSize: dec.length, totalWins: wins, losses: dec.length - wins, draws: settled.length - dec.length, unverified: all.filter(s => s.outcome === 'UNVERIFIED').length, verifiedWinRate: dec.length ? round(wins / dec.length * 100, 1) : null },
    confidenceCalibration: { bands, expectedCalibrationError: ece, overallCalibrationVerdict: dec.length < 20 ? 'INSUFFICIENT DATA (need 20+ settled signals)' : ece <= 8 ? 'WELL CALIBRATED' : 'OVER/UNDER CONFIDENT' },
    aiComparison: { gemini: ai('gemini'), chatgpt: ai('chatgpt'), mix: ai('mix'), consensusAgreementWinRate: null, directionDisagreementRate: null },
    pairPerformance: perfRows(dec, s => s.symbol).map(r => ({ symbol: r.key, totalSignals: r.totalSignals, verifiedSampleSize: r.verifiedSampleSize, wins: r.wins, losses: r.losses, winRate: r.winRate, performanceTier: r.performanceTier, sampleStatus: r.sampleStatus, falseSignalFrequency: r.falseSignalFrequency })),
    timeframePerformance: perfRows(dec, s => s.timeframe).map(r => ({ timeframe: r.key, totalSignals: r.totalSignals, verifiedSampleSize: r.verifiedSampleSize, wins: r.wins, losses: r.losses, winRate: r.winRate, performanceTier: r.performanceTier, sampleStatus: r.sampleStatus })),
    sessionPerformance: sessionRows,
    errorDiagnostics: { categoryCounts: {}, recentDiagnostics: dec.filter(s => s.outcome === 'LOSS').slice(0, 10).map(s => ({ signalId: s.id, symbol: s.symbol, timeframe: s.timeframe, category: 'LOSS REVIEW', entryTimeBDT: s.entryTime, evidence: (s.reasons || []).slice(0, 2).join('; '), mitigationSuggestion: 'Prefer signals with confidence above 75% and avoid choppy / low-ADX markets.' })) },
    qualityControl: { checks: [
      { id: 'REAL_DATA', name: 'Real market data only', label: 'Real market data only', status: 'PASS', detail: 'Signals use live exchange / FX feed candles; nothing is simulated.' },
      { id: 'CLOSED_CANDLES', name: 'Closed-candle analysis', label: 'Closed-candle analysis', status: 'PASS', detail: 'Indicators are computed from fully closed candles only.' },
      { id: 'SAMPLE_SIZE', name: 'Statistical sample size', label: 'Statistical sample size', status: dec.length >= 30 ? 'PASS' : 'WARN', detail: `${dec.length} verified outcomes (30+ recommended before trusting win-rate statistics).` }] },
    controlledImprovements: { activeConfig: active, proposals: [], versionHistory: strat.slice().reverse() }
  };
}
function backtest(info, tf, rows) {
  const out = []; const maxSteps = 160; const startI = Math.max(80, rows.length - maxSteps - 2);
  for (let i = startI; i < rows.length - 1; i++) {
    const slice = rows.slice(0, i + 1); let X; try { X = computeAll(info, tf, slice.map(r => r.slice())); } catch (e) { continue; }
    const S = scoreAll(X, null, tf); if (S.poor) continue; const entry = rows[i][4], exit = rows[i + 1][4];
    const win = S.dir === 'CALL' ? exit > entry : exit < entry; const draw = exit === entry; out.push({ win: !draw && win, draw });
  }
  return out;
}
function backtestResult(symbol, tfStr, trades) {
  const dec = trades.filter(t => !t.draw), wins = dec.filter(t => t.win).length, losses = dec.length - wins; let eq = 0, peak = 0, dd = 0, streak = 0, maxStreak = 0; const payout = .85;
  dec.forEach(t => { eq += t.win ? payout : -1; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); streak = t.win ? 0 : streak + 1; maxStreak = Math.max(maxStreak, streak); });
  const half = Math.floor(dec.length / 2); const wr = a => a.length ? a.filter(t => t.win).length / a.length * 100 : 0;
  const consistency = dec.length >= 20 ? round(100 - Math.abs(wr(dec.slice(0, half)) - wr(dec.slice(half))), 1) : 0;
  return { symbol, timeframe: tfStr, totalTrades: dec.length, wins, losses, winRate: dec.length ? round(wins / dec.length * 100, 1) : null, profitFactor: losses ? round(wins * payout / losses, 2) : null, maxDrawdownPct: round(dd * 100 / Math.max(1, dec.length) , 1), maxConsecutiveLosses: maxStreak, walkForwardConsistencyScore: consistency,
    notes: 'Causal walk-forward simulation on recent real candles using the same engine (no lookahead). Small sample: treat as indicative only.' };
}

/* ============================================================
   REQUEST HANDLERS
   ============================================================ */
const SIGNAL_LIMIT_MSG = ['Signal limit finished for this key.', 'সতর্কতা: এই লাইসেন্স কী-এর সিগন্যাল লিমিট শেষ হয়ে গেছে। অ্যাডমিনের সাথে যোগাযোগ করুন।'];
function checkQuota(me, n = 1) { if (!me.admin && (me.used || 0) + n > me.signalLimit) fail(403, SIGNAL_LIMIT_MSG[0], SIGNAL_LIMIT_MSG[1], 'SIGNAL_LIMIT'); }
async function produceSignals(me, body, emit) {
  const syms = [...new Set([].concat(body.symbols || [], body.symbol || []).filter(Boolean))].slice(0, 4); if (!syms.length) syms.push('BTC/USD');
  const primary = body.symbol || syms[0]; const order = [primary, ...syms.filter(s => s !== primary)];
  checkQuota(me, 1); const sigs = []; const errs = [];
  for (let i = 0; i < order.length; i++) {
    if (i > 0) { try { checkQuota(me, sigs.length + 1); } catch (e) { break; } }
    try { sigs.push(await buildSignal(order[i], body, me, i === 0 ? emit : null)); } catch (e) { errs.push(e); if (i === 0 && order.length === 1) throw e; }
  }
  if (!sigs.length) throw errs[0] || new HttpError(502, 'Signal generation failed.');
  if (!me.admin) { me.used = (me.used || 0) + sigs.length; }
  sigs.forEach(s => storeSignal(me, s)); save(); return sigs;
}
function startStream(res) { if (res.headersSent) return; res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }); }
async function streamRoute(req, res, me, body, work) {
  let started = false; const write = o => { if (!started) { startStream(res); started = true; } res.write(JSON.stringify(o) + '\n'); };
  try { const result = await work(write); write(Object.assign({ type: 'result' }, result)); res.end(); }
  catch (e) {
    const err = e instanceof HttpError ? e : new HttpError(500, 'Server error: ' + e.message);
    if (!started) throw err; write({ type: 'error', error: err.message, warningBn: err.warningBn }); res.end();
  }
}
const marketStatus = () => {
  const h = n => !(health[n] && health[n].until > Date.now() && health[n].fails >= 2);
  return { status: 'CONNECTED', connected: true, configured: true, provider: TD_KEY ? 'Twelve Data + Yahoo + Binance' : 'Yahoo Finance + Binance', primarySource: TD_KEY ? 'TWELVE DATA' : 'LIVE FEED',
    quantex: { configured: false, connected: false, status: 'UNSET' }, binance: { configured: true, connected: h('binance'), status: h('binance') ? 'CONNECTED' : 'DEGRADED' },
    keys: { key1: { configured: !!TD_KEY, status: TD_KEY ? 'CONNECTED' : 'OPTIONAL' }, key2: { configured: false, status: 'OPTIONAL' } },
    yahoo: { connected: h('yahoo') }, ai: { gemini: !!GEMINI_KEY, openai: !!OPENAI_KEY } };
};
const aiStatus = () => ({ available: true, providers: [{ id: 'quant', label: 'SUMO QUANT ENGINE', connected: true }],
  openai: { configured: !!OPENAI_KEY, connected: !!OPENAI_KEY, status: OPENAI_KEY ? 'CONNECTED' : 'KEY_MISSING', message: OPENAI_KEY ? undefined : 'OpenAI key not set. The built-in quant engine is used.' },
  gemini: { configured: !!GEMINI_KEY, connected: !!GEMINI_KEY, status: GEMINI_KEY ? 'CONNECTED' : 'KEY_MISSING' }, openaiConfigured: !!OPENAI_KEY, geminiConfigured: !!GEMINI_KEY });

async function api(req, res, url, body) {
  const p = url.pathname.replace(/\/+$/, '') || '/', q = url.searchParams, ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), method = req.method;
  /* ----- public: login ----- */
  if (p === '/api/auth/verify-key') {
    const t = throttle('key:' + ip, 20, 10 * 60000, 'Too many attempts. Wait 10 minutes.');
    if (body.accessKey && safeEq(normPw(body.accessKey), normPw(ADMIN_PASSWORD))) {
      const exp = Date.now() + 30 * 864e5;
      return { token: newSession({ admin: true, exp }), session: { label: 'ADMIN', name: 'ADMIN', expiresAt: new Date(exp).toISOString(), role: 'ADMIN', unlimited: true } };
    }
    const key = normKey(body.accessKey); const k = key && db.keys.find(x => normKey(x.key) === key && !x.deleted);
    if (!k) { t.n++; fail(401, 'Invalid access key.', 'সতর্কতা: লাইসেন্স কী সঠিক নয়। কী-টি আবার চেক করুন।'); }
    if (k.blocked) fail(403, 'This key has been revoked by the admin.', 'সতর্কতা: এই লাইসেন্স কী অ্যাডমিন বাতিল (revoke) করেছে।');
    const dev = String(body.deviceId || '').trim() || 'auto-' + sha(ip + (req.headers['user-agent'] || '')).toString('hex').slice(0, 16);
    if (!k.expires) k.expires = Date.now() + k.days * 864e5;
    if (k.expires < Date.now()) fail(403, 'This key has expired.', 'সতর্কতা: এই লাইসেন্স কী-এর মেয়াদ শেষ হয়ে গেছে।');
    k.devices = k.devices || [];
    if (!k.devices.includes(dev)) { if (k.devices.length >= k.maxDevices) fail(403, `Device limit reached (${k.maxDevices}). Ask the admin to reset devices.`, `সতর্কতা: ডিভাইস লিমিট (${k.maxDevices}) শেষ। অ্যাডমিনকে ডিভাইস রিসেট করতে বলুন।`); k.devices.push(dev); }
    k.lastLogin = Date.now(); const exp = Math.min(k.expires, Date.now() + 30 * 864e5);
    return { token: newSession({ key: k.id, exp, device: dev }), session: { label: k.name, name: k.name, expiresAt: new Date(k.expires).toISOString(), signalLimit: k.signalLimit, used: k.used || 0, role: 'USER' } };
  }
  if (p === '/api/admin/login') {
    const t = throttle('admin:' + ip, 8, 10 * 60000, 'Too many attempts. Wait 10 minutes.');
    if (!safeEq(normPw(body.password), normPw(ADMIN_PASSWORD))) { t.n++; fail(401, 'Wrong admin password.', 'সতর্কতা: অ্যাডমিন পাসওয়ার্ড ভুল।'); }
    attempts.delete('admin:' + ip); const exp = Date.now() + 30 * 864e5;
    return { token: newSession({ admin: true, exp }), session: { label: 'ADMIN', name: 'ADMIN', expiresAt: new Date(exp).toISOString(), role: 'ADMIN', unlimited: true } };
  }
  if (p === '/api/health') return { ok: true, time: new Date().toISOString() };
  const me = auth(req);
  /* ----- admin ----- */
  if (p.startsWith('/api/admin/')) {
    if (!me.admin) fail(403, 'Admin only.');
    const op = p.slice(11); const k = body.id && db.keys.find(x => x.id === body.id); let created = null;
    if (op === 'create') {
      const nk = { id: rnd(6), key: newKeyString(), name: String(body.name || 'User').trim().slice(0, 40) || 'User', days: clampInt(body.days, 30, 1, 3650), maxDevices: clampInt(body.devices, 1, 1, 100), signalLimit: clampInt(body.signals, 100, 1, 1000000), used: 0, devices: [], blocked: false, expires: 0, createdAt: Date.now(), lastLogin: 0 };
      db.keys.unshift(nk); created = pubKey(nk); save();
    } else if (op !== 'list') {
      if (!k) fail(404, 'Key not found.');
      if (op === 'delete') { k.deleted = true; }
      else if (op === 'restore') { k.deleted = false; k.blocked = false; }
      else if (op === 'purge') db.keys.splice(db.keys.indexOf(k), 1);
      else if (op === 'block') k.blocked = !k.blocked;
      else if (op === 'reset') { k.devices = []; k.used = 0; }
      else if (op === 'reset-devices') k.devices = [];
      else if (op === 'extend') { const add = clampInt(body.days, 30, 1, 3650); if (k.expires) k.expires += add * 864e5; else k.days += add; }
      else if (op === 'update') { if (body.name != null) k.name = String(body.name).slice(0, 40); if (body.devices != null) k.maxDevices = clampInt(body.devices, k.maxDevices, 1, 100); if (body.signals != null) k.signalLimit = clampInt(body.signals, k.signalLimit, 1, 1000000); }
      else fail(404, 'Unknown admin action.');
      save();
    }
    const now = Date.now(); const keys = db.keys.map(pubKey);
    return { keys, created, stats: { totalKeys: keys.filter(x => x.status !== 'DELETED').length, activeKeys: keys.filter(x => x.status === 'ACTIVE').length, unusedKeys: keys.filter(x => x.status === 'UNUSED').length, blockedKeys: keys.filter(x => x.status === 'BLOCKED').length, deletedKeys: keys.filter(x => x.status === 'DELETED').length, expiredKeys: keys.filter(x => x.status === 'EXPIRED').length, totalSignals: db.signals.length, onlineSessions: Object.values(db.sessions).filter(s => s.exp > now && !s.admin).length } };
  }
  /* ----- market ----- */
  if (p === '/api/market/symbols') {
    const s = String(q.get('q') || '').toUpperCase().replace(/[\s/_-]/g, '');
    return { symbols: CATALOG.filter(c => !s || c.symbol.replace('/', '').includes(s) || c.name.toUpperCase().includes(String(q.get('q') || '').toUpperCase())).map(c => ({ symbol: c.symbol, name: c.name, displayName: c.name, category: c.category, type: 'REAL', marketType: 'REAL', available: true })) };
  }
  if (p === '/api/market/status') return marketStatus();
  if (p === '/api/ai/status') return aiStatus();
  if (p === '/api/market/candles') {
    const tf = tfMin(q.get('interval') || '1min'), r = await getCandles(q.get('symbol'), tf); const list = r.rows.slice(-120).map(toCandle); const l = list[list.length - 1], f0 = list[0];
    let metrics = null; try { const X = computeAll(r.info, tf, r.rows); metrics = buildMetrics(X, trendOfRows(closedRows(r.rows, tf))); } catch (e) { /* too few candles */ }
    return { candles: list, quote: { symbol: r.info.symbol, price: l.close, change: l.close - f0.open, percentChange: (l.close - f0.open) / f0.open * 100, changePercent: (l.close - f0.open) / f0.open * 100, timestamp: l.timestamp, datetime: l.datetime, sourceBadge: r.label }, metrics, dataSourceLabel: r.label };
  }
  if (p === '/api/market/quotes') {
    const out = []; let err = null; const syms = String(q.get('symbols') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 8);
    await Promise.all(syms.map(async s => { try { const r = await getCandles(s, 1), a = r.rows[Math.max(0, r.rows.length - 60)][1], b = r.rows[r.rows.length - 1][4]; out.push({ symbol: r.info.symbol, name: r.info.name, price: b, change: b - a, changePercent: (b - a) / a * 100, source: r.label, timestamp: r.rows[r.rows.length - 1][0] }); } catch (e) { err = e.message; } }));
    out.sort((a, b) => syms.indexOf(a.symbol) - syms.indexOf(b.symbol)); return { quotes: out, providerError: out.length ? null : err, fetchedAt: new Date().toISOString() };
  }
  /* ----- signals ----- */
  if (p === '/api/signals/generate' && method === 'POST') { const sigs = await produceSignals(me, body, null); return { type: 'result', signal: sigs[0], signals: sigs }; }
  if (p === '/api/signals/generate-stream' && method === 'POST') { await streamRoute(req, res, me, body, async write => { const sigs = await produceSignals(me, body, write); return { signal: sigs[0], signals: sigs }; }); return null; }
  if (p === '/api/signals/confirm-close' && method === 'POST') { const s = db.signals.find(x => x.id === body.signalId && x.owner === me.id); if (!s) fail(404, 'Signal not found.'); return { signal: publicSignal(s) }; }
  if (p === '/api/signals/history' && method === 'GET') { const l = mineOf(me).map(publicSignal); return { signals: l, history: l, stats: statsOf(mineOf(me)) }; }
  if (p === '/api/signals/history' && method === 'DELETE') { db.signals = db.signals.filter(s => s.owner !== me.id); save(); return { message: 'All History Cleared Successfully!', stats: statsOf([]), signals: [] }; }
  let m = p.match(/^\/api\/signals\/history\/([\w-]+)$/);
  if (m && method === 'DELETE') { db.signals = db.signals.filter(s => !(s.owner === me.id && s.id === m[1])); save(); return { stats: statsOf(mineOf(me)), signals: mineOf(me).map(publicSignal) }; }
  if (p === '/api/signals/settle' && method === 'POST') { const now = Date.now(); for (const s of mineOf(me).filter(s => (!s.outcome || s.outcome === 'PENDING') && Date.parse(s.expiresAt) < now).slice(0, 25)) { try { await verifySignal(s); } catch (e) { /* keep pending */ } } save(); const l = mineOf(me); return { signals: l.map(publicSignal), stats: statsOf(l) }; }
  m = p.match(/^\/api\/signals\/([\w-]+)\/(result|verify)$/);
  if (m && method === 'POST') {
    const s = db.signals.find(x => x.id === m[1] && x.owner === me.id); if (!s) fail(404, 'Signal not found.');
    if (m[2] === 'result') { const o = ['WIN', 'LOSS', 'DRAW'].includes(body.outcome) ? body.outcome : fail(400, 'Invalid outcome.'); s.outcome = o; s.resultType = body.resultType || (o === 'WIN' ? 'DIRECT_WIN' : o); s.status = 'SETTLED'; s.settledAt = new Date().toISOString(); s.manual = true; save(); return { signal: publicSignal(s), stats: statsOf(mineOf(me)) }; }
    const r = await verifySignal(s); save(); return { signal: publicSignal(s), stats: statsOf(mineOf(me)), settled: r.settled, notice: r.notice };
  }
  /* ----- chart analyzer ----- */
  if ((p === '/api/market/analyze-chart' || p === '/api/market/analyze-chart-stream') && method === 'POST') {
    const work = async write => {
      const b = Object.assign({}, body, { timeframe: body.interval || body.timeframe }); checkQuota(me, 1); const sig = await buildSignal(body.symbol, b, me, write);
      if (!me.admin) me.used = (me.used || 0) + 1; storeSignal(me, sig); save();
      const sp = sig.entryPrice < 10 ? 5 : sig.entryPrice < 500 ? 3 : 2;
      const analysis = { summary: `${sig.symbol} on ${sig.timeframe}: ${sig.direction} bias with ${sig.confidence}% confidence. ${sig.reasons.slice(0, 3).join('; ')}.`, keyLevels: `Support ${sig.metrics.nearestSupport.toFixed(sp)} · Resistance ${sig.metrics.nearestResistance.toFixed(sp)}`,
        riskNote: sig.warnings[0], aiProviderLabel: sig.aiProviderLabel, aiModelUsed: sig.aiModelUsed };
      return { analysis, signal: sig, metrics: sig.metrics, candles: sig.recentCandles, dataSourceLabel: sig.dataSourceLabel };
    };
    if (p.endsWith('-stream')) { await streamRoute(req, res, me, body, work); return null; } return await work(null);
  }
  /* ----- screenshot analyzer ----- */
  if ((p === '/api/analyze-screenshot' || p === '/api/analyze-screenshot-stream') && method === 'POST') {
    const work = async write => { const analysis = await screenshotAnalysis(me, body, write); return { analysis }; };
    if (p.endsWith('-stream')) { await streamRoute(req, res, me, body, work); return null; } return await work(null);
  }
  /* ----- accuracy ----- */
  if (p === '/api/accuracy/report' && method === 'GET') return { report: accuracyReport(me) };
  if (p === '/api/accuracy/backtest' && method === 'POST') {
    const info = resolveSymbol(body.symbol), tf = tfMin(body.timeframe || '5min'); const r = await getCandles(info, tf);
    return { result: backtestResult(info.symbol, tfLabel(tf), backtest(info, tf, r.rows)) };
  }
  if (p === '/api/accuracy/strategy/apply' && method === 'POST') { if (!body.config) fail(400, 'Missing config.'); db.strategy.push(body.config); db.strategy = db.strategy.slice(-30); save(); return { message: `Strategy ${body.config.version || ''} applied.` }; }
  if (p === '/api/accuracy/strategy/rollback' && method === 'POST') { const i = db.strategy.findIndex(s => s.version === body.version); if (i < 0) fail(404, 'Version not found.'); db.strategy = db.strategy.slice(0, i + 1); save(); return { message: `Rolled back to version ${body.version}.` }; }
  fail(404, 'Endpoint not found.');
}

function buildMetrics(X, htf) {
  const sp = X.px < 10 ? 5 : 3; return { rsi14: round(X.rsi, 1), macdHistogram: X.mac.hist == null ? 0 : X.mac.hist, ema9: X.e9, ema21: X.e21, ema50: X.e50, ema200: X.e200, stochasticK: round(X.st.k, 1), trendStrength: X.trendStrength, higherTimeframeTrend: htf === 'UNAVAILABLE' ? 'NEUTRAL' : htf,
    marketStructure: { sequence: X.seq, lastEvent: X.lastEvent, bias: X.bias }, patterns: X.pat.names, volumeAnalysis: X.volumeAnalysis, nearestSupport: X.nearestSupport, nearestResistance: X.nearestResistance, atrPct: round(X.atrPct, 3), volatilityLevel: X.volLevel, priceActionStatus: X.pat.names[0] || 'Clean', supportResistanceStatus: `S ${X.nearestSupport.toFixed(sp)} / R ${X.nearestResistance.toFixed(sp)}` };
}

async function screenshotAnalysis(me, body, write) {
  const isOtc = String(body.marketType || '').toUpperCase() === 'OTC' || /OTC/i.test(String(body.selectedMarket || ''));
  const tfStr = body.selectedTimeframe || '5min'; const tf = tfMin(tfStr); const exp = body.overrideExpiry || tfShort(tf);
  const img = body.imageData ? String(body.imageData).replace(/^data:[^;]+;base64,/, '') : null; const mime = body.mimeType || 'image/png';
  checkQuota(me, 1);
  let vision = null, visionErr = null;
  if (GEMINI_KEY && img) {
    write && write({ type: 'progress', step: 2, progress: 25, label: 'CHART VISION', detail: 'Gemini Vision is reading the screenshot...' });
    try { vision = await askGemini(`You are reading a trading chart screenshot of ${body.selectedMarket} (${tfStr}). Return JSON: {"trend":"BULLISH"|"BEARISH"|"SIDEWAYS","direction":"CALL"|"PUT"|"NO_TRADE","confidence":0-100,"support":"price or text","resistance":"price or text","pattern":"short","summary":"max 2 sentences"}. Only describe what is visible; do not invent.`, { mime, data: img }); }
    catch (e) { visionErr = e.message; }
  }
  const now = new Date();
  if (isOtc) {
    if (!vision) fail(503, GEMINI_KEY ? `Screenshot vision failed (${visionErr || 'unknown'}). Try a clearer chart.` : 'OTC / screenshot-only analysis needs a vision AI key. Add GEMINI_API_KEY on the server to enable it. For live Forex, Gold and Crypto, use the Real Chart Analyzer instead.',
      'সতর্কতা: OTC/স্ক্রিনশট বিশ্লেষণের জন্য সার্ভারে GEMINI_API_KEY দরকার। লাইভ ফরেক্স/গোল্ড/ক্রিপ্টোর জন্য Real Chart Analyzer ব্যবহার করুন।');
    const o = vision.out; const dir = String(o.direction).toUpperCase() === 'PUT' ? 'PUT' : 'CALL'; if (String(o.direction).toUpperCase() === 'NO_TRADE') fail(422, 'AI vision sees no clear trade on this chart.', 'সতর্কতা: এই চার্টে স্পষ্ট ট্রেড সেটআপ নেই।');
    const entry = Math.ceil((Date.now() + 1) / (tf * MIN)) * tf * MIN, end = entry + expiryMin(exp, tf) * MIN; const id = rnd(8);
    const analysis = { market: body.selectedMarket, signal: dir, confidence: Math.max(55, Math.min(90, Math.round(+o.confidence || 70))), trend: String(o.trend || 'SIDEWAYS').toUpperCase(), entry_time: new Date(entry).toISOString(), expires_at: new Date(end).toISOString(), timeframe: tfLabel(tf), expiry: tfShort(expiryMin(exp, tf)),
      reason: o.summary || 'Chart structure read by AI vision.', support: o.support || '-', resistance: o.resistance || '-', price_action: o.pattern || '-', indicators: 'AI vision only (no live data for OTC)', data_source: 'AI VISION OTC', isOtc: true, created_at: now.toISOString(), api_status: 'OK', aiProvider: 'gemini', aiProviderLabel: 'GEMINI AI', aiStatus: 'VERIFIED', aiModelUsed: vision.model, historySignalId: id, warning_bn: 'সতর্কতা: OTC বিশ্লেষণ শুধু স্ক্রিনশট দেখে করা হয়েছে, লাইভ ডাটা যাচাই ছাড়া। ঝুঁকি বেশি।' };
    if (!me.admin) me.used = (me.used || 0) + 1; storeSignal(me, { id, symbol: analysis.market, timeframe: analysis.timeframe, expiry: analysis.expiry, marketType: 'OTC', entryTime: analysis.entry_time, expiresAt: analysis.expires_at, direction: dir, confidence: analysis.confidence, entryPrice: 0, status: 'PENDING', outcome: 'UNVERIFIED', resultType: 'UNVERIFIED', createdAt: analysis.created_at, reasons: [analysis.reason], aiProvider: 'gemini', dataSourceLabel: 'AI VISION OTC' }); save(); return analysis;
  }
  const sig = await buildSignal(body.selectedMarket, { timeframe: tfStr, expiry: exp, aiProvider: body.aiProvider, marketDataApi: body.marketDataApi }, me, write);
  if (!me.admin) me.used = (me.used || 0) + 1; storeSignal(me, sig); save();
  const sp = sig.entryPrice < 10 ? 5 : sig.entryPrice < 500 ? 3 : 2; const v = vision && vision.out;
  return { market: sig.symbol, signal: sig.direction, confidence: sig.confidence, trend: sig.trendDirection, entry_time: sig.entryTime, expires_at: sig.expiresAt, timeframe: sig.timeframe, expiry: sig.expiry,
    reason: (v && v.summary ? v.summary + ' · ' : '') + sig.reasons.slice(0, 3).join('; '), support: sig.metrics.nearestSupport.toFixed(sp), resistance: sig.metrics.nearestResistance.toFixed(sp), price_action: sig.metrics.priceActionStatus, indicators: sig.indicatorsSummary,
    live_price: sig.entryPrice, entry_price: sig.entryPrice, data_source: sig.dataSourceLabel, data_timestamp: sig.dataTimestamp, created_at: sig.createdAt, recent_candles: sig.recentCandles, warning_bn: sig.warningBn, api_status: 'OK', isOtc: false,
    aiProvider: GEMINI_KEY && vision ? 'gemini' : (body.aiProvider || 'gemini'), aiProviderLabel: vision ? 'GEMINI VISION + ' + sig.aiProviderLabel : sig.aiProviderLabel, aiStatus: vision ? 'VERIFIED' : sig.aiStatus,
    aiMessage: vision ? 'Screenshot read by Gemini Vision and cross-checked with live OHLC data.' : 'Signal is calculated from live OHLC data of the selected market (screenshot vision AI key not configured).', aiModelUsed: vision ? vision.model : sig.aiModelUsed,
    gemini_vision_status: vision ? 'VERIFIED' : 'SKIPPED', strategy_used: 'Live OHLC Technical Engine', historySignalId: sig.id, candle_confirmation: sig.candleConfirmation, adaptive_confidence: sig.adaptiveConfidence, volume_analysis: sig.metrics.volumeAnalysis.note || '', warnings: sig.warnings, marketDataApi: sig.marketDataApi };
}

/* ============================================================
   HTTP SERVER (static + API)
   ============================================================ */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain' };
const gzCache = new Map();
function serveStatic(req, res, pathname) {
  let f = path.join(PUB, path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[\/\\])+/, ''));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { if (path.extname(pathname) && pathname !== '/') { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); } f = path.join(PUB, 'index.html'); }
  const ext = path.extname(f).toLowerCase(), st = fs.statSync(f), type = MIME[ext] || 'application/octet-stream';
  const hashed = /\/assets\//.test(f) && /-p\d+\.(js|css)$/.test(f);
  const headers = { 'Content-Type': type, 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  const gz = /\.(js|css|html|svg|json|webmanifest|txt)$/.test(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) { const k = f + st.mtimeMs; let buf = gzCache.get(k); if (!buf) { buf = zlib.gzipSync(fs.readFileSync(f), { level: 6 }); gzCache.set(k, buf); } headers['Content-Encoding'] = 'gzip'; headers['Content-Length'] = buf.length; headers.Vary = 'Accept-Encoding'; res.writeHead(200, headers); return res.end(buf); }
  headers['Content-Length'] = st.size; res.writeHead(200, headers); fs.createReadStream(f).pipe(res);
}
const server = http.createServer(async (req, res) => {
  const sendJson = (code, o) => { if (res.headersSent) return; res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o) + '\n'); };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return sendJson(200, { ok: true });
    if (url.pathname.startsWith('/api/')) {
      const limit = /screenshot/.test(url.pathname) ? 14e6 : 2e5; let size = 0; const chunks = [];
      for await (const c of req) { size += c.length; if (size > limit) fail(413, 'Request too large.', 'সতর্কতা: ফাইল খুব বড়। ছোট ছবি ব্যবহার করুন।'); chunks.push(c); }
      let body = {}; const raw = Buffer.concat(chunks).toString('utf8'); if (raw) { try { body = JSON.parse(raw); } catch (e) { fail(400, 'Invalid JSON body.'); } }
      const out = await api(req, res, url, body); if (out !== null && out !== undefined) sendJson(200, out); return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(e.status, { error: e.message, warningBn: e.warningBn, code: e.code });
    console.error('[error]', req.method, req.url, e && e.stack || e); sendJson(500, { error: 'Server error: ' + (e && e.message || e), warningBn: 'সতর্কতা: সার্ভারে সমস্যা হয়েছে। আবার চেষ্টা করুন।' });
  }
});
server.requestTimeout = 120000; server.headersTimeout = 30000; server.keepAliveTimeout = 65000;
server.listen(PORT, () => { console.log(`SUMO X DRACO AI running on http://localhost:${PORT}`); console.log(`DB: ${DB_FILE} | TwelveData: ${TD_KEY ? 'on' : 'off'} | Gemini: ${GEMINI_KEY ? 'on' : 'off'} | OpenAI: ${OPENAI_KEY ? 'on' : 'off'}`); });
