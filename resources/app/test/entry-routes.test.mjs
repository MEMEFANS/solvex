import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { transformSync } from 'esbuild';
const module = { exports: {} }, location = { hash: '', search: '' };
vm.runInNewContext(transformSync(fs.readFileSync(new URL('../frontend/src/lib/routes.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, location, URLSearchParams });
for (const page of Object.keys(module.exports.pageNames)) { location.hash = '#/' + page; assert.equal(module.exports.readRoute().page, page); }
for (const hash of ['#/shareholder', '#/earn/shareholder']) { location.hash = hash; assert.equal(module.exports.readRoute().page, 'partner-plan'); }
location.hash = '#/earn/blindbox'; assert.equal(module.exports.readRoute().section, 'blindbox');
location.hash = ''; location.search = '?page=account'; assert.equal(module.exports.readRoute().page, 'account');
location.hash = '#/referrals'; assert.equal(module.exports.readRoute().page, 'referrals', 'Hash takes precedence over query');
for (const invalid of ['unknown', '__proto__', 'constructor', 'toString']) { location.hash = '#/' + invalid; assert.equal(module.exports.readRoute().page, 'earn', 'Invalid routes do not resolve inherited object properties'); }
console.log('PASS entry routes, aliases, query fallback and invalid route handling');
