import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const app=path.resolve(process.env.IMAGE_APP_ROOT||path.join(import.meta.dirname,'..'));
const {createWalletService}=await import(pathToFileURL(path.join(app,'src/wallet-service.js')));
const {closeDatabase}=await import(pathToFileURL(path.join(app,'src/database.js')));
const {createCommunityGroupService}=await import(pathToFileURL(path.join(app,'src/community-group-service.js')));
const {createCommunityApi}=await import(pathToFileURL(path.join(app,'src/community-api.js')));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'solvex-chat-images-'));
const owner='0x'+'1'.repeat(40),member='0x'+'2'.repeat(40),outsider='0x'+'3'.repeat(40);
const image={mime:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
try{
 const wallet=createWalletService({dataRoot:root,depositAddress:owner,networks:[]}),database=wallet.database;
 for(const w of [owner,member,outsider])wallet.ensureUser(w);
 const groups=createCommunityGroupService({database,walletService:wallet,teamService:{snapshot:()=>({level:3})}});
 const group=groups.create(owner,{name:'图片验证群'});groups.join(member,{number:group.number,invite:group.invite});
 const main=groups.scoped('100001',owner);
 const api=createCommunityApi({service:main.service,groupService:groups,redPacketService:main.redPacketService,
  getSession:r=>r.actor?{address:r.actor}:null,isSameOrigin:()=>true,readBody:async r=>r.body,send:(res,status,payload)=>Object.assign(res,{status,payload})});
 async function request(url,actor=owner,body){const res={writeHead(status,headers){Object.assign(this,{status,headers});},end(body){this.body=body;}};await api.handle({method:body?'POST':'GET',url,actor,body},res,url.split('?')[0]);return res;}
 for(const number of ['100001',group.number]){
  const payload={image,clientId:'image_'+number},sent=await request('/api/community/messages?group='+number,owner,payload);
  assert.equal(sent.status,200);const id=sent.payload.message.id;
  const stored=groups.scoped(number,owner).service.getMessageImage(id);
  assert.deepEqual(stored,image,'The scoped insert must persist every image byte');
  assert.equal(sent.payload.message.imageAvailable,true);
  assert.equal(groups.list(owner).groups.find(g=>g.number===number).latestMessage.body,'[图片]');
  assert.equal((await request('/api/community/messages?group='+number,owner,payload)).payload.message.id,id,'Idempotent upload');
  const loaded=await request(`/api/community/message-image/${id}?group=${number}`,member);
  assert.equal(loaded.status,200);assert.equal(loaded.headers['Content-Type'],'image/png');
  assert.match(loaded.headers['Cache-Control'],/private.*no-store/);
  assert.deepEqual(loaded.body,Buffer.from(image.data,'base64'));
  if(number!=='100001'){
   assert.equal((await request(`/api/community/message-image/${id}?group=${number}`,outsider)).status,403);
   assert.equal((await request(`/api/community/message-image/${id}?group=${number}`,'')).status,403);
   assert.equal((await request(`/api/community/message-image/${id}?group=100001`)).status,404);
   groups.moderate(number,owner,'message-delete',{id});
   assert.equal((await request(`/api/community/message-image/${id}?group=${number}`,member)).status,404);
  }
 }
 const legacy=database.db.prepare("INSERT INTO community_messages(wallet,nickname,body,kind,created_at,group_number) VALUES(?,?,'','image',?,?)").run(owner,'旧图',Date.now(),'100001');
 const oldId=Number(legacy.lastInsertRowid);
 assert.equal(main.service.listMessages().messages.find(m=>m.id===oldId).imageAvailable,false,'Missing historical image gets explicit metadata');
 assert.equal((await request('/api/community/message-image/'+oldId+'?group=100001')).status,404);
 console.log('PASS image upload/storage/read/retry idempotency, private group isolation, withdrawal, cache policy and missing history');
}finally{closeDatabase(root);fs.rmSync(root,{recursive:true,force:true});}
