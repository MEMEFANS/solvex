import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {transformSync} from 'esbuild';
const module={exports:{}},timers=new Map();let now=0,id=0,pending=true;
const photo={complete:false,getClientRects:()=>[{}]};
const document=Object.assign(new EventTarget(),{hidden:false,readyState:'complete',querySelector:()=>null,querySelectorAll:()=>[photo]});
const navigator={onLine:true,connection:{saveData:false,effectiveType:'4g'}};
const window=Object.assign(new EventTarget(),{setTimeout:(fn,ms)=>{const key=++id;timers.set(key,{at:now+ms,fn});return key;},clearTimeout:key=>timers.delete(key)});
window.requestIdleCallback=fn=>window.setTimeout(fn,1);window.cancelIdleCallback=window.clearTimeout;
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/route-warmup.ts',import.meta.url),'utf8'),{loader:'ts',format:'cjs'}).code,{module,exports:module.exports,document,navigator,window});
async function settle(){for(let i=0;i<10;i++)await Promise.resolve();}
async function advance(ms){await settle();const end=now+ms;for(;;){const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>end)break;now=next[1].at;timers.delete(next[0]);next[1].fn();await settle();}now=end;}
const calls=[];let release;
const stop=module.exports.scheduleRouteWarmup([()=>{calls.push('first');return new Promise(resolve=>release=resolve);},async()=>calls.push('second'),async()=>calls.push('third')],()=>pending);
await advance(5000);assert.deepEqual(calls,[],'Does not compete with current data');pending=false;await advance(2000);assert.deepEqual(calls,[],'Does not compete with important images');photo.complete=true;
await advance(1000);assert.deepEqual(calls,['first']);await advance(5000);assert.deepEqual(calls,['first'],'Loads modules sequentially');
document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));release();await advance(5000);assert.deepEqual(calls,['first']);
document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));await advance(1000);assert.deepEqual(calls,['first','second']);
navigator.onLine=false;window.dispatchEvent(new Event('offline'));await advance(5000);assert.equal(calls.length,2);
navigator.onLine=true;window.dispatchEvent(new Event('online'));await advance(1000);assert.equal(calls.length,3);stop();assert.equal(timers.size,0);
navigator.connection.saveData=true;const stopLimited=module.exports.scheduleRouteWarmup([async()=>calls.push('forbidden')]);await advance(10000);assert.equal(calls.length,3);stopLimited();
console.log('PASS warmup waits for current data/images, serializes downloads, pauses hidden/offline, respects data saver and cancels cleanly');
