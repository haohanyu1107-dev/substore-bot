// SB-55 回归：注册到 Sub-Store 的远程订阅必须带「实际成功的 UA」。
// 背景：Sub-Store 默认 UA clash.meta/v1.19.31 对按 UA 分流的机场会 403，
// 导致 /download 500、bot 短链 /d/ 502。DB 里 flow.uaFallback 记着成功 UA。
//
// 静态审计 + 真实模块端到端（mock Sub-Store + 按 UA 分流的源站）。
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// ---- 静态审计：注册参数里必须走 remoteRegPayload ----
ok('S1 定义 remoteRegPayload', /function remoteRegPayload\(/.test(src));
ok('S2 payload 取 flow.uaFallback', /flow\?\.uaFallback/.test(src));
ok('S3 addSub 使用 remoteRegPayload', /JSON\.stringify\(remoteRegPayload\(useName, link, flow\)\)/.test(src));
ok('S4 restoreSubInStore 使用 remoteRegPayload', /JSON\.stringify\(remoteRegPayload\(sub\.name, sub\.url, sub\.flow\)\)/.test(src));

// ---- 真实模块端到端 ----
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.DB_FILE = '/tmp/test-remote-reg-ua-db.json';
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, codes: {}, shorts: {} }));

const VERGE = 'clash-verge/v2.5.8';
const CFW = 'ClashforWindows/0.19.23';
const TOKEN = 'tok';
const REAL_URL = 'https://dasho.xn--cp3a08l.com/api/v1/pq/' + TOKEN;
const phRaw = `proxies:\n  - {name: 不支持您的代理软件, type: ss, server: 127.0.0.1, port: 6666, cipher: aes-128-gcm, password: x}\n`;
const realRaw = `proxies:\n` + ['01', '02', '03', '04', '05', '06']
  .map(i => `  - {name: 新加坡${i}, type: vless, server: s${i}.example.com, port: 443, uuid: u${i}, udp: true}\n`).join('');

const posts = [];
const prevFetch = globalThis.fetch;
globalThis.fetch = async (url, opt = {}) => {
  const u = String(url);
  const method = (opt.method || 'GET').toUpperCase();
  if (u.includes('127.0.0.1:18990')) {
    if (u.includes('/api/subs') && method === 'POST') {
      posts.push(JSON.parse(opt.body || '{}'));
      const body = { status: 'success' };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    }
    if (u.includes('/api/sub/') && method === 'DELETE') {
      const body = { status: 'success' };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    }
    const body = { status: 'success', data: [] };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }
  // 源站按 UA 分流：主 UA / CFW 给占位，verge 给真节点
  const ua = String(opt.headers?.['user-agent'] || '');
  const raw = ua === VERGE ? realRaw : phRaw;
  return {
    ok: true, status: 200,
    headers: new Map([['subscription-userinfo', 'upload=0; download=0; total=5368709120000; expire=1806580033']]),
    text: async () => raw,
  };
};

try {
  const m = await import(new URL('../bot.mjs?regua=1', import.meta.url).href);
  const { remoteRegPayload, restoreSubInStore, addSub } = m;

  await (async () => {
    try {
      const p = remoteRegPayload('tg1-abc', REAL_URL, { uaFallback: VERGE });
      assert(p.source === 'remote' && p.url === REAL_URL && p.ua === VERGE, JSON.stringify(p));
      ok('A1 注册参数带成功 UA', true);
    } catch (e) { ok('A1 注册参数带成功 UA', false, e.message); }
  })();

  await (async () => {
    try {
      const p = remoteRegPayload('tg1-normal', 'https://example.com/sub', { ok: true, nodes: 10 });
      assert(!('ua' in p), JSON.stringify(p));
      ok('A2 普通订阅不硬塞 ua', true);
    } catch (e) { ok('A2 普通订阅不硬塞 ua', false, e.message); }
  })();

  await (async () => {
    try {
      const p = remoteRegPayload('tg1-x', REAL_URL, { ua: CFW });
      assert(p.ua === CFW, JSON.stringify(p));
      ok('A3 flow.ua 可作兜底来源', true);
    } catch (e) { ok('A3 flow.ua 可作兜底来源', false, e.message); }
  })();

  await (async () => {
    try {
      posts.length = 0;
      const cid = '8599860611';
      const r = await addSub(cid, REAL_URL);
      assert(!r.invalid, 'addSub 判无效');
      const hit = posts.find(p => String(p.url) === REAL_URL);
      assert(!!hit, '无注册 POST');
      assert(hit.ua === VERGE, `注册未带 ${VERGE}：${JSON.stringify(hit)}`);
      const sub = (r.list || []).find(s => String(s.url) === REAL_URL);
      assert(!!sub, '订阅未入库');
      assert(sub.flow?.uaFallback === VERGE || sub.flow?.ua === VERGE, 'DB flow 未保留成功 UA');
      ok('A4 addSub 注册 POST 带 verge UA + DB 保留', true);
    } catch (e) { ok('A4 addSub 注册 POST 带 verge UA + DB 保留', false, e.message); }
  })();

  await (async () => {
    try {
      posts.length = 0;
      const okRestore = await restoreSubInStore('8599860611', {
        name: 'tg1-restore', url: REAL_URL,
        flow: { ok: true, nodes: 62, uaFallback: VERGE },
      });
      assert(okRestore === true, '重建失败');
      assert(posts[0]?.ua === VERGE, `重建未带 UA：${JSON.stringify(posts[0])}`);
      ok('A5 reconcile 重建订阅也带 UA', true);
    } catch (e) { ok('A5 reconcile 重建订阅也带 UA', false, e.message); }
  })();
} catch (e) {
  ok('模块加载', false, e.stack || e.message);
} finally {
  globalThis.fetch = prevFetch;
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
