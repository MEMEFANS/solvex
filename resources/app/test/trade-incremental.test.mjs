import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const context=vm.createContext({console,window:new EventTarget(),tradeProduct:'spot',tradeSymbol:'BTCUSDT',tradeIntervalSec:60,structuredClone});
vm.runInContext(fs.readFileSync(new URL('../public/js/trade-chart.js',import.meta.url),'utf8'),context);
vm.runInContext(`
const series = () => ({rows:[],sets:0,updates:0,setData(rows){this.sets++;this.rows=structuredClone(rows);},update(point){this.updates++;if(this.rows.at(-1)?.time===point.time)this.rows[this.rows.length-1]=structuredClone(point);else {if(this.rows.at(-1)?.time>point.time)throw Error('out of order');this.rows.push(structuredClone(point));}}});
tradeChart={timeScale:()=>({scrollToRealTime(){}})};
tradeCandleSeries=series();for(const p of [7,25,99]){tradeMaSeries.set(p,series());tradeEmaSeries.set(p,series());}
tradeBollUpper=series();tradeBollMiddle=series();tradeBollLower=series();tradeVolSeries=series();tradeMacdLineSeries=series();tradeMacdSignalSeries=series();tradeMacdHistSeries=series();
updateTradeChartPriceFormat=()=>{};updateTradeExecutionMarkers=()=>{};snapTradeChartToLatest=()=>{};
globalThis.allSeries=()=>[tradeCandleSeries,...tradeMaSeries.values(),...tradeEmaSeries.values(),tradeBollUpper,tradeBollMiddle,tradeBollLower,tradeVolSeries,tradeMacdLineSeries,tradeMacdSignalSeries,tradeMacdHistSeries];
globalThis.actual=()=>allSeries().map(s=>({rows:s.rows,sets:s.sets,updates:s.updates}));
globalThis.expected=()=>{const data=tradeCandleData,b=bollingerBands(data),m=macdSeries(data);return [data,...[7,25,99].map(p=>movingAverage(data,p)),...[7,25,99].map(p=>emaSeries(data,p)),b.map(p=>({time:p.time,value:p.upper})),b.map(p=>({time:p.time,value:p.middle})),b.map(p=>({time:p.time,value:p.lower})),volumeData(data),m.macdLine,m.signalLine,m.hist];};
`,context);
const run=code=>vm.runInContext(code,context),plain=value=>JSON.parse(JSON.stringify(value));
const source=Array.from({length:160},(_,i)=>({time:1800000000000+i*60000,open:100+i,high:103+i,low:98+i,close:101+i,volume:i+5}));
function render(rows){context.input=structuredClone(rows);run('renderTradeChartCandles(input)');assert.deepEqual(plain(run('actual().map(s=>s.rows)')),plain(run('expected()')),'All indicators match a full calculation');}
render(source);let before=plain(run('actual()'));render(source);assert.deepEqual(plain(run('actual()')),before,'Unchanged snapshot performs no series writes');
const changed=structuredClone(source);changed.at(-1).close+=.4;changed.at(-1).volume+=10;render(changed);let after=plain(run('actual()'));assert(after.every((s,i)=>s.sets===before[i].sets),'Last candle update keeps every complete series');assert(after[0].updates>before[0].updates);
const appended=[...changed,{...changed.at(-1),time:changed.at(-1).time+60000,close:262}];before=after;render(appended);after=plain(run('actual()'));assert(after.every((s,i)=>s.sets===before[i].sets),'Appended candle is incremental for candles and every indicator');
run('applyTradeLivePriceChart(263,input.at(-1).time+1000)');const tickRows=plain(run('tradeCandleData')).map(c=>({...c,time:c.time*1000}));render(tickRows);
const correction=structuredClone(tickRows);correction[30].close-=.5;before=plain(run('actual()'));render(correction);after=plain(run('actual()'));assert(after[0].sets>before[0].sets,'Historical correction replaces complete candle history');
render(correction.slice(3));assert.equal(run('tradeCandleSeries.rows.length'),correction.length-3,'Sliding windows drop old candles');
before=plain(run('actual()'));run("tradeSymbol='ETHUSDT';tradeChartNeedsFit=true");render(correction.slice(3));after=plain(run('actual()'));assert(after.every((s,i)=>s.sets>before[i].sets),'Pair/interval reset replaces every series');
console.log('PASS unchanged snapshots, final-bar updates, new bars, live ticks, historical corrections, sliding windows and pair changes; all 14 series match full calculations');
