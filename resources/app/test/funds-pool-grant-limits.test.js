import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createPoolFixture,A,user} from './fixtures/funds-pools.mjs';
const app=process.env.POOL_TEST_APP||path.resolve(import.meta.dirname,'..');
const {createATokenApi}=await import(pathToFileURL(path.join(app,'src/a-token-api.js')).href);
const f=createPoolFixture(),recipient=user(21),parent=user(22),DAY=86400000;
const gift={wallet:recipient,type:'copper',coins:'5000',quantity:'101',reason:'不限量赠送测试',requestId:'unlimited_copper_101'};
const alpha=()=>BigInt(f.db.getATokenZoneBalance(recipient,'alpha').units);
try{
 f.wallet.ensureUser(recipient);f.wallet.ensureUser(parent);f.referrals.ensure(recipient,f.referrals.ensure(parent).code);
 f.db.creditATokenZone({wallet:recipient,zone:'alpha',units:A(50000).toString(),bizType:'fixture',refId:'funding',createdAt:f.now});
 const config=(await f.request()).payload;assert.equal(config.maxQuantity,null);assert.equal(config.maxTotalCoins,null);assert(config.plans.every(p=>p.maxCoinsExclusive===null));
 if(config.schemaVersion===2){
  const legacy=(await f.request(undefined,{headers:{'x-wallet-admin-token':f.token}})).payload;
  assert.equal(legacy.unlimited,true);assert.equal(legacy.maxQuantity,999);assert.equal(BigInt(legacy.maxTotalCoins),9999999999n*999n);
  assert(legacy.plans.every(p=>p.maxCoinsExclusive===null));
 }
 const before=alpha(),first=await f.request(gift);assert.equal(first.status,200,JSON.stringify(first.payload));const g=first.payload.grant;
 assert.equal(g.quantity,101);assert.equal(g.ratePct,25);assert.equal(g.totalPrincipal,'505000.0');assert.equal(g.totalInterest,'126250.0');assert.equal(g.nodeIds.length,1);assert.equal(alpha(),before);
 let node=f.db.getATokenNode(g.nodeIds[0]);assert.equal(node.positionQuantity,'101');assert.equal(node.grantUnitCoins,'5000.0');assert.equal(node.principalUnits,A(505000).toString());assert.equal(node.interestUnits,A(126250).toString());
 assert.equal(f.db.sumATokenTeamPerfUnits(parent,'node'),A(505000).toString());assert.equal(f.nodes.present(recipient)[0].grantType,'copper');
 assert.equal((await f.request(gift)).payload.idempotent,true);assert.equal(f.db.listATokenNodes(recipient).length,1);
 f.reopen();assert.equal((await f.request(gift)).payload.idempotent,true);assert.equal(f.db.listATokenNodes(recipient).length,1);
 assert.equal((await f.request({...gift,coins:'6000'})).status,409);
 const huge=await f.request({...gift,coins:'2000000000',quantity:'9007199254740993',requestId:'unlimited_large_exact'});
 assert.equal(huge.status,200,JSON.stringify(huge.payload));assert.equal(huge.payload.grant.quantity,'9007199254740993');assert.equal(huge.payload.grant.nodeIds.length,1);
 assert.equal(f.db.getATokenNode(huge.payload.grant.nodeIds[0]).principalUnits,(A(2000000000)*9007199254740993n).toString());assert.equal(alpha(),before);
 for(const [type,coins,rate] of [['silver','20000',45],['gold','2000000000',55]]){
  const r=await f.request({...gift,type,coins,quantity:1,requestId:'unlimited_'+type});assert.equal(r.status,200);assert.equal(r.payload.grant.ratePct,rate);
 }
 // The paid entry ignores administrator-looking options and retains its thresholds.
 for(const [coins,rate] of [['1000',25],['1999',25],['2000',45],['9999',45],['10000',55]]){
  assert.equal(f.nodes.quote(coins).ratePct,rate);
 }
 const api=createATokenApi({walletService:f.wallet,aTokenService:f.at,nodeService:f.nodes,getSession:()=>({address:recipient}),readBody:async req=>req.body,send:(res,status,payload)=>Object.assign(res,{status,payload})});
 const response={};await api.handle({method:'POST',headers:{'idempotency-key':'paid_cannot_override'},body:{coins:'5000',source:'admin_grant',type:'copper',yieldBps:2500,positionQuantity:'999',grantQuote:{yieldBps:2500}}},response,'/api/a-token/nodes/open');
 assert.equal(response.status,200,JSON.stringify(response.payload));const paid=response.payload.node;
 assert.equal(paid.ratePct,45);assert.equal(paid.source,undefined);assert.equal(paid.positionQuantity,undefined);assert.equal(alpha(),before-A(5000));
 assert.throws(()=>f.nodes.open(recipient,'999'),/最少/);assert.throws(()=>f.nodes.open(recipient,'999999999'),/余额不足/);
 const state=()=>({nodes:f.db.listATokenNodes(recipient).length,balance:alpha(),perf:f.db.sumATokenTeamPerfUnits(parent,'node'),audit:f.db.db.prepare('SELECT COUNT(*) n FROM audit_log').get().n});
 const stable=state();f.db.db.exec("CREATE TEMP TRIGGER fail_large_grant BEFORE INSERT ON audit_log WHEN NEW.event_type='funds_pool_grant' BEGIN SELECT RAISE(ABORT,'isolated aggregate audit failure'); END");
 assert.equal((await f.request({...gift,requestId:'unlimited_atomic_failure'})).status,400);assert.deepEqual(state(),stable);assert.equal(f.db.getSetting('pool_grant:unlimited_atomic_failure'),null);f.db.db.exec('DROP TRIGGER fail_large_grant');
 for(const change of [{quantity:9007199254740992},{quantity:'0'},{quantity:'1.1'},{coins:9007199254740992}])assert.equal((await f.request({...gift,...change})).status,400);
 console.log('PASS unlimited administrator amounts/counts, exact compact positions, fixed selected rates, atomic audit and persistent retry');
 // Consolidated positions settle the exact total and retain the personal-claim gate.
 assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM a_token_team_rewards').get().n,0);
 f.now=g.expiresAt+DAY;f.nodes.processAll();
 const pending=f.pending.list(recipient,'pending',500).filter(r=>r.bizId===node.id);
 assert.equal(pending.filter(r=>r.periodKey.startsWith('interest_')).reduce((sum,r)=>sum+BigInt(r.amountUnits),0n),A(126250));
 const principal=pending.find(r=>r.periodKey==='principal');assert(principal);const balance=alpha();f.pending.claim(recipient,principal.id);assert.equal(alpha()-balance,A(505000));
 assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM a_token_team_rewards').get().n,0);
 console.log('PASS public self-open tiers/balance checks, consolidated daily interest and maturity principal');
}finally{f.close();}
