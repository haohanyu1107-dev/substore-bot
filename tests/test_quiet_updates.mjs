// Exercise the real startup/poll/dispatch path in a child with no live transports or data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bot = fileURLToPath(new URL('../bot.mjs', import.meta.url));
const actor = 8101;
const markers = ['MSG_CANARY', 'NODE_CANARY', 'CB_CANARY', 'CAPTION_CANARY', 'ERR_CANARY', 'TG_TOKEN_CANARY'];
// /menu accepts an argument, so the real command path can be checked without fetching a URL.
const updates = [
  {message:{chat:{id:actor},text:'/menu https://example.invalid/?t=MSG_CANARY'}},
  {message:{chat:{id:8102},text:'trojan://NODE_CANARY@node.invalid:443'}},
  {callback_query:{id:'query-1',message:{chat:{id:actor},message_id:9,text:'CAPTION_CANARY'},data:'deadnodes:noop:CB_CANARY'}},
  {message:{chat:{id:actor},text:'/start'}},
].map((u,i) => ({update_id:i+101,...u}));

// Record RPCs separately from the logs under test. fetch never delegates to a real network.
const mock = `import {appendFileSync} from 'node:fs';
const updates = ${JSON.stringify(updates)};
let phase='startup', polls=0, mid=10;
const wait = ms => new Promise(r => setTimeout(r,ms));
const ok = result => Response.json({ok:true,result});
globalThis.fetch = async (input,init={}) => {
  const u=new URL(input);
  if (u.origin !== 'http://127.0.0.1:1' || !u.pathname.startsWith('/botTG_TOKEN_CANARY/')) process.exit(80);
  const method=u.pathname.split('/').pop(), p=JSON.parse(init.body||'{}');
  appendFileSync(process.env.FAKE_TRACE, JSON.stringify({phase,method,p,offset:u.searchParams.get('offset')})+'\\n');
  if (method==='getMe') return ok({username:'fixture_bot'});
  if (method==='getUpdates') {
    polls++;
    if (polls===1) { await wait(4300); return Response.json({ok:false,error_code:503,description:'ERR_CANARY poll failure'}); }
    if (polls===2) { phase='updates'; return ok(updates); }
    phase='idle'; await wait(4300); process.emit('SIGTERM');
  }
  if (method==='answerCallbackQuery') return Response.json({ok:false,error_code:400,description:'ERR_CANARY callback failure'});
  return ok(method==='sendMessage' ? {message_id:++mid} : true);
};`;

test('startup is quiet; secret updates dispatch without leaking into either log stream', () => {
  const dir = mkdtempSync(path.join(tmpdir(),'tg-quiet-'));
  try {
    const db=path.join(dir,'db.json'), trace=path.join(dir,'rpc.jsonl');
    writeFileSync(db, JSON.stringify({users:{'8101':[], '8102':[], '8103':[]},shorts:{}}));
    const env={...process.env,BOT_TEST:'',BOT_NO_START:'0',BOT_TOKEN:'TG_TOKEN_CANARY',ALLOWED_IDS:String(actor),
      HOST:'127.0.0.1',PORT:'0',DATA_DIR:dir,DB_FILE:db,RAW_DIR:path.join(dir,'raw'),INSTANCE_LOCK:path.join(dir,'lock'),
      TG_API_BASE:'http://127.0.0.1:1',SUBSTORE_URL:'http://127.0.0.1:1',AUTO_HEALTH_CHECK:'0',AUTO_FLOW_REFRESH:'0',
      NODE_OPTIONS:'',FAKE_TRACE:trace};
    const child=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),bot],
      {env,cwd:dir,encoding:'utf8',timeout:20000});
    assert.ifError(child.error);
    assert.equal(child.status,0,child.stderr);
    for (const marker of markers) assert.equal((child.stdout+child.stderr).includes(marker),false,`logged sensitive field: ${marker}`);
    const calls=readFileSync(trace,'utf8').trim().split('\n').map(s=>JSON.parse(s));
    assert.deepEqual(calls.map(c=>c.method),['getMe','setChatMenuButton','setMyCommands','getUpdates','getUpdates',
      'sendMessage','sendMessage','answerCallbackQuery','sendMessage','getUpdates']);
    assert.deepEqual(calls.filter(c=>c.method==='getUpdates').map(c=>c.offset),['0','0','105']);
    assert.deepEqual(calls[1].p.menu_button,{type:'commands'});
    assert.ok(calls[2].p.commands.some(c=>c.command==='start'));
    const replies=calls.filter(c=>c.method==='sendMessage');
    assert.deepEqual(replies.map(c=>[c.phase,c.p.chat_id]),[['updates',actor],['updates',8102],['updates',actor]]);
    for (const {p} of [replies[0],replies[2]]) {
      assert.match(p.text,/订阅管理机器人/);
      assert.ok(p.reply_markup.keyboard.flat().some(b=>b.text==='📦 订阅列表'));
    }
    assert.ok(replies[1].p.reply_markup.inline_keyboard.length,'authorization gate still usable');
    assert.equal(calls.find(c=>c.method==='answerCallbackQuery').p.callback_query_id,'query-1');
    assert.match(child.stderr,/getUpdates not ok: 503/);
    assert.match(child.stderr,/tg answerCallbackQuery failed: 400/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
