import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { transformSync } from 'esbuild';
import { QueryClient, QueryObserver, timeoutManager } from '@tanstack/query-core';
const module = { exports: {} };
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/page-cache.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports });
const { configurePageCache, canRetainQueryData, PAGE_CACHE_TIME } = module.exports;
let now = Date.now(), id = 0;
const timers = new Map();
timeoutManager.setTimeoutProvider({
  setTimeout: (fn, ms) => { const key = ++id; timers.set(key, { fn, at: now + ms }); return key; },
  clearTimeout: key => timers.delete(key), setInterval, clearInterval,
});
function advance(ms) {
  const end = now + ms;
  for (;;) { const next = [...timers].sort((a,b) => a[1].at-b[1].at)[0]; if (!next || next[1].at > end) break; now = next[1].at; timers.delete(next[0]); next[1].fn(); }
  now = end;
}
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15000, gcTime: 120000, retry: false } } });
configurePageCache(client);
const key = ['team', 'wallet-a', 1];
await client.fetchQuery({ queryKey: key, queryFn: async () => ({ count: 36 }) });
await client.fetchQuery({ queryKey: ['drive-quote', 'wallet-a', 1, '10'], queryFn: async () => ({ cost: 1 }) });
advance(121000);
assert.equal(client.getQueryData(key).count, 36, 'Page survives the old two-minute eviction');
assert.equal(client.getQueryData(['drive-quote', 'wallet-a', 1, '10']), undefined, 'Quotes keep their shorter lifetime');
assert.equal(client.getQueryData(['team', 'wallet-b', 1]), undefined);
assert.equal(client.getQueryData(['team', 'wallet-a', 2]), undefined, 'New entry has no previous signature cache');
let finish;
const observer = new QueryObserver(client, { queryKey: key, queryFn: () => new Promise(resolve => { finish = resolve; }), staleTime: 0 });
const stop = observer.subscribe(() => {});
assert.equal(observer.getCurrentResult().data.count, 36);
assert.equal(observer.getCurrentResult().isFetching, true);
finish({ count: 73 });
await new Promise(resolve => setImmediate(resolve));
assert.equal(observer.getCurrentResult().data.count, 73, 'Background fetch replaces cached display');
stop();
advance(PAGE_CACHE_TIME + 1);
assert.equal(client.getQueryData(key), undefined, 'Unused data remains bounded');
assert(canRetainQueryData({ data: { balance: 1 }, error: Object.assign(new Error(), { status: 503 }) }));
for (const status of [401, 403]) assert(!canRetainQueryData({ data: { balance: 1 }, error: { status } }), 'Denied access never falls back to cache');
assert(!canRetainQueryData({ data: undefined, error: new Error() }));
client.clear();
console.log('PASS retained page cache, bounded eviction, unchanged quotes, wallet/signature separation, background refresh and access-denied behavior');
