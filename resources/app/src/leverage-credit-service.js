// 体验额度账户：存入代币获得 10 倍 USDT 交易额度，只能提盈利。
// 第一阶段仅做账户模型、后台手动发放与提现锁定，不改交易引擎。
// 所有金额均以整数单位字符串（USDT 6 位小数）计算，避免浮点误差。

const DECIMALS = 6;
const SCALE = 10n ** BigInt(DECIMALS);
const CREDIT_MULTIPLIER = 10n;
// 余额跌破「额度 / 10」即视为亏掉 90% 额度，触发强平
const LIQUIDATION_DIVISOR = 10n;

function formatUsdt(units) {
  const value = BigInt(units ?? '0');
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SCALE;
  const fraction = String(abs % SCALE).padStart(DECIMALS, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

// 接受 "100" / "100.5" 形式的 USDT，返回 6 位小数整数单位
function parseUsdt(value, label = '金额') {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) throw new Error(`${label}格式不正确`);
  const [whole, fraction = ''] = text.split('.');
  const units = BigInt(whole) * SCALE + BigInt(fraction.padEnd(DECIMALS, '0'));
  if (units <= 0n) throw new Error(`${label}必须大于 0`);
  return units;
}

function normalizeWallet(wallet) {
  const key = String(wallet || '').trim();
  if (!key) throw new Error('钱包地址不能为空');
  return key.toLowerCase();
}

export function createLeverageCreditService({ database, walletService, platformService: initialPlatformService, clock } = {}) {
  if (!database) throw new Error('体验额度服务缺少 database 依赖');
  let platformService = initialPlatformService || null;

  const now = () => {
    const value = typeof clock === 'function' ? clock() : Date.now();
    return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : Date.now();
  };

  function setPlatformService(service) {
    platformService = service || null;
  }

  // 读取用户当前 USDT 余额（整数单位）；账户不存在/读取失败时按 0 处理，避免中断扫描。
  function readUsdtUnits(wallet) {
    try { return BigInt(walletService?.balanceUnits?.(wallet, 'USDT') || 0); } catch { return 0n; }
  }

  // 额度资金变动统一走钱包服务：直接改 USDT 余额并写带 bizType 的流水。
  function moveBalance({ wallet, amountUnits, bizType, refId, note }) {
    if (!walletService || typeof walletService.applyLeverageCredit !== 'function') {
      throw new Error('钱包服务不支持额度资金变动');
    }
    return walletService.applyLeverageCredit({ wallet, amountUnits, bizType, refId, note });
  }

  function present(row) {
    if (!row) return null;
    const credit = BigInt(row.creditLimitUnits || '0');
    const equity = BigInt(row.equityUnits || '0');
    return {
      id: row.id,
      wallet: row.wallet,
      tokenMint: row.tokenMint || '',
      depositedUnits: String(row.depositedUnits || '0'),
      depositValue: formatUsdt(row.depositValueUnits || '0'),
      creditLimit: formatUsdt(credit),
      equity: formatUsdt(equity),
      pnl: formatUsdt(equity - credit),
      status: row.status,
      note: row.note || '',
      createdAt: Number(row.createdAt) || 0,
      updatedAt: Number(row.updatedAt) || 0,
      // 原始整数单位：供提现锁定等内部计算使用
      creditLimitUnits: credit.toString(),
      equityUnits: equity.toString(),
    };
  }

  // 管理员手动开额度：credit_limit = usdtValue × 10，equity 初始等于 credit_limit。
  // 额度直接注入用户 USDT 余额（现有交易引擎无需改动），流水 bizType=leverage_credit_grant；
  // refId 使用账户 id，保证同一账户只注入一次。
  function grant({ wallet, usdtValue, tokenMint = '', depositedUnits = '0', note = '' } = {}) {
    const key = normalizeWallet(wallet);
    const depositValueUnits = parseUsdt(usdtValue, '额度价值');
    if (database.getActiveLeverageAccount(key)) throw new Error('该用户已有生效中的额度账户');
    const deposited = /^\d+$/.test(String(depositedUnits ?? '')) ? String(depositedUnits) : '0';
    const creditLimitUnits = depositValueUnits * CREDIT_MULTIPLIER;
    const at = now();
    let account = null;
    try {
      account = database.insertLeverageAccount({
        id: `lvg_${at.toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
        wallet: key,
        tokenMint: String(tokenMint || ''),
        depositedUnits: deposited,
        depositValueUnits: depositValueUnits.toString(),
        creditLimitUnits: creditLimitUnits.toString(),
        equityUnits: creditLimitUnits.toString(),
        status: 'active',
        note: String(note || '').slice(0, 500),
        createdAt: at,
        updatedAt: at,
      });
      moveBalance({
        wallet: key,
        amountUnits: creditLimitUnits.toString(),
        bizType: 'leverage_credit_grant',
        refId: account.id,
        note: '体验额度发放',
      });
      return present(account);
    } catch (error) {
      // 注入失败时关闭刚创建的账户，允许管理员修正后重试
      if (account) {
        try {
          database.updateLeverageAccount(account.id, {
            status: 'closed',
            note: `发放失败：${error?.message || error}`.slice(0, 500),
            updatedAt: now(),
          });
        } catch { /* 忽略回滚失败，保留原始错误 */ }
      }
      throw error;
    }
  }

  // 返回该钱包的额度账户：优先生效中的账户，否则最近一条（含已关闭）
  function get(wallet) {
    const key = normalizeWallet(wallet);
    return present(database.getActiveLeverageAccount(key) || database.getLatestLeverageAccount(key));
  }

  // 前端/提现校验用摘要：无生效账户时 hasAccount=false
  function summary(wallet) {
    const key = normalizeWallet(wallet);
    const row = database.getActiveLeverageAccount(key);
    if (!row) {
      return {
        hasAccount: false,
        creditLimit: formatUsdt(0n),
        equity: formatUsdt(0n),
        pnl: formatUsdt(0n),
        withdrawableExtra: formatUsdt(0n),
        availableCredit: formatUsdt(0n),
        availableCreditUnits: '0',
        liquidationBalance: formatUsdt(0n),
        liquidationPriceHint: '',
        status: 'none',
        creditLimitUnits: '0',
        equityUnits: '0',
      };
    }
    const credit = BigInt(row.creditLimitUnits || '0');
    const equity = BigInt(row.equityUnits || '0');
    const pnl = equity - credit;
    // 剩余可用额度 = min(额度, 当前 USDT 余额)；余额低于额度说明已产生亏损
    const balance = readUsdtUnits(key);
    const available = balance < credit ? balance : credit;
    const liquidationBalance = credit / LIQUIDATION_DIVISOR;
    return {
      hasAccount: true,
      creditLimit: formatUsdt(credit),
      equity: formatUsdt(equity),
      pnl: formatUsdt(pnl),
      // 只能提取超出额度的盈利部分
      withdrawableExtra: formatUsdt(pnl > 0n ? pnl : 0n),
      availableCredit: formatUsdt(available),
      availableCreditUnits: available.toString(),
      liquidationBalance: formatUsdt(liquidationBalance),
      liquidationPriceHint: `USDT 余额 ≤ ${formatUsdt(liquidationBalance)} 时触发强平`,
      status: row.status,
      creditLimitUnits: credit.toString(),
      equityUnits: equity.toString(),
    };
  }

  function list({ status = '', limit = 200 } = {}) {
    return database.listLeverageAccounts({ status: String(status || ''), limit }).map(present);
  }

  // 调整权益：equityUnits 为 USDT 6 位小数整数单位字符串。
  // 余额按权益差额同步修正（可正可负），流水 bizType=leverage_credit_adjust。
  function adjustEquity({ id, equityUnits, note } = {}) {
    const current = database.getLeverageAccountById(String(id || ''));
    if (!current) throw new Error('额度账户不存在');
    if (current.status !== 'active') throw new Error('额度账户已结束，无法调整权益');
    const text = String(equityUnits ?? '').trim();
    if (!/^\d+$/.test(text)) throw new Error('权益金额格式不正确');
    const nextEquity = BigInt(text);
    const delta = nextEquity - BigInt(current.equityUnits || '0');
    if (delta !== 0n) {
      const balance = readUsdtUnits(current.wallet);
      const magnitude = delta < 0n ? -delta : delta;
      // 扣减不超过当前余额，避免余额被扣成负数
      const amount = delta < 0n && magnitude > balance ? balance : magnitude;
      if (amount > 0n) {
        moveBalance({
          wallet: current.wallet,
          amountUnits: (delta > 0n ? amount : -amount).toString(),
          bizType: 'leverage_credit_adjust',
          refId: `${current.id}_adj_${now()}_${Math.random().toString(36).slice(2, 8)}`,
          note: String(note || '体验额度权益调整'),
        });
      }
    }
    const updated = database.updateLeverageAccount(current.id, {
      equityUnits: nextEquity.toString(),
      ...(note !== undefined ? { note: String(note || '').slice(0, 500) } : {}),
      updatedAt: now(),
    });
    return present(updated);
  }

  // 关闭账户：从余额扣回 min(剩余额度, 当前余额)，流水 bizType=leverage_credit_close。
  function close({ id } = {}) {
    const current = database.getLeverageAccountById(String(id || ''));
    if (!current) throw new Error('额度账户不存在');
    if (current.status !== 'active') return present(current);
    const credit = BigInt(current.creditLimitUnits || '0');
    const balance = readUsdtUnits(current.wallet);
    const deduct = credit < balance ? credit : balance;
    if (deduct > 0n) {
      moveBalance({
        wallet: current.wallet,
        amountUnits: (-deduct).toString(),
        bizType: 'leverage_credit_close',
        refId: `${current.id}_close`,
        note: '体验额度关闭扣回',
      });
    }
    return present(database.updateLeverageAccount(current.id, { equityUnits: '0', status: 'closed', updatedAt: now() }));
  }

  function liquidate({ id } = {}) {
    const current = database.getLeverageAccountById(String(id || ''));
    if (!current) throw new Error('额度账户不存在');
    return present(database.updateLeverageAccount(current.id, { equityUnits: '0', status: 'liquidated', updatedAt: now() }));
  }

  // 强平扫描：余额 ≤ 额度/10 触发
  // 1) 强制平掉全部永续持仓（reduceOnly 市价全平） 2) 余额清零 3) 账户置为 liquidated 4) 写审计日志
  function scanLiquidation({ markPrices = {} } = {}) {
    const results = [];
    const accounts = database.listLeverageAccounts({ status: 'active', limit: 1000 });
    for (const row of accounts) {
      try {
        const credit = BigInt(row.creditLimitUnits || '0');
        const threshold = credit / LIQUIDATION_DIVISOR;
        const balanceBefore = readUsdtUnits(row.wallet);
        if (balanceBefore > threshold) continue;
        const at = now();
        const closedPositions = [];
        let closeFailed = false;
        if (platformService?.perpPositions && platformService?.perpTrade) {
          let positions = [];
          try { positions = platformService.perpPositions(row.wallet) || []; }
          catch (error) { console.warn('[体验额度] 读取持仓失败', row.wallet, error?.message || error); }
          for (const pos of positions) {
            try {
              const mark = Number(markPrices?.[pos.symbol]);
              const fallback = Number(pos.entryPrice);
              // 平台价格精度 6 位；极小价格四舍五入后为 0 时退回开仓价，保证能平仓
              let price = mark > 0 ? Number(mark.toFixed(6)) : 0;
              if (!(price > 0)) price = fallback;
              if (!(price > 0)) {
                closeFailed = true;
                console.warn('[体验额度] 缺少平仓价，跳过持仓', row.wallet, pos.symbol);
                continue;
              }
              platformService.perpTrade(row.wallet, {
                symbol: pos.symbol,
                side: pos.side,
                size: pos.size,
                price,
                leverage: pos.leverage,
                marginMode: pos.marginMode,
                reduceOnly: true,
              });
              closedPositions.push(pos.symbol);
            } catch (error) {
              closeFailed = true;
              console.warn('[体验额度] 强制平仓失败', row.wallet, pos.symbol, error?.message || error);
            }
          }
        }
        // 仍有持仓未平掉时不清零、不置强平状态，下一轮扫描重试，避免留下裸露持仓
        if (closeFailed) {
          console.warn('[体验额度] 存在未平持仓，本轮跳过清零，稍后重试', row.wallet);
          continue;
        }
        // 平仓后再读一次余额，把 USDT 清零
        const balanceAfter = readUsdtUnits(row.wallet);
        let cleared = 0n;
        if (balanceAfter > 0n) {
          moveBalance({
            wallet: row.wallet,
            amountUnits: (-balanceAfter).toString(),
            bizType: 'leverage_liquidation',
            refId: `${row.id}_liq_${at}_${Math.random().toString(36).slice(2, 8)}`,
            note: '体验额度强平清零',
          });
          cleared = balanceAfter;
        }
        const updated = database.updateLeverageAccount(row.id, { equityUnits: '0', status: 'liquidated', updatedAt: at });
        try {
          database.db?.prepare('INSERT INTO audit_log(event_id,address,event_type,created_at,payload_json) VALUES(?,?,?,?,?)')
            .run(
              `lvg_liq_${row.id}_${at}_${Math.random().toString(36).slice(2, 8)}`,
              row.wallet,
              'leverage_liquidation',
              at,
              JSON.stringify({
                accountId: row.id,
                creditLimitUnits: credit.toString(),
                balanceBefore: balanceBefore.toString(),
                balanceCleared: cleared.toString(),
                closedPositions,
              }),
            );
        } catch (error) {
          console.warn('[体验额度] 审计日志写入失败', row.wallet, error?.message || error);
        }
        console.warn('[体验额度] 已强平', row.wallet, `余额 ${formatUsdt(balanceBefore)} → 0`);
        results.push({
          id: row.id,
          wallet: row.wallet,
          balanceBefore: formatUsdt(balanceBefore),
          cleared: formatUsdt(cleared),
          closedPositions,
          account: present(updated),
        });
      } catch (error) {
        // 单个账户异常不能中断整轮扫描，更不能拖垮进程
        console.warn('[体验额度] 强平扫描失败', row.wallet, error?.message || error);
      }
    }
    return results;
  }

  return { grant, get, summary, list, adjustEquity, close, liquidate, scanLiquidation, setPlatformService };
}
