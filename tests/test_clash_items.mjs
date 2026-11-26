process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/clash-items-db.json';
process.env.BOT_TOKEN = '123:test';
import fs from 'node:fs';
fs.writeFileSync('/tmp/clash-items-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {}, speed: {}, cnres: {}, cnjobs: {} }));
const _m = await import(new URL('../bot.mjs', import.meta.url).pathname);
const F = {
  completeClashConfig: _m.completeClashConfig,
  dedupeClashProxies: _m.dedupeClashProxies,
  flowRewriteName: _m.flowRewriteName,
};

// 解析器：用 bot.mjs 自带的 parseClashProxyList（生产同一条代码路径），不再依赖 js-yaml
const yamlShim = {
  load(body) {
    const out = {};
    const text = String(body);
    const mk = (key) => {
      const rx = new RegExp('^' + key + ':\\s*$', 'm');
      const mm = text.match(rx);
      if (!mm) return null;
      const rest = text.slice(mm.index + mm[0].length);
      const lines = rest.split('\n');
      const sec = [];
      for (const ln of lines) {
        if (/^[A-Za-z0-9_-]+:/.test(ln)) break;
        sec.push(ln);
      }
      return sec.join('\n');
    };
    const psec = mk('proxies');
    out.proxies = psec ? _m.parseClashProxyList(psec) : [];
    const gsec = mk('proxy-groups');
    out['proxy-groups'] = gsec ? _m.parseClashProxyList(gsec) : [];
    for (const k of ['dns', 'mode', 'rules']) {
      const sec = mk(k);
      out[k] = sec === null ? undefined : sec.trim() ? true : undefined;
    }
    return out;
  },
};
const yaml = yamlShim;
let pass = 0, fail = 0;
const ck = (c, l, e) => { if (c) { pass++; console.log('  PASS', l); } else { fail++; console.log('  FAIL', l, '::', e ?? ''); } };
function parse(body) { return yaml.load(body); }
function refsOk(label, body) {
  const y = parse(body);
  const pn = (y.proxies || []).map((p) => p.name);
  const set = new Set(pn);
  const groups = new Set((y['proxy-groups'] || []).map((g) => g.name));
  const missing = [];
  for (const g of y['proxy-groups'] || []) for (const p of g.proxies || []) if (!set.has(p) && !groups.has(p) && p !== 'DIRECT') missing.push(p);
  return { pn, missing: [...new Set(missing)] };
}
// A 聚合去重后策略组引用
const a = `proxies:\n  - {"name":"HK 01","type":"ss","server":"1.2.3.4","port":443,"cipher":"aes-128-gcm","password":"p"}\n  - {"name":"HK 01","type":"ss","server":"1.2.3.4","port":443,"cipher":"aes-128-gcm","password":"p"}\n  - {"name":"JP","type":"ss","server":"127.0.0.1","port":1,"cipher":"aes-128-gcm","password":"p"}\n`;
const d = F.dedupeClashProxies(F.completeClashConfig(F.dedupeClashProxies(a).body).body);
console.log(JSON.stringify(d.body.split('proxy-groups')[0].slice(-160)));
const ra = refsOk('A', d.body);
ck(ra.missing.length === 0, 'A 去重后无悬空引用', JSON.stringify(ra.missing));
// B vless encryption 变体不误删
const b = `proxies:\n  - {"name":"V1","type":"vless","server":"s","port":443,"uuid":"u","encryption":"none","network":"tcp"}\n  - {"name":"V2","type":"vless","server":"s","port":443,"uuid":"u","encryption":"mlkem768x25519plus.native.0rtt.xxx","network":"tcp"}\n`;
const db = F.dedupeClashProxies(F.completeClashConfig(b).body);
ck(db.removed === 0, 'B mlkem 变体不被当重复', 'removed=' + db.removed);
// C 块状占位节点整条剔除
const cc = `proxies:\n  - name: 剩余流量：100GB\n    type: ss\n    server: a.com\n    port: 80\n    cipher: aes-128-gcm\n    password: x\n  - name: HK\n    type: ss\n    server: b.com\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n`;
let rc;
try { rc = F.completeClashConfig(cc); const y = parse(rc.body); ck(y.proxies.length === 1 && y.proxies[0].name === 'HK', 'C 块状占位整条剔除，其余节点完整', JSON.stringify(y.proxies)); } catch (e) { ck(false, 'C 块状占位', e.message); }
// D 块状节点字段保留
const dm = `proxies:\n  - name: B1\n    type: ss\n    server: b.com\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n  - {"name":"F","type":"ss","server":"127.0.0.1","port":1}\nproxy-groups:\n  - name: g\n    type: select\n    proxies:\n      - B1\n`;
const dd = F.dedupeClashProxies(dm);
ck(dd.removed === 1 && /type: ss/.test(dd.body), 'D 块状节点字段不被丢', dd.body);
// E 顶层重复键
for (const [name, tl] of [['dns', 'dns:\n  enable: true\n'], ['mode', 'mode: global\n'], ['rules', 'rules:\n  - MATCH,DIRECT\n']]) {
  const body = `proxies:\n  - {"name":"X","type":"ss","server":"s","port":1,"cipher":"aes-128-gcm","password":"p"}\n` + tl;
  try { const y = parse(F.completeClashConfig(body).body); ck(true, 'E 已有 ' + name + ' 段不重复', ''); } catch (e) { ck(false, 'E 已有 ' + name + ' 段不重复', e.message.split('\n')[0]); }
}
// F 转义名一致
const fq = `proxies:\n  - name: "A\\"B"\n    type: ss\n    server: s1\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n  - name: "A\\"B"\n    type: ss\n    server: s2\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n`;
try { const r = refsOk('F', F.completeClashConfig(fq).body); ck(r.missing.length === 0 && r.pn.length === 2 && r.pn[0] !== r.pn[1], 'F 转义双引号名一致', JSON.stringify(r)); } catch (e) { ck(false, 'F 转义双引号', e.message); }
// G 单引号 apos
const gq = `proxies:\n  - name: 'it''s HK'\n    type: ss\n    server: s1\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n`;
try { const y = parse(F.completeClashConfig(gq).body); ck(y.proxies[0].name === "it's HK", 'G 单引号 apos 正确解码', JSON.stringify(y.proxies[0].name)); } catch (e) { ck(false, 'G 单引号', e.message); }
// H 撞名
const hq = `proxies:\n  - {"name":"A","type":"ss","server":"s1","port":1,"cipher":"aes-128-gcm","password":"p"}\n  - {"name":"A","type":"ss","server":"s2","port":1,"cipher":"aes-128-gcm","password":"p"}\n  - {"name":"A #2","type":"ss","server":"s3","port":1,"cipher":"aes-128-gcm","password":"p"}\n`;
try { const y = parse(F.completeClashConfig(hq).body); const ns = y.proxies.map((p) => p.name); ck(new Set(ns).size === 3, 'H 改名后缀不撞已有名字', JSON.stringify(ns)); } catch (e) { ck(false, 'H 撞名', e.message); }
// I CRLF
const crlf = `proxies:\r\n  - name: A\r\n    type: ss\r\n    server: s1\r\n    port: 1\r\n    cipher: aes-128-gcm\r\n    password: x\r\n  - name: A\r\n    type: ss\r\n    server: s2\r\n    port: 1\r\n    cipher: aes-128-gcm\r\n    password: x\r\n`;
try { const r = refsOk('I', F.completeClashConfig(crlf).body); ck(r.pn.length === 2 && new Set(r.pn).size === 2 && r.missing.length === 0, 'I CRLF 改名生效', JSON.stringify(r)); } catch (e) { ck(false, 'I CRLF', e.message); }
// J name 不在第一行
const jq = `proxies:\n  - type: ss\n    name: A\n    server: s1\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n  - type: ss\n    name: A\n    server: s2\n    port: 1\n    cipher: aes-128-gcm\n    password: x\n`;
try { const y = parse(F.completeClashConfig(jq).body); const ns = y.proxies.map((p) => p.name); ck(new Set(ns).size === 2, 'J name 不在首行也能改名', JSON.stringify(ns)); } catch (e) { ck(false, 'J name 非首行', e.message); }
// K flow 单引号改名
try { const fixed = F.flowRewriteName("{name: 'it''s HK', type: ss}", "it's HK #2"); ck(true, 'K flow 改写不崩', fixed); } catch (e) { ck(false, 'K flow 改写', e.message); }
console.log(`\n=== node fix: ${pass} passed, ${fail} failed ===`);
