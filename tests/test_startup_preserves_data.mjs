import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bot = fileURLToPath(new URL('../bot.mjs', import.meta.url));
const stub = `globalThis.fetch = async input => {
  const url = new URL(input);
  if (url.origin !== 'http://127.0.0.1:1') throw Error('unexpected outbound fetch');
  const method = url.pathname.split('/').pop();
  console.log('mock:'+method);
  if (method === 'getUpdates') {
    setImmediate(() => process.emit('SIGTERM'));
    return new Promise(() => {});
  }
  return Response.json({ok:true,result:method === 'getMe' ? {username:'fixture_bot'} : true});
};`;

test('ordinary startup preserves user records and node exclusions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'subbot-startup-'));
  try {
    const db = path.join(dir, 'db.json');
    const users = { '9001':[], '9301':[], '9701':[], '10001':[] };
    const nodeExclude = { 'tg9123-example':['node-a'], 'latest-test-group':['node-b'], ordinary:['node-c'] };
    writeFileSync(db, JSON.stringify({users, shorts:{}, nodeExclude}));
    const env = {...process.env, BOT_TEST:'', BOT_NO_START:'0', BOT_TOKEN:'fixture', PORT:'0', HOST:'127.0.0.1',
      DATA_DIR:dir, DB_FILE:db, RAW_DIR:path.join(dir,'raw'), INSTANCE_LOCK:path.join(dir,'lock'),
      AUTO_FLOW_REFRESH:'0', AUTO_HEALTH_CHECK:'0', TG_API_BASE:'http://127.0.0.1:1', SUBSTORE_URL:'http://127.0.0.1:1', NODE_OPTIONS:''};
    const r = spawnSync(process.execPath, ['--import','data:text/javascript,'+encodeURIComponent(stub),bot], {env,cwd:dir,encoding:'utf8',timeout:10000});
    assert.ifError(r.error);
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(r.stdout.match(/mock:\w+/g), ['mock:getMe','mock:setChatMenuButton','mock:setMyCommands','mock:getUpdates']);
    const saved = JSON.parse(readFileSync(db,'utf8'));
    assert.deepEqual(saved.users,users);
    assert.deepEqual(saved.nodeExclude,nodeExclude);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
