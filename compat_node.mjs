// Node 端补齐层：把 Python 端独有、Node 端缺失的功能补进来。
// 挂载方式：在 handleMessage 内 `await compatRoute(...)`，命中即返回。
// 需要主文件的内部函数，因此通过 register() 注入，不做顶层静态 import（避免循环依赖）。

let H = null;

export function register(helpers) {
  H = helpers;
}

const SORTS = ['默认', '流量', '到期', '名称'];
const BUNDLE_TITLE = '单节点合集';

const norm = (t) => String(t || '').replace(/[\uFE0E\uFE0F\u200B-\u200F\u2060]/g, '').trim();

function sortMode(cid) {
  const m = H.DB.sorts && H.DB.sorts[String(cid)];
  return SORTS.includes(m) ? m : '默认';
}

function setSortMode(cid, mode) {
  H.DB.sorts = H.DB.sorts || {};
  H.DB.sorts[String(cid)] = mode;
  H.persist();
}

function applySort(subs, mode) {
  const out = subs.slice();
  if (mode === '流量') {
    out.sort((a, b) => {
      const la = H.effTotal(a) && !H.effUnlimited(a) ? H.effTotal(a) - (Number(H.effUsed(a)) || 0) : -1;
      const lb = H.effTotal(b) && !H.effUnlimited(b) ? H.effTotal(b) - (Number(H.effUsed(b)) || 0) : -1;
      return lb - la;
    });
  } else if (mode === '到期') {
    out.sort((a, b) => {
      const ea = H.effExpireNever(a) ? Number.MAX_SAFE_INTEGER : (H.effExpire(a) || Number.MAX_SAFE_INTEGER);
      const eb = H.effExpireNever(b) ? Number.MAX_SAFE_INTEGER : (H.effExpire(b) || Number.MAX_SAFE_INTEGER);
      return ea - eb;
    });
  } else if (mode === '名称') {
    out.sort((a, b) => H.subTitle(a).localeCompare(H.subTitle(b), 'zh-CN'));
  }
  return out;
}

function pick(subs, raw) {
  const q = String(raw || '').trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    const i = Number(q);
    if (i >= 1 && i <= subs.length) return subs[i - 1];
  }
  const low = q.toLowerCase();
  return subs.find((s) => `${H.subTitle(s)} ${s.url || ''}`.toLowerCase().includes(low)) || null;
}

// ────────── 命令实现 ──────────

async function cmdSort(cid, send, arg) {
  if (arg) {
    if (!SORTS.includes(arg)) {
      return send({ parse_mode: 'HTML', text: `❌ 不支持的排序：${H.esc(arg)}\n可选：${SORTS.join(' / ')}` });
    }
    setSortMode(cid, arg);
  }
  const cur = sortMode(cid);
  const kb = SORTS.map((m) => [{ text: `${m === cur ? '✅ ' : ''}${m}`, callback_data: `cpsort:${m}` }]);
  return send({
    parse_mode: 'HTML',
    text: `🔀 <b>列表排序</b>\n当前：<b>${cur}</b>\n\n点按钮切换，或 <code>/sort 流量</code>`,
    reply_markup: { inline_keyboard: kb },
  });
}

async function cmdFind(cid, send, arg) {
  const subs = H.subsOf(cid);
  const q = String(arg || '').trim().toLowerCase();
  if (!q) return send({ parse_mode: 'HTML', text: '用法：<code>/find 关键词</code>\n在订阅名称与链接中搜索。' });
  const hits = subs.filter((s) => `${H.subTitle(s)} ${s.url || ''}`.toLowerCase().includes(q));
  if (!hits.length) return send({ parse_mode: 'HTML', text: `🔍 没有匹配「${H.esc(arg)}」的订阅。` });
  const idx = hits.map((s) => subs.indexOf(s) + 1);
  const lines = hits.map((s, i) => {
    const st = H.subStatus(s);
    return `${st.e} <b>#${idx[i]}</b> ${H.esc(H.short(H.subTitle(s), 22))}`;
  });
  return send({
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    text: `🔍 <b>搜索「${H.esc(arg)}」</b> · ${hits.length} 个\n\n${lines.join('\n')}\n\n<i>用 /share 编号 取链接</i>`,
  });
}






async function cmdAuto(cid, send) {
  const cur = (H.DB.autoRefresh && H.DB.autoRefresh[String(cid)]) || {};
  const on = cur.on !== false;
  const mins = cur.minutes || 180;
  return send({
    parse_mode: 'HTML',
    text: `🔄 <b>自动刷新</b>\n状态：<b>${on ? '开启' : '关闭'}</b>\n间隔：${mins} 分钟\n\n<i>开启后按间隔自动拉取订阅流量与到期</i>`,
    reply_markup: {
      inline_keyboard: [
        [{ text: on ? '⏸ 关闭自动刷新' : '▶️ 开启自动刷新', callback_data: `cpauto:${on ? 'off' : 'on'}` }],
        [{ text: '⏱ 30 分钟', callback_data: 'cpauto:m30' }, { text: '⏱ 6 小时', callback_data: 'cpauto:m360' }],
      ],
    },
  });
}

