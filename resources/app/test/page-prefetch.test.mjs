import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { transformSync } from 'esbuild';
import { QueryClient } from '@tanstack/query-core';
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
let wallet = { address: 'a', revision: 1, authenticated: false }, release;
const identity = () => `${wallet.address}:${wallet.revision}:${wallet.authenticated}`;
const calls = [], navigator = { onLine: true, connection: { saveData: false, effectiveType: '4g' } }, document = { hidden: false };
const apiModule = {
  queryClient, walletSnapshot: () => ({ ...wallet }), walletIdentity: identity,
  api: async (path, { signal }) => {
    calls.push(path);
    if (path === 'wallet/profile') await new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true }); });
    return { path };
  },
};
const module = { exports: {} };
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/page-prefetch.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: name => { assert.equal(name, './api'); return apiModule; }, navigator, document });
const { prefetchPageData } = module.exports;
await prefetchPageData('referrals'); assert.equal(calls.length, 0, 'No prefetch before signature');
wallet.authenticated = true;
for (const condition of ['hidden', 'offline', 'saveData', 'slow']) {
  document.hidden = condition === 'hidden'; navigator.onLine = condition !== 'offline'; navigator.connection.saveData = condition === 'saveData'; navigator.connection.effectiveType = condition === 'slow' ? '3g' : '4g';
  await prefetchPageData('referrals'); assert.equal(calls.length, 0, condition);
}
navigator.connection.effectiveType = '4g';
const a = prefetchPageData('account'), b = prefetchPageData('account');
assert.deepEqual(calls, ['wallet/profile'], 'Intent events share one in-flight request');
release(); await Promise.all([a, b]);
assert.equal(calls.filter(p => p === 'platform/profile').length, 1);
const reads = calls.length;
await prefetchPageData('account'); assert.equal(calls.length, reads, 'Repeated hover never refreshes existing data');
queryClient.clear(); calls.length = 0;
const old = prefetchPageData('account');
wallet = { address: 'b', revision: 2, authenticated: true };
await queryClient.cancelQueries(); queryClient.clear(); await old;
assert.deepEqual(calls, ['wallet/profile'], 'Wallet change stops the old sequential prefetch');
assert.equal(queryClient.getQueryData(['wallet-profile', 'a:1:true']), undefined);
queryClient.clear();
calls.length = 0; navigator.connection.saveData = true;
const foreground = prefetchPageData('account', { foreground: true });
assert.deepEqual(calls, ['wallet/profile', 'platform/profile', 'a-token/profile'], 'Selected page starts its independent data together even in data saver mode');
release(); await foreground; queryClient.clear();
wallet.authenticated = false; calls.length = 0;
await prefetchPageData('account', { foreground: true }); assert.equal(calls.length, 0, 'Foreground priority never bypasses signature');
await module.exports.prefetchPublicPageData('miner');
assert.deepEqual(calls, ['a-token/plans'], 'Public preparation never reads private state');
queryClient.clear();
console.log('PASS prefetch authentication, hidden/offline/data-saver guards, deduplication, wallet cancellation and foreground parallel loading');
