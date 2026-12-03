// 链上（DEX）行情数据源：从 BSC RPC 读取 V2 风格池子的 Swap 事件，聚合为 OHLCV。
// 用于未在币安上线、但有链上流动性的代币（如平台自有 SVX）的现货 K 线。
// 价格以池子报价代币（如 WBNB）计价，再通过币安历史/现价换算成 USDT，与现货页其他币种保持一致。
import { ethers } from 'ethers';
import { fetchPublicCandles, fetchPublicPrices } from './public.js';

const PAIR_ABI = [
  'event Swap(address indexed sender, uint amount0In, uint amount1In, uint amount0Out, uint amount1Out, address indexed to)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
];
const ERC20_ABI = ['function decimals() view returns (uint8)'];
const SWAP_TOPIC = ethers.id('Swap(address,uint256,uint256,uint256,uint256,address)');
const iface = new ethers.Interface(PAIR_ABI);

const CHUNK_BLOCKS = 2000;        // getLogs 单段块数（publicnode 等 RPC 对区间有限制）
const MAX_EMPTY_CHUNKS = 40;      // 连续空段上限：≈3 天无成交 → 判定池子未活跃/未创建，停止回扫
const MAX_CHUNKS = 800;           // 总段数安全上限 ≈ 480 万块
const CACHE_TTL_MS = 30_000;
const STABLE_USD = new Set(['USDT', 'USDC', 'BUSD', 'DAI', 'TUSD', 'FDUSD']);

const providers = new Map();
function getProvider(rpcUrl) {
  let p = providers.get(rpcUrl);
  if (!p) { p = new ethers.JsonRpcProvider(rpcUrl); providers.set(rpcUrl, p); }
  return p;
}

const decimalsCache = new Map();
async function getDecimals(rpcUrl, address) {
  const key = `${rpcUrl}:${String(address || '').toLowerCase()}`;
  if (decimalsCache.has(key)) return decimalsCache.get(key);
  const c = new ethers.Contract(address, ERC20_ABI, getProvider(rpcUrl));
  const d = Number(await c.decimals());
  decimalsCache.set(key, d);
  return d;
}

const pairMetaCache = new Map();
async function getPairMeta(rpcUrl, pairAddress) {
  const key = `${rpcUrl}:${String(pairAddress || '').toLowerCase()}`;
  const cached = pairMetaCache.get(key);
  if (cached) return cached;
  const pair = new ethers.Contract(pairAddress, PAIR_ABI, getProvider(rpcUrl));
  const [token0, token1] = await Promise.all([pair.token0(), pair.token1()]);
  const [decimals0, decimals1] = await Promise.all([
    getDecimals(rpcUrl, token0), getDecimals(rpcUrl, token1),
  ]);
  const meta = { token0, token1, decimals0, decimals1 };
  pairMetaCache.set(key, meta);
  return meta;
}

// 报价代币 → USDT 的价格。quoteSymbol 如 WBNB/BNB 走币安 BNBUSDT；稳定币=1；其余尽力查币安。
async function quoteUsdPriceNow(quoteSymbol) {
  const sym = String(quoteSymbol || '').toUpperCase().replace(/^W/, '');
  if (STABLE_USD.has(sym)) return 1;
  try {
    const prices = await fetchPublicPrices([sym || 'BNB']);
    const v = Number(prices.get(`${sym}USDT`) || 0);
    return v > 0 ? v : 0;
  } catch { return 0; }
}

