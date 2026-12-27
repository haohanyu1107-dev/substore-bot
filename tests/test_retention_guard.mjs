import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Use the real callback dispatcher, not a copy of the selection or deletion logic.
test('health reports and old keyboards retain subscriptions; explicit deletion still works', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sub-retain-'));
  const db = path.join(dir, 'db.json');
  const cid = 8080123;
  const settings = { BOT_TEST:'1', BOT_NO_START:'1', BOT_HTTP:'0', BOT_TOKEN:'fixture', ALLOWED_IDS:String(cid),
    DB_FILE:db, DATA_DIR:dir, RAW_DIR:path.join(dir, 'raw'), RAW_IN_DB:'1', AUTO_FLOW_REFRESH:'0', AUTO_HEALTH_CHECK:'0',
    SUBSTORE_URL:'http://store.invalid', TG_API_BASE:'http://telegram.invalid', FETCH_HOST_ALLOW:'origin.invalid' };
  const prior = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
    for (const [k,v] of Object.entries(prior)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive:true, force:true });
  });
  Object.assign(process.env, settings);
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({host:url.host, method:init.method, path:url.pathname, body:typeof init.body === 'string' ? JSON.parse(init.body) : null});
    if (url.host === 'origin.invalid') return new Response('invalid token', {status:410});
    if (url.host === 'telegram.invalid') return Response.json({ok:true, result:{message_id:42}});
    if (url.host === 'store.invalid' && init.method === 'DELETE') return Response.json({status:'success'});
    throw Error('unexpected fetch: ' + url.origin);
  };
  const now = Date.now();
  const cases = [
    ['token', {err:'HTTP 403',bodyHint:'invalid token'}],
    ['account', {err:'HTTP 403',bodyHint:'account has been disabled'}],
    ['http404', {err:'HTTP 404',failStreak:3}], ['http410', {err:'HTTP 410',failStreak:3}],
    ['http403', {err:'HTTP 403',failStreak:10,lastOkAt:now - 9*864e5}],
    ['dns', {err:'dns',errKind:'dns',failStreak:2}], ['refused', {err:'refused',errKind:'refused',failStreak:3}],
    ['expired', {expire:Math.floor((now-8*864e5)/1000)}], ['drained', {total:1e9,download:1e9}],
    ['no-evidence', {err:'HTTP 410',failStreak:3,nodes:0}],
  ];
  const subs = cases.map(([name, flow],i) => ({name, title:name, code:'c'+i, url:'https://origin.invalid/'+name,
    flow:{ok:true,checkedAt:now,nodes:40,...flow}}));
  const source = { users:{[cid]:subs}, codes:{}, shorts:{}, trash:[], nodeExclude:{} };
  for (const s of subs) {
    source.codes[s.code] = {kind:'sub',code:s.code,cid:String(cid),name:s.name,title:s.title};
    source.shorts['s'+s.code] = {url:'https://fixture.invalid/s/'+s.code};
  }
  // A reachable final entry sits outside a head-only sample; stale or partial failures on another sub do not prove all dead.
  const samples = Array.from({length:40}, (_,i)=>({s:`node-${i}.invalid`,p:443,rn:`node-${i}`,d:i===39?22:null}));
  subs[0].flow.raw = 'proxies:\n'+samples.map(x=>`  - {name: ${x.rn}, type: http, server: ${x.s}, port: 443}`).join('\n');
  source.speed = {c0:{ts:now,total:40,count:40,nodes:samples}, c1:{ts:now-9*864e5,total:40,count:1,nodes:samples.slice(0,1)}};
  writeFileSync(db, JSON.stringify(source));
  const m = await import('../bot.mjs');
  const stored = m.subsOf(cid);
  for (const s of stored) assert.equal(m.subHealth(s).hard,true,'fixture must exercise hard: '+s.name);
  assert.deepEqual(m.deletableGroups(m.healthGroups(stored)),[]);
  assert.equal(m.speedResultOf('c0').ok[0].rawname,'node-39');
  assert.equal(m.speedResultOf('c1'),null);
  let mid = 42;
  const callback = data => m.handleCallback({id:'cb-'+data, data, message:{chat:{id:cid},message_id:mid++}, from:{id:cid}});
  const before = structuredClone({subs:stored, codes:m.DB.codes, shorts:m.DB.shorts, trash:m.DB.trash});
  for (const data of ['lf:list:health','lf:list:delfailed','lf:list:delfailed']) {
    calls.length = 0;
    await callback(data);
    assert.deepEqual(calls.map(c => [c.host,c.path.split('/').at(-1)]),
      [['telegram.invalid','answerCallbackQuery'], ['telegram.invalid','editMessageText']]);
    const panel = calls.at(-1).body;
    assert.match(panel.text,/存量节点/);
    for (const s of stored) assert.ok(panel.text.includes(s.title),s.name);
    assert.equal(panel.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='lf:list:delfailed'),false);
    assert.deepEqual({subs:m.subsOf(cid),codes:m.DB.codes,shorts:m.DB.shorts,trash:m.DB.trash},before);
  }
  for (const refresh of [
    () => m.handleMessage({text:'确认更新',chat:{id:cid,type:'private'},message_id:mid++,from:{id:cid}}),
    () => callback('lf:list:refreshdo'),
  ]) {
    calls.length = 0;
    await refresh();
    const report = calls.at(-1)?.body;
    assert.match(report?.text || '',/存量节点/);
    assert.ok(stored.every(s=>m.subHealth(s).hard===true));
    assert.equal(report.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='lf:list:delfailed'),false);
    assert.ok(calls.some(c=>c.host==='origin.invalid'));
    assert.ok(calls.every(c=>['origin.invalid','telegram.invalid'].includes(c.host)));
    assert.deepEqual(m.subsOf(cid).map(s=>s.code),before.subs.map(s=>s.code));
    assert.deepEqual(m.DB.codes,before.codes);
    assert.deepEqual(m.DB.shorts,before.shorts);
    assert.deepEqual(m.DB.trash,before.trash);
  }
  calls.length = 0;
  await callback('delok:c0');
  assert.equal(m.subsOf(cid).length,before.subs.length-1);
  assert.equal(m.resolveCode('c0'),null);
  assert.ok(m.resolveCode('c1'));
  assert.equal(m.trashOf(cid).length,1);
  assert.deepEqual(calls.filter(c=>c.host==='store.invalid').map(c=>[c.method,c.path]), [['DELETE','/api/sub/token']]);
  m.forceFlushEx();
  assert.equal(JSON.parse(readFileSync(db,'utf8')).users[cid].length,before.subs.length-1);
});
