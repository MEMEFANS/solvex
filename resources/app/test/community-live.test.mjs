import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { transformSync } from 'esbuild';
const source=transformSync(fs.readFileSync(new URL('../frontend/src/lib/community-live.ts',import.meta.url),'utf8'),{loader:'ts',format:'cjs'}).code;
const timers=new Map(),streams=[];let now=0,id=0;
const document=Object.assign(new EventTarget(),{hidden:false}),navigator={onLine:true};
const window=Object.assign(new EventTarget(),{setTimeout:(fn,ms)=>{const n=++id;timers.set(n,{at:now+ms,fn});return n;},clearTimeout:n=>timers.delete(n)});
class Stream extends EventTarget { constructor(url){super();this.url=url;streams.push(this);}close(){this.closed=true;} }
const module={exports:{}};
vm.runInNewContext(source,{module,exports:module.exports,document,navigator,window,EventSource:Stream});
function advance(ms){const end=now+ms;for(;;){const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>end)break;now=next[1].at;timers.delete(next[0]);next[1].fn();}now=end;}
let changes=0;const states=[];
const stop=module.exports.watchCommunity(()=>changes++,value=>states.push(value));
assert.equal(streams.length,1);streams[0].dispatchEvent(new Event('open'));assert.equal(states.length,0,'HTTP open alone cannot suppress polling');
advance(40000);assert(streams[0].closed);assert.equal(states.at(-1),false);advance(10000);assert.equal(streams.length,2,'Buffered connection retries');
streams[1].dispatchEvent(new Event('ready'));assert.equal(states.at(-1),true);assert.equal(changes,1);
advance(30000);streams[1].dispatchEvent(new Event('heartbeat'));advance(30000);assert(!streams[1].closed,'Heartbeat renews watchdog');
streams[1].onerror();assert.equal(states.at(-1),false,'Network error immediately restores polling');
advance(10000);assert(streams[1].closed);advance(5000);assert.equal(streams.length,3);
document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));assert(streams[2].closed);advance(90000);assert.equal(streams.length,3);
document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));assert.equal(streams.length,4);
navigator.onLine=false;window.dispatchEvent(new Event('offline'));assert(streams[3].closed);
navigator.onLine=true;window.dispatchEvent(new Event('online'));assert.equal(streams.length,5);
streams[4].dispatchEvent(new Event('changed'));assert.equal(changes,2);
stop();assert(streams[4].closed);assert.equal(timers.size,0);window.dispatchEvent(new Event('online'));advance(90000);assert.equal(streams.length,5);
console.log('PASS push health, buffered/stale stream watchdog, foreground/offline reconnect and complete cleanup');