// 某时刻报价代币的 USDT 价格：取币安对应周期 K 线中时间 ≤ t 的最近一根收盘价。
const bnbKlineCache = new Map();
async function quoteUsdPriceAt(quoteSymbol, intervalSec, timeMs) {
  const sym = String(quoteSymbol || '').toUpperCase().replace(/^W/, '');
  if (STABLE_USD.has(sym)) return 1;
  const cacheKey = `${sym}:${intervalSec}`;
  let cached = bnbKlineCache.get(cacheKey);
  if (!cached || cached.expiresAt < Date.now()) {
    const promise = (async () => {
      try {
        const rows = await fetchPublicCandles(sym || 'BNB', intervalSec, 1000);
        return rows.slice().sort((a, b) => a.time - b.time);
      } catch { return []; }
    })();
    cached = { expiresAt: Date.now() + CACHE_TTL_MS, promise };
    bnbKlineCache.set(cacheKey, cached);
  }
  const rows = await cached.promise;
  if (!rows.length) return quoteUsdPriceNow(quoteSymbol);
  // 二分找 time <= timeMs 的最后一根
  let lo = 0, hi = rows.length - 1, ans = rows[0];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].time <= timeMs) { ans = rows[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return Number(ans.close) > 0 ? Number(ans.close) : quoteUsdPriceNow(quoteSymbol);
}

// 回扫描取 Swap 事件，返回 { time(ms), priceQuote, volumeQuote }（priceQuote = 报价代币/基础代币）
const swapScanCache = new Map();
async function scanSwaps(rpcUrl, pairAddress, baseAddress, sinceTimeSec) {
  const cacheKey = `${rpcUrl}:${String(pairAddress).toLowerCase()}:${sinceTimeSec}`;
  const cached = swapScanCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.swaps;

  const provider = getProvider(rpcUrl);
  const meta = await getPairMeta(rpcUrl, pairAddress);
  const baseIsToken0 = String(meta.token0).toLowerCase() === String(baseAddress).toLowerCase();
  const baseDecimals = baseIsToken0 ? meta.decimals0 : meta.decimals1;
  const quoteDecimals = baseIsToken0 ? meta.decimals1 : meta.decimals0;

  const latest = await provider.getBlockNumber();
  const swaps = [];
  let toBlock = latest;
  let emptyChunks = 0;
  let chunks = 0;
  const blockTimeCache = new Map();
  const blockTs = async (n) => {
    if (blockTimeCache.has(n)) return blockTimeCache.get(n);
    const b = await provider.getBlock(n);
    const ts = b ? Number(b.timestamp) * 1000 : 0;
    blockTimeCache.set(n, ts);
    return ts;
  };

  while (toBlock > 0 && chunks < MAX_CHUNKS) {
    chunks += 1;
    const fromBlock = Math.max(0, toBlock - CHUNK_BLOCKS + 1);
    let logs = [];
    try {
      logs = await provider.getLogs({ address: pairAddress, fromBlock, toBlock, topics: [SWAP_TOPIC] });
    } catch (error) {
      // 区间过大被拒：减半重试一次
      try {
        const half = Math.max(1, Math.floor(CHUNK_BLOCKS / 2));
        const mid = Math.max(fromBlock, toBlock - half + 1);
        logs = [
          ...(await provider.getLogs({ address: pairAddress, fromBlock, toBlock: mid - 1, topics: [SWAP_TOPIC] })),
          ...(await provider.getLogs({ address: pairAddress, fromBlock: mid, toBlock, topics: [SWAP_TOPIC] })),
        ];
      } catch { toBlock = fromBlock - 1; continue; }
    }
    const fromTime = await blockTs(fromBlock);
    if (!logs.length) {
      // 已回扫到窗口起点（或更早）→ 停止，避免无成交时段的多余扫描
      if (fromTime && fromTime <= sinceTimeSec * 1000) break;
      emptyChunks += 1;
      if (emptyChunks >= MAX_EMPTY_CHUNKS) break;
      toBlock = fromBlock - 1;
      continue;
    }
    emptyChunks = 0;
    for (const log of logs) {
      const parsed = iface.parseLog(log);
      if (!parsed) continue;
      const a0In = BigInt(parsed.args.amount0In.toString());
      const a1In = BigInt(parsed.args.amount1In.toString());
      const a0Out = BigInt(parsed.args.amount0Out.toString());
      const a1Out = BigInt(parsed.args.amount1Out.toString());
      const baseAmt = baseIsToken0 ? a0In + a0Out : a1In + a1Out;
      const quoteAmt = baseIsToken0 ? a1In + a1Out : a0In + a0Out;
      if (baseAmt <= 0n || quoteAmt <= 0n) continue;
      const baseUnits = Number(baseAmt) / 10 ** baseDecimals;
      const quoteUnits = Number(quoteAmt) / 10 ** quoteDecimals;
      if (!(baseUnits > 0) || !(quoteUnits > 0)) continue;
      const ts = await blockTs(log.blockNumber);
      if (!ts) continue;
      swaps.push({ time: ts, priceQuote: quoteUnits / baseUnits, volumeQuote: quoteUnits });
    }
    const oldest = swaps.length ? swaps[0].time : 0;
    if (oldest && oldest <= sinceTimeSec * 1000) break;
    if (fromTime && fromTime <= sinceTimeSec * 1000) break;
    toBlock = fromBlock - 1;
  }

  swaps.sort((a, b) => a.time - b.time);
  swapScanCache.set(cacheKey, { swaps, expiresAt: Date.now() + CACHE_TTL_MS });
  return swaps;
}

function aggregateCandles(swaps, intervalSec) {
  const bucketMs = intervalSec * 1000;
  const byTime = new Map();
  for (const s of swaps) {
    const t = Math.floor(s.time / bucketMs) * bucketMs;
    let c = byTime.get(t);
    if (!c) { c = { time: t, open: s.priceQuote, high: s.priceQuote, low: s.priceQuote, close: s.priceQuote, volume: 0 }; byTime.set(t, c); }
    c.high = Math.max(c.high, s.priceQuote);
    c.low = Math.min(c.low, s.priceQuote);
    c.close = s.priceQuote;
    c.volume += s.volumeQuote;
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

// 把以报价代币计价的 OHLCV 换算成 USDT（按每根 K 线时间点的报价代币 USDT 价格）
async function toUsdtCandles(candlesQuote, quoteSymbol, intervalSec) {
  const out = [];
  for (const c of candlesQuote) {
    const usd = await quoteUsdPriceAt(quoteSymbol, intervalSec, c.time);
    if (!(usd > 0)) continue;
    out.push({
      time: c.time,
      open: c.open * usd, high: c.high * usd, low: c.low * usd, close: c.close * usd,
      volume: c.volume * usd,
    });
  }
  return out;
}

const candleCache = new Map();
export async function fetchOnchainCandles(token, intervalSec = 3600, limitInput = 300) {
  const normalizedInterval = [60, 300, 900, 1800, 3600, 7200, 14400, 86400].includes(Number(intervalSec)) ? Number(intervalSec) : 3600;
  const limit = Math.min(Math.max(Math.round(Number(limitInput) || 200), 20), 1000);
  const rpcUrl = token?.rpcUrl || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';
  const cacheKey = `${token.symbol}:${normalizedInterval}:${limit}`;
  const cached = candleCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.candles;

  const sinceSec = Math.floor(Date.now() / 1000) - normalizedInterval * (limit + 2);
  const swaps = await scanSwaps(rpcUrl, token.pairAddress, token.contractAddress, sinceSec);
  const candlesQuote = aggregateCandles(swaps, normalizedInterval).slice(-limit);
  const candles = await toUsdtCandles(candlesQuote, token.quoteSymbol || 'WBNB', normalizedInterval);
  candleCache.set(cacheKey, { candles, expiresAt: Date.now() + CACHE_TTL_MS });
  return candles;
}

// 现价（USDT）：用池子当前储备推算
export async function fetchOnchainPrice(token) {
  const rpcUrl = token?.rpcUrl || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';
  const meta = await getPairMeta(rpcUrl, token.pairAddress);
  const pair = new ethers.Contract(token.pairAddress, PAIR_ABI, getProvider(rpcUrl));
  const res = await pair.getReserves();
  const baseIsToken0 = String(meta.token0).toLowerCase() === String(token.contractAddress).toLowerCase();
  const baseDecimals = baseIsToken0 ? meta.decimals0 : meta.decimals1;
  const quoteDecimals = baseIsToken0 ? meta.decimals1 : meta.decimals0;
  const baseReserve = Number(baseIsToken0 ? res.reserve0 : res.reserve1) / 10 ** baseDecimals;
  const quoteReserve = Number(baseIsToken0 ? res.reserve1 : res.reserve0) / 10 ** quoteDecimals;
  if (!(baseReserve > 0)) return 0;
  const priceQuote = quoteReserve / baseReserve;
  const usd = await quoteUsdPriceNow(token.quoteSymbol || 'WBNB');
  return priceQuote * usd;
}

// 24h ticker：high/low/change/volume 来自最近 24h 成交，缺失时用现价兜底
export async function fetchOnchainTicker(token) {
  const rpcUrl = token?.rpcUrl || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';
  const sinceSec = Math.floor(Date.now() / 1000) - 86400;
  const swaps = await scanSwaps(rpcUrl, token.pairAddress, token.contractAddress, sinceSec);
  const price = await fetchOnchainPrice(token);
  const usdNow = await quoteUsdPriceNow(token.quoteSymbol || 'WBNB');
  let high = price, low = price, changePercent = 0, baseVolume = 0, quoteVolume = 0;
  if (swaps.length) {
    const prices = swaps.map(s => s.priceQuote);
    high = Math.max(...prices) * usdNow;
    low = Math.min(...prices) * usdNow;
    const first = swaps[0].priceQuote * usdNow;
    changePercent = first > 0 ? ((price - first) / first) * 100 : 0;
    quoteVolume = swaps.reduce((sum, s) => sum + s.volumeQuote, 0) * usdNow;
    baseVolume = swaps.length; // 近似笔数；成交额用 quoteVolume
  }
  return {
    symbol: token.symbol,
    price: price > 0 ? price : 0,
    changePercent: Number.isFinite(changePercent) ? changePercent : 0,
    highPrice: high, lowPrice: low,
    volume: baseVolume, quoteVolume,
  };
}

export function fetchOnchainOrderBook(token) {
  // DEX 无订单簿，返回空簿，前端优雅降级
  return { coin: `${token.symbol}USDT`, time: Date.now(), bids: [], asks: [] };
}

export async function fetchOnchainTrades(token) {
  const rpcUrl = token?.rpcUrl || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';
  const sinceSec = Math.floor(Date.now() / 1000) - 86400;
  const swaps = await scanSwaps(rpcUrl, token.pairAddress, token.contractAddress, sinceSec);
  const usdNow = await quoteUsdPriceNow(token.quoteSymbol || 'WBNB');
  const trades = swaps.slice(-50).reverse().map((s, i) => ({
    id: s.time + i, price: s.priceQuote * usdNow, qty: 0, time: s.time, isBuyerMaker: false,
  }));
  return { coin: `${token.symbol}USDT`, time: Date.now(), trades };
}

export function isOnchainToken(token) {
  return Boolean(token && token.klineSource === 'onchain' && token.pairAddress && token.contractAddress);
}

export function resetOnchainCache() {
  candleCache.clear();
  swapScanCache.clear();
  bnbKlineCache.clear();
}