async function cmdRenumber(cid, send) {
  const subs = H.subsOf(cid);
  subs.forEach((s, i) => { s.code = H.bindCode('sub', cid, s); s.idx = i + 1; });
  H.setSubs(cid, subs);
  return send({ parse_mode: 'HTML', text: `✅ 编号已重排，当前 ${subs.length} 条订阅。` });
}

async function cmdTemp(cid, send) {
  // Node 端没有独立「临时节点」表：单节点合集本身就是临时节点的落点
  const bundle = H.subsOf(cid).find((s) => s && s.bundle);
  const n = bundle && Array.isArray(bundle.nodes) ? bundle.nodes.length : 0;
  return send({
    parse_mode: 'HTML',
    text: `🧩 <b>临时节点</b>\n\n直接发节点链接给我即加入<b>${BUNDLE_TITLE}</b>，现有 <b>${n}</b> 个。\n用 <code>/agg</code> 取合集链接，<code>/delnode</code> 移除单个。`,
  });
}

async function cmdExpire(cid, send) {
  return send(H.soonText(H.subsOf(cid)));
}

async function cmdExport(cid, send) {
  return send({ parse_mode: 'HTML', text: '📦 用 <code>/agg</code> 生成聚合订阅链接。' });
}

async function cmdToken(cid, send) {
  return send({
    parse_mode: 'HTML',
    text: '🔑 <b>重置访问令牌</b>\n重置后旧订阅链接立即失效。',
    reply_markup: { inline_keyboard: [[{ text: '🔑 确认重置', callback_data: 'lf:resettoken' }]] },
  });
}

async function cmdRule(cid, send) {
  return send({ parse_mode: 'HTML', text: '⚙️ 订阅筛选与分流规则在 <code>/rules/</code> 页管理，或点下方「🚦 分流规则」。' });
}

async function cmdCollect(cid, send) {
  return send(H.bundlePanelText(cid));
}

// ────────── 路由 ──────────

const TABLE = [
  ['sort', cmdSort, true],
  ['find', cmdFind, true],
  ['auto', cmdAuto, false],
  ['renumber', cmdRenumber, false],
  ['temp', cmdTemp, false],
  ['expire', cmdExpire, false],
  ['export', cmdExport, false],
  ['token', cmdToken, false],
  ['rule', cmdRule, false],
  ['collect', cmdCollect, false],
];

export async function route(cid, text, send) {
  const m = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(norm(text));
  if (!m) return false;
  const name = m[1].toLowerCase();
  const arg = (m[2] || '').trim();
  const hit = TABLE.find(([n]) => n === name);
  if (!hit) return false;
  try {
    await hit[1](cid, send, arg);
  } catch (e) {
    await send({ parse_mode: 'HTML', text: `⚠️ 命令执行失败：${H.esc(String(e && e.message || e))}` });
  }
  return true;
}

// ────────── 回调 ──────────

export async function callback(cid, data, send, answer) {
  if (data === 'cpdel:no:0') {
    await answer('已取消');
    return true;
  }
  if (data.startsWith('cpsort:')) {
    const mode = data.split(':')[1];
    if (!SORTS.includes(mode)) return true;
    setSortMode(cid, mode);
    await answer(`已切换为 ${mode}`);
    const pages = H.listPages(applySort(H.subsOf(cid), mode), cid);
    for (const p of pages.slice(0, 2)) await send(p);
    return true;
  }
  if (data.startsWith('cpauto:')) {
    const v = data.split(':')[1];
    H.DB.autoRefresh = H.DB.autoRefresh || {};
    const cur = H.DB.autoRefresh[String(cid)] || { on: true, minutes: 180 };
    if (v === 'on') cur.on = true;
    else if (v === 'off') cur.on = false;
    else if (v.startsWith('m')) cur.minutes = Number(v.slice(1)) || 180;
    H.DB.autoRefresh[String(cid)] = cur;
    H.persist();
    await answer('已更新');
    await send({ parse_mode: 'HTML', text: `✅ 自动刷新：${cur.on ? '开启' : '关闭'}，间隔 ${cur.minutes} 分钟` });
    return true;
  }
  if (data === 'cptemp:clear') {
    // 临时节点真正的落点是合集订阅的 nodes（见 cmdTemp 的说明），
    // 原来清的 H.DB.temp[cid] 全库没人读，等于什么都没清。
    const subs = H.subsOf(cid);
    const bundle = subs.find((s) => s && s.bundle);
    if (!bundle) {
      await answer('还没有合集订阅');
      return true;
    }
    const n = Array.isArray(bundle.nodes) ? bundle.nodes.length : 0;
    bundle.nodes = [];
    H.setSubs(cid, subs);
    await answer('已清空');
    await send({ parse_mode: 'HTML', text: `🧹 已清空合集里的 ${n} 个临时节点。` });
    return true;
  }
  return false;
}

export { applySort, sortMode };
