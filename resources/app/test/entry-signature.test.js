// Browser-only fixtures: every request is intercepted; no real signature or funds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { fixture, wallet as address } from './fixtures/solvex-preview.mjs';

const publicDir = path.resolve(process.env.ENTRY_TEST_PUBLIC || path.join(import.meta.dirname, '../public'));
const live = process.env.ENTRY_TEST_LIVE === '1', origin = live ? 'https://solvexdex.com' : 'https://entry-signature.test';
const browser = await puppeteer.launch({executablePath:process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless:true});

async function scenario({authenticated=false, freshConnection=false, rejectSign=false, holdSign=false, mobile=false, noProvider=false} = {}) {
  const page = await browser.newPage();
  if (mobile) await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  const state = {authenticated,challenges:0,loginSigns:0,errors:[],missing:[],writes:[]};
  page.on('pageerror', e => state.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && m.text().includes('页面渲染失败')) state.errors.push(m.text()); });
  await page.evaluateOnNewDocument(({address,freshConnection,rejectSign,holdSign,noProvider}) => {
    window.testMethods = [];
    window.testRejectSign = rejectSign;
    window.testFinishSign = null;
    const listeners = new Map();
    if (!noProvider) window.ethereum = {
      request:async ({method,params}) => {
        testMethods.push({method,params});
        if (method === 'eth_accounts') return freshConnection ? [] : [address];
        if (method === 'eth_requestAccounts') return [address];
        if (method === 'eth_chainId') return '0x38';
        if (method === 'personal_sign') {
          if (holdSign) await new Promise(resolve => { window.testFinishSign = resolve; });
          if (testRejectSign) throw Object.assign(new Error('User rejected'),{code:4001});
          return 'TEST_ONLY_SIGNATURE';
        }
        throw new Error('Unexpected wallet operation: ' + method);
      },
      on:(event,listener) => listeners.set(event,listener),
      removeListener:event => listeners.delete(event),
    };
    window.EventSource=class{static CLOSED=2;readyState=1;close(){this.readyState=2;}addEventListener(){}removeEventListener(){}};
    if ('serviceWorker' in navigator) navigator.serviceWorker.register=async()=>({});
  }, {address,freshConnection,rejectSign,holdSign,noProvider});
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin) return request.abort();
    const json = body => request.respond({contentType:'application/json',body:JSON.stringify(body)});
    if (url.pathname.startsWith('/api/')) {
      if (request.method() !== 'GET') state.writes.push(url.pathname);
      if (url.pathname === '/api/wallet/login-challenge') {
        state.challenges++;
        assert.equal(JSON.parse(request.postData()).address.toLowerCase(),address);
        return json({message:'You are sign in Solvex 123456'});
      }
      if (url.pathname === '/api/wallet/login-sign') { state.loginSigns++; state.authenticated=true; return json({ok:true}); }
      if (url.pathname === '/api/wallet/session') return json({authenticated:state.authenticated,address});
      return json(fixture(url));
    }
    if (live) return request.continue();
    const file = path.resolve(publicDir, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file)) {state.missing.push(url.pathname);return request.respond({status:404,body:''});}
    const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp'};
    return request.respond({contentType:types[path.extname(file)] || 'application/octet-stream',body:fs.readFileSync(file)});
  });
  await page.goto(origin + '/', {waitUntil:'domcontentloaded'});
  const completed = () => page.waitForFunction(() => typeof connectorRestoring !== 'undefined' && !connectorRestoring,{timeout:12000});
  const signatures = () => page.evaluate(() => testMethods.filter(m=>m.method==='personal_sign'));
  const close = async () => {
    assert.deepEqual(state.errors,[]);
    assert.deepEqual(state.missing,[]);
    assert(state.writes.every(p=>['/api/wallet/login-challenge','/api/wallet/login-sign'].includes(p)), 'Only login mutations are allowed');
    const methods = await page.evaluate(() => testMethods.map(m=>m.method));
    assert(methods.every(m=>['eth_accounts','eth_requestAccounts','eth_chainId','personal_sign'].includes(m)), 'No transactions or token approvals');
    await page.close();
  };
  return {page,state,completed,signatures,close};
}

try {
  for (const mobile of [false,true]) {
    const returning = await scenario({authenticated:true,mobile,holdSign:true});
    await returning.page.waitForFunction(() => !!window.testFinishSign);
    assert.equal(await returning.page.evaluate(() => !!window.currentWalletProfile?.authenticated),false,'Wait for this entry signature before marking the UI authenticated');
    await returning.page.evaluate(() => {void window.ensurePlatformSession();void window.ensurePlatformSession();});
    assert.equal((await returning.signatures()).length,1,'Concurrent login requests reuse one prompt');
    await returning.page.evaluate(() => window.testFinishSign());
    await returning.completed();
    assert.equal(returning.state.loginSigns,1);
    assert.deepEqual((await returning.signatures())[0].params,['You are sign in Solvex 123456',address]);
    await returning.page.evaluate(async () => {await window.switchTab('leaderboard');await window.switchTab('referrals');});
    assert.equal((await returning.signatures()).length,1,'Route changes do not re-prompt');
    await returning.page.reload({waitUntil:'domcontentloaded'});
    await returning.page.waitForFunction(() => !!window.testFinishSign);
    await returning.page.evaluate(() => window.testFinishSign());
    await returning.completed();
    assert.equal(returning.state.challenges,2,'Reload requires a new signature even with a valid cookie');
    assert.equal(returning.state.loginSigns,2);
    await returning.close();
  }
  const first = await scenario({freshConnection:true,mobile:true});
  await first.completed();
  assert.equal((await first.signatures()).length,1);
  assert.equal(await first.page.evaluate(() => testMethods.filter(m=>m.method==='eth_requestAccounts').length),1);
  await first.close();

  const cancelled = await scenario({rejectSign:true});
  await cancelled.completed();
  await cancelled.page.evaluate(async () => {await window.switchTab('leaderboard');await window.switchTab('earn');});
  assert.equal((await cancelled.signatures()).length,1,'Cancellation does not automatically re-prompt');
  assert.equal(cancelled.state.loginSigns,0);
  await cancelled.page.evaluate(() => {window.testRejectSign=false;});
  await cancelled.page.click('#wallet-connect-btn');
  await cancelled.page.waitForFunction(() => !!window.currentWalletProfile?.authenticated);
  assert.equal((await cancelled.signatures()).length,2,'User can manually retry after cancellation');
  await cancelled.close();

  const unavailable = await scenario({noProvider:true});
  await unavailable.completed();
  assert.equal(unavailable.state.challenges,0);
  await unavailable.close();
  console.log('PASS: desktop/mobile entry and reload sign once; concurrent requests deduplicated; first connection signs; route changes and cancellation do not re-prompt; manual retry works; missing wallet stays usable; no transactions or token authorization');
} finally { await browser.close(); }
