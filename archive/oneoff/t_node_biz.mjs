import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 只用副本，绝不碰生产数据
const SRC = '/opt/substore-bot/bot-data.json';
const COPY = path.join(os.tmpdir(), 't_node_copy.json');
fs.copyFileSync(SRC, COPY);
process.env.DB_FILE = COPY;

const B = await import('/opt/substore-bot/bot.mjs');
const C = await import('/opt/substore-bot/compat_node.mjs');

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));
const hum = n => (n == null ? '—' : String(n));

C.register({
  DB: B.DB, persist: B.persist, subsOf: B.subsOf, setSubs: B.setSubs,
  bindCode: B.bindCode, subPageLink: (cid, id) => `https://x/sub/${id}`,
  subTitle: B.subTitle, listPages: B.listPages, subStatus: B.subStatus,
  short, esc, effTotal: B.effTotal, effUsed: B.effUsed,
  effExpire: B.effExpire, effExpireNever: B.effExpireNever,
  effUnlimited: B.effUnlimited, hum,
  soonText: B.soonText || (() => '临期'),
  bundlePanelText: B.bundlePanelText || (() => '合集'),
  PUBLIC_BASE: 'https://sub4.haohannb.cc.cd',
});

const CID = '8599860611';
let captured = [];
const send = async p => { captured.push(p && (p.text || p.caption || JSON.stringify(p))); return true; };

const CASES = [
  ['/sort', '排序-无参'],
  ['/sort 流量', '排序-流量'],
  ['/sort 乱写', '排序-非法'],
  ['/find PLS', '搜索-PLS'],
  ['/find zzzzznotexist', '搜索-无结果'],
  ['/auto', '自动刷新面板'],
  ['/renumber', '重置编号'],
  ['/temp', '临时节点'],
  ['/expire', '到期视图'],
  ['/export', '导出格式'],
  ['/token', '令牌'],
  ['/rule', '分流面板'],
  ['/collect', '合集命令'],
];

for (const [text, label] of CASES) {
  captured = [];
  let handled = false;
  try {
    handled = await C.route(CID, text, send);
  } catch (e) {
    console.log(`== ${label} (${text}) -> ERR ${e && e.message ? e.message.slice(0, 160) : e}`);
    continue;
  }
  if (!handled) {
    console.log(`== ${label} (${text}) -> 未接管(将落到原生实现)`);
    continue;
  }
  const out = captured.length ? captured.join(' ‖ ') : '(无输出)';
  console.log(`== ${label} (${text}) -> ${String(out).replace(/\n/g, ' | ').slice(0, 210)}`);
}

// 回调验证
for (const data of ['cpauto:on', 'cpauto:off', 'cptemp:clear', 'cpsort:到期']) {
  captured = [];
  try {
    const r = await C.callback(CID, data, send, async () => true);
    const out = captured.length ? captured.join(' ‖ ') : '(无输出)';
    console.log(`== CB ${data} -> ${r ? '' : '(未处理)'} ${String(out).replace(/\n/g, ' | ').slice(0, 180)}`);
  } catch (e) {
    console.log(`== CB ${data} -> ERR ${e && e.message ? e.message.slice(0, 160) : e}`);
  }
}

// 排序是否真的改变顺序
const subs = B.subsOf(CID);
for (const m of ['默认', '流量', '到期', '名称']) {
  const s = C.applySort(subs.slice(), m);
  console.log(`== 排序 ${m} 前3: ` + s.slice(0, 3).map(x => B.subTitle(x, CID)).join(' / '));
}
