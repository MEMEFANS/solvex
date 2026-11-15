import assert from 'node:assert/strict';
import {createPoolFixture,A,user} from './fixtures/funds-pools.mjs';
const f=createPoolFixture(),DAY=86400000;
const child=user(1),parent=user(2),newUser=user(3);
const gift={wallet:child,type:'copper',coins:'1000',quantity:3,reason:'活动赠送',requestId:'gift_copper_batch'};
const alpha=w=>BigInt(f.db.getATokenZoneBalance(w,'alpha').units);
const count=table=>Number(f.db.db.prepare('SELECT COUNT(*) n FROM '+table).get().n);
const tables=['a_token_nodes','a_token_zone_entries','a_token_team_perf_events','audit_log','a_token_team_rewards'];
const snapshot=()=>tables.map(count);
try {
  for(const headers of [{},{cookie:'operator'},{'x-wallet-admin-token':'wrong'},{'x-wallet-admin-token':f.token,origin:'https://evil.test'}]) {
    const r=await f.request(gift,{headers});assert.equal(r.status,headers.origin?403:401);
  }
  assert.equal(f.reads,0);assert.equal(count('a_token_nodes'),0);
  const config=(await f.request()).payload;
  assert.deepEqual(config.plans.map(p=>[p.type,p.minCoins,p.ratePct]),[['copper','1000',25],['silver','2000',45],['gold','10000',55]]);
  for(const change of [{type:'miner'},{coins:'999'},{coins:'1000.1'},{coins:'1e3'},
    {quantity:0},{quantity:-1},{quantity:1.2},{quantity:'1e3'},{wallet:'bad'},{requestId:''},{reason:''},
    {type:'silver',coins:'1999'},{type:'gold',coins:'9999'}]) {
    const before=snapshot();assert.equal((await f.request({...gift,...change})).status,400,JSON.stringify(change));assert.deepEqual(snapshot(),before);
  }
  console.log('PASS pool grant authorization, tier boundaries, integer/count validation, no side effects');
  f.wallet.ensureUser(child);f.wallet.ensureUser(parent);
  f.referrals.ensure(child,f.referrals.ensure(parent).code);
  f.db.creditATokenZone({wallet:child,zone:'alpha',units:A(77).toString(),bizType:'fixture',refId:'seed',createdAt:f.now});
  const first=await f.request(gift);assert.equal(first.status,200,JSON.stringify(first.payload));
  assert.equal(first.payload.grant.nodeIds.length,3);assert.equal(new Set(first.payload.grant.nodeIds).size,3);
  assert.equal(first.payload.grant.totalPrincipal,'3000.0');assert.equal(first.payload.grant.totalInterest,'750.0');
  assert.equal(alpha(child),A(77));assert.equal(f.wallet.balanceUnits(child,'USDT'),0n);assert.equal(f.wallet.balanceUnits(child,'A'),0n);
  assert.equal(f.db.sumATokenTeamPerfUnits(parent,'node'),A(3000).toString());
  const entries=f.db.db.prepare("SELECT units,direction FROM a_token_zone_entries WHERE biz_type IN ('funds_pool_grant','node_open')").all();
  assert.equal(entries.length,6);assert.equal(entries.reduce((sum,r)=>sum+BigInt(r.units)*(r.direction==='in'?1n:-1n),0n),0n);
  for(const id of first.payload.grant.nodeIds){const node=f.db.getATokenNode(id);assert.equal(node.source,'admin_grant');assert.equal(node.status,'active');assert.equal(node.expiresAt-node.startedAt,30*DAY);}
  for(const [type,coins] of [['silver','2000'],['gold','10000']]){
    const r=await f.request({...gift,type,coins,quantity:1,requestId:'gift_'+type});assert.equal(r.status,200);assert.equal(r.payload.grant.ratePct,type==='silver'?45:55);
  }
  const beforeRetry=snapshot();assert.equal((await f.request(gift)).payload.idempotent,true);assert.deepEqual(snapshot(),beforeRetry);
  for(const change of [{wallet:parent},{type:'silver',coins:'2000'},{coins:'1500'},{quantity:4},{reason:'其他赠送'}])assert.equal((await f.request({...gift,...change})).status,409);
  assert.deepEqual(snapshot(),beforeRetry);
  f.reopen();assert.equal((await f.request(gift)).payload.idempotent,true);assert.deepEqual(snapshot(),beforeRetry);
  assert.equal((await f.request()).payload.items.length,3);
  console.log('PASS exact batch accounting, normal pool records, audit history and persistent idempotence');
  const original=f.db.upsertATokenNodeRow;let writes=0;
  f.db.upsertATokenNodeRow=node=>{if(++writes===3)throw Error('injected second pool failure');return original(node);};
  assert.equal((await f.request({...gift,requestId:'gift_failure_mid_batch'})).status,400);
  f.db.upsertATokenNodeRow=original;assert.deepEqual(snapshot(),beforeRetry);assert.equal(alpha(child),A(77));
  assert.equal(f.db.getSetting('pool_grant:gift_failure_mid_batch'),null);
  f.db.db.exec("CREATE TEMP TRIGGER fail_pool_audit BEFORE INSERT ON audit_log WHEN NEW.event_type='funds_pool_grant' BEGIN SELECT RAISE(ABORT,'isolated audit failure'); END");
  assert.equal((await f.request({...gift,wallet:newUser,requestId:'gift_failure_audit'})).status,400);
  assert.deepEqual(snapshot(),beforeRetry);assert.equal(alpha(newUser),0n);assert.equal(f.db.getSetting('pool_grant:gift_failure_audit'),null);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM wallet_users WHERE address=?').get(newUser).n,0);
  f.db.db.exec('DROP TRIGGER fail_pool_audit');
  const retry=await f.request({...gift,wallet:newUser,requestId:'gift_failure_audit'});assert.equal(retry.status,200,JSON.stringify(retry.payload));
  assert.throws(()=>f.nodes.open(user(4),'1000',{source:'admin_grant',quantity:100}),/余额不足/);
  console.log('PASS mid-batch/audit rollback, new-user rollback, safe retry and paid-pool balance enforcement');
  // Gifted parent pools are eligible, but commission requires the child's actual claim.
  assert.equal((await f.request({...gift,wallet:parent,quantity:1,requestId:'gift_parent_eligible'})).status,200);
  assert.equal(count('a_token_team_rewards'),0);
  f.now=Math.floor(f.now/DAY)*DAY+DAY;f.nodes.processAll();assert.equal(count('a_token_team_rewards'),0);
  const interest=f.pending.list(child).find(r=>r.periodKey.startsWith('interest_'));
  f.pending.claim(child,interest.id);assert.equal(count('a_token_team_rewards'),1);
  const team=f.pending.list(parent).find(r=>r.bizType==='team');assert.equal(team.expiresAt,f.now+DAY);
  f.now=team.expiresAt;assert.throws(()=>f.pending.claim(parent,team.id),/过期/);
  f.now=first.payload.grant.expiresAt+DAY;f.nodes.processAll();
  const principal=f.pending.list(child,'pending',500).find(r=>r.periodKey==='principal');assert(principal);
  const before=alpha(child),rewards=count('a_token_team_rewards');f.pending.claim(child,principal.id);
  assert.equal(alpha(child)-before,BigInt(principal.amountUnits));assert.equal(count('a_token_team_rewards'),rewards);
  console.log('PASS gifted pool daily interest, claim-triggered team rewards, 24h expiry and maturity principal');
} finally {f.close();}
