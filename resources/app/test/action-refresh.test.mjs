import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {transformSync} from 'esbuild';
import {QueryClient} from '@tanstack/react-query';
const module={exports:{}};
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/action-refresh.ts',import.meta.url),'utf8'),{loader:'ts',format:'cjs'}).code,{module,exports:module.exports});
const wallet={address:'0x111',revision:2,authenticated:true},identity='0x111:2:true';
for(const scope of ['balances','claim','pool','energy','upgrade','partner','drive','ai','deposit']){
 const client=new QueryClient();
 const protectedKeys=[['support-session',identity],['leaderboard',identity],['plans'],['wallet-config'],['profile','0x222',2],['profile','0x111',1]];
 const affected=module.exports.actionRefreshKeys(scope,wallet);
 for(const key of [...affected,...protectedKeys])client.setQueryData(key,{ready:true});
 await module.exports.refreshAction(client,scope,wallet);
 for(const key of affected)assert.equal(client.getQueryState(key).isInvalidated,true,scope+' updates '+key);
 for(const key of protectedKeys)assert.equal(client.getQueryState(key).isInvalidated,false,scope+' preserves '+key);
 client.clear();
}
const claim=JSON.stringify(module.exports.actionRefreshKeys('claim',wallet));assert.match(claim,/blindbox/);assert.match(claim,/shareholder/);assert.match(claim,/wallet-profile/);
assert.match(JSON.stringify(module.exports.actionRefreshKeys('upgrade',wallet)),/team/);
console.log('PASS nine action scopes refresh affected balances/records and preserve unrelated pages, other wallets and previous sessions');
