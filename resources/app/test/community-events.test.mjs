import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(process.env.COMMUNITY_TEST_ROOT || '.');
const { createCommunityEvents } = await import(pathToFileURL(path.join(root, 'src/community-events.js')));
const { createCommunityApi } = await import(pathToFileURL(path.join(root, 'src/community-api.js')));
const { createWalletService } = await import(pathToFileURL(path.join(root, 'src/wallet-service.js')));
const { createCommunityGroupService } = await import(pathToFileURL(path.join(root, 'src/community-group-service.js')));
const { closeDatabase } = await import(pathToFileURL(path.join(root, 'src/database.js')));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
class Response extends EventEmitter { constructor(){super();this.frames=[];}writeHead(status,headers){this.status=status;this.headers=headers;}flushHeaders(){}write(frame){this.frames.push(frame);return !this.blocked;}end(){this.writableEnded=true;this.emit('close');} }
const sessions=new Map([['a','a'],['b','b']]);let privateMember=true;
const hub=createCommunityEvents({getSession:r=>({address:sessions.get(r.actor)}),canReadGroup:(g,w)=>g==='100001'||w==='a'&&privateMember,heartbeatMs:25,batchMs:5,maxClients:3,maxPerWallet:1});
const a=new Response(),b=new Response();assert(hub.connect({actor:'a'},a,'a'));assert(hub.connect({actor:'b'},b,'b'));
assert.equal(a.headers['Cache-Control'],'private, no-store, no-transform');assert.equal(a.headers['X-Accel-Buffering'],'no');
assert.equal(hub.connect({actor:'a'},new Response(),'a'),false);
hub.notify({group:'private'});hub.notify({group:'private'});await pause(12);
assert.equal(a.frames.filter(x=>x.includes('changed')).length,1);assert.equal(b.frames.filter(x=>x.includes('changed')).length,0);
privateMember=false;hub.notify({group:'private'});await pause(12);assert.equal(a.frames.filter(x=>x.includes('changed')).length,1);
hub.notify({wallet:'b'});await pause(12);assert.equal(b.frames.filter(x=>x.includes('changed')).length,1);
sessions.delete('a');await pause(30);assert.equal(a.writableEnded,true,'Expired sessions close');
b.blocked=true;hub.notify();await pause(12);assert.equal(hub.size(),0,'Slow readers do not retain a queue');hub.close();

const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),'solvex-events-')),owner='0x'+'1'.repeat(40),member='0x'+'2'.repeat(40),outsider='0x'+'3'.repeat(40);
let api;
try{
  const wallet=createWalletService({dataRoot,depositAddress:'0x'+'9'.repeat(40),networks:[]});for(const address of [owner,member,outsider])wallet.ensureUser(address);
  const groups=createCommunityGroupService({database:wallet.database,walletService:wallet,teamService:{snapshot:()=>({level:3})}});
  const group=groups.create(owner,{name:'测试私人群'});groups.join(member,{number:group.number,invite:group.invite});
  const base=groups.scoped('100001',owner);
  api=createCommunityApi({service:base.service,redPacketService:base.redPacketService,groupService:groups,getSession:r=>r.actor?{address:r.actor}:null,isSameOrigin:r=>r.origin!=='foreign',readBody:async r=>r.body,send:(res,status,payload)=>{res.status=status;res.payload=payload;return true;}});
  async function request(route,actor,method='GET',body={},origin='local') {const response=new Response();await api.handle({url:route,actor,method,body,origin},response,route.split('?')[0]);return response;}
  assert.equal((await request('/api/community/events','')).status,401);
  assert.equal((await request('/api/community/events',owner,'GET',{},'foreign')).status,403);
  const subscribed=await request('/api/community/events',member),external=await request('/api/community/events',outsider);
  assert.equal(subscribed.status,200);assert(subscribed.frames[0].includes('ready'));
  const sent=await request('/api/community/messages?group='+group.number,owner,'POST',{body:'测试通知',clientId:'cevents_one'});assert.equal(sent.status,200);await pause(240);
  assert.equal(subscribed.frames.filter(x=>x.includes('changed')).length,1);assert.equal(external.frames.filter(x=>x.includes('changed')).length,0);
  await request('/api/community/read?group='+group.number,member,'POST',{lastId:sent.payload.message.id});await pause(220);assert.equal(subscribed.frames.filter(x=>x.includes('changed')).length,1,'Read acknowledgements cannot create a push loop');
  groups.moderate(group.number,owner,'kick',{address:member});
  await request('/api/community/messages?group='+group.number,owner,'POST',{body:'移出后不可见',clientId:'cevents_two'});await pause(220);assert.equal(subscribed.frames.filter(x=>x.includes('changed')).length,1);
  assert.equal((await request('/api/community/messages?group='+group.number,member)).status,403);
  assert(subscribed.frames.every(frame=>!frame.includes('测试通知')&&!frame.includes(group.number)),'Stream includes neither content nor private group IDs');
  api.close();console.log('PASS SSE batching, session expiry, backpressure, private membership, real API writes and read-loop prevention');
}finally{api?.close();closeDatabase(dataRoot);fs.rmSync(dataRoot,{recursive:true,force:true});}
