import crypto from 'node:crypto';
import { formatUnits } from 'ethers';
import { A_TOKEN_DECIMALS, USDT_DECIMALS } from './a-token-service.js';

// ─────────────────────────────────────────────────────────────
// 现货即时买卖（2026-12-01 由「一键买/一键卖」改造为常规现货）
//
// 口径：
//   · 按平台现价即时成交（买入按 USDT 金额，卖出按 SVX 数量）；
//   · 买入 0 手续费，成交币直接进入主 SVX 余额；
//   · 卖出手续费 5%，扣 SVX 数量，手续费全额销毁；
//   · 不再要求「流通额度」，卖出只校验 SVX 余额。
// ─────────────────────────────────────────────────────────────

const BPS = 10_000n;
const MIN_SELL_A = 10n ** BigInt(A_TOKEN_DECIMALS);   // 1 SVX 起卖
const BUY_FEE_BPS = 0n;                                // 买入 0 手续费
const SELL_FEE_BPS = 500n;                             // 卖出 5%
// 平台 USDT 归集地址：买入成交金额进这里，卖出由这里回购支付。
const ZONE_TREASURY_WALLET = '0x0000000000000000000000000000000000007db0';
const makeId = prefix => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const fmtA = units => { try { return formatUnits(BigInt(units || '0'), A_TOKEN_DECIMALS); } catch { return '0'; } };
const fmtU = units => { try { return formatUnits(BigInt(units || '0'), USDT_DECIMALS); } catch { return '0'; } };

const ZONE_LABELS = { alpha:'现货', beta:'现货', market:'现货' };

