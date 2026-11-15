import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createReleaseManifest} from '../scripts/release-manifest.mjs';
const root=await fs.mkdtemp(path.join(os.tmpdir(),'solvex-manifest-'));
const write=async(name,data)=>{await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),data);};
const check=()=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/check-release.mjs',import.meta.url))],{encoding:'utf8',env:{...process.env,RELEASE_ROOT:root}});
try{
 await write('frontend/main.ts','original');await write('public/app/assets/index-hash.js','bundle');await write('public/app/index.html','<html><head></head><body></body></html>');
 const manifest=await createReleaseManifest(root,path.join(root,'public/app'));
 await write('.release-manifest.json',JSON.stringify(manifest));await fs.copyFile(path.join(root,'public/app/index.html'),path.join(root,'public/index.html'));
 assert.equal(check().status,0);
 await write('frontend/main.ts','changed');let result=check();assert.notEqual(result.status,0);assert.match(result.stderr,/frontend\/main.ts/);await write('frontend/main.ts','original');
 await write('src/added.js','extra');result=check();assert.notEqual(result.status,0);assert.match(result.stderr,/added after build/);await fs.unlink(path.join(root,'src/added.js'));
 await fs.unlink(path.join(root,'public/app/assets/index-hash.js'));result=check();assert.notEqual(result.status,0);assert.match(result.stderr,/index-hash.js/);await write('public/app/assets/index-hash.js','bundle');
 await write('public/index.html','old HTML');result=check();assert.notEqual(result.status,0);assert.match(result.stderr,/public\/index.html/);
 console.log('PASS release verification detects changed sources, added sources, missing chunks and stale HTML');
}finally{await fs.rm(root,{recursive:true,force:true});}
