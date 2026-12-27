// Isolated regression: cached aggregate security, atomic writes and shutdown.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-safety-'));
const src = new URL('../bot.mjs', import.meta.url).pathname;
const modulePath = path.join(dir, 'bot.mjs');
/// 2026-11-08：复制 bot.mjs 的相对 import 依赖，否则 ERR_MODULE_NOT_FOUND（历史遗留缺陷）
const BOT_DEPS = ['mini-api.mjs', 'qr.mjs', 'compat_node.mjs', 'ai_probe.mjs'];
for (const dep of BOT_DEPS) {
  const depSrc = new URL('../' + dep, import.meta.url).pathname;
  if (fs.existsSync(depSrc)) fs.writeFileSync(path.join(dir, dep), fs.readFileSync(depSrc));
}
fs.writeFileSync(modulePath, fs.readFileSync(src, 'utf8') + '\nexport { flushDb, aggCache };\n');
delete process.env.BOT_NO_START; delete process.env.DB_FILE;  // [2026-11-28] 外层环境隔离
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.DB_FILE = path.join(dir, 'db.json');
const seed = {users: {}, shorts: {}, codes: {aggtest: {code:'aggtest',kind:'agg',cid:'8599860611'}}};
fs.writeFileSync(process.env.DB_FILE, JSON.stringify(seed));
const m = await import(modulePath);
let passed = 0;
function check(ok, label) { assert.ok(ok, label); passed++; }
const cid = '8599860611';
function req(ua='clash', more={}) {
 return {url:'/d/aggtest/ClashMeta', headers:{'user-agent':ua,...more}, socket:{remoteAddress:'198.51.100.2'}};
}
async function call(r) {
 const out = {status:0,body:''};
 await m.httpRequest(r, {writeHead(status){out.status=status;},end(b){out.body=String(b||'');}});
 return out;
}
try {
 m.aggCache.set(`${cid}:clashmeta`, {ts:Date.now(), body:'cached subscription', contentType:'text/plain',headers:{}});
 m.setIpLock(cid,{uaCheck:true});
 check((await call(req('curl'))).status===403,'aggregate UA check before fresh cache');
 check((await call(req('curl',{'x-aggregate-warm':'1'}))).status===403,'public warm header cannot bypass guard');
 m.setIpLock(cid,{on:true,ip:'203.0.113.1'});
 check((await call(req())).status===403,'aggregate IP check before fresh cache');
 m.setIpLock(cid,{rateLimit:true});
 for(let i=0;i<m.RATE_MAX;i++) check((await call(req())).status===200,'allowed aggregate within rate quota');
 check((await call(req())).status===429,'aggregate rate quota enforced on cached download');
 m.setIpLock(cid,{uaCheck:true});
 m.aggCache.get(`${cid}:clashmeta`).ts=Date.now()-6*60*1000;
 check((await call(req('curl'))).status===403,'stale cache is guarded too');
 m.setIpLock(cid,null);
 m.DB.marker='first'; m.persist(); check(m.flushDb(),'explicit atomic flush succeeds');
 check(JSON.parse(fs.readFileSync(process.env.DB_FILE)).marker==='first','database contains last mutation');
 check((fs.statSync(process.env.DB_FILE).mode&0o777)===0o600,'database mode remains 0600');
 const realRename=fs.renameSync;
 try {
  fs.renameSync=()=>{throw new Error('injected rename failure');};
  m.DB.marker='second'; m.persist(); check(!m.flushDb(),'write failure is surfaced');
  check(JSON.parse(fs.readFileSync(process.env.DB_FILE)).marker==='first','failed replacement preserves old database');
  check(!fs.readdirSync(dir).some(f=>f.endsWith('.tmp')),'failed writes leave no temporary file');
 } finally { fs.renameSync=realRename; }
 check(m.flushDb(),'failed write remains dirty and can be retried');
 const childDb=path.join(dir,'child.json'); fs.writeFileSync(childDb,JSON.stringify(seed));
 const script=`const m=await import(${JSON.stringify(modulePath)});m.DB.marker='shutdown';m.persist();process.stdout.write('READY\\n');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',script],{env:{...process.env,DB_FILE:childDb},stdio:['ignore','pipe','pipe']});
 const exited=once(child,'exit');
 await once(child.stdout,'data'); child.kill('SIGTERM');
 const [code]=await exited;
 check(code===0,'SIGTERM exits successfully');
 check(JSON.parse(fs.readFileSync(childDb)).marker==='shutdown','SIGTERM flushes pending 500ms write');
 const badDb=path.join(dir,'bad.json');fs.writeFileSync(badDb,'{broken');
 const bad=spawnSync(process.execPath,[modulePath],{env:{...process.env,DB_FILE:badDb},encoding:'utf8',timeout:10000});
 check(bad.status!==0,'corrupt database fails closed');
 check(fs.readFileSync(badDb,'utf8')==='{broken','corrupt database is not overwritten');
 // Real HTTP server: malformed percent encoding must not crash node:http.
 const probe=http.createServer(); await new Promise(r=>probe.listen(0,'127.0.0.1',r));
 const port=probe.address().port; await new Promise(r=>probe.close(r));
 const httpChild=spawn(process.execPath,[modulePath],{env:{...process.env,BOT_HTTP:'1',PORT:String(port),DB_FILE:childDb},stdio:['ignore','pipe','pipe']});
 const httpExit=once(httpChild,'exit');
 try {
  await once(httpChild.stdout,'data');
  const response=await fetch(`http://127.0.0.1:${port}/d/%ZZ/ClashMeta`);
  check(response.status===400,'malformed URL returns 400');
  check((await fetch(`http://127.0.0.1:${port}/health`)).status===200,'server remains alive after malformed URL');
 } finally {httpChild.kill('SIGTERM');await httpExit;}
 console.log(`runtime safety: ${passed} assertions passed`);
} finally {
 m.flushDb();
 fs.rmSync(dir,{recursive:true,force:true});
}