export function createATokenZoneTradeService({ aTokenService, database, clock = () => Date.now() }) {
  const at = aTokenService;
  const db = database;

  function assertZone(zone) {
    if (!Object.hasOwn(ZONE_LABELS,zone)) throw new Error('无效的交易分区');
  }
  function replay(order, side, units) {
    const oldUnits = BigInt(side === 'buy' ? order.usdtUnits : order.aUnits);
    if (order.side !== side || oldUnits !== units) {
      throw Object.assign(new Error('同一请求编号不能用于不同交易，请核对原订单'), { code: 'IDEMPOTENCY_CONFLICT', statusCode: 409 });
    }
    return present(order, true);
  }

  function present(order, idempotent = false) {
    const usdt = BigInt(order.usdtUnits || '0');
    const fee = BigInt(order.feeUnits || '0');
    const base = {
      orderId: order.id, side: order.side, zone: 'alpha', zoneLabel: '现货',
      usdtIn: fmtU(usdt), aIn: fmtA(order.aUnits), feeUsdt: fmtU(fee),
      priceUsdt: fmtU(order.payload?.priceUsdtUnits || '0'),
      createdAt: order.createdAt, idempotent,
    };
    if (order.side === 'buy') {
      return {
        ...base, aOut: fmtA(order.aUnits), usdtCost: fmtU(usdt),
        totalUsdt: fmtU(BigInt(order.payload?.totalUsdtUnits || (usdt + fee).toString())),
      };
    }
    return {
      ...base, grossUsdt: fmtU(usdt),
      netUsdt: fmtU(BigInt(order.payload?.netUsdtUnits || (usdt - fee).toString())),
    };
  }

  // 报价（只读）：side=buy 传 USDT 数量；side=sell 传 SVX 数量
  function quote({ side, zone = 'alpha', amount }) {
    assertZone(zone);
    const price = at.getPriceUsdtUnits();
    if (price <= 0n) throw new Error('当前价格无效，暂不能交易');
    const priceStr = fmtU(price);
    if (side === 'buy') {
      const usdt = at.parseUsdt(amount, '支付 USDT 数量');
      if (usdt <= 0n) throw new Error('支付 USDT 数量必须大于 0');
      const aOut = at.usdtToA(usdt, price);
      if (aOut <= 0n) throw new Error('购买数量过小，请增加 USDT 数量');
      const fee = usdt * BUY_FEE_BPS / BPS;
      const total = usdt + fee;
      return {
        side, zone:'alpha', zoneLabel:'现货', priceUsdt: priceStr,
        usdtIn: fmtU(usdt), aOut: fmtA(aOut), usdtCost: fmtU(usdt),
        feeUsdt: fmtU(fee), totalUsdt: fmtU(total),
        feeRateBps: Number(BUY_FEE_BPS), feePct: '0%',
        hint: `按现价 $${priceStr}：${fmtU(usdt)} USDT 买入 ${fmtA(aOut)} SVX，买入 0 手续费`,
      };
    }
    if (side !== 'sell') throw new Error('交易方向无效');
    const a = at.parseA(amount, '卖出 SVX 数量');
    if (a < MIN_SELL_A) throw new Error('SVX 卖出最低 1 个起');
    const gross = at.aToUsdt(a, price);
    const feeA = a * SELL_FEE_BPS / BPS;
    const net = gross;
    return {
      side, zone:'alpha', priceUsdt: priceStr,
      aIn: fmtA(a), grossUsdt: fmtU(gross), feeSvx: fmtA(feeA), feeUsdt: '0', usdtOut: fmtU(net),
      feeRateBps: Number(SELL_FEE_BPS), feePct: '5%',
      hint: `按现价 $${priceStr}：卖出 ${fmtA(a)} SVX 得 ${fmtU(gross)} USDT，扣 5% 手续费 ${fmtA(feeA)} SVX（全额销毁），实收 ${fmtU(net)} USDT`,
    };
  }

  // 买入：扣 USDT（0 手续费）→ 平台归集 → 币进主 SVX 余额
  function buy({ wallet, zone = 'alpha', usdtAmount, requestId }) {
    wallet = String(wallet || '').toLowerCase();
    assertZone(zone);
    const reqId = String(requestId || '').trim();
    if (!reqId) throw new Error('缺少请求编号');
    const usdt = at.parseUsdt(usdtAmount, '支付 USDT 数量');
    const dup = db.getATokenZoneOrder(wallet, reqId);
    if (dup) return replay(dup, 'buy', usdt);

    if (usdt <= 0n) throw new Error('支付 USDT 数量必须大于 0');
    const price = at.getPriceUsdtUnits();
    if (price <= 0n) throw new Error('当前价格无效，暂不能买入');
    const aOut = at.usdtToA(usdt, price);
    if (aOut <= 0n) throw new Error('购买数量过小，请增加 USDT 数量');
    const fee = usdt * BUY_FEE_BPS / BPS;
    const total = usdt + fee;
    if (at.balanceUsdt(wallet) < total) {
      throw new Error(`USDT 可用余额不足：需 ${fmtU(total)} USDT`);
    }

    const now = clock();
    const orderId = makeId('azo');
    at.debitUsdt(wallet, total);
    try { at.creditUsdt(ZONE_TREASURY_WALLET, usdt); }
    catch (e) {
      try { at.creditUsdt(wallet, total); } catch (e2) { console.error(`[买入] ${wallet} 退款失败:`, e2?.message || e2); }
      throw e;
    }
    const inserted = db.insertATokenZoneOrder({
      id: orderId, wallet, side: 'buy', zone: 'alpha', requestId: reqId,
      usdtUnits: usdt.toString(), aUnits: aOut.toString(), feeUnits: '0',
      status: 'filled', createdAt: now,
      payload: { purpose: 'alpha', priceUsdtUnits: price.toString(), feeAsset: 'USDT', totalUsdtUnits: total.toString() },
    });
    if (!inserted) {
      try { at.debitUsdt(ZONE_TREASURY_WALLET, usdt); at.creditUsdt(wallet, total); }
      catch (e) { console.error(`[买入] ${wallet} 重复请求回吐失败:`, e?.message || e); }
      const again = db.getATokenZoneOrder(wallet, reqId);
      if (again) return replay(again, 'buy', usdt);
      throw new Error('买入请求冲突，请稍后重试');
    }
    try {
      // 常规现货：成交币直接进入主 SVX 余额，可立即卖出或提现
      at.creditA(wallet, aOut);
    } catch (e) {
      try { at.debitUsdt(ZONE_TREASURY_WALLET, usdt); at.creditUsdt(wallet, total); } catch (e2) { console.error(`[买入] ${wallet} 入账失败回滚异常:`, e2?.message || e2); }
      throw e;
    }
    try { at.addVolume(aOut, usdt); } catch { /* 成交量统计失败不影响成交 */ }
    return present(db.getATokenZoneOrder(wallet, reqId));
  }

  // 卖出：扣 SVX 币 → 5% 手续费 SVX 全额销毁 → 净额 USDT 到账
  function sell({ wallet, aixAmount, requestId }) {
    wallet = String(wallet || '').toLowerCase();
    const reqId = String(requestId || '').trim();
    if (!reqId) throw new Error('缺少请求编号');
    const a = at.parseA(aixAmount, '卖出 SVX 数量');
    const dup = db.getATokenZoneOrder(wallet, reqId);
    if (dup) return replay(dup, 'sell', a);

    if (a < MIN_SELL_A) throw new Error('SVX 卖出最低 1 个起');
    const price = at.getPriceUsdtUnits();
    if (price <= 0n) throw new Error('当前价格无效，暂不能卖出');
    if (at.balanceA(wallet) < a) {
      throw new Error(`SVX 可用余额不足：当前 ${fmtA(at.balanceA(wallet))} SVX`);
    }
    const gross = at.aToUsdt(a, price);
    const feeA = a * SELL_FEE_BPS / BPS;
    const net = gross;
    const now = clock();
    const orderId = makeId('azo');

    at.debitA(wallet, a);
    let treasuryPaid = false;
    try {
      at.debitUsdt(ZONE_TREASURY_WALLET, gross); treasuryPaid = true;
      at.creditUsdt(wallet, net);
    } catch (e) {
      try {
        at.creditA(wallet, a);
        if (treasuryPaid) at.creditUsdt(ZONE_TREASURY_WALLET, gross);
      } catch (e2) { console.error(`[卖出] ${wallet} 回滚失败:`, e2?.message || e2); }
      throw e;
    }
    const inserted = db.insertATokenZoneOrder({
      id: orderId, wallet, side: 'sell', zone: 'alpha', requestId: reqId,
      usdtUnits: gross.toString(), aUnits: a.toString(), feeUnits: feeA.toString(),
      status: 'filled', createdAt: now,
      payload: {
        priceUsdtUnits: price.toString(), feeAsset: 'SVX',
        netUsdtUnits: net.toString(), treasuryPaid,
      },
    });
    if (!inserted) {
      try {
        at.creditA(wallet, a);
        at.debitUsdt(wallet, net);
        if (treasuryPaid) at.creditUsdt(ZONE_TREASURY_WALLET, gross);
      } catch (e) { console.error(`[卖出] ${wallet} 重复请求回滚失败:`, e?.message || e); }
      const again = db.getATokenZoneOrder(wallet, reqId);
      if (again) return replay(again, 'sell', a);
      throw new Error('卖出请求冲突，请稍后重试');
    }
    if (feeA > 0n) {
      try { at.burn(feeA, 'trade_fee', '卖出交易手续费全额销毁'); } catch (e) { throw e; }
    }
    try { at.addVolume(a, gross); } catch { /* 成交量统计失败不影响成交 */ }
    return present(db.getATokenZoneOrder(wallet, reqId));
  }

  function history(wallet, limit = 50) {
    return db.listATokenZoneOrders(wallet, limit).map(order => present(order));
  }

  return { quote, buy:args=>at.transaction(()=>buy(args)), sell:args=>at.transaction(()=>sell(args)), history, ZONE_TREASURY_WALLET };
}
