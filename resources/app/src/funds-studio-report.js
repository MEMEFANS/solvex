import { formatUnits } from 'ethers';

const PAGE_SIZE = 50;
const DAY_MS = 86_400_000;
const addressPattern = /^0x[a-f0-9]{40}$/i;
const asAmount = (units, decimals) => formatUnits(units, decimals).replace(/\.0$/, '');
const emptyPools = () => ({ count:0n, principal:0n, activeCount:0n, activePrincipal:0n });
const emptyStats = () => ({ depositCount:0, usdt:0n, self:emptyPools(), gift:emptyPools() });
const presentPools = p => ({ count:String(p.count), principalSvx:asAmount(p.principal,18), activeCount:String(p.activeCount), activePrincipalSvx:asAmount(p.activePrincipal,18) });
const presentStats = s => ({ depositCount:s.depositCount, depositUsdt:asAmount(s.usdt,6), self:presentPools(s.self), gift:presentPools(s.gift) });
const tiers = new Map([[2500,'copper'],[4500,'silver'],[5500,'gold']]);

function dateBoundary(value) {
  if (!value) return null;
  const utc = Date.parse(value + 'T00:00:00.000Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(utc) || new Date(utc).toISOString().slice(0,10) !== value)
    throw new Error('日期格式不正确');
  return utc - 8 * 60 * 60 * 1000;
}
function pagination(page, count) {
  return { page, pageSize:PAGE_SIZE, hasPrevious:page>1, hasNext:count>PAGE_SIZE };
}
function addPool(target, quantity, principal, active) {
  target.count += quantity;
  target.principal += principal;
  if (active) { target.activeCount += quantity; target.activePrincipal += principal; }
}
function poolInfo(row, now) {
  const gifted = row.source === 'admin_grant' || row.id.startsWith('atn_gift_');
  // positionQuantity represents this row; grantQuantity can repeat across many rows.
  const count = gifted && /^[1-9]\d*$/.test(row.position_quantity || '') ? BigInt(row.position_quantity) : 1n;
  const status = row.status === 'active' && row.expires_at <= now ? 'expired' : row.status;
  return { gifted, count, status, type:row.grant_type || tiers.get(row.yield_bps) || '' };
}
export function queryStudioReport(db, search, now=Date.now()) {
  const wallet=(search.get('wallet')||'').trim().toLowerCase();
  const scope=search.get('scope')||'team';
  const view=search.get('view')||'members';
  const member=(search.get('member')||'').trim().toLowerCase();
  const page=Number(search.get('page')||1);
  if (!addressPattern.test(wallet) || (member && !addressPattern.test(member))) throw new Error('请输入有效的钱包地址');
  if (!['team','wallet'].includes(scope) || !['members','deposits','pools'].includes(view)) throw new Error('查询范围无效');
  if (!Number.isSafeInteger(page) || page<1 || page>1_000_000) throw new Error('页码无效');
  const from=dateBoundary(search.get('from')), through=dateBoundary(search.get('to'));
  if (from!==null && through!==null && from>through) throw new Error('开始日期不能晚于结束日期');
  const begin=from??Number.MIN_SAFE_INTEGER, end=through===null?Number.MAX_SAFE_INTEGER:through+DAY_MS;
  const offset=(page-1)*PAGE_SIZE;
  const cte=`WITH RECURSIVE studio(wallet) AS (
    SELECT lower(address) FROM wallet_users WHERE address=?
    ${scope==='team'?'UNION SELECT lower(r.wallet) FROM studio s JOIN platform_referral_links r ON r.referrer_wallet=s.wallet':''}
  )`;
  const members=`${cte} SELECT wallet FROM studio`;
  const deposits=` FROM studio s JOIN deposits d ON d.wallet=s.wallet
    WHERE d.status='confirmed' AND d.asset='USDT' AND d.confirmed_at>=? AND d.confirmed_at<?
      AND length(d.tx_hash)=66 AND lower(substr(d.tx_hash,1,2))='0x' AND lower(substr(d.tx_hash,3)) NOT GLOB '*[^0-9a-f]*'
      AND d.amount_units NOT GLOB '*[^0-9]*' AND ltrim(d.amount_units,'0')<>''`;
  const poolFields=`n.id,n.wallet,n.principal_units,n.yield_bps,n.started_at,n.expires_at,n.status,
    json_extract(CASE WHEN json_valid(n.payload_json) THEN n.payload_json ELSE '{}' END,'$.source') AS source,
    json_extract(CASE WHEN json_valid(n.payload_json) THEN n.payload_json ELSE '{}' END,'$.grantType') AS grant_type,
    json_extract(CASE WHEN json_valid(n.payload_json) THEN n.payload_json ELSE '{}' END,'$.positionQuantity') AS position_quantity`;
  const pools=` FROM studio s JOIN a_token_nodes n ON n.wallet=s.wallet
    WHERE n.started_at>=? AND n.started_at<? AND n.status IN ('active','completed')
      AND n.principal_units NOT GLOB '*[^0-9]*' AND ltrim(n.principal_units,'0')<>''`;
  const found=Boolean(db.prepare('SELECT 1 FROM wallet_users WHERE address=?').get(wallet));
  const result={ wallet, scope, view, member, found, items:[] };
  if (view==='deposits') {
    const rows=db.prepare(`${cte} SELECT d.wallet,d.amount_units,d.network,d.tx_hash,d.confirmed_at${deposits}
      AND (?='' OR s.wallet=?) ORDER BY d.confirmed_at DESC,d.id DESC LIMIT ? OFFSET ?`)
      .all(wallet,begin,end,member,member,PAGE_SIZE+1,offset);
    result.items=rows.slice(0,PAGE_SIZE).map(r=>({ wallet:r.wallet, amountUsdt:asAmount(r.amount_units,6), network:r.network, txHash:r.tx_hash, confirmedAt:r.confirmed_at }));
    return { ...result, ...pagination(page,rows.length) };
  }
  if (view==='pools') {
    const rows=db.prepare(`${cte} SELECT ${poolFields}${pools}
      AND (?='' OR s.wallet=?) ORDER BY n.started_at DESC,n.id DESC LIMIT ? OFFSET ?`)
      .all(wallet,begin,end,member,member,PAGE_SIZE+1,offset);
    result.items=rows.slice(0,PAGE_SIZE).map(r=>{
      const info=poolInfo(r,now);
      return { id:r.id, wallet:r.wallet, type:info.type, source:info.gifted?'gift':'self', quantity:String(info.count), principalSvx:asAmount(r.principal_units,18), status:info.status, startedAt:r.started_at, expiresAt:r.expires_at };
    });
    return { ...result, ...pagination(page,rows.length) };
  }
  const wallets=new Map(db.prepare(members).all(wallet).map(r=>[r.wallet,emptyStats()]));
  const total=emptyStats();
  for (const r of db.prepare(`${cte} SELECT s.wallet,d.amount_units${deposits}`).iterate(wallet,begin,end)) {
    const units=BigInt(r.amount_units), stats=wallets.get(r.wallet);
    stats.depositCount++; stats.usdt+=units;
    total.depositCount++; total.usdt+=units;
  }
  for (const r of db.prepare(`${cte} SELECT ${poolFields},s.wallet AS member_wallet${pools}`).iterate(wallet,begin,end)) {
    const {gifted,count,status}=poolInfo(r,now), type=gifted?'gift':'self', units=BigInt(r.principal_units);
    addPool(wallets.get(r.member_wallet)[type],count,units,status==='active');
    addPool(total[type],count,units,status==='active');
  }
  const sorted=[...wallets].sort(([a,x],[b,y])=>a===b?0:a===wallet?-1:b===wallet?1:x.usdt===y.usdt?a.localeCompare(b):x.usdt>y.usdt?-1:1);
  result.items=sorted.slice(offset,offset+PAGE_SIZE).map(([address,stats])=>({wallet:address,...presentStats(stats)}));
  result.summary={ wallets:wallets.size, depositingWallets:sorted.filter(([,stats])=>stats.depositCount>0).length, ...presentStats(total) };
  return { ...result, ...pagination(page,Math.max(0,sorted.length-offset)) };
}
