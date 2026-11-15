import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { transformSync } from 'esbuild';
const observers = new Map(), module = { exports: {} }, window = {};
let now = 0;
class PerformanceObserver {
  constructor(callback) { this.callback = callback; }
  observe({ type }) { observers.set(type, entries => this.callback({ getEntries: () => entries })); }
}
const performance = { now: () => now, getEntriesByType: () => [{ responseStart: 123, secureConnectionStart: 20, connectEnd: 40, nextHopProtocol: 'h2' }] };
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/performance-metrics.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, window, performance, PerformanceObserver, URL, location: { origin: 'https://site.test' } });
module.exports.installPerformanceMetrics();
const start = window.solvexPerformance.start('wallet-verification'); now = 181; start(); start();
assert.equal(window.solvexPerformance.snapshot().phases.length, 1, 'Span closes once');
window.solvexPerformance.start('0xPRIVATE')();
assert.equal(window.solvexPerformance.snapshot().phases.length, 1, 'Unknown names are never retained');
for (let i=0;i<100;i++) observers.get('resource')([{ name: 'https://site.test/api/a-token/profile?address=PRIVATE&signature=SECRET', duration: i, responseStatus: 200 }]);
observers.get('resource')([{ name: 'https://third-party.test/api/a-token/profile', duration: 1 }, { name: 'https://site.test/api/private/ADDRESS', duration: 1 }]);
const snapshot = window.solvexPerformance.snapshot();
assert.equal(snapshot.api.length, 80, 'Memory is bounded');
assert(!JSON.stringify(snapshot).includes('PRIVATE')); assert(!JSON.stringify(snapshot).includes('SECRET'));
snapshot.api[0].name = 'changed'; assert.notEqual(window.solvexPerformance.snapshot().api[0].name, 'changed', 'Export cannot mutate the live buffer');
observers.get('layout-shift')([{ startTime: 100, value: 0.1 }, { startTime: 400, value: 0.1 }, { startTime: 2000, value: 0.15 }, { startTime: 2100, value: 0.8, hadRecentInput: true }]);
assert.equal(window.solvexPerformance.snapshot().vitals.cls, 0.2, 'CLS uses session windows and excludes recent input');
console.log('PASS bounded local timing diagnostics, sensitive URL stripping, allowed names, immutable snapshots and layout shift windows');
