import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {createPoolFixture,A,user} from './fixtures/funds-pools.mjs';
const app=process.env.POOL_TEST_APP||path.resolve(import.meta.dirname,'..');
const {createCommunityGroupService}=await import(pathToFileURL(path.join(app,'src/community-group-service.js')).href);
const f=createPoolFixture(),parent=user(1),child=user(2),outsider=user(3);let serial=0;
const input=(level,extra={})=>({mode:'manual',level,requestId:'v_test_'+(++serial),...extra});
const set=(w,body)=>f.team.setAdminVLevel(w,body,'test-operator');
const audits=()=>Number(f.db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE event_type='admin_v_level'").get().n);
const snapshot=()=>({info:f.team.levelInfo(parent),stored:f.db.getSetting('team_v_level:'+parent),audit:audits(),walletLevel:f.wallet.ensureUser(parent).level});
try {
 for(const w of[parent,child,outsider])f.wallet.ensureUser(w);
 f.db.upsertATokenTeamLevelRow({wallet:parent,level:10,manualLevel:10,personalHeldUnits:'0',teamHeldUnits:'0',directValidCount:0,updatedAt:f.now});
 assert.equal(f.team.getLevel(parent),0,'Old A grants must stay inactive');assert.equal(f.team.snapshot(parent).level,0);
 const before=snapshot();
 for(const body of[input(0),input(11),input(1.5),input('3'),input(3,{mode:'bad'}),input(3,{requestId:''}),{mode:'auto',level:3,requestId:'v_invalid_auto'}])assert.throws(()=>set(parent,body));
 assert.throws(()=>set('bad',input(3)));assert.throws(()=>set(user(99),input(3)),/不存在/);assert.deepEqual(snapshot(),before);
 const request=input(3),result=set(parent,request);assert.equal(result.level,3);assert.equal(result.autoLevel,0);assert.equal(result.levelMode,'manual');
 assert.equal(set(parent,request).idempotent,true);assert.equal(audits(),1);
 for(const body of[{...request,level:4},{...request,mode:'auto',level:undefined}])assert.throws(()=>set(parent,body),e=>e.statusCode===409);
 assert.throws(()=>set(child,request),e=>e.statusCode===409);assert.equal(audits(),1);
 assert.equal(f.team.profile(parent).level,3);assert.equal(f.team.getTeamStatsView(parent).effective.level,3);
 assert.equal(f.wallet.ensureUser(parent).level,3);f.team.snapshotAll();assert.equal(f.db.getATokenTeamLevel(parent).level,3);
 f.reopen();assert.equal(f.team.getLevel(parent),3);assert.equal(set(parent,request).idempotent,true);
 const groups=createCommunityGroupService({database:f.db,walletService:f.wallet,teamService:f.team});
 assert.equal(groups.list(parent).canCreate,true);assert.equal(groups.list(child).canCreate,false);
 const group=groups.create(parent,{name:'后台 V3 私人群'});assert(group.invite);
 set(parent,input(2));assert.equal(groups.list(parent).canCreate,false);assert.throws(()=>groups.create(parent,{name:'低等级不能开群'}),/V3/);
 console.log('PASS V levels, no legacy reactivation, validation, audit, persistent idempotence, profile/snapshot/group consistency');
 // Manual mode is a fixed rank, including intentional downgrades; auto mode restores actual qualification.
 f.db.insertATokenUpgradePosition({id:'v_upgrade',wallet:parent,principalUnits:A(10000).toString(),status:'active',refId:'v_upgrade',enteredAt:f.now});
 f.db.insertATokenTeamPerfEventRow({id:'v_perf',ownerWallet:parent,sourceWallet:child,bizType:'node',bizId:'v_perf',amountUnits:A(500000).toString(),asset:'A',depth:1,occurredAt:f.now,createdAt:f.now,payload:{}});
 for(let level=1;level<=10;level++){set(parent,input(level));assert.equal(f.team.getLevel(parent),level);assert.equal(f.team.snapshot(parent).level,level);assert.equal(f.team.levelInfo(parent).autoLevel,4);}
 const restored=set(parent,{mode:'auto',requestId:'v_restore_auto'});assert.equal(restored.level,4);assert.equal(restored.levelMode,'auto');
 f.db.db.prepare("UPDATE a_token_upgrade_positions SET status='redeeming' WHERE id='v_upgrade'").run();assert.equal(f.team.getLevel(parent),0);
 const stable=snapshot();f.db.db.exec("CREATE TEMP TRIGGER fail_v_audit BEFORE INSERT ON audit_log WHEN NEW.event_type='admin_v_level' BEGIN SELECT RAISE(ABORT,'isolated V audit failure'); END");
 const failed=input(3);assert.throws(()=>set(parent,failed),/isolated V audit failure/);assert.deepEqual(snapshot(),stable);assert.equal(f.db.getSetting('team_v_level_request:'+failed.requestId),null);
 f.db.db.exec('DROP TRIGGER fail_v_audit');set(parent,failed);assert.equal(f.team.getLevel(parent),3);
 console.log('PASS fixed V1–V10 ranks, restore automatic qualification, downgrade, atomic audit rollback');
 f.referrals.ensure(child,f.referrals.ensure(parent).code);
  f.reopen(); // Reload the deliberately late fixture referral without waiting for its cache TTL.
 const pending=()=>Number(f.db.db.prepare("SELECT COUNT(*) n FROM a_token_team_rewards").get().n);
 let interest=f.pending.createReward({wallet:child,bizType:'node',bizId:'v_source_no_pool',periodKey:'interest_'+f.now,amountUnits:A(100).toString(),availableAt:f.now,expiresAt:f.now+86400000});
 f.pending.claim(child,interest.id);assert.equal(pending(),0,'Manual rank does not waive active-pool eligibility');
 f.db.upsertATokenNodeRow({id:'v_parent_pool',wallet:parent,principalUnits:A(1000).toString(),yieldBps:2500,startedAt:f.now,expiresAt:f.now+30*86400000,status:'active',settledAt:0,pendingId:''});
 interest=f.pending.createReward({wallet:child,bizType:'node',bizId:'v_source',periodKey:'interest_'+f.now,amountUnits:A(100).toString(),availableAt:f.now,expiresAt:f.now+86400000});
 assert.equal(pending(),0);const balance=BigInt(f.db.getATokenZoneBalance(parent,'alpha').units);f.pending.claim(child,interest.id);
 const rewards=f.pending.list(parent).filter(r=>r.bizType==='team');assert.equal(rewards.length,2);assert.equal(rewards.reduce((s,r)=>s+BigInt(r.amountUnits),0n),A(25));
 assert(rewards.every(r=>r.availableAt===f.now&&r.expiresAt===f.now+86400000));assert.equal(BigInt(f.db.getATokenZoneBalance(parent,'alpha').units),balance);
 set(parent,{mode:'auto',requestId:'v_restore_after_claim'});assert.equal(pending(),2,'Rank changes do not rewrite previously earned rewards');
 assert.equal(f.wallet.balanceUnits(parent,'USDT'),0n);assert.equal(f.wallet.balanceUnits(parent,'A'),0n);
 console.log('PASS manual V3 differential, personal-claim gate, active-pool gate, 24h claim expiry and historical rewards unchanged');
} finally {f.close();}
