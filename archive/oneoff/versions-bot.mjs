#!/usr/bin/env node
/**
 * TG 订阅查询机器人 — 纯 Node 单文件，无第三方依赖
 * 后端引擎: Sub-Store (sub-store-org/Sub-Store, 10.4k stars) Docker 容器
 *
 * 环境变量:
 *   BOT_TOKEN      Telegram bot token
 *   ALLOWED_IDS    逗号分隔的 TG user id，空 = 不限制
 *   SUBSTORE_URL   Sub-Store 后端地址(含 backend path)，如 http://127.0.0.1:8789/PATH
 *   PUBLIC_BASE    生成订阅链接用的公网地址，如 https://sub4.haohannb.cc.cd
 *   PORT           本进程 HTTP 端口(webhook 直连模式可选，默认走长轮询)
 */

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ALLOWED = (process.env.ALLOWED_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const SS = (process.env.SUBSTORE_URL || 'http://127.0.0.1:8789').replace(/\/+$/, '');
const PUBLIC_BASE = (process.env.PUBLIC_BASE || '').replace(/\/+$/, '');
// 短链/格式选择页用的公网域名(裸域名最短)，未配置则回退 PUBLIC_BASE
const SHORT_BASE = (process.env.SHORT_BASE || PUBLIC_BASE || '').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 8790);

const TG = `https://api.telegram.org/bot${BOT_TOKEN}`;
// 抓订阅统一用客户端 UA(部分机场按 UA 返回不同格式)，超时统一 20s
const SUB_UA = 'clash-verge/v1.7.2';
const FETCH_TIMEOUT = 20000;
// ────────── 节点测速（mihomo 内核）──────────
// 用本机 mihomo 跑真实延迟测试：拉订阅 Clash 配置 → 喂给内核 → 逐节点测 delay。
// 内核目录与二进制可通过环境变量覆盖（升级内核不用改代码）。
const MIHOMO_BIN = process.env.MIHOMO_BIN || '/opt/mihomo-core/mihomo';
const MIHOMO_DIR = process.env.MIHOMO_DIR || '/opt/mihomo-core';
// 测速实例统一用高位端口，避免和用户自己的 mihomo(7890/9090) 冲突
const SPEED_PORT = Number(process.env.SPEED_TEST_PORT || 17890);

// 支持的转换格式(/share 与 /agg 的 target 参数)。key = Sub-Store 规范名
// badge/desc: 格式选择页的视觉标识(徽章字符 + 一句话说明)
// dl: 客户端导入 deep link 模板({url} 处填订阅链接)，无此字段则直接下载内容
// ⚠️ 与 Sub-Store 上游同步：格式清单来自
//    sub-store-org/Sub-Store → backend/src/core/proxy-utils/producers/index.js
//    检查同步: node scripts/check_upstream.mjs
// 客户端 deep link（已核对官方文档 / 客户端源码）：
//   Surge      surge://install-config?url=<enc>            （Surge 官方）
//   SurgeMac   同上
//   Stash      stash://install-config?url=<enc>            （Stash 官方）
//   Loon       loon://import?sub=<enc>                     （Loon 官方：sub 导入配置）
//   QX         quantumult-x:///add-resource?remote-resource=<enc-json>（QX 官方）
//   Clash Meta clash://install-config?url=<enc>&name=<enc> （ClashMetaForAndroid 官方）
//   Shadowrocket shadowrocket://add/sub://<b64>            （社区通用）
//   Surfboard  surfboard:///install-config?url=<enc>       （Surfboard 官方，注意三个斜杠）
//   Egern      egern:/profiles/new?name=<n>&url=<enc>      （Egern 官方）
const TARGETS = {
  ClashMeta:    { label: 'Clash Meta',   aliases: ['clashmeta', 'meta', 'clash-meta', 'mihomo'], badge: 'CM', desc: 'Mihomo 内核 · 支持全部新协议', dl: 'clash://install-config?url={url}&name={name}' },
  'sing-box':   { label: 'Sing-box',     aliases: ['singbox', 'sing-box', 'sbox'], badge: 'SB', desc: 'SFA · SFI · SFM 系', dl: 'sing-box://import-remote-profile?url={url}#{name}' },
  Surge:        { label: 'Surge',        aliases: ['surge'], badge: 'SG', desc: 'iPhone · Surge 4/5 配置', dl: 'surge://install-config?url={url}' },
  SurgeMac:     { label: 'Surge Mac',    aliases: ['surgemac', 'surge-mac'], badge: 'SM', desc: 'macOS 桌面版', dl: 'surge://install-config?url={url}' },
  QX:           { label: 'Quantumult X', aliases: ['qx', 'quantumultx', 'quantumult'], badge: 'QX', desc: 'iPhone · 圈X 分段配置', dl: 'quantumult-x:///add-resource?remote-resource={qxres}' },
  Loon:         { label: 'Loon',         aliases: ['loon'], badge: 'LO', desc: 'iPhone · Loon 配置', dl: 'loon://import?sub={url}' },
  Stash:        { label: 'Stash',        aliases: ['stash'], badge: 'ST', desc: 'iPhone / Mac · Clash 系', dl: 'stash://install-config?url={url}' },
  Shadowrocket: { label: '小火箭',        aliases: ['shadowrocket', 'sr', 'rocket', '小火箭', '火箭'], badge: '🚀', desc: 'Shadowrocket · base64 订阅', dl: 'shadowrocket://add/sub://{b64}' },
  Surfboard:    { label: 'Surfboard',    aliases: ['surfboard', 'surf', '冲浪板'], badge: 'SF', desc: 'Android · Surge 兼容配置', dl: 'surfboard:///install-config?url={url}' },
  Egern:        { label: 'Egern',        aliases: ['egern'], badge: 'EG', desc: 'iPhone / Mac · 高级客户端', dl: 'egern:/profiles/new?name={name}&url={url}' },
  V2Ray:        { label: 'V2Ray',        aliases: ['v2ray', 'v2'], badge: 'V2', desc: 'v2rayN · 通用 base64 订阅' },
  URI:          { label: 'URI 列表',      aliases: ['uri', 'plain', 'link', '链接列表'], badge: '🔗', desc: '通用 · 未编码节点链接' },
  JSON:         { label: 'JSON 通用',     aliases: ['json'], badge: '{}', desc: 'sing-box JSON 结构' },
  Clash:        { label: 'Clash',        aliases: ['clash'], badge: 'CL', desc: '旧版内核（自动回退 Meta 内核）', dl: 'clash://install-config?url={url}&name={name}' },
};
const TARGET_KEYS = Object.keys(TARGETS);
// 把用户输入的格式名归一化为 Sub-Store 规范名；无法识别返回 null
function normTarget(input) {
  if (!input) return null;
  const q = String(input).toLowerCase().replace(/[\s_-]+/g, '');
  for (const k of TARGET_KEYS) {
    if (k.toLowerCase() === q || TARGETS[k].aliases.some(a => a.replace(/[\s_-]+/g, '') === q)) return k;
  }
  return null;
}
function fmtHint() { return TARGET_KEYS.join(' / '); }
// 默认格式：ClashMeta 是实际推荐内核（/d/ 路由也会把 Clash 自动回退到 ClashMeta）
const DEFAULT_FMT = 'ClashMeta';

// ────────── KV: 内存 Map + 落盘 JSON ──────────
import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
const DB_FILE = process.env.DB_FILE || new URL('./bot-data.json', import.meta.url).pathname;
let DB = { users: {}, shorts: {} };
try { DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
let flushTimer = null;
function persist() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(DB)); } catch (e) { console.error('persist:', e.message); }
  }, 500);
}

// ────────── Telegram API ──────────
// 底部常驻键盘（ReplyKeyboard）：常用功能一键直达，无需记命令。
// 参考 sublinkPro / wizwiz 等项目的做法——把高频操作放在输入框下方。
// 说明：ReplyKeyboard 的按钮文本会作为普通消息发出，由 handleMessage 的文字匹配处理。
const TG_API_TIMEOUT = Number(process.env.TG_API_TIMEOUT || 20000);
const TG_FILE_TIMEOUT = Number(process.env.TG_FILE_TIMEOUT || 60000);
const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '📋 订阅列表' }, { text: '⏰ 临期提醒' }],
    [{ text: '📦 自建合集' }, { text: '🔗 聚合链接' }],
    [{ text: '🔄 更新订阅' }, { text: '⚡ 节点测速' }],
    [{ text: '🛡 去广告' }, { text: '🚦 分流规则' }],
    [{ text: '🧩 格式列表' }, { text: '❓ 使用帮助' }],
    [{ text: '🎛 主菜单' }],
  ],
  resize_keyboard: true,
  input_field_placeholder: '发送订阅链接即可添加 · 或点下方按钮',
};
async function tgCall(method, payload) {
  // 普通回复统一挂底部键盘（保持功能入口常驻）；带 inline 按钮的消息不受影响，
  // 若某条消息自带 reply_markup 则尊重之。
  if (method === 'sendMessage' && payload && payload.reply_markup === undefined) {
    payload = { ...payload, reply_markup: MAIN_KEYBOARD };
  }
  // 文件类接口走 multipart（JSON 无法发送二进制）
  if (payload && (payload.document || payload.photo) && typeof FormData !== 'undefined') {
    const fd = new FormData();
    for (const [k, v] of Object.entries(payload)) {
      if (k === 'document') {
        const blob = v instanceof Blob ? v : new Blob([v]);
        fd.append('document', blob, payload.file_name || 'file.txt');
      } else if (v !== undefined && v !== null) {
        fd.append(k, String(v));
      }
    }
    try {
      const r = await fetch(`${TG}/${method}`, {
        method: 'POST',
        body: fd,
        signal: AbortSignal.timeout(TG_FILE_TIMEOUT),
      });
      return await r.json();
    } catch (e) {
      console.error('tgCall(multipart):', e.message);
      return { ok: false };
    }
  }
  try {
    const r = await fetch(`${TG}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TG_API_TIMEOUT),
    });
    const j = await r.json();
    // Telegram 的 API 错误以前被静默吞掉，排障时看不到线索。
    // 例外：「message is not modified」是重复点同一按钮的正常现象，不计为错误。
    if (j && j.ok === false && !/not modified/i.test(j.description || '')) {
      console.error(`tg ${method} failed: ${j.error_code} ${j.description || ''}`.slice(0, 220));
    }
    return j;
  } catch (e) {
    console.error(`tg ${method}:`, e.message);
    return { ok: false };
  }
}

// ────────── Sub-Store API ──────────
async function ssJson(path, init) {
  try {
    const r = await fetch(`${SS}${path}`, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
    return await r.json();
  } catch (e) {
    return { status: 'failed', error: { message: e.message } };
  }
}

// 源站常不返回 profile-title，从订阅 URL 派生一个可辨识名字
function guessTitle(link) {
  try {
    const u = new URL(String(link));
    const host = u.hostname.replace(/^www\./i, '');
    const seg = decodeURIComponent((u.pathname.split('/').filter(Boolean).pop() || '')).trim();
    if (host.includes('gist.githubusercontent.com') && seg && seg.length <= 40) return seg;
    const GENERIC = /^(www|sub|api|app|node|cdn|v1|v2|s|ss|link|share|dl|download|proxy|cloud|us|hk|jp|sg|de|nl|uk|eu)$/i;
    const cand = host.split('.').filter(l => l.length >= 3 && !GENERIC.test(l) && !/^\d+$/.test(l));
    if (cand.length) return cand[0].length <= 24 ? cand[0] : host;
    return host;
  } catch { return ''; }
}
// 内部 name 形如 tg8599860611-nto58d，不适合展示
function isInternalName(t) { return /^tg\d+-[a-z0-9]{4,12}$/i.test(String(t || '').trim()); }
// 判断新标题是否比旧标题更有信息量（决定 /r 时是否覆盖）
// 场景：一排订阅都叫 wesleyww（源站不给 profile-title 时的兜底名），
// 之后从 content-disposition 解析出真实机场名(如 iKuuu_V2)，就应该换掉
function isBetterTitle(oldT, newT, url) {
  const o = String(oldT || '').trim();
  const n = String(newT || '').trim();
  if (!n) return false;
  if (!o || isInternalName(o)) return true;
  if (o === n) return false;
  // 旧标题 == 宿主推断名（如 sub.wesleyww.cc.cd → wesleyww），说明它是兜底值而非真实名
  const guessed = guessTitle(url);
  if (guessed && o === guessed) return true;
  // 旧标题是纯 ASCII 的域名片段，新标题含中文/更长 → 更可能是真实机场名
  const asciiShort = /^[a-z0-9._-]+$/i.test(o) && o.length <= 16;
  if (asciiShort && n.length > o.length) return true;
  return false;
}
function subTitle(s) {
  let t = String(s?.title || '').trim();
  // 部分源站的 profile-title 是 "base64:xxx" 编码形态
  if (/^base64:/i.test(t)) t = parseTitleHeader(t);
  if (t && !isInternalName(t)) return t;
  return guessTitle(s?.url) || t || '我的订阅';
}

// 解析 profile-title 响应头：部分源站返回 base64:xxx 或 URL 编码
function parseTitleHeader(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^base64:/i.test(s)) {
    const d = b64dec(s.replace(/^base64:/i, ''), false);
    if (d) s = d;
  }
  try { s = decodeURIComponent(s); } catch {}
  return s.replace(/;.*$/, '').trim();
}

// 从 content-disposition 提取文件名作为订阅标题
// 支持: attachment; filename*=UTF-8''xxx.yaml  和  filename="xxx.yaml"
function parseTitleFromDisposition(cd) {
  const s = String(cd || '');
  if (!s) return '';
  let name = '';
  // RFC 5987 形式（机场最常见）
  const ext = s.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
  if (ext) {
    try { name = decodeURIComponent(ext[1].trim()); } catch { name = ext[1].trim(); }
  }
  if (!name) {
    const plain = s.match(/filename\s*=\s*"([^"]+)"/i) || s.match(/filename\s*=\s*([^;]+)/i);
    if (plain) {
      name = plain[1].trim().replace(/^["']|["']$/g, '');
      try { name = decodeURIComponent(name); } catch {}
    }
  }
  if (!name) return '';
  // 去掉扩展名与常见后缀噪声
  name = name.replace(/\.(ya?ml|txt|conf|json|ini)$/i, '').replace(/\.(ya?ml|txt)$/i, '');
  name = cleanName(name).replace(/^[\s._-]+|[\s._-]+$/g, '');
  // 太短或纯数字的没有信息量
  if (name.length < 2 || /^[\d._-]+$/.test(name)) return '';
  return name.slice(0, 40);
}

// 直接抓订阅响应头拿流量(不依赖 Sub-Store，最快)
async function fetchFlow(link) {
  const out = { ok: false, title: '', upload: 0, download: 0, total: 0, expire: 0, nodes: 0, hasInfo: false };
  try {
    const r = await fetch(link, {
      headers: { 'user-agent': SUB_UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!r.ok) { out.err = `HTTP ${r.status}`; return out; }
    const h = r.headers;
    // 标题优先级：profile-title(标准) → content-disposition filename(机场常用) → 宿主推断
    out.title = parseTitleHeader(h.get('profile-title') || h.get('Profile-Title') || '');
    if (!out.title) out.title = parseTitleFromDisposition(h.get('content-disposition') || '');
    const info = h.get('subscription-userinfo') || h.get('Subscription-Userinfo') || '';
    const num = k => {
      const m = info.match(new RegExp(`${k}=([-+]?[0-9.]+(?:e[-+]?[0-9]+)?)`, 'i'));
      return m ? Number(m[1]) : 0;
    };
    out.upload = num('upload');
    out.download = num('download');
    out.total = num('total');
    out.expire = num('expire');
    out.hasInfo = !!info;

    // 部分机场不用标准头，改用自定义头/正文说明流量。
    // 注意：x-remaining-downloads 是"剩余下载次数"而非流量，只在数字大时才当流量看
    if (!info) {
      const g = (name) => h.get(name) || '';
      const exp = g('x-expire') || g('x-expire-time') || g('profile-expire');
      if (exp) { const v = Number(exp); if (v > 0) out.expire = v > 1e12 ? Math.floor(v / 1000) : v; }
    }

    const body = await r.text();
    out.bytes = body.length;
    out.raw = body;
    out.nodes = countNodes(body);

    // 正文里的流量/到期说明（机场常把信息写进节点名或注释，如 "剩余流量：393.7 GB"）
    // 注意：机场会在关键词里插零宽字符防抓取（"剩\u200b余流量"），必须先清洗
    if (!out.total || !out.expire) {
      const t = body.slice(0, 6000).replace(INVIS, '');
      const sizeRe = '([0-9.]+\\s*(?:TB|GB|MB|KB|T|G|M|K)\\s*B?)';
      const remM = t.match(new RegExp('(?:剩余流量|剩余|Remaining)[：:\\s│|]*' + sizeRe, 'i'));
      if (remM) out.remainHint = remM[1].trim();
      const totM = t.match(new RegExp('(?:总流量|总计|Total)[：:\\s│|]*' + sizeRe, 'i'));
      if (totM && !out.total) out.totalHint = totM[1].trim();
      const usedM = t.match(new RegExp('(?:已用流量|已用)[：:\\s│|]*' + sizeRe, 'i'));
      if (usedM) out.usedHint = usedM[1].trim();
      const expM = t.match(/(?:到期时间|过期时间|到期|Expire)[：:\s│|]*([0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2})/i);
      if (expM && !out.expire) out.expireHint = expM[1];
    }
    out.ok = !!info || out.bytes >= 20;
    if (!out.ok) out.err = 'empty body';
  } catch (e) {
    out.err = e.message;
  }
  return out;
}

function countNodes(body) {
  const text = (body || '').trim();
  if (!text) return 0;
  const n = parseNodes(text).length;
  if (n) return n;
  // parseNodes 未覆盖时退回粗略统计(含 proxies: 也可能解析失败，如裸"-"列表项)
  const plain = plainNodeCount(text);
  if (plain) return plain;
  // 最后兜底：proxies 段里的列表项个数
  if (/^\s*proxies\s*:/m.test(text)) {
    const sec = text.slice(text.search(/^\s*proxies\s*:/m)).replace(/^[^\n]*/, '');
    const cut = sec.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
    const body2 = cut > 0 ? sec.slice(0, cut) : sec;
    const m = body2.match(/^\s*-\s*(?:\{|[a-zA-Z-]+\s*:)?/gm);
    return m ? m.length : 0;
  }
  return 0;
}
function plainNodeCount(text) {
  let t = String(text || '').trim();
  const plain = /^(ss|vless|trojan|vmess|hysteria2|hy2|tuic|socks|socks5):/i.test(t);
  if (!plain && /^[A-Za-z0-9+/=\s]+$/.test(t)) {
    const dec = b64dec(t);
    if (dec) t = dec;
  }
  const m = t.match(/(?:^|[\r\n,])(?=(ss|vless|trojan|vmess|hysteria2|hy2|tuic|socks5?):\/\/)/gi);
  return m ? m.length : 0;
}

// ────────── 业务 ──────────
function subsOf(cid) { return DB.users[String(cid)] || []; }
function setSubs(cid, list) { DB.users[String(cid)] = list; persist(); }

// 订阅链接归一化：用于判断"是不是同一条订阅"。
// 机场常给出同一条订阅的不同写法（末尾斜杠、无用查询参数、大小写主机名），
// 不归一化就会被当成多条，列表里出现一排同名订阅。
function normSubUrl(u) {
  const s = String(u || '').trim();
  try {
    const x = new URL(s);
    x.hash = '';
    x.hostname = x.hostname.toLowerCase();
    // 去掉不影响订阅内容的常见追踪/格式参数
    for (const k of [...x.searchParams.keys()]) {
      if (/^(flag|token|_|t|ts|timestamp|utm_\w+|from|ref)$/i.test(k)) x.searchParams.delete(k);
    }
    let out = x.toString();
    // 末尾斜杠、默认端口归一
    out = out.replace(/\/+$/, '').replace(/^(\w+:\/\/[^/]+):(80|443)(?=\/|$)/, (m) => m.replace(/:(80|443)$/, ''));
    return out;
  } catch { return s; }
}
function makeName(cid, url) {
  const key = normSubUrl(url);
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0;
  return `tg${cid}-${h.toString(36)}`;
}

// ────────── 订阅体检（过期/失效/耗尽/占位识别） ──────────
// 机场常用"占位节点"广播状态（如「下载次数已用尽，请重新领取」，或 server 指向
// 127.0.0.1）。这类订阅客户端导入后不可用，但流量头可能是 0，必须靠内容特征识别。
const PLACEHOLDER_NAME_RE = /下载次数|重新领取|请续费|已到期|已过期|流量.*(用完|用尽)|用完|用尽|请购买|已失效|设备数|超限|试用|维护中|停机|恢复使用|余额不足|套餐.*(到期|过期)|公告|距离下次重置|剩余流量[：:]|^到期[：:]|^官网[：:]|^订阅[：:]|^通知[：:]/i;
const PLACEHOLDER_STRONG_RE = /下载次数已用尽|重新领取|请续费|订阅已失效|流量已用尽|套餐已到期/;
function isFakeNode(n) {
  const nm = cleanName(n?.name || '');
  const sv = String(n?.server || '');
  if (/^(127\.0\.0\.1|0\.0\.0\.0|localhost|::1)$/i.test(sv)) return true;
  return PLACEHOLDER_NAME_RE.test(nm);
}
// 整条订阅是否"全为占位内容"；命中返回原因文案，否则返回空串
function placeholderInfo(flow) {
  const raw = String(flow?.raw || '');
  if (!raw.trim()) return '';
  let nodes = [];
  try { nodes = parseNodes(raw); } catch { nodes = []; }
  if (nodes.length) {
    if (nodes.every(isFakeNode)) return `内容全为占位通知（${short(cleanName(nodes[0]?.name || '') || 'notice', 16)}）`;
    return '';
  }
  const m = raw.match(PLACEHOLDER_STRONG_RE);
  const mini = /"(?:server|add)"\s*:\s*"(?:127\.0\.0\.1|0\.0\.0\.0|localhost)"/i.test(raw)
    || /server:\s*(?:127\.0\.0\.1|0\.0\.0\.0|localhost)\b/i.test(raw);
  if ((m || mini) && countNodes(raw) <= 2) return `内容为占位通知（${m ? m[0] : '本地地址占位'}）`;
  return '';
}
// 单节点(URI)是否占位/无效
function isFakeUri(u) {
  const s = String(u || '');
  if (!s) return true;
  if (PLACEHOLDER_NAME_RE.test(uriName(s) || '')) return true;
  if (/@(127\.0\.0\.1|0\.0\.0\.0|localhost)([:/?#]|$)/i.test(s)) return true;
  if (/^vmess:\/\//i.test(s)) {
    const dec = b64dec(s.replace(/^vmess:\/\//i, ''), false);
    if (dec) { try { const j = JSON.parse(dec); if (/^(127\.0\.0\.1|0\.0\.0\.0|localhost)$/i.test(String(j.add || ''))) return true; } catch {} }
  }
  return false;
}
// 订阅健康分类：ok / invalid / placeholder / exhausted / expired / zero / unknown
function subHealth(s) {
  const f = s?.flow;
  if (!f) return { cat: 'unknown', why: '' };
  if (f.err) return { cat: 'invalid', why: f.err === 'empty body' ? '返回内容为空' : `无法访问（${f.err}）` };
  const ph = placeholderInfo(f);
  if (ph) return { cat: 'placeholder', why: ph };
  const used = (f.upload || 0) + (f.download || 0);
  if (f.total && used >= f.total) { const p = humPair(used, f.total); return { cat: 'exhausted', why: `流量已耗尽（${p[0]} / ${p[1]}）` }; }
  if (f.expire && f.expire > 946684800 && f.expire * 1000 < Date.now()) return { cat: 'expired', why: `已于 ${date(f.expire)} 过期` };
  if (!s.local && !s.bundle && (f.nodes || 0) <= 0) return { cat: 'zero', why: '未解析到节点' };
  return { cat: 'ok', why: '' };
}
// 剔除合集里的占位/无效节点；返回移除数
async function pruneBundleFakeNodes(cid) {
  const b = bundleOf(cid);
  if (!b || !Array.isArray(b.nodes) || !b.nodes.length) return 0;
  const keep = b.nodes.filter(u => !isFakeUri(u));
  const n = b.nodes.length - keep.length;
  if (!n) return 0;
  if (!keep.length) { await dropSub(cid, b); return n; }
  b.nodes = keep;
  b.flow = { ...(b.flow || {}), ok: true, nodes: keep.length };
  await bundleSync(cid, b);
  return n;
}

// 判定订阅是否无效：URL 非法 / 网络失败 / HTTP 非 2xx / 正文为空
// 注意：不因「解析不出节点」判无效——Surge/quanX 等非常见格式可能解析不到，
// 误删用户可用订阅的代价远大于漏放一个坏订阅
function isInvalid(flow) {
  if (!flow) return true;
  return !!flow.err;
}

// 从列表 + Sub-Store + 短码表彻底移除
async function dropSub(cid, sub) {
  const list = subsOf(cid).filter(s => s.name !== sub.name);
  setSubs(cid, list);
  unbindCode(sub);
  await ssJson(`/api/sub/${encodeURIComponent(sub.name)}`, { method: 'DELETE' }).catch(() => {});
  return list;
}

async function addSub(cid, link) {
  const subs = subsOf(cid);
  const name = makeName(cid, link);
  let regOk = true;
  // 已存在则先删再建(幂等更新)
  await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' });
  const reg = await ssJson('/api/subs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, source: 'remote', url: link }),
  });
  if (reg.status !== 'success' && reg.status !== undefined) regOk = false;

  const flow = await fetchFlow(link);

  // 无效订阅：不进列表，并把刚注册的从 Sub-Store 清掉
  if (isInvalid(flow)) {
    await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
    const why = flow.err === 'empty body' ? '返回内容为空'
      : `无法访问（${esc(flow.err || '未知错误')}）`;
    return {
      text: [
        `❌ <b>订阅无效，已自动丢弃</b>`,
        `${why}`,
        '',
        `<i>${esc(short(link))}</i>`,
      ].join('\n'),
      list: subs,
      invalid: true,
    };
  }

  // 占位内容（机场公告/已用尽提示等）：同样丢弃，避免污染列表
  const phWhy = placeholderInfo(flow);
  if (phWhy) {
    await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
    return {
      text: [
        `❌ <b>订阅无可用的节点，已自动丢弃</b>`,
        `${esc(phWhy)}`,
        '',
        `<i>${esc(short(link))}</i>`,
      ].join('\n'),
      list: subs,
      invalid: true,
    };
  }

  const title = flow.title || guessTitle(link) || name;
  const existed = subs.some(s => normSubUrl(s.url) === normSubUrl(link));
  const list = subs.filter(s => normSubUrl(s.url) !== normSubUrl(link));
  const item = { name, url: link, title, flow, ts: Date.now() };
  list.unshift(item);
  bindCode('sub', cid, item);
  setSubs(cid, list);

  // 小订阅(节点数 < SMALL_LIMIT)：直接并入单节点合集，不单独占一行
  if ((flow.nodes || 0) > 0 && (flow.nodes || 0) < SMALL_LIMIT) {
    const uris = await fetchUrisForSub(item);
    if (uris.length) {
      const r = await addSingleNodes(cid, uris);
      await dropSub(cid, item);
      const b = bundleOf(cid);
      const tail = (r.text || '').split('\n').slice(1).join('\n');
      return {
        text: [
          `📦 <b>${esc(title)}</b> 只有 ${flow.nodes} 个节点，已并入「${BUNDLE_TITLE}」`,
          tail,
          b ? `<i>合集现共 ${b.nodes.length} 个节点 · /nodes 查看清单</i>` : '',
        ].filter(Boolean).join('\n'),
        list: subsOf(cid), merged: true,
        entry: b ? { kind: 'sub', cid: String(cid), name: b.name, code: b.code, title: BUNDLE_TITLE } : null,
      };
    }
  }

  const lines = [existed
    ? `♻️ <b>订阅已更新</b> · ${esc(title)}`
    : `✅ <b>订阅已添加</b> · ${esc(title)}`];
  if (!regOk) lines.push('⚠️ Sub-Store 注册失败，转换链接暂不可用');
  lines.push('', `<blockquote>${flowCardText(flow)}</blockquote>`);
  return { text: lines.join('\n'), list, entry: { kind: 'sub', cid: String(cid), name: item.name, code: item.code, title } };
}

// 流量信息转 blockquote 卡片文本(供添加成功 / 详情复用)
function flowCardText(f) {
  if (!f) return 'ℹ️ 尚无数据，发 /r 刷新';
  if (!f.ok) return `⚠️ 抓取失败${f.err ? '：' + esc(short(f.err, 30)) : ''}\n<i>发 /r 重试</i>`;
  const out = [];
  const used = (f.upload || 0) + (f.download || 0);
  const st = saneTotal(f);
  if (st) {
    const left = Math.max(st - used, 0);
    const pct = Math.min(100, Math.round(used / st * 100));
    const [lft, tot] = humPair(left, st);
    out.push(`💧 <b>剩 ${lft}</b> / ${tot}  <code>${bar(pct)}</code> ${pct}%`);
  } else if (used) {
    out.push(`💧 已用 <b>${hum(used)}</b> <i>（源站未返回总量）</i>`);
  } else if (f.remainHint) {
    out.push(`💧 剩余 <b>${f.remainHint}</b>`);
  } else if (f.totalHint) {
    out.push(`💧 总量 <b>${f.totalHint}</b>`);
  }
  if (f.expire) {
    const d = daysLeft(f.expire);
    out.push(`⏰ ${date(f.expire)}${d >= 0 ? ` <i>（剩 ${d} 天）</i>` : ' <b>（已过期）</b>'}`);
  } else if (f.expireHint) {
    out.push(`⏰ 到期 ${esc(f.expireHint)}`);
  } else {
    out.push('⏰ <i>长期有效</i>');
  }
  if (f.nodes) out.push(`📦 <b>${f.nodes}</b> 个节点`);
  if (!out.length) out.push('ℹ️ <i>源站未提供流量与到期信息</i>');
  return out.join('\n');
}

// 本地内容导入: TXT/YAML/JSON 文本或多条节点链接 -> 本地订阅(由 Sub-Store 解析转换)
async function importLocal(cid, content, titleHint) {
  const subs = subsOf(cid);
  const clean = String(content || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return { text: '⚠️ <b>内容为空</b>', list: subs };
  const nodes = parseNodes(clean).length || countNodes(clean);
  // 内容里没有任何节点 → 视为无效，不注册、不入库
  if (!nodes) {
    return { text: '❌ <b>内容无效，已丢弃</b>\n未解析到任何节点，请检查粘贴的内容。', list: subs, invalid: true };
  }
  const name = makeName(cid, clean);
  const uris = bodyToUris(clean);
  // 小订阅(节点数 < SMALL_LIMIT)：并入单节点合集，不单独占一条
  if (nodes > 0 && nodes < SMALL_LIMIT && uris.length) {
    const r = await addSingleNodes(cid, uris);
    const b = bundleOf(cid);
    return {
      text: [
        `📦 内容只有 ${nodes} 个节点，已并入「${BUNDLE_TITLE}」`,
        (r.text || '').split('\n').slice(1).join('\n'),
        b ? `<i>合集现共 ${b.nodes.length} 个节点 · /nodes 查看清单</i>` : '',
      ].filter(Boolean).join('\n'),
      list: subsOf(cid), merged: true,
      entry: b ? { kind: 'sub', cid: String(cid), name: b.name, code: b.code, title: BUNDLE_TITLE } : null,
    };
  }
  await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' });
  const reg = await ssJson('/api/subs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, source: 'local', content: clean }),
  });
  const regOk = reg.status === 'success' || reg.status === undefined;

  const title = titleHint || `本地导入-${nodes}节点`;
  const list = subs.filter(s => s.name !== name);
  const item = { name, url: '', title, flow: { ok: true, nodes }, ts: Date.now(), local: true };
  list.unshift(item);
  bindCode('sub', cid, item);
  setSubs(cid, list);

  const lines = [`✅ <b>已导入</b> · ${esc(title)}`, `<i>${nodes} 个节点</i>`];
  if (!regOk) lines.push('⚠️ Sub-Store 注册失败，转换链接暂不可用');
  lines.push('', `🎯 选格式页`, `${esc(codeLink(item.code))}`);
  return { text: lines.join('\n'), list };
}

// 是否为节点链接文本(ss:// vless:// trojan:// vmess:// 等)
const URI_START = /^(ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\//i;
const URI_ANY = /\b(?:ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\/\S+/gi;
function looksLikeNodes(text) {
  const m = String(text).match(/(?:^|[\r\n,])(?=(ss|ssr|vless|vmess|trojan|hysteria2|hy2|tuic|anytls|socks5?):\/\/)/gi);
  return (m ? m.length : 0) >= 1;
}
// 从粘贴文本里抠出节点链接(按行取整行，兼容节点名带空格；一行多条时才按空白切)
function nodeUris(text) {
  const out = [];
  for (const raw of String(text || '').split(/[\r\n]+/)) {
    const ln = raw.trim().replace(/^["'、,]+|["'、,]+$/g, '');
    if (!ln) continue;
    const hits = ln.match(URI_ANY) || [];
    if (hits.length >= 2) out.push(...hits);
    else if (URI_START.test(ln)) out.push(ln);
  }
  return out;
}
// 从节点条目文本解析 server/port(JSON 单行 与 YAML 块两种写法)
// 注意：mihomo 的 /proxies API 出于安全不返回 server/port，必须从原文提取
function proxyEntryServer(entry) {
  const s = String(entry);
  let m = s.match(/"server"\s*:\s*"([^"]+)"/) || s.match(/'server'\s*:\s*'([^']+)'/);
  if (m) {
    const mp = s.match(/"port"\s*:\s*(\d+)/) || s.match(/'port'\s*:\s*(\d+)/);
    return { server: m[1], port: mp ? Number(mp[1]) : null };
  }
  m = s.match(/^\s+server\s*:\s*(\S+)/m);
  if (m) {
    const mp = s.match(/^\s+port\s*:\s*(\d+)/m);
    return { server: m[1].replace(/^["']|["']$/g, ''), port: mp ? Number(mp[1]) : null };
  }
  return { server: '', port: null };
}

// 从任意订阅正文提取可并入合集的 URI 列表
function bodyToUris(body){
  const t=String(body||'').trim();
  if(!t) return [];
  let uris=nodeUris(t);
  if(uris.length) return uris;
  const dec=b64dec(t);
  if(dec){ uris=nodeUris(dec); if(uris.length) return uris; }
  // Clash YAML 等：尝试用 parseNodes 解析后看是否能还原？fallback 直接按 URI_ANY 全文扫描
  const m=t.match(URI_ANY); if(m&&m.length) return m;
  if(dec){ const m2=dec.match(URI_ANY); if(m2&&m2.length) return m2; }
  return [];
}
async function fetchUrisForSub(sub){
  // 依次尝试：Sub-Store 的 V2Ray 转换(已归一为 URI) → 原订阅地址。
  // 本地导入的订阅没有 url，但同样能从 V2Ray 转换拿到 URI，所以无需额外分支。
  const candidates = [`${SS}/download/${encodeURIComponent(sub.name)}/V2Ray`, sub.url].filter(Boolean);
  for (const link of candidates) {
    try {
      const r = await fetch(link, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
      if (!r.ok) continue;
      const u = bodyToUris(await r.text());
      if (u.length) return u;
    } catch {}
  }
  return [];
}

// 同一节点换个备注名也算重复：去掉 #fragment 后比较
function uriKey(u) {
  const s = String(u).trim();
  const i = s.indexOf('#');
  return (i > 0 ? s.slice(0, i) : s).toLowerCase();
}

// ────────── 单节点合集 ──────────
// 粘贴零散节点链接时不再一条一个订阅，统一并入本地的「单节点合集」
const BUNDLE_TITLE = '单节点合集';
const SMALL_LIMIT = 5; // <5 节点视为小订阅，自动并入合集
function bundleOf(cid) { return subsOf(cid).find(s => s.bundle); }
async function bundleSync(cid, b) {
  await ssJson(`/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
  const reg = await ssJson('/api/subs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: b.name, source: 'local', content: b.nodes.join('\n') }),
  });
  return reg.status === 'success' || reg.status === undefined;
}
async function addSingleNodes(cid, uris) {
  const subs = subsOf(cid);
  let b = subs.find(s => s.bundle);
  if (!b) {
    b = { name: `tg${cid}-single`, url: '', title: BUNDLE_TITLE, local: true, bundle: true, nodes: [], flow: { ok: true, nodes: 0 }, ts: Date.now() };
    subs.unshift(b);
  }
  b.nodes = b.nodes || [];
  const seen = new Set(b.nodes.map(uriKey));
  const added = [], dup = [], fake = [];
  for (const u of uris) {
    // 占位通知类节点（127.0.0.1 / "下载次数已用尽"等）不进合集
    if (isFakeUri(u)) { fake.push(u); continue; }
    const k = uriKey(u);
    if (seen.has(k)) { dup.push(u); continue; }
    seen.add(k);
    b.nodes.push(u);
    added.push(u);
  }
  b.flow = { ok: true, nodes: b.nodes.length };
  b.ts = Date.now();
  if (!added.length) {
    setSubs(cid, subs);
    return {
      text: `ℹ️ 这些节点已在<b>${BUNDLE_TITLE}</b>里（共 ${b.nodes.length} 个）`
        + (dup.length ? `\n<i>跳过 ${dup.length} 个重复</i>` : '')
        + (fake.length ? `\n<i>已过滤 ${fake.length} 个占位/无效节点</i>` : '')
        + `\n<i>/nodes 查看 · /delnode 编号 移除</i>`,
      list: subs, dup: dup.length, fake: fake.length,
    };
  }
  const regOk = await bundleSync(cid, b);
  bindCode('sub', cid, b);
  setSubs(cid, subs);
  const names = added.map(u => cleanName(uriName(u)) || short(u, 18));
  const lines = [
    `📦 <b>已并入「${BUNDLE_TITLE}」</b>`,
    `<i>新增 ${added.length} 个 · 现共 ${b.nodes.length} 个</i>`,
    '',
    `<blockquote>${names.slice(0, 5).map(n => `· ${esc(short(n, 26))}`).join('\n')}`
      + (names.length > 5 ? `\n<i>…另有 ${names.length - 5} 个</i>` : '')
      + `</blockquote>`,
  ];
  if (dup.length) lines.push(`<i>跳过 ${dup.length} 个重复节点</i>`);
  if (fake.length) lines.push(`<i>已过滤 ${fake.length} 个占位/无效节点</i>`);
  if (!regOk) lines.push('⚠️ Sub-Store 注册失败，转换链接暂不可用');
  lines.push(`<i>/nodes 查看清单 · /delnode 编号 移除单个</i>`);
  return { text: lines.filter(Boolean).join('\n'), list: subs, added: added.length, entry: { kind: 'sub', cid: String(cid), name: b.name, code: b.code, title: BUNDLE_TITLE } };
}
async function dropBundleNode(cid, idx) {
  const subs = subsOf(cid);
  const b = subs.find(s => s.bundle);
  if (!b || !b.nodes || !b.nodes.length) return { parse_mode: 'HTML', text: '📭 <b>还没有单节点合集</b>\n把 vless / vmess / ss 链接发给我即可。' };
  const i = Number(idx) - 1;
  if (!(i >= 0 && i < b.nodes.length)) return { text: `合集里只有 ${b.nodes.length} 个节点，没有编号 ${idx}。发 /nodes 看清单。` };
  const [gone] = b.nodes.splice(i, 1);
  b.flow = { ok: true, nodes: b.nodes.length };
  b.ts = Date.now();
  let text;
  if (!b.nodes.length) {
    await ssJson(`/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
    setSubs(cid, subs.filter(s => s !== b));
    unbindCode(b);
    text = `🗑 已移除最后一个节点，<b>${BUNDLE_TITLE}</b>随之删除`;
  } else {
    await bundleSync(cid, b);
    setSubs(cid, subs);
    const pn = parseNodes(gone)[0];
    text = `🗑 已从合集移除: ${esc(short(pn ? nodeLabel(pn) : gone, 30))}\n<i>合集剩 ${b.nodes.length} 个节点</i>`;
  }
  return { text, list: subs };
}
function bundleNodesOf(sub) {
  return parseNodes((sub.nodes || []).join('\n')).map((n, i) => ({ ...n, idx: i + 1 }));
}
function bundleListText(cid) {
  const b = bundleOf(cid);
  if (!b || !b.nodes || !b.nodes.length) return { text: '📭 <b>还没有单节点合集</b>\n把 vless / vmess / ss 链接发给我，会自动归到这里。' };
  const parsed = bundleNodesOf(b);
  const rows = parsed.map(n => {
    const r = n.region || regionOf(n.name);
    const chips = [String(n.type || '?').toLowerCase(), n.tls, n.net].filter(Boolean).join(' · ');
    return `${r.flag || '🌐'} <b>${n.idx}. ${esc(short(nodeLabel(n), 22))}</b>\n     <code>${esc(n.server || '?')}${n.port ? ':' + n.port : ''}</code> · <i>${esc(chips)}</i>`;
  });
  const body = rows.length ? rows.join('\n') : '（节点格式未能识别，可用 /delnode 编号 清理）';
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: `📦 <b>${BUNDLE_TITLE}</b> · ${b.nodes.length} 个节点\n\n${body}\n\n<i>/delnode &lt;编号&gt; 移除单个 · /del 编号 删除整个合集</i>`,
  };
}

// 📦 自建合集面板（底部键盘「自建合集」入口）
// 展示合集概况 + 快捷操作按钮（查看节点 / 整合小订阅 / 导出 / 删除）
function bundlePanelText(cid) {
  const b = bundleOf(cid);
  if (!b || !b.nodes || !b.nodes.length) {
    return {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `📦 <b>自建合集</b>`,
        '',
        '<blockquote>📭 还没有合集</blockquote>',
        '',
        '<i>把 vless / vmess / ss 单节点链接发给我，会自动归入合集；</i>',
        '<i>也可以把少于 5 个节点的订阅自动并入。</i>',
      ].join('\n'),
      reply_markup: { inline_keyboard: [[{ text: '🔄 整合现有小订阅', callback_data: 'lf:list:merge' }]] },
    };
  }
  const parsed = bundleNodesOf(b);
  // 地区分布统计
  const dist = {};
  for (const n of parsed) {
    const r = n.region || regionOf(n.name);
    const k = r.key || 'other';
    dist[k] = (dist[k] || 0) + 1;
  }
  const chips = Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([k, v]) => `${REGION_FLAG[k] || '🌐'}${v}`).join(' ');
  const preview = parsed.slice(0, 6).map(n => {
    const r = n.region || regionOf(n.name);
    return `${r.flag || '🌐'} ${esc(short(nodeLabel(n), 24))}`;
  }).join('\n');
  const page = b.code ? codeLink(b.code) : '';
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📦 <b>自建合集</b>`,
      `<i>零散节点自动汇集 · 可独立导出</i>`,
      '',
      `<blockquote>🔢 <b>${b.nodes.length}</b> 个节点\n${chips ? `🌏 ${chips}\n` : ''}${preview}${parsed.length > 6 ? `\n<i>…另有 ${parsed.length - 6} 个</i>` : ''}</blockquote>`,
      '',
      page ? `🎯 选格式页\n${esc(page)}` : '',
    ].filter(Boolean).join('\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '📋 节点清单', callback_data: 'lf:list:nodes' }, { text: '🔗 取链接', callback_data: `link:${b.code || ''}` }],
      [{ text: '🧩 整合小订阅', callback_data: 'lf:list:merge' }, { text: '🗑 删除合集', callback_data: 'lf:list:delbundle' }],
      [{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }],
    ] },
  };
}

// ⚡ 测速选择器（底部键盘「节点测速」入口）
// 只列出订阅供选择，用户点编号后仅对该订阅测速（不批量测所有）
function speedPickerText(cid) {
  const subs = subsOf(cid);
  if (!subs.length) return { parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' };
  if (!mihomoAvailable()) {
    return { parse_mode: 'HTML', text: `⚠️ <b>测速内核未部署</b>\n\n把 mihomo 二进制放到 <code>${esc(MIHOMO_BIN)}</code> 即可启用。` };
  }
  // 只列前 8 个（当前页），带按钮选择
  const page = subs.slice(0, LIST_PAGE_SIZE);
  const rows = page.map((s, i) => {
    const f = s.flow || {};
    const st = subStatus(s);
    return `${st.e} <b>${i + 1}.</b> ${esc(short(subTitle(s), 20))} · <i>${f.nodes || s.nodes?.length || '?'} 节点</i>`;
  });
  const btns = [];
  for (let i = 0; i < page.length; i += 4) {
    btns.push(page.slice(i, i + 4).map((s, j) => {
      const idx = i + j + 1;
      const st = subStatus(s);
      return { text: `${st.e}${idx}`, callback_data: `speed:${s.code || bindCode('sub', cid, s)}` };
    }));
  }
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `⚡ <b>节点测速</b>`,
      `<i>选一个订阅测速（只测该订阅，不影响其它）</i>`,
      '',
      `<blockquote>${rows.join('\n')}</blockquote>`,
      subs.length > LIST_PAGE_SIZE ? `<i>共 ${subs.length} 个订阅，此处只列前 ${LIST_PAGE_SIZE} 个</i>` : '',
    ].filter(Boolean).join('\n'),
    reply_markup: { inline_keyboard: [...btns, [{ text: '📋 完整列表', callback_data: 'lp:list:1' }]] },
  };
}

// 存量小订阅一键合并到合集
async function consolidateSmall(cid){
  const subs=subsOf(cid);
  const small=subs.filter(s=>{
    if (s.bundle) return false;
    const n = s.flow?.nodes || (s.nodes?.length ?? 0);
    return n > 0 && n < SMALL_LIMIT;
  });
  if(!small.length) return { text: `ℹ️ 没有需要整合的小订阅（节点数 &lt; ${SMALL_LIMIT} 才会并入合集）。`, merged:0, removed:0 };
  let all=[]; const okSubs=[]; const failTitles=[];
  for(const sub of small){
    const uris = sub.nodes?.length ? sub.nodes : await fetchUrisForSub(sub);
    if (!uris.length) { failTitles.push(subTitle(sub)); continue; }
    all.push(...uris);
    okSubs.push(sub);
  }
  if(!all.length) return { text: `⚠️ ${small.length} 个小订阅都取不到节点内容，未做改动。`, merged:0, removed:0, failed:small.length };
  const res=await addSingleNodes(cid, all);
  for(const sub of okSubs) await dropSub(cid, sub);
  const b = bundleOf(cid);
  const lines = [
    `📦 已整合 ${okSubs.length} 个小订阅（&lt;${SMALL_LIMIT} 节点）到「${BUNDLE_TITLE}」`,
    `新增 ${res.added ?? 0} 个节点 · 合集现共 <b>${b ? b.nodes.length : 0}</b> 个`,
  ];
  if (failTitles.length) lines.push(`⚠️ ${failTitles.length} 个订阅取不到节点，已保留原样：${esc(failTitles.map(t=>short(t,14)).join('、'))}`);
  lines.push(`<i>/nodes 查看清单 · /delnode 编号 移除单个</i>`);
  return { text: lines.join('\n'), merged: okSubs.length, removed: okSubs.length, added: res.added ?? 0, failed: failTitles.length };
}

// 是否为订阅正文(base64 一段搞定)
function looksLikeB64Sub(text) {
  const t = String(text).trim();
  return /^[A-Za-z0-9+/=\s]{40,}$/.test(t) && !/^https?:\/\//i.test(t);
}

function linkOf(sub, target) {
  // Sub-Store 转换下载链接(走 PUBLIC_BASE -> nginx -> Sub-Store)
  const base = PUBLIC_BASE || SS;
  return `${base}/download/${encodeURIComponent(sub.name)}/${encodeURIComponent(target || 'Clash')}`;
}

// Sub-Store 组合订阅的内置去重脚本(operator 形式：必须定义并返回名为 operator 的函数)
const COLLECTION_DEDUP_SCRIPT = `async function operator(input = [], targetPlatform, context) {
  const key = (n) => [
    n.type || '',
    n.server || '',
    String(n.port || ''),
    n.uuid || n.password || n.cipher || n.psk || '',
    (n.network || '') + (n.path || '') + (n.sni || n.servername || ''),
  ].join('|');
  const seen = new Set();
  const out = [];
  for (const node of input) {
    const k = key(node);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(node);
  }
  console.log('[dedup] ' + input.length + ' -> ' + out.length);
  return out;
}`;
async function ensureCollection(cid) {
  const name = `tg${cid}-all`;
  const subs = subsOf(cid).map(s => s.name);
  if (!subs.length) return name;
  await ssJson(`/api/collection/${encodeURIComponent(name)}`, { method: 'DELETE' });
  await ssJson('/api/collections', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name, type: 'remote', subscriptions: subs, ignoreFailedRemoteSub: true,
      // 去重交给 Sub-Store 自己执行(比代理改写可靠)：客户端拿到的任何格式都已去重
      // 注意 type 必须含 "Script"，脚本放 args.content
      process: [{ type: 'Script Operator', args: { content: COLLECTION_DEDUP_SCRIPT } }],
    }),
  });
  return name;
}

function shortCode() {
  return Math.random().toString(36).slice(2, 8);
}

async function makeShort(url) {
  let code = shortCode();
  DB.shorts[code] = { url, ts: Date.now() };
  persist();
  return code;
}

// ────────── 短码: 订阅/聚合 → 格式选择页 ──────────
function codeLink(code) { return `${SHORT_BASE}/g/${code}`; }
function taken(c) { return !!(DB.codes && DB.codes[c]) || !!(DB.shorts && DB.shorts[c]); }
function genCode() {
  let c = '';
  do { c = Math.random().toString(36).slice(2, 8); } while (taken(c) || c.length < 6);
  return c;
}

// 为订阅取(或新建)短码。kind: 'sub' 单订阅 | 'agg' 聚合
function bindCode(kind, cid, sub) {
  DB.codes = DB.codes || {};
  if (kind === 'agg') {
    const key = `agg:${cid}`;
    let code = DB.index?.[key];
    if (!code || !DB.codes[code]) {
      code = genCode();
      DB.codes[code] = { code, kind: 'agg', cid: String(cid), title: '聚合订阅', ts: Date.now() };
      DB.index = DB.index || {};
      DB.index[key] = code;
      persist();
    }
    return code;
  }
  if (!sub.code || !DB.codes[sub.code]) {
    const code = genCode();
    sub.code = code;
    DB.codes[code] = { code, kind: 'sub', cid: String(cid), name: sub.name, title: subTitle(sub), ts: Date.now() };
    persist();
  } else {
    // 名称/标题可能因改名而变，保持同步
    const e = DB.codes[sub.code];
    if (e) { e.name = sub.name; e.title = subTitle(sub); e.cid = String(cid); }
  }
  return sub.code;
}

function resolveCode(code) {
  DB.codes = DB.codes || {};
  return DB.codes[code] || null;
}

// 订阅短链(点开后选格式)
function subPageLink(cid, sub) { return codeLink(bindCode('sub', cid, sub)); }
function aggPageLink(cid) { return codeLink(bindCode('agg', cid)); }

// 清理订阅关联短码(/del、自动清理等场景)：
// ①直接命中 sub.code；②按 name 反查兜底(历史上同一订阅可能绑过多个 code)。
// 同时清掉指向这些 code 的 /d/ shorts，避免残留死链。
function unbindCode(sub) {
  DB.codes = DB.codes || {};
  DB.shorts = DB.shorts || {};
  const hit = new Set();
  if (sub?.code && DB.codes[sub.code]) hit.add(sub.code);
  if (sub?.name) {
    for (const [c, v] of Object.entries(DB.codes)) {
      if (v?.kind === 'sub' && v.name === sub.name) hit.add(c);
    }
  }
  if (!hit.size) return;
  for (const c of hit) delete DB.codes[c];
  for (const [k, v] of Object.entries(DB.shorts)) {
    const url = (v && v.url) || '';
    for (const c of hit) {
      if (url.includes(`/d/${c}/`) || url.endsWith(`/d/${c}`)) { delete DB.shorts[k]; break; }
    }
  }
  persist();
}

// 该订阅可下载的具体格式链接
// ────────── 私有协议 type 归一化回退 ──────────
// 某些机场用私有 type 名(如 "x365" 实为 vless+reality+xhttp)。Sub-Store 的
// Clash Parser 在"解析阶段"就丢弃这些节点(输出只剩一行 proxies:)，且 process
// 脚本运行在解析之后、救不回来。这里直接抓源站原始文本，把私有 type 换成标准
// type 后由本机补全/透传。表现:导入后 0 节点 → 修复后节点齐全。
const PRIVATE_TYPE_MAP = { x365: 'vless' };
async function rawClashFallback(entry) {
  try {
    const info = await ssJson(`/api/sub/${encodeURIComponent(entry.name)}`);
    const srcUrl = info?.data?.url;
    if (!srcUrl) return null;
    const srcUa = info?.data?.ua || SUB_UA;
    const r = await fetch(srcUrl, { headers: { 'user-agent': srcUa }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    let text = await r.text();
    for (const [priv, std] of Object.entries(PRIVATE_TYPE_MAP)) {
      text = text.replace(new RegExp(`(\\\\btype\\\\s*:\\\\s*["']?)${priv}(["']?)`, 'g'), `$1${std}$2`);
      text = text.replace(new RegExp(`("type"\\\\s*:\\\\s*")${priv}(")`, 'g'), `$1${std}$2`);
    }
    if (!/^\s*proxies\s*:/m.test(text)) return null;
    return text;
  } catch { return null; }
}


// ────────── Clash 配置补全 ──────────
// Sub-Store 输出的 Clash 配置只有 proxies 段，没有 proxy-groups 和 rules。
// 多数 Clash 系客户端(Clash Verge / ClashX / Stash / Mihomo)要求配置完整，
// 缺失时会判定为无效配置 → 表现为"导入后 0 个节点"。
const CLASH_TARGETS = ['clash', 'clashmeta', 'mihomo', 'stash'];
function isClashBody(text) {
  return /^\s*proxies\s*:/m.test(text) && !/^\s*proxy-groups\s*:/m.test(text);
}
// 从 proxies 段提取节点名（保持顺序；重名自动加序号后缀，Clash 不允许重名）
function clashProxyNames(text) {
  const m = text.match(/^proxies\s*:/m);
  if (!m) return { names: [], dup: 0 };
  const after = text.slice(m.index + m[0].length);
  const cut = after.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
  const sec = cut > 0 ? after.slice(0, cut) : after;
  const names = [];
  const used = new Map();   // 原名 → 出现次数
  let dup = 0;
  for (const line of sec.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('-')) continue;
    let name = '';
    const body = t.replace(/^-\s*/, '');
    if (body.startsWith('{')) {
      try { name = JSON.parse(body.replace(/,\s*\}\s*$/, '}')).name || ''; } catch {
        const mm = body.match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/) || body.match(/'name'\s*:\s*'([^']*)'/) || body.match(/name\s*:\s*([^,}]+)/);
        if (mm) name = mm[1];
      }
    } else {
      const mm = body.match(/^name\s*:\s*(.*)$/);
      if (mm) name = yval(mm[1]);
    }
    name = cleanName(name);
    if (!name) continue;
    const n = (used.get(name) || 0) + 1;
    used.set(name, n);
    // 重名：加 #N 后缀保证唯一（Clash 会因重名拒绝加载整个配置）
    if (n > 1) { dup++; names.push(`${name} #${n}`); }
    else names.push(name);
  }
  return { names, dup };
}
// 为只有 proxies 的配置补上 proxy-groups 与 rules。
// 同时修复重名节点：Clash 遇到重复节点名会 fatal 拒绝加载整个配置，
// 表现就是"导入后 0 个节点"，所以必须重写 proxies 段里重名项的 name。
function completeClashConfig(text, opts = {}) {
  if (!isClashBody(text)) return { body: text, added: false, dup: 0 };
  const m = text.match(/^proxies\s*:/m);
  if (!m) return { body: text, added: false, dup: 0 };
  const headEnd = m.index + m[0].length;
  const after = text.slice(headEnd);
  const cut = after.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
  const secEnd = cut > 0 ? headEnd + cut : text.length;
  const section = text.slice(headEnd, secEnd);
  const tail = text.slice(secEnd);

  const used = new Map();
  const names = [];
  let dup = 0;
  const newSection = section.split('\n').map((line) => {
    const t = line.trim();
    if (!t.startsWith('-')) return line;
    let raw = '';
    const body = t.replace(/^-\s*/, '');
    if (body.startsWith('{')) {
      try { raw = JSON.parse(body.replace(/,\s*\}\s*$/, '}')).name || ''; } catch {
        const mm = body.match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/) || body.match(/'name'\s*:\s*'([^']*)'/) || body.match(/name\s*:\s*([^,}]+)/);
        if (mm) raw = mm[1];
      }
    } else {
      const mm = body.match(/^name\s*:\s*(.*)$/);
      if (mm) raw = yval(mm[1]);
    }
    const nm = cleanName(raw);
    if (!nm) return line;
    const n = (used.get(nm) || 0) + 1;
    used.set(nm, n);
    // 两种情况都要回写名字：
    //  1) 原名含零宽字符 → 策略组引用清洗后的名字，但节点还是原名，Clash 会报 not found 拒绝加载
    //  2) 重名 → Clash 直接 fatal "duplicate name"
    if (n === 1 && nm === raw) { names.push(nm); return line; }
    const nn = n > 1 ? `${nm} #${n}` : nm;
    if (n > 1) dup++;
    names.push(nn);
    if (body.startsWith('{')) {
      let fixed = body.replace(/("name"\s*:\s*")((?:[^"\\]|\\.)*)(")/, (s, a, _b, c) => a + nn.replace(/"/g, '\\"') + c);
      if (fixed === body) fixed = body.replace(/('name'\s*:\s*')([^']*)(')/, (s, a, _b, c) => a + nn + c);
      if (fixed === body) fixed = body.replace(/(name\s*:\s*)(?!["'])([^,}]+)/, (s, a, _b) => a + nn);
      if (fixed === body) return line;
      return line.replace(body, fixed);
    }
    return line.replace(/^(\s*name\s*:\s*).*$/, (s, a) => a + JSON.stringify(nn));
  }).join('\n');

  // 没有任何节点时不做补全（避免生成空策略组）
  if (!names.length) return { body: text, added: false, dup: 0 };
  const q = (s) => JSON.stringify(String(s));
  // headEnd 落在 "proxies:" 之后，newSection 以换行开头，这里保留它
  const out = [text.slice(0, headEnd) + newSection];
  const outLines = [];
  outLines.push('proxy-groups:');
  outLines.push('  - name: 🚀 节点选择');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  outLines.push('      - ♻️ 自动选择');
  outLines.push('      - DIRECT');
  for (const n of names) outLines.push(`      - ${q(n)}`);
  outLines.push('  - name: ♻️ 自动选择');
  outLines.push('    type: url-test');
  outLines.push('    url: http://www.gstatic.com/generate_204');
  outLines.push('    interval: 300');
  outLines.push('    tolerance: 50');
  outLines.push('    proxies:');
  for (const n of names) outLines.push(`      - ${q(n)}`);
  outLines.push('  - name: 🐟 漏网之鱼');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  outLines.push('      - 🚀 节点选择');
  outLines.push('      - DIRECT');
  // 分流策略组：给 AI / 媒体 / Telegram 各自一个可手动切换的出口。
  // 默认首选 🚀 节点选择（跟随主选择），用户可在客户端里单独改。
  for (const gn of ROUTE_GROUP_NAMES) {
    outLines.push(`  - name: ${gn}`);
    outLines.push('    type: select');
    outLines.push('    proxies:');
    outLines.push('      - 🚀 节点选择');
    outLines.push('      - ♻️ 自动选择');
    outLines.push('      - DIRECT');
    for (const n of names) outLines.push(`      - ${q(n)}`);
  }
  outLines.push('rules:');
  outLines.push('  - GEOIP,CN,DIRECT');
  outLines.push('  - MATCH,🐟 漏网之鱼');

  const body2 = out[0].replace(/\s+$/, '') + '\n' + outLines.join('\n') + '\n' + (tail ? tail.replace(/^\n+/, '') : '');
  return { body: body2, added: true, count: names.length, dup };
}

// 分流面板 —— /route
function routePanelText(cid) {
  const mode = routeModeOf(cid);
  const on = mode === 'on';
  const rows = ROUTE_ORDER.map((k) => {
    const g = ROUTE_GROUPS[k];
    return `· <b>${g.label}</b> → ${g.policy === 'DIRECT' ? '直连' : g.policy}`;
  });
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [
      [ on
        ? { text: '🚦 已开启 · 点此关闭', callback_data: 'rt:off' }
        : { text: '🚦 已关闭 · 点此开启', callback_data: 'rt:on' } ],
    ] },
    text: [
      `🚦 <b>分流规则</b>`,
      `当前：<b>${on ? '已开启' : '已关闭'}</b>`,
      '',
      '<b>规则顺序</b>',
      ...rows,
      '',
      '<b>生效范围</b>',
      '<blockquote>Clash Meta · mihomo · Stash · Surge · Loon · 圈X · sing-box\n'
      + '<i>这些格式的配置会自动带上前面的分流规则</i></blockquote>',
      '',
      '<b>策略组</b>',
      `输出配置里会多出 <b>🤖 AI 服务</b> · <b>🌍 国外媒体</b> · <b>📲 Telegram</b> 三个策略组，`,
      `默认跟随 <b>🚀 节点选择</b>，可在客户端里分别指定不同节点（例如 AI 走特定地区）。`,
      '',
      '<b>规则来源</b>',
      '<i>VPSDance/ai-proxy-rules（AI 服务，每日更新）+ '
      + 'MetaCubeX/meta-rules-dat（Telegram · 国内 · 媒体）+ '
      + 'Loyalsoldier/surge-rules（Surge 侧国内域名）</i>',
      '',
      '<i>规则集经本机域名分发（国内可直连），客户端自动拉取更新</i>',
    ].join('\n'),
  };
}

// 去广告面板 —— /ad
function adPanelText(cid) {
  const mode = adModeOf(cid);
  const label = { off: '❌ 已关闭', lite: '🛡 精简版（仅国内）', full: '🛡🛡 全量版' }[mode];
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🚫 <b>去广告</b>`,
      `当前：<b>${label}</b>`,
      '',
      '<b>两种模式</b>',
      '· <code>/ad lite</code>  仅拦截国内广告域名（体积小，推荐）',
      '· <code>/ad full</code>  全量拦截（含海外，规则更多）',
      '· <code>/ad off</code>   关闭',
      '',
      '<b>自动生效的客户端</b>',
      `<blockquote>📱 Clash Meta · Surfboard · sing-box
🍎 Surge · Loon · 圈X · Stash
💻 Clash Meta · sing-box · Surge Mac</blockquote>`,
      '<i>这些客户端的订阅里会自动带上去广告规则，到订阅里点「更新」即可</i>',
      '',
      '<b>小火箭（需手动装模块）</b>',
      '把下面地址加到 配置 → 模块：',
      `<code>${SR_AD_MODULE}</code>`,
      '',
      '<b>规则来源</b>',
      '<i>217heidai/adblockfilters — 合并 AdGuard Base/Chinese/Mobile、EasyList、EasyPrivacy、DNS-Blocklists PRO、OISD Basic、StevenBlack hosts 等 20+ 上游，每 8 小时更新</i>',
      '',
      '<i>规则集经本机域名分发（国内可直连），客户端会自动拉取更新</i>',
    ].join('\n'),
  };
}

// 去广告注入（后处理）──
// 在最终生成的配置里插入对远程广告规则集的引用。放在后处理阶段是为了同时覆盖：
//   ① 本机补全出来的配置（fragment → 完整配置）
//   ② 上游/源站本来就是完整的配置（原样透传的情况）
// 各客户端语法不同，分别处理。
function injectAdRules(body, target, mode) {
  const text = String(body || '');
  if (!text.trim() || !mode || mode === 'off') return text;
  const f = AD_RULE_FILES[target];
  if (!f) return text;                                  // 该格式不支持去广告
  const adUrl = adRuleUrl(target, { full: mode === 'full' });
  const tag = mode === 'full' ? 'AdBlock' : 'AdBlock-Lite';
  const marker = `RULE-SET,${adUrl}`;

  // ── Clash 系（含 Stash）：rule-providers + rules ──
  if (f.kind === 'clash') {
    if (text.includes(adUrl)) return text;              // 已注入过
    const provName = mode === 'full' ? 'adblock-full' : 'adblock-lite';
    const prov = [
      `  ${provName}:`,
      '    type: http',
      '    behavior: domain',
      '    format: yaml',
      `    url: ${JSON.stringify(adUrl)}`,
      `    path: ./ruleset/${provName}.yaml`,
      '    interval: 86400',
    ];
    // 规则集自身走直连：mihomo 拉 rule-provider 时会套用规则表，
    // 若命中 MATCH 就会走代理（浪费流量，且代理不通时拉不到规则）。
    // 这个域名正是用户刚下载配置用的域名，直连必然可达。
    let host = '';
    try { host = new URL(adUrl).hostname; } catch {}
    const directLine = host ? `  - DOMAIN,${host},DIRECT` : '';
    const ruleLine = (directLine ? directLine + '\n' : '') + `  - RULE-SET,${provName},REJECT`;
    if (/^rule-providers\s*:/m.test(text)) {
      // 已有 rule-providers：往里追加一条（插到该段第一项之前）
      return text
        .replace(/^(rule-providers\s*:\s*\n)/m, (s) => s + prov[0] + '\n' + prov.slice(1).join('\n') + '\n')
        .replace(/^(rules\s*:\s*\n)/m, (s) => s + ruleLine + '\n');
    }
    const block = 'rule-providers:\n' + prov.join('\n') + '\n';
    if (/^rules\s*:/m.test(text)) {
      // 有 rules 无 rule-providers：在 rules 前插入 providers，并在 rules 首行插入规则
      return text
        .replace(/^rules\s*:/m, block + 'rules:')
        .replace(/^(rules\s*:\s*\n)/m, (s) => s + ruleLine + '\n');
    }
    // 两者都没有：补全到末尾（rules 里的 MATCH 之前）
    const tail = 'rules:\n' + ruleLine + '\n  - MATCH,🐟 漏网之鱼\n';
    return text.replace(/\s+$/, '') + '\n' + block + tail;
  }

  // ── sing-box：route.rule_set + route.rules ──
  if (f.kind === 'singbox') {
    let j;
    try { j = JSON.parse(text); } catch { return text; }
    j.route = j.route || {};
    j.route.rule_set = j.route.rule_set || [];
    const setName = mode === 'full' ? 'adblock-full' : 'adblock-lite';
    if (j.route.rule_set.some(s => s.tag === setName)) return text;   // 已注入
    j.route.rule_set.push({
      tag: setName,
      type: 'remote',
      format: 'source',
      url: adUrl,
      update_interval: '24h',
    });
    j.route.rules = j.route.rules || [];
    // 广告拦截规则必须排在其它规则之前（sing-box 按顺序匹配）
    j.route.rules.unshift({ rule_set: setName, action: 'reject' });
    return JSON.stringify(j, null, 2);
  }

  // ── Quantumult X：[filter_remote] ──
  if (f.kind === 'qx') {
    if (text.includes(adUrl)) return text;
    const line = `${adUrl}, tag=${tag}, force-policy=reject, enabled=true`;
    if (/^\[filter_remote\]/m.test(text)) {
      return text.replace(/^(\[filter_remote\]\s*\n)/m, (s) => s + line + '\n');
    }
    // QX 的 filter_remote 段需在 [filter_local] 之前
    if (/^\[filter_local\]/m.test(text)) {
      return text.replace(/^\[filter_local\]/m, `[filter_remote]\n${line}\n\n[filter_local]`);
    }
    return text.replace(/^(\[policy\]|^\[server_local\]|^\S)/m, (s) => `[filter_remote]\n${line}\n\n` + s);
  }

  // ── Surge / SurgeMac / Surfboard / Loon：[Rule] 段 ──
  if (/^\[Rule\]/m.test(text)) {
    if (text.includes(adUrl)) return text;
    // Loon 支持 RULE-SET；Surge/Surfboard 同样支持。插到 [Rule] 首行
    return text.replace(/^(\[Rule\]\s*\n)/m, (s) => s + `${marker},REJECT\n`);
  }
  // 没有 [Rule] 段：追加（先有 [Rule] 段才能引用）
  return text.replace(/\s+$/, '') + `\n\n[Rule]\n${marker},REJECT\nGEOIP,CN,DIRECT\nFINAL,🚀 节点选择\n`;
}

// ── 去广告规则集（adblock）──
// 规则源：217heidai/adblockfilters —— 合并 AdGuard Base/Chinese/Mobile、EasyList、EasyPrivacy、
// DNS-Blocklists PRO、OISD、StevenBlack 等 20+ 上游，每 8 小时自动更新。
// 采用「远程规则集引用」而非本地展开：Lite 版也有 5000+ 行，写进配置会让文件暴涨，
// 且客户端无法自动跟随上游更新。
const AD_RULE_REPO = 'https://raw.githubusercontent.com/217heidai/adblockfilters/main/rules';
const AD_RULE_CDN = 'https://gcore.jsdelivr.net/gh/217heidai/adblockfilters@main/rules';
// 各格式对应的规则集文件。lite = 仅拦截国内域名（体积小，移动端友好）；full = 全量
// ⚠️ 只有「配置文件型」客户端能注入规则。小火箭输出的是 base64 URI 列表（不是配置），
//    无法注入；它需要单独装 .sgmodule 模块（见 /ad 面板提示）。
const AD_RULE_FILES = {
  Surge:        { lite: 'adblocksurgelite.list', full: 'adblocksurge.list', kind: 'surge' },
  SurgeMac:     { lite: 'adblocksurgelite.list', full: 'adblocksurge.list', kind: 'surge' },
  Surfboard:    { lite: 'adblocksurgelite.list', full: 'adblocksurge.list', kind: 'surge' },
  Loon:         { lite: 'adblockloonlite.list',  full: 'adblockloon.list',  kind: 'loon' },
  QX:           { lite: 'adblockqxlite.conf',    full: 'adblockqx.conf',    kind: 'qx' },
  ClashMeta:    { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  Clash:        { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  Stash:        { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  'sing-box':   { lite: 'adblocksingboxlite.json', full: 'adblocksingbox.json', kind: 'singbox' },
};
// 小火箭的广告模块（需单独安装，不随订阅注入）
const SR_AD_MODULE = `${AD_RULE_REPO}/adblockshadowrocketlite.sgmodule`;
// 该格式是否支持去广告注入
function adSupported(target) { return !!AD_RULE_FILES[target]; }
// 规则集地址：默认走本机代理（/adrules/...），保证国内客户端可达。
// 直连 GitHub 在国内经常超时，而本机域名是用户自己的、肯定通。
// opts.upstream=true 时返回上游原始地址（排障用）。
function adRuleUrl(target, opts = {}) {
  const f = AD_RULE_FILES[target];
  if (!f) return '';
  const file = opts.full ? f.full : f.lite;
  if (opts.upstream) return `${AD_RULE_REPO}/${file}`;
  const base = SHORT_BASE || PUBLIC_BASE || '';
  if (!base) return `${AD_RULE_REPO}/${file}`;
  return `${base}/adrules/${encodeURIComponent(f.kind)}/${encodeURIComponent(file)}`;
}
// 上游真实地址（本机代理时用于回源）
function adRuleUpstreamUrl(kind, file) {
  return `${AD_RULE_REPO}/${file}`;
}
// 规则集本地缓存（避免每次请求都回源 GitHub）
const adRuleCache = new Map();   // url -> { at, body, ct }
const AD_RULE_TTL = 6 * 3600 * 1000;
// 分流规则集缓存（存 Buffer，.srs 是二进制）
const routeRuleCache = new Map();   // file -> { at, buf, ct }
const ROUTE_RULE_TTL = 6 * 3600 * 1000;
// 去广告策略：off（关闭）/ lite（仅国内）/ full（全量）
function adModeOf(cid) {
  const m = DB.adblock?.[String(cid)];
  return m === 'full' ? 'full' : m === 'lite' ? 'lite' : 'off';
}
function setAdMode(cid, mode) {
  DB.adblock = DB.adblock || {};
  if (mode === 'off') delete DB.adblock[String(cid)];
  else DB.adblock[String(cid)] = mode;
  persist();
}

// ══════════════════ 分流规则（routing）══════════════════
// 与去广告同一套思路：配置里只挂「远程规则集引用」，不展开内容，客户端自行更新。
//
// 规则源（经 GitHub 高星项目横向对比后选定，对比脚本见 tests/）：
//   AI 服务  → VPSDance/ai-proxy-rules（448★，每日更新）
//              专做 AI 分流，合并 v2fly / blackmatrix7 等上游并去重补全。
//              实测 41 个 AI 探针覆盖率 100%（MetaCubeX 73% / bm7 34%）。
//              覆盖 Clash · sing-box · Surge · Loon · QX · Stash · Egern · Shadowrocket。
//   Telegram → MetaCubeX/meta-rules-dat（5204★，mihomo 官方规则数据）geosite:telegram
//   CN 域名  → MetaCubeX geosite:cn
//   私有网段 → MetaCubeX geoip:private
//   国外媒体 → MetaCubeX geosite:category-entertainment（2123 条，实测 93.5%）
//              Surge/Loon/QX 侧用 blackmatrix7/GlobalMedia（MetaCubeX 不产这些格式）
//
// ⚠️ 只有「配置文件型」输出能注入；base64（小火箭 / URI / V2Ray）是节点列表，无法注入。
const VPS_BASE  = 'https://raw.githubusercontent.com/VPSDance/ai-proxy-rules/main/rules';
const META_BASE = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo';
const SING_BASE = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo';
const BM7_BASE  = 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule';
// Egern 原生规则集（blackmatrix7 的自动转换，每日 UTC 0:30 更新）
const EGERN_BASE = 'https://raw.githubusercontent.com/Repcz/EgernRules/X/Rules';
const LOY_BASE  = 'https://raw.githubusercontent.com/Loyalsoldier/surge-rules/release';

// 策略组名（必须与补全逻辑生成的 proxy-groups 逐字一致，否则内核报 proxy not found 拒绝加载）
const RG_AI = '🤖 AI 服务';
const RG_MEDIA = '🌍 国外媒体';
const RG_TG = '📲 Telegram';
const ROUTE_GROUP_NAMES = [RG_AI, RG_MEDIA, RG_TG];

// 注入顺序 = 规则优先级（Clash 与 sing-box 均按顺序匹配）
// cn-ai 放最前：国产 AI 服务直连，不被「AI 服务」误抓；
// ai 在 media 之前：AI 域名优先归到 AI 组；
// cn 在 media 之前：国内站点直连，不被「国外媒体」误抓。
const ROUTE_ORDER = ['private', 'cn-ai', 'ai', 'cn', 'media', 'telegram'];

// upstream: 上游地址（按格式）；policy: 命中出口；behavior: Clash rule-provider 类型
const ROUTE_GROUPS = {
  private: {
    label: '私有网段', policy: 'DIRECT', behavior: 'ipcidr',
    upstream: {
      clash: `${META_BASE}/geoip/private.yaml`, singbox: `${SING_BASE}/geoip/private.json`,
      surge: `${BM7_BASE}/Surge/Lan/Lan.list`,
      loon: `${BM7_BASE}/Loon/Lan/Lan.list`,
      qx: `${BM7_BASE}/QuantumultX/Lan/Lan.list`,
      egern: `${EGERN_BASE}/Lan/Lan.yaml`,
    },
  },
  'cn-ai': {
    label: '国产 AI 直连', policy: 'DIRECT', behavior: 'classical',
    upstream: {
      clash: `${VPS_BASE}/clash/cn.yaml`, singbox: `${VPS_BASE}/sing-box/cn.json`,
      surge: `${VPS_BASE}/surge/cn.list`, loon: `${VPS_BASE}/loon/cn.list`, qx: `${VPS_BASE}/quantumult-x/cn.list`,
      egern: `${VPS_BASE}/egern/cn.yaml`,
    },
  },
  ai: {
    label: 'AI 服务', policy: RG_AI, behavior: 'classical',
    upstream: {
      clash: `${VPS_BASE}/clash/all.yaml`, singbox: `${VPS_BASE}/sing-box/all.json`,
      surge: `${VPS_BASE}/surge/all.list`, loon: `${VPS_BASE}/loon/all.list`, qx: `${VPS_BASE}/quantumult-x/all.list`,
      egern: `${VPS_BASE}/egern/all.yaml`,
    },
  },
  cn: {
    label: '国内域名', policy: 'DIRECT', behavior: 'domain',
    upstream: {
      clash: `${META_BASE}/geosite/cn.yaml`, singbox: `${SING_BASE}/geosite/cn.json`,
      surge: `${LOY_BASE}/direct.txt`, loon: `${LOY_BASE}/direct.txt`, qx: `${LOY_BASE}/direct.txt`,
      egern: `${EGERN_BASE}/ChinaMax/ChinaMax_Domain.yaml`,
    },
  },
  media: {
    label: '国外媒体', policy: RG_MEDIA, behavior: 'domain',
    upstream: {
      clash: `${META_BASE}/geosite/category-entertainment.yaml`,
      singbox: `${SING_BASE}/geosite/category-entertainment.json`,
      surge: `${BM7_BASE}/Surge/GlobalMedia/GlobalMedia.list`,
      loon: `${BM7_BASE}/Loon/GlobalMedia/GlobalMedia.list`,
      qx: `${BM7_BASE}/QuantumultX/GlobalMedia/GlobalMedia.list`,
      egern: `${EGERN_BASE}/GlobalMedia/GlobalMedia_Domain.yaml`,
    },
  },
  telegram: {
    label: 'Telegram', policy: RG_TG, behavior: 'domain',
    upstream: {
      clash: `${META_BASE}/geosite/telegram.yaml`, singbox: `${SING_BASE}/geosite/telegram.json`,
      surge: `${BM7_BASE}/Surge/Telegram/Telegram.list`,
      loon: `${BM7_BASE}/Loon/Telegram/Telegram.list`,
      qx: `${BM7_BASE}/QuantumultX/Telegram/Telegram.list`,
      egern: `${EGERN_BASE}/Telegram/Telegram.yaml`,
    },
  },
};

// /rules/ 代理文件名（也是白名单键）
const ROUTE_PROXY = {
  private:  { clash: 'route-private.yaml',  singbox: 'route-private.json',  legacy: 'route-private.list', egern: 'route-private.yaml' },
  'cn-ai':  { clash: 'route-cn-ai.yaml',    singbox: 'route-cn-ai.json',    legacy: 'route-cn-ai.list', egern: 'route-cn-ai.yaml' },
  ai:       { clash: 'route-ai.yaml',       singbox: 'route-ai.json',       legacy: 'route-ai.list', egern: 'route-ai.yaml' },
  cn:       { clash: 'route-cn.yaml',       singbox: 'route-cn.json',       legacy: 'route-cn.list', egern: 'route-cn.yaml' },
  media:    { clash: 'route-media.yaml',    singbox: 'route-media.json',    legacy: 'route-media.list', egern: 'route-media.yaml' },
  telegram: { clash: 'route-telegram.yaml', singbox: 'route-telegram.json', legacy: 'route-telegram.list', egern: 'route-telegram.yaml' },
};

function routeKindOf(target) {
  const t = String(target || '').toLowerCase();
  if (['clash', 'clashmeta', 'mihomo', 'stash'].includes(t)) return 'clash';
  if (['singbox', 'sing-box'].includes(t)) return 'singbox';
  if (['surge', 'surgemac', 'surfboard'].includes(t)) return 'surge';
  if (t === 'loon') return 'loon';
  if (t === 'qx') return 'qx';
  if (t === 'egern') return 'egern';
  return '';
}
function routeSupported(target) { return !!routeKindOf(target); }

// 规则集地址：默认走本机 /rules/（国内可达），无本机域名时回退上游
function routeRuleUrl(target, group) {
  const files = ROUTE_PROXY[group];
  const kind = routeKindOf(target);
  if (!files || !kind) return '';
  const base = SHORT_BASE || PUBLIC_BASE || '';
  if (!base) return routeUpstreamUrl(group, target);
  const name = files[kind] || files.legacy;
  return `${base}/rules/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`;
}
// 上游真实地址（/rules/ 回源、排障用）
function routeUpstreamUrl(group, target) {
  const g = ROUTE_GROUPS[group];
  if (!g) return '';
  const kind = routeKindOf(target || 'clash');
  if (!kind) return '';
  return (g.upstream || {})[kind] || '';
}

// 分流开关：默认关（不影响已导入的老配置）
function routeModeOf(cid) { return DB.routing?.[String(cid)] === 'on' ? 'on' : 'off'; }
function setRouteMode(cid, mode) {
  DB.routing = DB.routing || {};
  if (mode === 'on') DB.routing[String(cid)] = 'on';
  else delete DB.routing[String(cid)];
  persist();
}

// ── 注入：Clash 系（rule-providers + rules）──
function routeInjectClash(text) {
  if (!text) return text;
  if (/RULE-SET,route-cn,/.test(text)) return text;           // 已注入
  let host = '';
  try { host = new URL(SHORT_BASE || PUBLIC_BASE || '').hostname; } catch { /* 无本机域名 */ }
  const provLines = [];
  const ruleLines = [];
  // 规则集自身走直连：mihomo 拉 rule-provider 时会套用规则表，
  // 命中 MATCH 就走代理（浪费流量，代理不通时还会拉不到规则）。
  if (host) ruleLines.push(`  - DOMAIN,${host},DIRECT`);
  for (const key of ROUTE_ORDER) {
    const g = ROUTE_GROUPS[key];
    const url = routeRuleUrl('ClashMeta', key);
    if (!url) continue;
    provLines.push(`  route-${key}:`);
    provLines.push(`    type: http`);
    provLines.push(`    behavior: ${g.behavior}`);
    provLines.push(`    format: yaml`);
    provLines.push(`    url: ${JSON.stringify(url)}`);
    provLines.push(`    path: ./ruleset/route-${key}.yaml`);
    provLines.push(`    interval: 86400`);
    ruleLines.push(`  - RULE-SET,route-${key},${g.policy}`);
  }
  if (!provLines.length) return text;
  const block = 'rule-providers:\n' + provLines.join('\n') + '\n';
  const rulesBlock = ruleLines.join('\n') + '\n';
  // rule-providers 必须排在 rules 之前（部分内核对此敏感）
  if (/^rule-providers\s*:/m.test(text)) {
    return text
      .replace(/^(rule-providers\s*:\s*\n)/m, (s) => s + provLines.join('\n') + '\n')
      .replace(/^(rules\s*:\s*\n)/m, (s) => s + rulesBlock);
  }
  if (/^rules\s*:/m.test(text)) {
    return text
      .replace(/^rules\s*:/m, block + 'rules:')
      .replace(/^(rules\s*:\s*\n)/m, (s) => s + rulesBlock);
  }
  // 两者都没有：补到末尾（在 MATCH 之前）
  const tail = 'rules:\n' + rulesBlock + '  - MATCH,🐟 漏网之鱼\n';
  return text.replace(/\s+$/, '') + '\n' + block + tail;
}

// ── 注入：sing-box（route.rule_set + route.rules）──
function routeInjectSingbox(text) {
  let j;
  try { j = JSON.parse(text); } catch { return text; }
  if (!j || typeof j !== 'object') return text;
  j.route = j.route || {};
  const sets = j.route.rule_set = j.route.rule_set || [];
  if (sets.some(s => s && s.tag === 'route-cn')) return text;   // 已注入

  const newRules = [];
  const host = (() => { try { return new URL(SHORT_BASE || PUBLIC_BASE || '').hostname; } catch { return ''; } })();
  if (host) newRules.push({ domain: [host], outbound: 'direct' });
  for (const key of ROUTE_ORDER) {
    const g = ROUTE_GROUPS[key];
    const url = routeRuleUrl('sing-box', key);
    if (!url) continue;
    sets.push({
      tag: `route-${key}`,
      type: 'remote',
      format: 'source',   // .json（sing-box source 格式）
      url,
      update_interval: '24h',
    });
    const r = { rule_set: [`route-${key}`], outbound: g.policy === 'DIRECT' ? 'direct' : g.policy };
    newRules.push(r);
  }
  j.route.rules = j.route.rules || [];
  // 分流规则插到最前（sing-box 按顺序匹配）；private/cn 需要 no_resolve 语义的
  // 私有网段规则用 ip_cidr 已然可用，无需额外处理
  j.route.rules = newRules.concat(j.route.rules);
  // 补上 CN 直连兜底（原实现只有 final，没有 IP 兜底）
  if (!j.route.rules.some(r => r && r.geoip === 'cn')) {
    j.route.rules.push({ geoip: 'cn', outbound: 'direct' });
  }
  return JSON.stringify(j, null, 2);
}

// 是否已注入过分流规则（幂等判断）。
// 三种形态都要覆盖：Clash 用 provider 名、Surge/Loon 用规则集 URL、QX 用 tag。
// ⚠️ 注入用的是「本机 /rules/ 代理地址」，回退模式才是上游地址 ——
//    所以判断要按 target 现算一次 URL 来比，不能写死代理文件名
//    （上游文件名是 ChinaMax.list 之类，不含 route-cn 字样）。
function routeAlreadyInjected(text, kind) {
  const s = String(text || '');
  if (kind === 'clash') return /- RULE-SET,route-/.test(s) || /^  route-[\w-]+:/m.test(s);
  if (kind === 'qx') return /tag=route-/.test(s);
  const tgt = kind === 'loon' ? 'Loon' : 'Surge';
  return ROUTE_ORDER.some((key) => {
    const url = routeRuleUrl(tgt, key);
    return url && s.includes(url);
  });
}

// ── 注入：Surge / Loon / QX（[Rule] / [filter_remote] 段）──
function routeInjectLegacy(text, target) {
  const kind = routeKindOf(target);
  if (!kind) return text;
  if (routeAlreadyInjected(text, kind)) return text;      // 已注入
  const isQX = kind === 'qx';
  const host = (() => { try { return new URL(SHORT_BASE || PUBLIC_BASE || '').hostname; } catch { return ''; } })();

  if (isQX) {
    // QX：filter_remote 段（必须排在 filter_local 之前）
    const remoteLines = [];
    for (const key of ROUTE_ORDER) {
      const g = ROUTE_GROUPS[key];
      const url = routeRuleUrl(target, key);
      if (!url) continue;
      remoteLines.push(`${url}, tag=route-${key}, force-policy=${qxPolicy(g.policy)}, enabled=true`);
    }
    if (!remoteLines.length) return text;
    const hostLine = host ? `host, ${host}, direct` : '';
    if (/^\[filter_remote\]/m.test(text)) {
      return text.replace(/^(\[filter_remote\]\s*\n)/m, (s) => s + remoteLines.join('\n') + '\n');
    }
    if (/^\[filter_local\]/m.test(text)) {
      const local = hostLine ? `[filter_local]\n${hostLine}\n` : '[filter_local]\n';
      return text.replace(/^\[filter_local\]\s*\n?/m, `[filter_remote]\n${remoteLines.join('\n')}\n\n${local}`);
    }
    // 没有 filter_local：整个补上
    return text.replace(/\s+$/, '') + `\n\n[filter_remote]\n${remoteLines.join('\n')}\n`
      + (hostLine ? `\n[filter_local]\n${hostLine}\ngeoip=cn, direct\nfinal, 🚀 节点选择\n` : '');
  }

  // Surge / SurgeMac / Surfboard / Loon：[Rule] 段
  const ruleLines = [];
  if (host) ruleLines.push(`DOMAIN,${host},DIRECT`);
  for (const key of ROUTE_ORDER) {
    const g = ROUTE_GROUPS[key];
    const url = routeRuleUrl(target, key);
    if (!url) continue;
    ruleLines.push(`RULE-SET,${url},${g.policy}`);
  }
  if (!ruleLines.length) return text;
  if (/^\[Rule\]\s*$/m.test(text)) {
    return text.replace(/^(\[Rule\]\s*\n)/m, (s) => s + ruleLines.join('\n') + '\n');
  }
  return text.replace(/\s+$/, '') + `\n\n[Rule]\n${ruleLines.join('\n')}\nGEOIP,CN,DIRECT\nFINAL,🚀 节点选择\n`;
}

// 把策略名映射成 QX 的写法（QX 的 direct 是小写，策略组名原样）
function qxPolicy(p) {
  if (p === 'DIRECT') return 'direct';
  return p;
}

// ── 注入：Egern（rule_set 引用 + proxy_groups）──
// Egern 是 YAML 配置，规则集本身也是 Egern 原生 YAML
// （domain_set / domain_suffix_set / domain_keyword_set / ip_cidr_set …），
// 由 Repcz/EgernRules 从 blackmatrix7 自动转换，以及 VPSDance 直接产出。
function routeInjectEgern(text) {
  const src = String(text || '');
  if (!src.trim()) return src;
  if (/route-cn[.\-]/.test(src) || /ChinaMax_Domain\.yaml/.test(src)) return src;   // 已注入
  const host = (() => { try { return new URL(SHORT_BASE || PUBLIC_BASE || '').hostname; } catch { return ''; } })();

  // Egern 配置段标记：rules: / proxy_groups: / proxies:
  // 逐段定位，避免整体 YAML 解析（节点段是内联 JSON 流式写法，PyYAML/js-yaml 都能吃但保持原样更安全）
  const lines = src.split('\n');
  const out = [];
  const ruleLines = [];
  if (host) ruleLines.push(`  - domain: { match: "${host}" }`, `    policy: DIRECT`);
  for (const key of ROUTE_ORDER) {
    const g = ROUTE_GROUPS[key];
    const url = routeRuleUrl('Egern', key);
    if (!url) continue;
    const pol = g.policy === 'DIRECT' ? 'DIRECT' : g.policy;
    ruleLines.push(`  - rule_set:`, `      match: "${url}"`, `      policy: ${pol}`, `      update_interval: 86400`);
  }
  if (!ruleLines.length) return src;

  // 找 rules: 段并插入到段首；没有则在末尾追加
  let inserted = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^rules\s*:\s*$/.test(lines[i])) {
      out.push(lines[i]);
      out.push(...ruleLines);
      inserted = true;
      continue;
    }
    out.push(lines[i]);
  }
  let body = out.join('\n');
  if (!inserted) body = body.replace(/\s+$/, '') + '\n\nrules:\n' + ruleLines.join('\n') + '\n';

  // 补三个策略组（Egern 的 proxy_groups 段）
  // ⚠️ 判断依据必须是「proxy_groups 段里有没有」，不能用全局字符串搜索 ——
  //    rules 段里的 policy: 🤖 AI 服务 会让全局搜索误判为「已存在」。
  if (!/^\s*- name: 🤖 AI 服务/m.test(body)) {
    const grpLines = ROUTE_GROUP_NAMES.map((gn) =>
      `  - name: ${gn}\n    type: select\n    policies: [Proxy, DIRECT]`).join('\n');
    if (/^proxy_groups\s*:/m.test(body)) {
      body = body.replace(/^(proxy_groups\s*:\s*\n)/m, (s) => s + grpLines + '\n');
    } else {
      body = body.replace(/\s+$/, '') + '\n\nproxy_groups:\n' + grpLines + '\n';
    }
  }
  return body;
}

// 分流注入总入口
function injectRouteRules(body, target, mode) {
  const text = String(body || '');
  if (!text.trim() || mode !== 'on') return text;
  const kind = routeKindOf(target);
  if (!kind) return text;
  try {
    if (kind === 'clash') return routeInjectClash(text);
    if (kind === 'singbox') return routeInjectSingbox(text);
    if (kind === 'egern') return routeInjectEgern(text);
    return routeInjectLegacy(text, target);
  } catch (e) {
    console.error('injectRouteRules:', e.message);
    return text;
  }
}

// ── Surge / Loon / QuantumultX 段落补全 ──
// Sub-Store 只输出"节点行"，但这三个客户端要求分段配置（[Proxy]/[Proxy Group]/[Rule]），
// 缺段落头时客户端无法识别 → 导入后 0 节点。
const PROXY_SECTION_TARGETS = {
  surge:     { head: 'Proxy',    group: 'Proxy Group', rule: 'Rule',    groupType: 'select', testUrl: 'http://www.gstatic.com/generate_204' },
  surgemac:  { head: 'Proxy',    group: 'Proxy Group', rule: 'Rule',    groupType: 'select', testUrl: 'http://www.gstatic.com/generate_204' },
  surfboard: { head: 'Proxy',    group: 'Proxy Group', rule: 'Rule',    groupType: 'select', testUrl: 'http://www.gstatic.com/generate_204', managed: true },
  loon:      { head: 'Proxy',    group: 'Proxy Group', rule: 'Rule',    groupType: 'select', testUrl: 'http://www.gstatic.com/generate_204' },
  qx:        { head: 'server_local', group: 'policy',  rule: 'filter_local', groupType: 'static', testUrl: '' },
};
// 解析节点行 → 名字列表
function parseNodeLines(text, target) {
  const names = [];
  const used = new Map();
  let dup = 0;
  const out = [];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trimEnd();
    const t = line.trim();
    // 跳过空行与注释
    if (!t || t.startsWith('#') || t.startsWith(';') || t.startsWith('//')) { out.push(line); continue; }
    // 段落头行原样保留
    if (t.startsWith('[') && t.endsWith(']')) { out.push(line); continue; }
    // Surge/Loon 格式： 名称 = type, server, port, ...
    // QX 格式：        type=server:port, ..., tag=名称（名字在行尾）
    let rawName = '';
    let nameIsTail = false;
    const m = t.match(/^([^=]+)=\s*([a-zA-Z0-9-]+)\s*,/);
    if (m) {
      rawName = m[1].trim();
    } else {
      const tm = t.match(/,\s*tag=([^,]+)\s*$/);
      if (tm) { rawName = tm[1].trim(); nameIsTail = true; }
    }
    if (!rawName) { out.push(line); continue; }
    const nm = cleanName(rawName);
    if (!nm) { out.push(line); continue; }
    const n = (used.get(nm) || 0) + 1;
    used.set(nm, n);
    if (n === 1 && nm === rawName) { names.push(nm); out.push(line); continue; }
    // 重名或含零宽字符 → 改写名字（保证策略组引用与节点行一致）
    const nn = n > 1 ? `${nm} #${n}` : nm;
    if (n > 1) dup++;
    names.push(nn);
    out.push(line.replace(rawName, nn));
  }
  return { names, body: out.join('\n'), dup };
}
// 为 Surge/Loon/QX/Surfboard 生成完整分段配置
// opts.selfUrl: 本机 /d/{code}/Surfboard 地址，用于 Surfboard 的托管配置头
function completeProxyConfig(text, target, opts = {}) {
  const cfg = PROXY_SECTION_TARGETS[String(target).toLowerCase()];
  if (!cfg) return { body: text, added: false };
  const raw = String(text || '');
  if (!raw.trim()) return { body: text, added: false };
  const hasHead = new RegExp(`^\\[${cfg.head}\\]\\s*$`, 'm').test(raw);
  if (hasHead) return { body: text, added: false };       // 已是完整配置
  const { names, body, dup } = parseNodeLines(raw, target);
  if (!names.length) return { body: text, added: false };
  const isQX = String(target).toLowerCase() === 'qx';
  const q = (s) => `"${String(s).replace(/"/g, '')}"`;
  const lines = [];
  // Surfboard: #!MANAGED-CONFIG 让客户端识别为「托管配置」并支持下拉自动更新。
  // 缺了它只能当静态文件导入，无法长按更新。
  if (cfg.managed && opts.selfUrl) {
    lines.push(`#!MANAGED-CONFIG ${opts.selfUrl} interval=86400`);
    lines.push('');
  }
  if (!isQX) {
    // Surge / Loon / Surfboard：可选通用段
    lines.push('[General]');
    lines.push('loglevel = notify');
    lines.push('dns-server = 223.5.5.5, 119.29.29.29');
    lines.push('');
  }
  lines.push(`[${cfg.head}]`);
  lines.push(body.replace(/\s+$/, ''));
  lines.push('');
  lines.push(`[${cfg.group}]`);
  if (isQX) {
    // QX 策略组语法： static=名称, 节点1, 节点2...
    lines.push(`static=🚀 节点选择, ${[ '♻️ 自动选择', 'direct', ...names.map(q) ].join(', ')}`);
    lines.push(`url-latency-benchmark=♻️ 自动选择, ${names.map(q).join(', ')}, check-interval=300, tolerance=50`);
    lines.push(`static=🐟 漏网之鱼, 🚀 节点选择, direct`);
    // 分流策略组（QX 的 static 语法）
    for (const gn of ROUTE_GROUP_NAMES) {
      lines.push(`static=${gn}, 🚀 节点选择, direct`);
    }
  } else {
    lines.push(`🚀 节点选择 = ${cfg.groupType}, ♻️ 自动选择, DIRECT${names.length ? ', ' + names.join(', ') : ''}`);
    lines.push(`♻️ 自动选择 = url-test, ${names.join(', ')}${cfg.testUrl ? ', url = ' + cfg.testUrl : ''}, interval = 300, tolerance = 50`);
    lines.push(`🐟 漏网之鱼 = ${cfg.groupType}, 🚀 节点选择, DIRECT`);
    // 分流策略组：给 AI / 媒体 / Telegram 各自一个出口（默认跟随 🚀 节点选择）
    for (const gn of ROUTE_GROUP_NAMES) {
      lines.push(`${gn} = ${cfg.groupType}, 🚀 节点选择, DIRECT`);
    }
  }
  lines.push('');
  lines.push(`[${cfg.rule}]`);
  if (isQX) {
    lines.push('geoip=cn, direct');
    lines.push('final, 🚀 节点选择');
  } else {
    lines.push('GEOIP,CN,DIRECT');
    lines.push('FINAL,🚀 节点选择');
  }
  return { body: lines.join('\n') + '\n', added: true, count: names.length, dup };
}

function dlLink(subOrAgg, target) {
  const base = PUBLIC_BASE || SS;
  if (subOrAgg.kind === 'agg') {
    return `${base}/download/collection/tg${subOrAgg.cid}-all/${encodeURIComponent(target)}?ignoreFailedRemoteSub=1`;
  }
  return `${base}/download/${encodeURIComponent(subOrAgg.name)}/${encodeURIComponent(target)}`;
}
// 给客户端用的订阅地址：一律走本机 /d/{code}/{格式}，由本机补全配置结构与响应头。
// 不要把 dlLink()(Sub-Store 原始地址)直接交给客户端。
function clientLink(entry, target) {
  const code = entry?.code || '';
  if (!code) return dlLink(entry, target);
  return `${SHORT_BASE}/d/${encodeURIComponent(code)}/${encodeURIComponent(target)}`;
}
// 生成客户端展示所需的响应头（Sub-Store 聚合下载不提供这些头）：
//   content-disposition → 客户端显示的「配置名称」
//   subscription-userinfo → 客户端显示的「流量 / 到期」
// 缺了它们，FlClash 等客户端会用一串数字当配置名、且不显示流量、甚至不显示代理页。
function clientMetaHeaders(entry, ext = 'yaml') {
  const h = {};
  const title = dispTitle(entry) || 'subscription';
  h['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(title)}.${ext}`;
  const f = entryFlowOf(String(entry.cid), entry) || {};
  const parts = [];
  if (f.upload || f.download) {
    parts.push(`upload=${Math.round(f.upload || 0)}`, `download=${Math.round(f.download || 0)}`);
  }
  if (f.total) parts.push(`total=${Math.round(f.total)}`);
  if (f.expire) parts.push(`expire=${Math.round(f.expire)}`);
  if (parts.length) h['subscription-userinfo'] = parts.join('; ');
  return h;
}


// ────────── 节点解析(用于详情页) ──────────
function b64dec(s, needUri = true) {
  try {
    let t = String(s).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    const d = Buffer.from(t, 'base64').toString('utf8');
    if (/[\uFFFD]/.test(d)) return '';
    return needUri ? (/:\/\//.test(d) ? d : '') : d;
  } catch { return ''; }
}
function uriName(uri) {
  const m = String(uri).match(/#(.+)$/);
  if (!m) return '';
  try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); }
}
// 清洗零宽字符(部分源站用来防爬/去重)
function cleanName(s) { return String(s || '').replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '').replace(/\s+/g, ' ').trim(); }

// 从 "key: value" 行提取值(去引号/行尾注释)
function yval(v) {
  let s = String(v || '').trim();
  const q = s.match(/^"((?:[^"\\]|\\.)*)"/) || s.match(/^'([^']*)'/);
  if (q) return q[1];
  return s.replace(/\s+#.*$/, '').trim();
}

// ── 节点地区识别(国旗 emoji + 中英文关键词) ──
const REGION_FLAG = {
  HK: '🇭🇰', MO: '🇲🇴', TW: '🇹🇼', JP: '🇯🇵', SG: '🇸🇬', US: '🇺🇸', KR: '🇰🇷',
  CN: '🇨🇳', MY: '🇲🇾', TH: '🇹🇭', VN: '🇻🇳', PH: '🇵🇭', ID: '🇮🇩', IN: '🇮🇳',
  AE: '🇦🇪', TR: '🇹🇷', DE: '🇩🇪', GB: '🇬🇧', UK: '🇬🇧', FR: '🇫🇷', NL: '🇳🇱',
  IT: '🇮🇹', ES: '🇪🇸', BR: '🇧🇷', AR: '🇦🇷', CA: '🇨🇦', AU: '🇦🇺', RU: '🇷🇺',
  UA: '🇺🇦', PL: '🇵🇱', SE: '🇸🇪', CH: '🇨🇭', AT: '🇦🇹', PT: '🇵🇹', DK: '🇩🇰',
  NO: '🇳🇴', FI: '🇫🇮', IE: '🇮🇪', BE: '🇧🇪', CZ: '🇨🇿', RO: '🇷🇴', GR: '🇬🇷',
  IL: '🇮🇱', SA: '🇸🇦', EG: '🇪🇬', ZA: '🇿🇦', MX: '🇲🇽', CL: '🇨🇱', NZ: '🇳🇿',
  PK: '🇵🇰', BD: '🇧🇩', KH: '🇰🇭', NP: '🇳🇵', KZ: '🇰🇿', GE: '🇬🇪', HU: '🇭🇺',
};
// 关键词表：CJK 用包含匹配，纯 ASCII 用词边界匹配(避免 'in' 命中 Singapore)
const REGION_WORDS = [
  ['HK', ['香港', '港岛', 'hong kong', 'hongkong', 'hk']],
  ['MO', ['澳门', 'macau', 'mo']],
  ['TW', ['台湾', '台灣', '台北', '新北', '彰化', '高雄', 'taiwan', 'tw']],
  ['JP', ['日本', '东京', '東京', '大阪', '埼玉', '名古屋', '横滨', 'japan', 'tokyo', 'osaka', 'jp']],
  ['SG', ['新加坡', '狮城', 'singapore', 'sg']],
  ['US', ['美国', '美國', '洛杉矶', '聖荷西', '圣何塞', '西雅图', '凤凰城', '芝加哥', '纽约', '达拉斯', '费城', '波特兰', '硅谷', '阿什本', '华盛顿', 'united states', 'los angeles', 'san jose', 'seattle', 'chicago', 'new york', 'dallas', 'phoenix', 'ashburn', 'washington', 'silicon', 'usa', 'us']],
  ['KR', ['韩国', '韓國', '首尔', '首爾', 'korea', 'seoul', 'kr']],
  ['MY', ['马来西亚', '馬來西亞', '吉隆坡', 'malaysia', 'kl']],
  ['TH', ['泰国', '泰國', '曼谷', 'thailand', 'bangkok', 'th']],
  ['VN', ['越南', '胡志明', 'vietnam', 'vn']],
  ['PH', ['菲律宾', '菲律賓', '马尼拉', 'philippines', 'manila', 'ph']],
  ['ID', ['印尼', '印度尼西亚', '雅加达', 'indonesia', 'jakarta']],
  ['IN', ['印度', '孟买', 'india', 'mumbai']],
  ['AE', ['迪拜', '阿联酋', 'dubai', 'uae', 'ae']],
  ['DE', ['德国', '德國', '法兰克福', '法蘭克福', 'germany', 'frankfurt', 'de']],
  ['GB', ['英国', '英國', '伦敦', '倫敦', 'united kingdom', 'london', 'uk', 'gb']],
  ['IT', ['意大利', '義大利', 'italy', 'milan', '米兰']],
  ['ES', ['西班牙', '马德里', 'spain', 'madrid']],
  ['AR', ['阿根廷', 'argentina']],
  ['AU', ['澳大利亚', '澳洲', '悉尼', '墨尔本', 'australia', 'sydney', 'melbourne', 'au']],
  ['RU', ['俄罗斯', '俄羅斯', '莫斯科', 'russia', 'moscow', 'ru']],
  ['UA', ['乌克兰', '烏克蘭', 'ukraine']],
  ['CN', ['中国', '中國', '回国', '回國', '中转', 'china', 'cn', '北京', '上海', '广州', '深圳', '杭州', '成都', '重庆', '南京', '武汉', '西安', '长沙', '厦门', '福州', '东莞', '宁波', '苏州', '天津', '青岛', '沈阳', '大连', '合肥', '郑州', '昆明', '贵阳', '南宁', '海口', '兰州', '太原', '济南', '南昌', '长春', '哈尔滨', '乌鲁木齐', '呼和浩特', '银川', '西宁', '拉萨', '石家庄', '电信', '联通', '移动', '铁通', '教育网']],
  ['NZ', ['新西兰', '新西蘭', '惠灵顿', 'new zealand', 'wellington', 'nz']],
  ['CA', ['加拿大', '温哥华', '多伦多', 'canada', 'vancouver', 'toronto', 'ca']],
  ['FR', ['法国', '法國', '巴黎', 'france', 'paris', 'fr']],
  ['NL', ['荷兰', '荷蘭', '阿姆斯特丹', 'netherlands', 'amsterdam', 'nl']],
  ['BR', ['巴西', '圣保罗', 'brazil', 'saopaulo', 'br']],
  ['TR', ['土耳其', '伊斯坦布尔', 'turkey', 'istanbul', 'tr']],
];
// 国旗 emoji(区域指示符对) → 两位字母码
const FLAG_PAIR = /[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]/g;
// 机场常把推广链接塞进节点名/字段，还用空格+零宽字符拆开防爬(如 "韩国 https://t.me/x .c​om")
// 注意：残渣规则要求点号前有空格，否则会误吃正常域名的 .com 后缀
const ZW = /[\u200b-\u200f\u2028\u2029\ufeff]/g;
// 更全的零宽/隐形字符集：机场防抓取时会插入各种不可见字符
// （实测 U+2060 WORD JOINER 用于拆"剩余流量"，U+202F 用于拆"1.68 TB"）
const INVIS = /[\u00a0\u180e\u2000-\u200f\u2028\u2029\u202f\u205f\u2060-\u2064\u206a-\u206f\ufeff\ufff9-\ufffb]/g;
const NAME_NOISE = /https?:\/\/\S+|\b(?:t|telegram|tx)\.me\/\S+|\s+\.\s*[a-z]{2,8}\b/gi;
function flagKey(s) {
  const m = String(s).match(FLAG_PAIR);
  if (!m) return '';
  const letters = [...m[0]].map((c) => String.fromCharCode(c.codePointAt(0) - 0x1f1e6 + 65)).join('');
  return REGION_FLAG[letters] ? letters : '';
}
// 预编译关键词表 + 结果缓存(大订阅 800+ 节点时避免重复构造正则)
const REGION_RX = REGION_WORDS.map(([key, words]) => {
  const cjk = words.filter((w) => /[\u4e00-\u9fff]/.test(w));
  const asc = words.filter((w) => !/[\u4e00-\u9fff]/.test(w)).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return [key, cjk, asc.length ? new RegExp(`\\b(?:${asc.join('|')})\\b`, 'i') : null];
});
const regionCache = new Map();
function regionOf(name) {
  const s = String(name || '');
  const hit = regionCache.get(s);
  if (hit) return hit;
  let r;
  const k = flagKey(s);
  if (k) r = { key: k, flag: REGION_FLAG[k] };
  else {
    r = { key: '', flag: '' };
    for (const [key, cjk, rx] of REGION_RX) {
      if (cjk.some((w) => s.includes(w)) || (rx && rx.test(s))) { r = { key, flag: REGION_FLAG[key] }; break; }
    }
  }
  if (regionCache.size > 4000) regionCache.clear();
  regionCache.set(s, r);
  return r;
}
// 统一 TLS 标记：'' | 'TLS' | 'Reality'
function normTls(n) {
  if (n.tls !== 'TLS' && n.tls !== 'Reality') {
    const s = String(n.tlsRaw || '').toLowerCase();
    if (s === 'reality') n.tls = 'Reality';
    else if (s === 'true' || s === 'tls') n.tls = 'TLS';
    else n.tls = '';
  }
  if (!n.tls && ['trojan', 'hysteria', 'hysteria2', 'hy2', 'tuic'].includes(String(n.type || '').toLowerCase())) n.tls = 'TLS';
  delete n.tlsRaw; delete n._m;
  if (!n.region) n.region = regionOf(String(n.name || '').replace(ZW, '').replace(NAME_NOISE, ' '));
  return n;
}

// 解析订阅正文 → [{name,type,server,port,net,tls,sec,flow,path,sni,region}]
function parseNodes(body) {
  let text = String(body || '').trim();
  if (!text) return [];
  const URI = /^(ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\//i;
  if (!/^\s*proxies\s*:/m.test(text) && !URI.test(text)) {
    const dec = b64dec(text);
    if (dec) text = dec;
  }
  const out = [];

  // ── Clash YAML(proxies: 段)，同时支持块式与流式写法 ──
  if (/^\s*proxies\s*:/m.test(text)) {
    let sec = text.slice(text.search(/^\s*proxies\s*:/m)).replace(/^[^\n]*/, '');
    // 截断到下一个顶层键
    const cut = sec.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
    if (cut > 0) sec = sec.slice(0, cut);

    let cur = null;
    // 支持块式续行 + 嵌套 opts(ws-opts/grpc-opts/reality-opts)
    const put = (o, k0, v) => {
      const k = String(k0).toLowerCase();
      const s = yval(v);
      // 先处理嵌套 opts 的续行键，其余任何顶层键都会结束嵌套模式
      if (o._m === 'ws' && k === 'path') { o.path = s; return; }
      if (o._m === 'grpc' && (k === 'servicename' || k === 'grpc-service-name')) { o.path = s; return; }
      if (o._m === 're' && /^(public-?key|short-?id)$/.test(k)) { o.tls = 'Reality'; return; }
      o._m = '';
      if (k === 'name') o.name = cleanName(s);
      else if (k === 'type') o.type = s;
      else if (k === 'server') o.server = s;
      else if (k === 'port') o.port = s;
      else if (k === 'network') o.net = s;
      else if (k === 'tls') o.tlsRaw = s;
      else if (k === 'security') o.tlsRaw = s === 'none' ? '' : s;
      else if (k === 'cipher' || k === 'encryption' || k === 'method') o.sec = s;
      else if (k === 'flow') o.flow = s;
      else if (k === 'sni' || k === 'servername') o.sni = s;
      else if (k === 'ws-opts') o._m = 'ws';
      else if (k === 'grpc-opts') o._m = 'grpc';
      else if (k === 'reality-opts') o._m = 're';
    };
    // 流式写法里的嵌套对象单独抠出来(逗号切分会打碎它们)
    const nested = (o, rest) => {
      const w = rest.match(/ws-opts:\s*\{([^}]*)\}/);
      if (w) { const p = w[1].match(/path:\s*([^,}]+)/); if (p) o.path = yval(p[1]); }
      const g = rest.match(/grpc-opts:\s*\{([^}]*)\}/);
      if (g) { const p = g[1].match(/(?:grpc-)?service-?name:\s*([^,}]+)/); if (p) o.path = yval(p[1]); }
      if (/reality-opts:\s*\{/.test(rest)) o.tls = 'Reality';
      const sn = rest.match(/servername:\s*([^,}]+)/);
      if (sn) o.sni = yval(sn[1]);
    };
    for (const ln of sec.split('\n')) {
      const t = ln.trim();
      if (!t || t.startsWith('#')) continue;
      const isItem = t.startsWith('-');
      const bodyTxt = isItem ? t.replace(/^-\s*/, '') : t;
      // 流式 JSON 项 "- {name: x, type: y}"：显式处理(不以字母开头的键值对)
      if (isItem && bodyTxt.startsWith('{')) {
        cur = { name: '', type: '', server: '', port: '' };
        out.push(cur);
        const rest = bodyTxt;
        let parsed = false;
        if (/^\{.*"\s*:/.test(rest)) {
          try {
            const o = JSON.parse(rest.replace(/,\s*\}\s*$/, '}'));
            for (const [k, v] of Object.entries(o)) {
              if (v && typeof v === 'object') continue;   // ws-opts 等交给 nested()
              put(cur, k, v == null ? '' : String(v));
            }
            parsed = true;
          } catch {}
        }
        if (!parsed) {
          for (const m of rest.replace(/[{}]/g, '').split(',')) {
            const q = m.match(/^\s*["']?([a-zA-Z-]+)["']?\s*:\s*(.*?)\s*$/);
            if (q) put(cur, q[1], q[2]);
          }
        }
        nested(cur, rest);
        continue;
      }
      const kv = bodyTxt.match(/^([a-zA-Z-]+)\s*:\s*(.*?)\s*$/);
      // 列表项 "- key: value" 开启新节点；"- 纯值"(如 alpn 下的 - h3) 属于上一键，忽略
      if (isItem) {
        if (!kv) {
          // 部分配置把列表项写成单独一行的 "-"，后续缩进键属于该节点
          if (/^-\s*$/.test(t)) { cur = { name: '', type: '', server: '', port: '' }; out.push(cur); }
          continue;
        }
        cur = { name: '', type: '', server: '', port: '' };
        out.push(cur);
        put(cur, kv[1], kv[2]);
      } else if (cur && kv) {
        // 块式续行: type: vless / server: xxx / ws-opts: / path: /xxx
        put(cur, kv[1], kv[2]);
      }
    }
    if (out.length) return out.map(normTls);
  }

  // ── URI 列表 / base64 订阅 ──
  for (const ln of text.split(/[\r\n]+/)) {
    const t = ln.trim();
    if (!URI.test(t)) continue;
    const scheme = (t.match(/^([a-z0-9]+):\/\//i) || [, ''])[1].toLowerCase();
    const n = { name: cleanName(uriName(t)), type: scheme, server: '', port: '' };
    const body = t.replace(/^[a-z0-9]+:\/\//i, '');
    const hash = body.indexOf('#');
    const main = hash >= 0 ? body.slice(0, hash) : body;
    const q = main.indexOf('?');
    const head = q >= 0 ? main.slice(0, q) : main;
    const params = {};
    if (q >= 0) {
      for (const seg of main.slice(q + 1).split('&')) {
        const i = seg.indexOf('=');
        if (i > 0) { try { params[decodeURIComponent(seg.slice(0, i))] = decodeURIComponent(seg.slice(i + 1)); } catch {} }
      }
    }
    const hostPort = (s) => { const at = s.lastIndexOf('@'); const m = s.slice(at + 1).match(/^([^:/?#]+):(\d+)/); if (m) { n.server = m[1]; n.port = m[2]; } };

    if (scheme === 'vmess') {
      try {
        const o = JSON.parse(b64dec(head, false) || Buffer.from(head, 'base64').toString('utf8'));
        n.server = o.add || ''; n.port = String(o.port || '');
        n.net = o.net || ''; n.tlsRaw = o.tls === 'tls' ? 'tls' : '';
        n.sec = o.scy && o.scy !== 'auto' ? o.scy : '';
        n.path = o.path || ''; n.sni = o.sni || o.host || '';
        if (!n.name && o.ps) n.name = cleanName(o.ps);
      } catch {}
    } else if (scheme === 'ss') {
      // 兼容 ss://method:pass@host:port、ss://b64(method:pass)@host:port、ss://b64(method:pass@host:port)
      let h = head, ui = '';
      let at = h.lastIndexOf('@');
      if (at > 0) { ui = h.slice(0, at); h = h.slice(at + 1); }
      else {
        const d = b64dec(h, false);
        if (d && d.includes('@')) { const a2 = d.lastIndexOf('@'); ui = d.slice(0, a2); h = d.slice(a2 + 1); }
      }
      const m = h.match(/^([^:/?#]+):(\d+)/);
      if (m) { n.server = m[1]; n.port = m[2]; }
      let ud = ui;
      if (ui && !ui.includes(':')) { const d = b64dec(ui, false); if (d) ud = d; }
      const cm = ud.match(/^([a-zA-Z0-9._-]+):/);
      if (cm) n.sec = cm[1];
      if (params.plugin) n.net = n.net || params.plugin.split(/[;?]/)[0].trim();
    } else {
      hostPort(head);
      n.net = params.type || params.mode || '';
      n.tlsRaw = params.security || (params.pbk ? 'reality' : params.obfs ? 'tls' : '');
      n.sec = params.encryption && params.encryption !== 'none' ? params.encryption : '';
      n.flow = params.flow || '';
      n.sni = params.sni || params.peer || '';
      n.path = params.path || params.serviceName || '';
      if (scheme === 'hysteria' || scheme === 'hysteria2' || scheme === 'hy2') n.net = n.net || (params.obfs ? 'obfs' : 'brutal');
    }
    out.push(normTls(n));
  }
  return out;
}

// 节点列表缓存(避免每次开页都抓正文)
const NODE_TTL = 5 * 60 * 1000;
const nodeCache = new Map();
async function fetchNodes(link) {
  const hit = nodeCache.get(link);
  if (hit && Date.now() - hit.ts < NODE_TTL) return hit;
  let nodes = [], err = '';
  try {
    const r = await fetch(link, {
      headers: { 'user-agent': SUB_UA },
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) err = `HTTP ${r.status}`;
    nodes = parseNodes(await r.text());
    if (!err && !nodes.length) err = '未解析到节点';
  } catch (e) { err = e.message; }
  const rec = { ts: Date.now(), nodes, err };
  if (nodeCache.size > 300) nodeCache.clear();
  nodeCache.set(link, rec);
  return rec;
}

// 单个订阅/聚合的流量汇总(取已存 flow，页面不阻塞)
function entryFlow(entry) {
  if (entry.kind === 'agg') {
    const t = { upload: 0, download: 0, total: 0, expire: 0, nodes: 0, agg: true, count: 0 };
    for (const s of subsOf(entry.cid)) {
      const f = s.flow; if (!f) continue;
      t.count++;
      t.upload += f.upload || 0; t.download += f.download || 0; t.total += saneTotal(f);
      t.nodes += f.nodes || 0;
      if (f.expire && (!t.expire || f.expire < t.expire)) t.expire = f.expire;
    }
    return t;
  }
  const s = subsOf(entry.cid).find(x => x.name === entry.name);
  return s?.flow || null;
}

// ────────── 详情页 ──────────
const INFO_CSS = `
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px;margin-top:14px;box-shadow:0 6px 26px -18px rgba(0,0,0,.65)}
.big{font-size:30px;font-weight:750;letter-spacing:-.8px;background:var(--grad);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;display:inline-block}
.big.gray{background:none;-webkit-text-fill-color:currentColor;color:var(--fg)}
.big small{font-size:13px;font-weight:550;color:var(--mut);margin-left:7px;-webkit-text-fill-color:var(--mut)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:11px;margin-top:15px}
.cell{background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:12px 13px}
.cell .k{font-size:11.5px;color:var(--mut);display:flex;align-items:center;gap:5px}
.cell .v{font-size:15px;font-weight:650;margin-top:4px;letter-spacing:-.2px}
.bar{height:8px;background:var(--line);border-radius:7px;overflow:hidden;margin-top:14px}
.bar i{display:block;height:100%;background:var(--grad);border-radius:7px;transition:width .5s ease}
.bar.warn i{background:linear-gradient(90deg,#fbbf24,#f59e0b)}
.bar.danger i{background:linear-gradient(90deg,#f87171,#ef4444)}
.node{display:block;padding:12px 14px;border-bottom:1px solid var(--line)}
.node:last-child{border-bottom:0}
.node .top{display:flex;align-items:center;gap:9px}
.node .fl{flex-shrink:0;font-size:15px;line-height:1}
.node .nm{flex:1;min-width:0;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.node .sv{font-size:11px;color:var(--mut);font-family:ui-monospace,Menlo,monospace;flex-shrink:0;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.node .sub{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px;padding-left:24px}
.m{font-size:10px;line-height:1.55;color:var(--mut2);background:var(--bg2);border:1px solid var(--line);border-radius:7px;padding:2px 8px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.m.hi{color:var(--ac);border-color:color-mix(in srgb,var(--ac) 55%,transparent);background:color-mix(in srgb,var(--ac) 10%,transparent)}
.lat{font-size:10.5px;font-weight:700;font-family:ui-monospace,Menlo,monospace;padding:2.5px 8px;border-radius:7px;flex-shrink:0;font-variant-numeric:tabular-nums}
.lat.fast{color:#10b981;background:color-mix(in srgb,#10b981 14%,transparent)}
.lat.ok{color:#d97706;background:color-mix(in srgb,#f59e0b 15%,transparent)}
.lat.slow{color:#ea580c;background:color-mix(in srgb,#f97316 14%,transparent)}
.lat.dead{color:#dc2626;background:color-mix(in srgb,#ef4444 14%,transparent)}
@media(prefers-color-scheme:dark){.lat.fast{color:#34d399}.lat.ok{color:#fbbf24}.lat.slow{color:#fb923c}.lat.dead{color:#f87171}}
.drow.speedbar{font-size:12px;color:var(--mut2);margin-bottom:9px;padding-bottom:9px;border-bottom:1px dashed var(--line)}
.drow.speedbar b{color:var(--fg)}
.sdim{color:var(--mut);font-size:11px}
.nlist{background:var(--card);border:1px solid var(--line);border-radius:18px;margin-top:14px;overflow:hidden;max-height:540px;overflow-y:auto;-webkit-overflow-scrolling:touch;box-shadow:0 6px 26px -18px rgba(0,0,0,.65)}
.linkrow{color:var(--ac);font-size:14px;text-decoration:none;display:inline-block;margin-top:14px;font-weight:550}
.subrow{display:flex;align-items:center;gap:10px;padding:13px 14px;border-bottom:1px solid var(--line)}
.subrow:last-child{border-bottom:0}
.subrow .sn{flex:1;min-width:0;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.subrow .sv2{font-size:12px;color:var(--mut);flex-shrink:0}
.tag{display:inline-block;font-size:11px;color:var(--mut2);background:var(--bg2);border:1px solid var(--line);border-radius:20px;padding:4px 10px;margin:0 6px 6px 0;font-weight:550}
.dist{padding:13px 14px;border-bottom:1px solid var(--line);background:var(--card2);position:sticky;top:0;z-index:2;backdrop-filter:blur(8px)}
.drow{margin-bottom:3px}
.drow:last-child{margin-bottom:0}
.nq{width:100%;margin-top:11px;padding:10px 13px;font-size:13px;border:1px solid var(--line);border-radius:11px;background:var(--bg2);color:var(--fg);outline:none;-webkit-appearance:none;appearance:none;font-family:inherit}
.nq:focus{border-color:var(--ac);box-shadow:0 0 0 3px color-mix(in srgb,var(--ac) 18%,transparent)}
.nq::placeholder{color:var(--mut)}
.tag[data-k]{cursor:pointer;transition:border-color .15s,color .15s}
.tag:hover{border-color:var(--ac);color:var(--ac)}
.tag:active{border-color:var(--ac)}
`;

function flowCardHtml(flow, nodesCount, infoLink) {
  if (!flow) return `<div class="card"><div class="k" style="color:var(--mut);font-size:13px">暂无流量信息，到机器人发 /r 刷新</div></div>`;
  const used = (flow.upload || 0) + (flow.download || 0);
  const total = flow.total || 0;
  const left = total ? Math.max(total - used, 0) : 0;
  const pct = total ? Math.min(100, Math.round(used / total * 100)) : 0;
  const cls = pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : '';
  const nodes = nodesCount ?? flow.nodes ?? 0;

  const head = total
    ? `<div class="big">${hum(left)}<small>剩余 / ${hum(total)}</small></div>
       <div class="bar ${cls}"><i style="width:${pct}%"></i></div>
       <div class="grid">
         <div class="cell"><div class="k">📈 已用</div><div class="v">${hum(used)} · ${pct}%</div></div>
         <div class="cell"><div class="k">⏰ 到期</div><div class="v">${flow.expire ? date(flow.expire) : '长期有效'}</div></div>
         <div class="cell"><div class="k">📦 节点</div><div class="v" id="nc">${nodes}</div></div>
         <div class="cell"><div class="k">⬆️ 上行 / ⬇️ 下行</div><div class="v">${hum(flow.upload || 0)} / ${hum(flow.download || 0)}</div></div>
       </div>`
    : `<div class="big gray"><span id="nc">${nodes}</span><small>个节点</small></div>
       <div class="grid">
         <div class="cell"><div class="k">📈 已用流量</div><div class="v">${used ? hum(used) : '未知'}</div></div>
         <div class="cell"><div class="k">⏰ 到期</div><div class="v">${flow.expire ? date(flow.expire) : '长期有效'}</div></div>
       </div>`;

  return `<div class="card">${head}${infoLink ? `<a class="linkrow" href="${esc(infoLink)}">查看全部节点 →</a>` : ''}</div>`;
}

function renderInfoPage(entry) {
  const t = dispTitle(entry);
  let body = `<h1>📦 ${esc(t)}</h1>`;
  if (entry.kind === 'agg') {
    const subs = subsOf(entry.cid);
    body += flowCardHtml(entryFlow(entry), entryFlow(entry).nodes);
    body += `<div class="sec">各订阅明细</div><div class="nlist">`;
    for (const s of subs) {
      const f = s.flow || {};
      const left = f.total ? hum(Math.max(f.total - (f.upload || 0) - (f.download || 0), 0)) : (f.expire ? date(f.expire) : '—');
      body += `<div class="subrow"><span class="sn">${esc(short(subTitle(s)))}</span>`
        + `<span class="sv2">${esc(`${f.nodes || 0} 节点`)}</span>`
        + `<span class="sv2">${esc(left)}</span></div>`;
    }
    body += `</div>`;
  } else {
    const flow = entryFlow(entry);
    body += flowCardHtml(flow, null, `${SHORT_BASE}/g/${entry.code}`);
    body += `<div class="sec" id="nodesec">节点列表</div><div class="nlist" id="nl"><div class="node"><span class="nm">加载中…</span></div></div>`;
    body += `<div class="tip">数据实时抓取自订阅源</div>`;
    const js = `
fetch('/g/${entry.code}/nodes').then(function(r){return r.text()}).then(function(h){
  var el=document.getElementById('nl'),sec=document.getElementById('nodesec');
  el.innerHTML=h;
  var items=el.querySelectorAll('.nd'),all=items.length;
  var nc=document.getElementById('nc');if(nc&&all)nc.textContent=all;
  sec.textContent='节点列表（'+all+'）';
  var inp=document.getElementById('nq');
  if(inp){
    var apply=function(){
      var v=inp.value.trim().toLowerCase(),vis=0;
      for(var i=0;i<items.length;i++){
        var it=items[i],rg=(it.getAttribute('data-r')||'').toLowerCase();
        var hit=!v;
        if(v==='__other')hit=!rg;
        else if(v)hit=it.textContent.toLowerCase().indexOf(v)>=0||rg===v;
        it.style.display=hit?'':'none';if(hit)vis++;
      }
      sec.textContent='节点列表（'+(v?vis+' / '+all:all)+'）';
    };
    inp.addEventListener('input',apply);
    el.addEventListener('click',function(e){
      var t=e.target&&e.target.closest?e.target.closest('.tag[data-k]'):null;
      if(t){inp.value=t.getAttribute('data-k');apply();}
    });
  }
}).catch(function(){document.getElementById('nl').innerHTML='<div class="node"><span class="nm">节点加载失败，请刷新重试</span></div>';});`;
    return pageShell(t, body, js, INFO_CSS);
  }
  return pageShell(t, body, '', INFO_CSS);
}

// 单个节点的参数标签(vless / ws / Reality / aes-256-gcm / vision / ws:/path)
// 参数值同样可能被塞推广串，展示前清洗；清洗后不像正常值的直接丢弃
function cleanVal(s) {
  // 必须先去零宽，否则 NAME_NOISE 的残渣规则匹配不到被零宽隔断的 .com
  return cleanName(String(s || '').replace(ZW, '').replace(NAME_NOISE, ' ').replace(/^[.\s\-_|·、]+|[.\s\-_|·、]+$/g, ''));
}
// 节点展示名：去国旗/推广串/首尾分隔符(列表与网页共用)
function nodeLabel(n) {
  return cleanName(String(n && n.name || '')
    .replace(ZW, '').replace(FLAG_PAIR, '').replace(/[\uD83C][\uDDE6-\uDDFF]/g, '')
    .replace(NAME_NOISE, ' ').replace(/^[\s\-_|·、]+/, '')) || '(未命名)';
}
function nodeChips(n) {
  const c = [];
  const type = cleanVal(n.type).toLowerCase();
  const net = cleanVal(n.net).toLowerCase();
  const sec = cleanVal(n.sec);
  const flow = cleanVal(n.flow);
  const path = cleanVal(n.path);
  const sni = cleanVal(n.sni);
  if (type) c.push([type, 0]);
  if (net) c.push([net, 0]);
  if (n.tls) c.push([n.tls, n.tls === 'Reality' ? 1 : 0]);
  if (sec && !/^(none|auto|plain|aes-256-cfb)$/i.test(sec)) c.push([sec, 0]);
  if (flow) c.push([flow.replace(/^xtls-rprx-/, ''), 0]);
  // 根路径 '/' 无信息量；grpc 的服务名单独标注
  if (path && path !== '/') c.push([`${n.net === 'grpc' ? 'g' : (net || 'ws')}:${short(path, 24)}`, 0]);
  if (sni && sni !== n.server && sni.includes('.') && sni.length >= 6) c.push([`sni ${short(sni, 28)}`, 0]);
  if (!c.length) return '';
  return `<div class="sub">` + c.slice(0, 7).map(([t, hi]) => `<span class="m${hi ? ' hi' : ''}">${esc(t)}</span>`).join('') + `</div>`;
}

// 节点列表异步填充(单独接口，避免拖慢首屏)
function renderNodeFragment(entry, nodes, err) {
  if (err) return `<div class="node"><span class="nm">⚠️ 抓取失败: ${esc(err)}</span></div>`;
  if (!nodes.length) return `<div class="node"><span class="nm">未解析到节点（可能是非常见格式，请用客户端直接导入测试）</span></div>`;
  // 测速结果(若该订阅测过速)：按 server:port 匹配，页面上标注延迟
  const sp = speedResultOf(entry.code);
  const speedByKey = new Map();
  if (sp) {
    for (const r of sp.ok) if (r.server) speedByKey.set(`${r.server}:${r.port}`, r.delay);
    for (const r of sp.dead) if (r.server) speedByKey.set(`${r.server}:${r.port}`, null);
  }
  const rows = nodes.map((n) => {
    const r = n.region || regionOf(n.name);
    // 名字里的国旗统一换成左侧的地区国旗，避免重复(聚合页前缀后也可能带国旗)
    const nm = nodeLabel(n);
    const key = n.server ? `${n.server}:${n.port}` : '';
    const delay = key && speedByKey.has(key) ? speedByKey.get(key) : undefined;
    return { n, r, nm, delay };
  });
  // 协议分布
  const dist = {};
  for (const { n } of rows) { const k = String(n.type || '?').toLowerCase(); dist[k] = (dist[k] || 0) + 1; }
  const pchips = Object.entries(dist).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<span class="tag" data-k="${esc(k)}">${esc(k)} ${v}</span>`).join('');
  // 地区分布
  const rdist = {};
  let known = 0;
  for (const { r } of rows) if (r.key) { rdist[r.key] = (rdist[r.key] || 0) + 1; known++; }
  const rchips = Object.entries(rdist).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<span class="tag" data-k="${esc(k)}">${REGION_FLAG[k] || ''} ${esc(k)} ${v}</span>`).join('')
    + (known < rows.length ? `<span class="tag" data-k="__other">其他 ${rows.length - known}</span>` : '');
  // 测速状态条(有数据时)
  let speedBar = '';
  if (sp) {
    const okCnt = sp.ok.length, deadCnt = sp.dead.length;
    const when = new Date(sp.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    speedBar = `<div class="drow speedbar">⚡ 测速于 ${when} · 存活 <b>${okCnt}</b>${deadCnt ? ` · 不可用 <b>${deadCnt}</b>` : ''} <span class="sdim">（机器人 /speed 重测）</span></div>`;
  }
  const head = `<div class="dist">${speedBar}<div class="drow">${pchips}</div>`
    + (rchips ? `<div class="drow">${rchips}</div>` : '')
    + `<input id="nq" class="nq" type="search" placeholder="搜索节点 / 地区 / 服务器" autocomplete="off"></div>`;
  return head + rows.map(({ n, r, nm, delay }) => {
    const sv = n.server ? `${n.server}${n.port ? ':' + n.port : ''}` : '';
    // 延迟徽章：undefined=未测速不显示；null=不可用；数字=延迟
    let badge = '';
    if (delay === null) badge = `<span class="lat dead">✕</span>`;
    else if (typeof delay === 'number') {
      const cls = delay <= 100 ? 'fast' : delay <= 300 ? 'ok' : 'slow';
      badge = `<span class="lat ${cls}">${delay}ms</span>`;
    }
    return `<div class="node nd" data-r="${esc(r.key)}"><div class="top">`
      + `<span class="fl">${r.flag || '🌐'}</span>`
      + `<span class="nm">${esc(nm)}</span>`
      + badge
      + (sv ? `<span class="sv">${esc(sv)}</span>` : '')
      + `</div>${nodeChips(n)}</div>`;
  }).join('');
}

// ────────── 格式选择页(点订阅 → 选格式) ──────────
// 按「系统 × 设备」分组。同一格式可出现在多个平台组（如 Clash Meta 安卓/电脑通用），
// 渲染端用 data-op 属性保证重复项也能正确"打开"。
const FORMAT_GROUPS = [
  { name: '📱 安卓 · 手机 / 平板', items: ['Clash Meta', 'Surfboard', 'Sing-box', 'V2Ray', 'URI 列表'] },
  { name: '🍎 苹果 · iPhone / iPad', items: ['小火箭', 'Surge', 'Quantumult X', 'Loon', 'Stash', 'Egern', 'Sing-box'] },
  { name: '💻 电脑 · Windows / macOS / Linux', items: ['Clash Meta', 'Sing-box', 'V2Ray', 'Surge Mac', 'URI 列表', 'JSON 通用'] },
  { name: '🧩 其他 / 旧版', items: ['Clash'] },
];

function deepLink(entry, target, url) {
  const tpl = TARGETS[target]?.dl;
  if (!tpl) return '';
  const b64 = Buffer.from(url).toString('base64');
  const name = entry.title || '订阅';
  // QX 官方格式：quantumult-x:///add-resource?remote-resource=<enc(JSON)>
  // JSON 里 server_remote 值形如 "<url>, tag=<名称>"
  const qxRes = encodeURIComponent(JSON.stringify({
    server_remote: [`${url}, tag=${name}, update-interval=86400`],
  }));
  return tpl
    .replace('{url}', encodeURIComponent(url))
    .replace('{name}', encodeURIComponent(name))
    .replace('{qxres}', qxRes)
    .replace('{b64}', encodeURIComponent(b64));
}

function pageShell(title, body, extraJs, extraCss) {
  return `<!doctype html><html lang="zh"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<style>
:root{--bg:#0e1014;--bg2:#14171d;--card:#181c23;--card2:#1f242d;--fg:#eceef2;--mut:#8b94a3;--mut2:#aeb7c4;--ac:#5b8cff;--ac2:#8b5cf6;--grad:linear-gradient(135deg,#5b8cff,#8b5cf6);--ok:#34d399;--warn:#fbbf24;--danger:#f87171;--line:#262b35;--line2:#333a46}
@media(prefers-color-scheme:light){:root{--bg:#f4f6fa;--bg2:#eef1f7;--card:#fff;--card2:#f7f9fc;--fg:#0f1319;--mut:#69737f;--mut2:#4b5563;--ac:#3b73f0;--ac2:#7c3aed;--grad:linear-gradient(135deg,#3b73f0,#7c3aed);--line:#e5e9f0;--line2:#d8dee9}}
*{box-sizing:border-box;margin:0;padding:0}
body{background:
 radial-gradient(1100px 480px at 85% -12%,color-mix(in srgb,var(--ac) 13%,transparent),transparent 62%),
 radial-gradient(900px 420px at -12% 5%,color-mix(in srgb,var(--ac2) 11%,transparent),transparent 58%),
 var(--bg);
 color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif;padding:22px 15px calc(30px + env(safe-area-inset-bottom));line-height:1.55;-webkit-text-size-adjust:100%;min-height:100vh}
.wrap{max-width:580px;margin:0 auto}
h1{font-size:21px;font-weight:700;letter-spacing:-.2px;word-break:break-word;line-height:1.35}
.meta{color:var(--mut);font-size:13px;margin-top:5px}
.sec{color:var(--mut2);font-size:12px;font-weight:600;margin:26px 2px 11px;letter-spacing:.6px;text-transform:uppercase}
.fmt{position:relative;display:flex;align-items:center;gap:13px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 15px;margin-bottom:10px;color:var(--fg);-webkit-tap-highlight-color:transparent;cursor:pointer;transition:border-color .18s,transform .12s,box-shadow .18s,background .18s}
.fmt:hover{border-color:var(--line2);background:var(--card2)}
.fmt:active{transform:scale(.985)}
.fmt.on{border-color:transparent;background:linear-gradient(var(--card),var(--card)) padding-box,var(--grad) border-box;border:1.5px solid transparent;box-shadow:0 6px 22px -8px color-mix(in srgb,var(--ac) 55%,transparent)}
.fbody{flex:1;min-width:0}
.fname{font-size:16px;font-weight:650;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fdesc{font-size:11.5px;color:var(--mut);margin-top:2px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fbadge{flex-shrink:0;width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700;background:color-mix(in srgb,var(--ac) 12%,transparent);color:var(--ac);letter-spacing:-.5px}
.fmt.on .fbadge{background:var(--grad);color:#fff}
.hint{font-size:11px;color:var(--mut);flex-shrink:0}
.fopen{font-size:12px;font-weight:600;color:var(--ac);border:1px solid color-mix(in srgb,var(--ac) 45%,transparent);padding:6px 12px;border-radius:20px;flex-shrink:0;text-decoration:none;background:color-mix(in srgb,var(--ac) 9%,transparent)}
.fopen:active{background:color-mix(in srgb,var(--ac) 20%,transparent)}
.box{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:15px;box-shadow:0 4px 18px -12px rgba(0,0,0,.5)}
.url{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;color:var(--mut2);word-break:break-all;user-select:all;-webkit-user-select:all;line-height:1.65;background:var(--bg2);border:1px solid var(--line);border-radius:11px;padding:11px 12px}
.btns{display:flex;gap:10px;margin-top:13px}
button{flex:1;background:var(--grad);color:#fff;border:0;border-radius:12px;padding:13px;font-size:15px;font-weight:650;cursor:pointer;font-family:inherit;box-shadow:0 6px 18px -9px color-mix(in srgb,var(--ac) 70%,transparent);transition:opacity .15s,transform .1s}
button:active{opacity:.85;transform:scale(.98)}
button.gh{background:transparent;color:var(--fg);border:1px solid var(--line);box-shadow:none}
button.gh:active{background:var(--card2)}
.tip{color:var(--mut);font-size:12.5px;margin-top:20px;text-align:center;line-height:1.7}
.sheet{position:fixed;left:0;right:0;bottom:0;transform:translateY(102%);transition:transform .28s cubic-bezier(.22,1,.36,1);z-index:120;padding:0 12px calc(12px + env(safe-area-inset-bottom))}
.sheet.on{transform:translateY(0)}
.sheetIn{background:var(--card);border:1px solid var(--line2);border-radius:20px;padding:18px 18px 16px;box-shadow:0 -12px 40px -10px rgba(0,0,0,.45)}
.sheetT{font-size:15.5px;font-weight:700;color:var(--fg);margin-bottom:7px}
.sheetD{font-size:13px;color:var(--mut2);line-height:1.65;margin-bottom:15px}
.sheetB{display:flex;flex-direction:column;gap:9px}
.sheetB button{width:100%;padding:13px;border-radius:13px;font-size:14.5px;font-weight:600;border:none;background:var(--card2);color:var(--fg);cursor:pointer}
.sheetB button.prim{background:var(--grad);color:#fff;box-shadow:0 6px 20px -6px color-mix(in srgb,var(--ac) 60%,transparent)}
.toast{position:fixed;left:50%;bottom:calc(34px + env(safe-area-inset-bottom));transform:translateX(-50%) translateY(16px);background:#20242c;color:#fff;padding:11px 20px;border-radius:26px;font-size:14px;opacity:0;transition:.25s;pointer-events:none;max-width:86vw;box-shadow:0 10px 30px -8px rgba(0,0,0,.6);z-index:99}
.toast.on{opacity:1;transform:translateX(-50%) translateY(0)}
@media(prefers-color-scheme:dark){.toast{background:#2b303a}}
${extraCss || ''}
</style></head><body><div class="wrap">
${body}
</div>
<div class="toast" id="t"></div>
<script>
function tt(m){var e=document.getElementById('t');e.textContent=m;e.className='toast on';clearTimeout(e._x);e._x=setTimeout(function(){e.className='toast'},1600)}
${extraJs || ''}
</script></body></html>`;
}

// 内部 name(形如 tg123456-abc123) 不作为展示标题
function dispTitle(entry) {
  const t = (entry?.title || '').trim();
  if (t && !/^tg\d+-[a-z0-9]{4,12}$/i.test(t)) return t;
  return entry?.kind === 'agg' ? '聚合订阅' : '我的订阅';
}

function renderPickPage(entry) {
  entry = { ...entry, title: dispTitle(entry) };
  const byLabel = {};
  for (const k of TARGET_KEYS) byLabel[TARGETS[k].label] = k;

  const groups = [];
  const used = new Set();
  for (const g of FORMAT_GROUPS) {
    const items = g.items.map(l => byLabel[l]).filter(Boolean);
    for (const t of items) used.add(t);
    if (items.length) groups.push({ name: g.name, items });
  }
  const rest = TARGET_KEYS.filter(k => !used.has(k));
  if (rest.length) groups.push({ name: '其他', items: rest });

  const fmts = {};
  for (const t of TARGET_KEYS) {
    // 必须走本机 /d/{code}/{格式}：那里会补全配置结构(proxy-groups/段落头)并补
    // content-disposition / subscription-userinfo。直接给 Sub-Store 原始地址会
    // 导致客户端「配置名是一串数字、无代理页、不显示流量」。
    const url = clientLink(entry, t);
    fmts[t] = { url, open: deepLink(entry, t, url) };
  }

  let rows = '';
  for (const g of groups) {
    rows += `<div class="sec">${esc(g.name)}</div>`;
    for (const t of g.items) {
      const canOpen = !!fmts[t].open;
      const dft = t === DEFAULT_FMT;
      // data-op 用唯一序号做键：同一格式在多个平台组出现时 id 不能重复
      rows += `<div class="fmt${dft ? ' on' : ''}" data-t="${esc(t)}" onclick="pick('${esc(t)}')">`
        + `<span class="fbadge">${esc(TARGETS[t].badge || t.slice(0, 2).toUpperCase())}</span>`
        + `<span class="fbody"><span class="fname">${esc(TARGETS[t].label)}</span>`
        + `<span class="fdesc">${esc(TARGETS[t].desc || '')}</span></span>`
        + (canOpen ? `<a class="fopen" data-op="${esc(t)}" href="${esc(fmts[t].open)}" onclick="openApp(event,'${esc(t)}')">打开</a>` : '')
        + `</div>`;
    }
  }

  const body = `<h1>${esc(entry.title || '订阅')}</h1>
${entry.meta ? `<div class="meta">${esc(entry.meta)}</div>` : ''}
<div class="sec">选择格式 · 点击即复制</div>
${rows}
<div class="sec">当前链接</div>
<div class="box">
  <div class="url" id="u">${esc(fmts[DEFAULT_FMT].url)}</div>
  <div class="btns">
    <button onclick="cp()">复制链接</button>
    <button class="gh" onclick="sh()">分享</button>
  </div>
</div>
<a class="linkrow" style="display:block;margin-top:14px;text-align:center;color:var(--ac);font-size:13.5px;text-decoration:none" href="/g/${esc(entry.code)}/info">📊 查看流量 / 到期 / 节点信息 →</a>
<div class="tip">点格式卡片 = 复制 + 唤起客户端导入</div>
<div class="sheet" id="sheet"><div class="sheetIn">
  <div class="sheetT" id="shT">已复制</div>
  <div class="sheetD" id="shD"></div>
  <div class="sheetB">
    <button class="prim" id="shOpen" onclick="sheetOpen()">打开客户端导入</button>
    <button class="gh" onclick="sheetClose()">稍后手动导入</button>
  </div>
</div></div>`;

  const js = `
var F=${JSON.stringify(fmts)};
var cur='${DEFAULT_FMT}';
var CANOPEN={};
function set(t,silent){cur=t;document.getElementById('u').textContent=F[t].url;
 document.querySelectorAll('.fmt').forEach(function(e){e.classList.toggle('on',e.getAttribute('data-t')===t)});
 var o=document.querySelector('[data-op="'+t+'"]');if(o)o.href=F[t].open;
 if(!silent)tt(t+' 已选中');}
function pick(t){set(t,true);cp();}
function openApp(ev,t){ev.stopPropagation();ev.preventDefault();set(t,true);var h=F[t].open;if(!h){tt('该格式不支持一键打开');return}setTimeout(function(){location.href=h},120);}
function sheetShow(t){var s=document.getElementById('sheet');var o=F[t].open;
 document.getElementById('shT').textContent='✅ 已复制 '+t+' 链接';
 document.getElementById('shD').textContent=o?('已复制到剪贴板，可直接在 '+t+' 里「从剪贴板导入」，或点下方按钮自动跳转'):('已复制到剪贴板，请打开 '+t+' 在「订阅」里粘贴导入');
 var b=document.getElementById('shOpen');
 if(o){b.style.display='';b.textContent='打开 '+t+' 导入';}else{b.style.display='none';}
 s.className='sheet on';
 clearTimeout(s._t); s._t=setTimeout(function(){s.className='sheet';},9000);
}
function sheetClose(){var s=document.getElementById('sheet');s.className='sheet';}
function sheetOpen(){var h=F[cur].open;if(!h)return;sheetClose();setTimeout(function(){location.href=h},80);}
function cp(){var v=F[cur].url;
 var done=function(){tt('✅ 已复制 '+cur);sheetShow(cur);};
 if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(v).then(done,function(){fb(v)});}else fb(v);
 function fb(v){var r=document.createRange();r.selectNode(document.getElementById('u'));var s=getSelection();s.removeAllRanges();s.addRange(r);
  try{document.execCommand('copy');done();}catch(e){tt('请长按上方链接手动复制')}s.removeAllRanges();}}
function sh(){var v=F[cur].url;if(navigator.share)navigator.share({title:document.title,text:cur+' 订阅链接',url:v}).catch(function(){});else cp();}
set(${JSON.stringify(DEFAULT_FMT)},true);`;

  return pageShell(entry.title || '订阅', body, js);
}

function renderMsgPage(title, msg) {
  return pageShell(title, `<h1>${esc(title)}</h1><div class="meta">${esc(msg)}</div>`);
}

// ────────── 排版 ──────────
function helpText() {
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      '🤖 <b>订阅管家</b>',
      '<i>基于 Sub-Store 的订阅管理</i>',
      '',
      '📥 <b>怎么用</b>',
      '· 发订阅链接 → 添加为独立订阅，回报流量与到期',
      '· 发单节点链接（ss / vless / vmess / trojan…）→ 自动并入「单节点合集」',
      `· 发少于 ${SMALL_LIMIT} 节点的订阅 → 自动并入合集，不单独占一条`,
      '· 上传 .txt / .yaml / .json → 转为订阅',
      '',
      '<blockquote>⌨️ <b>底部按钮</b> <i>（常驻输入框下方，一点即用）</i>\n'
        + '📋 订阅列表 · ⏰ 临期提醒\n'
        + '📦 自建合集 · 🔗 聚合链接\n'
        + '🔄 更新订阅 · ⚡ 节点测速\n'
        + '❓ 使用帮助 · 🎛 主菜单</blockquote>',
      '',
      '📋 <b>查看</b>',
      '/list  订阅列表（分页，可翻页）',
      '/soon  临期订阅（14 天内到期）',
      '/nodes  单节点合集内的节点清单',
      '',
      '🔗 <b>取链接</b>',
      '/agg [格式]  聚合全部订阅为一条链接',
      '/share &lt;编号&gt; [格式]  单个订阅的转换链接',
      '/short &lt;链接&gt;  把任意链接变成短链',
      '/formats  全部可用格式（按系统 / 客户端分类）',
      '/upstream  检查 Sub-Store 上游是否有新格式',
      '',
      '🛡 <b>去广告</b>',
      '/ad  去广告开关（lite 精简 / full 全量 / off 关闭）',
      '',
      '🚦 <b>分流规则</b>',
      '/route  分流开关（on 开启 / off 关闭）',
      '· AI 服务 / 国外媒体 / Telegram 各自独立策略组',
      '· 国内域名与局域网自动直连',
      '',
      '⚡ <b>测速</b>',
      '/speed &lt;编号&gt;  真实延迟测试（存活 / 不可用）',
      '· 测速后可导出「仅存活节点」为独立订阅',
      '· 测速结果会标注在网页节点列表上（保留 6 小时）',
      '',
      '⚙️ <b>管理</b>',
      '/r  刷新并自动清理（失效/过期/耗尽/占位）',
      '/merge  把已有的小订阅整合进合集',
      '/rename &lt;编号&gt; &lt;名称&gt;  重命名（/rename 编号 默认 恢复自动名）',
      '/del &lt;编号&gt;  删除订阅',
      '/delnode &lt;编号&gt;  从合集移除单个节点',
      '/menu  主菜单 · /help  本帮助',
      '',
      '<blockquote>ℹ️ <b>状态灯</b>\n🟢 正常 · 🟡 30 天内到期或已用超 70%\n🔴 7 天内或超 90% · ❌ 已过期 · ⚪ 无信息</blockquote>',
      '',
      `<b>可用格式</b>: ${fmtHint()}`,
    ].join('\n'),
  };
}

// 格式清单（按系统 / 客户端分类）——/formats
function formatsText() {
  const byLabel = {};
  for (const k of TARGET_KEYS) byLabel[TARGETS[k].label] = k;
  const lines = [
    `📦 <b>可用格式 · ${TARGET_KEYS.length} 种</b>`,
    '<i>点下方按钮或发 /share 编号 [格式] 取链接</i>',
  ];
  for (const g of FORMAT_GROUPS) {
    const items = g.items.map(l => byLabel[l]).filter(Boolean);
    if (!items.length) continue;
    lines.push('', `<b>${g.name}</b>`);
    for (const t of items) {
      const T = TARGETS[t];
      lines.push(`· <b>${esc(T.label)}</b> <i>${esc(T.desc || '')}</i>\n  <code>${esc(t)}</code>`);
    }
  }
  const covered = new Set();
  for (const g of FORMAT_GROUPS) for (const l of g.items) { const k = byLabel[l]; if (k) covered.add(k); }
  const rest = TARGET_KEYS.filter(k => !covered.has(k));
  if (rest.length) {
    lines.push('', '<b>其他</b>');
    for (const t of rest) lines.push(`· <b>${esc(TARGETS[t].label)}</b> <i>${esc(TARGETS[t].desc || '')}</i>\n  <code>${esc(t)}</code>`);
  }
  lines.push('', '<i>找不到客户端？选格式页里每种都有「打开」按钮，可一键唤起 App 导入</i>');
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n') };
}

// 上游同步检查 —— /upstream
// 拉取 Sub-Store 上游生产者注册表，比对本地 TARGETS，报出缺失/新增格式。
// 有缓存（6 小时），避免频繁请求 GitHub。
const UPSTREAM_SRC = 'https://raw.githubusercontent.com/sub-store-org/Sub-Store/master/backend/src/core/proxy-utils/producers/index.js';
// 上游规范名 → 本地 TARGETS key（少数同义项在此归一）
const UPSTREAM_ALIAS = {
  'clash.meta': 'ClashMeta', 'Clash.Meta': 'ClashMeta', mihomo: 'ClashMeta', meta: 'ClashMeta', clashmeta: 'ClashMeta',
  Mihomo: 'ClashMeta', ShadowRocket: 'Shadowrocket', QuantumultX: 'QX',
  surfboard: 'Surfboard', egern: 'Egern', stash: 'Stash', surge: 'Surge', loon: 'Loon',
  singbox: 'sing-box', 'sing-box': 'sing-box', shadowrocket: 'Shadowrocket', qx: 'QX',
  json: 'JSON', uri: 'URI', v2: 'V2Ray', v2ray: 'V2Ray',
};
let upstreamCache = { at: 0, data: null };
async function checkUpstream(force = false) {
  if (!force && upstreamCache.data && Date.now() - upstreamCache.at < 6 * 3600 * 1000) {
    return upstreamCache.data;
  }
  const r = await fetch(UPSTREAM_SRC, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`上游返回 ${r.status}`);
  const src = await r.text();
  const i = src.indexOf('export default');
  const block = src.slice(i, src.indexOf('};', i));
  // 收集上游所有键名（含别名），归一化为规范名后去重
  const keys = [...block.matchAll(/^\s{4}'?([A-Za-z0-9.\-]+)'?:\s*[A-Za-z0-9_]+_Producer/gm)].map(m => m[1]);
  const canon = new Set();
  for (const k of keys) canon.add(UPSTREAM_ALIAS[k] || k);
  const data = { all: [...canon].sort(), raw: keys.length };
  upstreamCache = { at: Date.now(), data };
  return data;
}
async function upstreamText() {
  let up;
  try { up = await checkUpstream(); }
  catch (e) { return { parse_mode: 'HTML', text: `⚠️ 无法连接上游: ${esc(e.message)}\n<i>稍后再试</i>` }; }
  const local = new Set(TARGET_KEYS);
  const missing = up.all.filter(f => !local.has(f));
  const extra = TARGET_KEYS.filter(f => !up.all.includes(f));
  const lines = [
    '🔄 <b>Sub-Store 上游同步</b>',
    `<i>本地 ${TARGET_KEYS.length} 种 · 上游 ${up.all.length} 种</i>`,
    '',
  ];
  if (!missing.length) {
    lines.push('✅ <b>已是最新</b>', '<i>上游所有格式本地均已支持</i>');
  } else {
    lines.push('⚠️ <b>上游新增格式</b>', `<blockquote>${missing.map(m => `· <code>${esc(m)}</code>`).join('\n')}</blockquote>`,
      '', '<i>请告知管理员同步 bot.mjs 的 TARGETS 表</i>');
  }
  if (extra.length) {
    lines.push('', 'ℹ️ <b>本地独有</b>', `<blockquote>${extra.map(m => `· <code>${esc(m)}</code>`).join('\n')}</blockquote>`);
  }
  lines.push('', `<i>检查时间 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</i>`);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n') };
}

// 主菜单（纯文字目录，无按钮；点 ☰ 或直接输入命令均可）
// 主菜单 —— 参考 sublinkPro 的信息层级：状态卡 → 快捷入口 → 进阶命令
function menuText(subs, cid) {
  const stat = subStats(subs);
  const lines = [
    `🤖 <b>订阅管家</b>`,
    `<i>Sub-Store 驱动的订阅管理</i>`,
    '',
  ];
  // 状态总览卡
  const ov = [`📦 <b>${subs.length}</b> 个订阅 · <b>${stat.nodes}</b> 个节点`];
  if (stat.hasTotal) ov.push(`💧 共剩 <b>${hum(stat.left)}</b>`);
  ov.push(stat.warn ? `⚠️ <b>${stat.warn}</b> 个需关注 <i>（点 ⏰ 临期提醒）</i>` : '✅ 全部状态正常');
  lines.push(`<blockquote>${ov.join('\n')}</blockquote>`);
  if (!subs.length) {
    lines.push(
      '',
      '📥 <b>开始使用</b>',
      '把订阅链接发给我即可添加；',
      '粘贴 vless / vmess / ss 单节点链接会自动归入合集。',
    );
  } else {
    lines.push(
      '',
      '⌨️ <b>底部按钮</b> <i>（常驻，一点即用）</i>',
      '📋 订阅列表 · ⏰ 临期提醒',
      '📦 自建合集 · 🔗 聚合链接',
      '🔄 更新订阅 · ⚡ 节点测速',
      '❓ 使用帮助 · 🎛 主菜单',
      '',
      '💬 <b>更多命令</b>',
      `/share &lt;编号&gt; [格式]  单个订阅取链接`,
      '/short &lt;链接&gt;  生成短链',
      '/merge  整合小订阅到合集',
      '/rename · /del · /delnode  重命名 / 删除 / 移除节点',
    );
  }
  lines.push('', `<i>可用格式：${fmtHint()}</i>`);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n') };
}
// 列表/菜单共用的汇总统计
// 源站流量值合理性检查：> 1PB 的总量几乎必然是源站单位换算错误(如 10000PB)，
// 显示时忽略这类异常值，避免「共剩 9537PB」这种误导性汇总
const SANE_TOTAL_MAX = 1024 ** 5; // 1 PB
function saneTotal(f) {
  const t = Number(f?.total) || 0;
  return t > 0 && t <= SANE_TOTAL_MAX ? t : 0;
}
function subStats(subs) {
  let left = 0, hasTotal = false, nodes = 0, warn = 0;
  for (const s of subs) {
    const f = s.flow || {};
    const t = saneTotal(f);
    if (t) { hasTotal = true; left += Math.max(t - (f.upload || 0) - (f.download || 0), 0); }
    nodes += f.nodes || s.nodes?.length || 0;
    if (subStatus(s).rank <= 2) warn++;
  }
  return { left, hasTotal, nodes, warn };
}

function soonText(subs) {
  if (!subs.length) return { text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' };
  const list = subs.filter(s => s.flow?.expire)
    .map(s => ({ s, d: daysLeft(s.flow.expire) }))
    .filter(x => x.d <= 14)
    .sort((a, b) => a.d - b.d);
  if (!list.length) {
    const nxt = subs.filter(s => s.flow?.expire).map(s => daysLeft(s.flow.expire)).sort((a, b) => a - b)[0];
    return {
      parse_mode: 'HTML',
      text: `⏰ <b>临期订阅</b>\n\n✅ 14 天内没有订阅到期${nxt ? `\n<i>最近一个还有 ${nxt} 天</i>` : ''}`,
    };
  }
  const lines = list.map(x => {
    const f = x.s.flow || {};
    const used = (f.upload || 0) + (f.download || 0);
    const left = f.total ? hum(Math.max(f.total - used, 0)) : '';
    const when = x.d < 0 ? `<b>已过期 ${-x.d} 天</b>` : x.d === 0 ? '<b>今天到期</b>' : `剩 <b>${x.d}</b> 天`;
    const e = x.d < 0 ? '❌' : x.d <= 3 ? '🔴' : '🟡';
    const info = [`⏰ ${when}`, date(x.s.flow.expire), left ? `剩 ${left}` : ''].filter(Boolean).join(' · ');
    return `${e} <b>${esc(short(subTitle(x.s), 22))}</b>\n     ${info}`;
  });
  return {
    parse_mode: 'HTML',
    text: `⏰ <b>临期订阅</b> · ${list.length} 个\n\n${lines.join('\n\n')}\n\n<i>🔴 3 天内 · 🟡 14 天内 · /r 刷新最新状态</i>`,
  };
}

// ── /list 显示 ──
const BAR_W = 10;
// 彩色进度条：按用量自动变色（绿→黄→橙→红），直观反映余量健康度
const bar = (pct) => {
  const f = Math.max(0, Math.min(BAR_W, Math.round(pct / 100 * BAR_W)));
  const color = pct >= 90 ? '🔴' : pct >= 70 ? '🟠' : pct >= 50 ? '🟡' : '🟢';
  return `${color} ${'█'.repeat(f)}${'░'.repeat(BAR_W - f)}`;
};
const daysLeft = (ts) => Math.ceil((ts * 1000 - Date.now()) / 864e5);
// 状态灯：❌已过期 告急(≤7天或已用≥90%) 🟡注意(≤30天或≥70%) 🟢正常 未刷新
function subStatus(s) {
  const f = s.flow;
  if (!f || !f.ok) return { e: '⚪', rank: 4 };
  const st = saneTotal(f);
  // 源站既不给流量也不给到期时间 → 无已知状态，别用绿灯误导
  if (!st && !f.expire && !((f.upload || 0) + (f.download || 0))) return { e: '⚪', rank: 4 };
  const d = f.expire ? daysLeft(f.expire) : null;
  const pct = st ? ((f.upload || 0) + (f.download || 0)) / st * 100 : 0;
  if (d != null && d < 0) return { e: '❌', rank: 0 };
  if ((d != null && d <= 7) || pct >= 90) return { e: '🔴', rank: 1 };
  if ((d != null && d <= 30) || pct >= 70) return { e: '🟡', rank: 2 };
  return { e: '🟢', rank: 3 };
}
// 同名订阅(同一转换域名的不同 token)用 URL 尾号区分，否则列表里一排 wesleyww 分不清
function subTail(s) {
  if (!s?.url) return '';
  try {
    const u = new URL(s.url);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return (seg.replace(/[^a-zA-Z0-9]/g, '').slice(-4) || '').toUpperCase();
  } catch { return ''; }
}
function listTitles(subs) {
  const base = subs.map(s => short(subTitle(s), 22));
  const cnt = new Map();
  for (const b of base) cnt.set(b, (cnt.get(b) || 0) + 1);
  return base.map((b, i) => {
    if (cnt.get(b) < 2) return b;
    const t = subTail(subs[i]);
    return t ? `${b}·${t}` : b;
  });
}
// 列表拆成「摘要 + 每项 blockquote 卡片」，便于按 TG 4096 上限分页
// 美化要点：blockquote 左侧竖线做视觉分组；标题行粗体+状态灯；数据行用等宽条
function listParts(subs, cid) {
  if (!subs.length) return { head: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。', rows: [] };
  const titles = listTitles(subs);
  const stat = subStats(subs);
  const bits = [`<b>${subs.length}</b> 个订阅`];
  if (stat.nodes) bits.push(`<b>${stat.nodes}</b> 节点`);
  if (stat.hasTotal) bits.push(`共剩 <b>${hum(stat.left)}</b>`);
  const head = `📦 <b>订阅列表</b>\n`
    + `<i>${bits.join(' · ')}</i>`
    + (stat.warn ? `\n⚠️ <b>${stat.warn}</b> 个需关注` : '');
  const rows = subs.map((s, i) => {
    const f = s.flow || {};
    const link = cid ? subPageLink(cid, s) : '';
    const st = subStatus(s);
    const d = f.expire ? daysLeft(f.expire) : null;
    // 行1：状态灯 + 编号 + 名称 + 可点「取链接」
    const l1 = `${st.e} <b>${i + 1}. ${esc(short(titles[i], 16))}</b>`
      + (link ? `  <a href="${esc(link)}">取链接 ›</a>` : '');
    // 行2：节点数 · 到期 · 剩余流量（带配色：紧急项用表情前缀突出）
    const meta = [];
    if (f.nodes) meta.push(`${f.nodes} 节点`);
    if (d != null) {
      // 到期时间配色：🔴紧急 🟠临近 🟡注意 常规灰色
      const dMark = d < 0 ? '❌' : d <= 7 ? '🔴' : d <= 30 ? '🟡' : '';
      meta.push(d < 0 ? '❌ 已过期' : d <= 30 ? `${dMark}剩 ${d} 天` : date(f.expire));
    } else if (f.expireHint) meta.push(`到期${f.expireHint}`);
    const st1 = saneTotal(f);
    if (st1) {
      const used = (f.upload || 0) + (f.download || 0);
      const pct = used / st1 * 100;
      // 流量配色：用量高时加警示标记
      const fMark = pct >= 90 ? '🔴' : pct >= 70 ? '🟠' : '';
      meta.push(`${fMark}剩 ${humPair(Math.max(st1 - used, 0), st1)[0]}`);
    } else if (f.remainHint) {
      meta.push(`剩 ${f.remainHint}`);
    } else if (f.totalHint) {
      meta.push(`共 ${f.totalHint}`);
    }
    if (!f.expire && f.expireHint) meta.push(`到期${f.expireHint}`);
    // 行3：进度条 / 说明。必须始终给出信息，不能让用户看到空白
    let l3 = '';
    const st2 = saneTotal(f);
    if (st2) {
      const used = (f.upload || 0) + (f.download || 0);
      const pct = Math.min(100, Math.round(used / st2 * 100));
      l3 = `<code>${bar(pct)}</code> ${pct}%`;
    } else if (!f.ok) {
      // 区分「从未刷新」和「刷新失败」——两者提示不同
      l3 = f.err
        ? `⚠️ <i>抓取失败：${esc(short(f.err, 18))} · /r 重试</i>`
        : '<i>尚未刷新 · 发 /r 获取流量与到期</i>';
    } else if (s.bundle) {
      l3 = '<i>零散节点合集</i>';
    } else if (f.remainHint || f.totalHint || f.expireHint) {
      const used = (f.upload || 0) + (f.download || 0);
      const usedTxt = f.usedHint ? `已用 ${f.usedHint}` : (used ? `已用 ${hum(used)}` : '');
      l3 = `<i>${usedTxt ? usedTxt + ' · ' : ''}数据取自订阅正文</i>`;
    } else {
      // 源站确实没给流量/到期信息（不是 bug）——说清楚，并给出可用信息
      const used = (f.upload || 0) + (f.download || 0);
      l3 = `<i>${used ? `已用 ${hum(used)} · ` : ''}源站未提供流量与到期</i>`;
    }
    const body = [l1, meta.join(' · '), l3].filter(Boolean).join('\n');
    return `<blockquote>${body}</blockquote>`;
  });
  return { head, rows };
}
const LIST_MAX = 3800;
// ────────── 列表分页（单条消息 + 翻页按钮）──────────
// 每页最多显示的订阅条数（同时受 LIST_MAX 字符上限约束）
const LIST_PAGE_SIZE = 8;
// 分页版本：只渲染一页，带翻页与快捷功能按钮
function listPagePayload(subs, cid, page = 1) {
  if (cid) { subsOf(cid).forEach(s => bindCode('sub', cid, s)); setSubs(cid, subs); }
  if (!subs.length) return { parse_mode: 'HTML', disable_web_page_preview: true, text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' };
  const { head, rows } = listParts(subs, cid);
  // 按「条数 + 字符数」双重限制切页
  const pages = [];
  let cur = [], len = 0;
  for (const r of rows) {
    if (cur.length && (cur.length >= LIST_PAGE_SIZE || len + r.length > LIST_MAX)) { pages.push(cur); cur = []; len = 0; }
    cur.push(r); len += r.length + 2;
  }
  if (cur.length) pages.push(cur);
  const total = Math.max(1, pages.length);
  const p = Math.max(1, Math.min(total, Math.round(Number(page)) || 1));
  const lines = [head];
  if (total > 1) lines.push(`<i>第 ${p}/${total} 页 · 每页 ${LIST_PAGE_SIZE} 条</i>`);
  lines.push('', ...(pages[p - 1] || []));
  if (subs.length > 1) lines.push('', '🟢 正常 · 🟡 快到期 · 🔴 告急 · ❌ 过期 · ⚪ 无信息');
  const kb = [];
  // 编号快捷行：点数字直接打开对应订阅详情（当前页的条目）
  const baseIdx = (p - 1) * LIST_PAGE_SIZE;
  const nums = [];
  for (let i = 0; i < (pages[p - 1] || []).length; i++) {
    const s = subs[baseIdx + i];
    if (!s) break;
    const st = subStatus(s);
    nums.push({ text: `${st.e}${baseIdx + i + 1}`, callback_data: `detail:${s.code || bindCode('sub', cid, s)}` });
  }
  // 每行最多 8 个编号按钮
  for (let i = 0; i < nums.length; i += 8) kb.push(nums.slice(i, i + 8));
  if (total > 1) {
    const nav = [];
    if (p > 1) nav.push({ text: '⬅️ 上一页', callback_data: `lp:list:${p - 1}` });
    nav.push({ text: `${p} / ${total}`, callback_data: `np:list:${p}:${total}` });
    if (p < total) nav.push({ text: '下一页 ➡️', callback_data: `lp:list:${p + 1}` });
    kb.push(nav);
  }
  kb.push([
    { text: '📦 自建合集', callback_data: 'lf:list:bundle' },
    { text: '🔗 聚合链接', callback_data: 'lf:list:agg' },
    { text: '🔄 更新订阅', callback_data: 'lf:list:refresh' },
  ]);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n'), reply_markup: { inline_keyboard: kb } };
}
function listPages(subs, cid) {
  const { head, rows } = listParts(subs, cid);
  const pages = [];
  let cur = head, hasRow = false;
  for (const r of rows) {
    const glue = hasRow ? '\n' : '\n\n';
    if (cur && (cur + glue + r).length > LIST_MAX) { pages.push(cur); cur = ''; hasRow = false; }
    cur = cur ? cur + glue + r : r;
    hasRow = true;
  }
  if (cur) pages.push(cur);
  const multi = pages.length > 1;
  const legend = subs.length > 1 ? '\n🟢 正常 · 🟡 快到期 · 🔴 告急 · ❌ 过期 · ⚪ 无信息' : '';
  return pages.map((t, i) => ({
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: multi && i > 0 ? `${t}\n<i>${i + 1}/${pages.length}</i>`
      : `${t}\n${legend}\n<i>点「取链接」选格式 · /agg 聚合 · /soon 临期</i>${multi && i === 0 ? '\n<i>（列表较长，已分多条发送）</i>' : ''}`,
  }));
}
// 单条版本(供 /del /share 等提示内嵌)：不带页脚，超长自动省略
function listHead(subs, cid) {
  const { head, rows } = listParts(subs, cid);
  let out = head, i = 0;
  for (; i < rows.length; i++) {
    if ((out + (i ? '\n' : '\n\n') + rows[i]).length > LIST_MAX) break;
    out += `${i ? '\n' : '\n\n'}${rows[i]}`;
  }
  if (i < rows.length) out += `\n<i>…其余 ${rows.length - i} 个省略，发 /list 查看</i>`;
  return out;
}
function listPayload(subs, cid) {
  if (cid) { subsOf(cid).forEach(s => bindCode('sub', cid, s)); setSubs(cid, subs); }
  return listPages(subs, cid);
}
function flowLine(f) {
  if (!f) return 'ℹ️ 尚无数据，发 /r 刷新';
  if (!f.ok) return `⚠️ 抓取失败${f.err ? '：' + esc(short(f.err, 30)) : ''}（发 /r 重试）`;
  const parts = [];
  const st = saneTotal(f);
  if (st) {
    const used = (f.upload || 0) + (f.download || 0);
    parts.push(`流量 ${hum(used)} / ${hum(st)}（剩 ${hum(Math.max(st - used, 0))}）`);
  } else if ((f.upload || 0) + (f.download || 0)) {
    parts.push(`已用 ${hum(f.upload + f.download)}`);
  } else if (f.remainHint) {
    parts.push(`剩余 ${f.remainHint}`);
  } else if (f.totalHint) {
    parts.push(`总流量 ${f.totalHint}`);
  }
  if (f.expire) parts.push(`到期 ${date(f.expire)}`);
  else if (f.expireHint) parts.push(`到期 ${f.expireHint}`);
  if (f.nodes) parts.push(`${f.nodes} 个节点`);
  if (!parts.length) parts.push('源站未提供流量与到期信息');
  else if (!f.total && !f.expire && !f.expireHint) parts.push('（源站未提供标准流量头）');
  return parts.join(' ｜ ');
}

// ────────── 工具 ──────────
function allowed(cid) { return !ALLOWED.length || ALLOWED.includes(String(cid)); }
function pickUrl(t) { const m = (t || '').match(/https?:\/\/\S+/i); return m ? m[0].replace(/[)>,;]+$/, '') : ''; }
// 成对数值用同一单位，避免出现「剩 1021GB / 1TB」这种对不齐的显示
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
function unitIdx(bytes) {
  let v = Number(bytes) || 0, i = 0;
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i++; }
  return i;
}
function humAt(b, i) {
  const v = (Number(b) || 0) / 1024 ** i;
  return `${(v >= 10 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10).toString()}${UNITS[i]}`;
}
function hum(b) { return humAt(b, unitIdx(b)); }
function humPair(a, b) {
  const i = unitIdx(Math.max(a, b));
  const A = humAt(a, i), B = humAt(b, i);
  // 小值被同单位压成 0.x（如 0.0TB）时退回各自单位，避免看不出还剩多少
  return (parseFloat(A) === 0 && Number(a) > 0) ? [hum(a), B] : [A, B];
}
function date(ts) {
  const d = new Date(Number(ts) * 1000);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}
function p2(n) { return String(n).padStart(2, '0'); }
function short(s, max = 26) { return (s || '').replace(/\s+/g, ' ').slice(0, max); }
function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// ────────── 事件处理 ──────────
async function handleMessage(msg) {
  const cid = msg.chat?.id;
  if (!cid) return;
  if (!allowed(cid)) return tgCall('sendMessage', { chat_id: cid, text: `未授权。你的 chat id: ${cid}` });

  const text = (msg.text || '').trim();
  const send = payload => tgCall('sendMessage', { chat_id: cid, ...payload });

  if (/^\/(start|menu)(\s|$)/i.test(text)) return send(menuText(subsOf(cid), cid));
  if (/^\/(help|begin)/i.test(text)) return send(helpText());

  if (/^\/(list|ls|my)(\s|$)/i.test(text)) {
    return send(listPagePayload(subsOf(cid), cid, 1));
  }

  if (/^\/soon(\s|$)/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    return send(soonText(subs));
  }

  if (/^\/r(\s|$)/i.test(text) || /^\/refresh/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    const cleaned = [];
    const warnZero = [];
    for (const s of subs) {
      if (!s.url) continue;
      s.flow = await fetchFlow(s.url);
      // 回填更准确的标题：源站标题优先，但要尊重用户手动改名(pinned)
      const nt = s.flow?.title;
      if (nt && !s.pinned && nt !== s.title && isBetterTitle(s.title, nt, s.url)) {
        s.title = nt;
        if (s.code && DB.codes?.[s.code]) DB.codes[s.code].title = nt;
      }
      // 健康分类：死链先重试一次再判，避免网络抖动误删
      let h = subHealth(s);
      if (h.cat === 'invalid') {
        await new Promise(r => setTimeout(r, 1500));
        s.flow = await fetchFlow(s.url);
        h = subHealth(s);
      }
      if (h.cat === 'invalid' || h.cat === 'placeholder' || h.cat === 'exhausted' || h.cat === 'expired') cleaned.push({ s, why: h.why });
      else if (h.cat === 'zero') {
        // 0 节点可能是网络抖动/源站临时故障：连续两次才删，单次只提醒
        s.zeroStrikes = (s.zeroStrikes || 0) + 1;
        if (s.zeroStrikes >= 2) cleaned.push({ s, why: '连续两次未解析到节点' });
        else warnZero.push(s);
      } else if (h.cat === 'ok' && s.zeroStrikes) s.zeroStrikes = 0;
    }
    const pruned = await pruneBundleFakeNodes(cid);
    const gone = new Set(cleaned.map(x => x.s.name));
    setSubs(cid, subsOf(cid).filter(s => !gone.has(s.name)));
    for (const x of cleaned) await dropSub(cid, x.s);
    const list = subsOf(cid);
    const parts = [];
    if (cleaned.length) {
      parts.push(`🧹 <b>已自动清理 ${cleaned.length} 个无法使用的订阅</b>`);
      parts.push(`<blockquote>${cleaned.map(x => `❌ <b>${esc(short(subTitle(x.s), 20))}</b>\n     <i>${esc(x.why)}</i>`).join('\n')}</blockquote>`);
      parts.push('<i>需要时重新发送订阅链接即可添加</i>', '');
    }
    if (pruned) parts.push(`📦 ${BUNDLE_TITLE} 已移除 ${pruned} 个占位/无效节点`, '');
    if (warnZero.length) parts.push(`⚠️ 未解析到节点（暂未删除）：${warnZero.map(s => esc(short(subTitle(s), 16))).join('、')}`, '');
    const extra = parts.length ? parts.join('\n') + '\n' : '';
    const payload = listPagePayload(list, cid, 1);
    if (extra) payload.text = extra + payload.text;
    return send(payload);
  }

  // /del [n] —— 无编号时先列出来
  const del = text.match(/^\/del(?!node)(?:\s+(\d+))?/i);
  if (del) {
    const subs = subsOf(cid);
    if (!del[1]) return send({ parse_mode: 'HTML', text: `用法: /del &lt;编号&gt;\n\n${listHead(subs, cid)}` });
    const idx = Number(del[1]);
    const removed = subs[idx - 1];
    if (!removed) return send({ parse_mode: 'HTML', text: `⚠️ 没有编号 ${esc(del[1])}\n\n${listHead(subs, cid)}` });
    subs.splice(idx - 1, 1);
    unbindCode(removed);
    setSubs(cid, subs);
    await ssJson(`/api/sub/${encodeURIComponent(removed.name)}`, { method: 'DELETE' });
    return send({
      parse_mode: 'HTML',
      text: `🗑 <b>已删除</b>\n<blockquote>${esc(subTitle(removed))}</blockquote>\n<i>剩余 ${subs.length} 个订阅 · /list 查看</i>`,
    });
  }

  // /rename <编号> <新名称> —— 源站不给标题时(如一排 wesleyww)手动命名
  const rn = text.match(/^\/rename(?:\s+(\d+)(?:\s+(.+))?)?/i);
  if (rn) {
    const subs = subsOf(cid);
    if (!rn[1] || !rn[2]) return send({ parse_mode: 'HTML', text: `用法: /rename &lt;编号&gt; &lt;新名称&gt;\n\n${listHead(subs, cid)}` });
    const s = subs[Number(rn[1]) - 1];
    if (!s) return send({ text: `没有编号 ${rn[1]}。` });
    const old = subTitle(s);
    if (/^(默认|自动|default|auto)$/i.test(rn[2].trim())) {
      delete s.title; delete s.pinned;
      if (s.code && DB.codes?.[s.code]) delete DB.codes[s.code].title;
      setSubs(cid, subs);
      return send({ parse_mode: 'HTML', text: `↩️ 已恢复自动命名：<b>${esc(short(subTitle(s), 24))}</b>` });
    }
    const nt = cleanName(rn[2]).slice(0, 30);
    if (!nt) return send({ text: '名称为空。' });
    s.title = nt; s.pinned = true;
    if (s.code && DB.codes?.[s.code]) DB.codes[s.code].title = nt;
    setSubs(cid, subs);
    return send({ parse_mode: 'HTML', text: `✏️ <b>已重命名</b>\n<blockquote>${esc(short(old, 24))}\n→ <b>${esc(nt)}</b></blockquote>\n<i>名称已锁定，不会被源站覆盖 · /rename ${rn[1]} 默认 可恢复</i>` });
  }

  // /merge —— 存量小订阅(<阈值节点)合并到合集
  if (/^\/merge(\s|$)/i.test(text)) {
    const subs=subsOf(cid);
    if(!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    await send({parse_mode:'HTML', text:'⏳ 正在整合小订阅到<b>'+BUNDLE_TITLE+'</b>…'});
    const r=await consolidateSmall(cid);
    return send({parse_mode:'HTML', disable_web_page_preview:true, text: r.text+'\n\n'+listHead(subsOf(cid),cid)});
  }

  // /speed [编号] —— 节点测速(mihomo 内核真实延迟测试)
  const sp = text.match(/^\/speed(?:\s+(\d+))?$/i);
  if (sp) {
    const subs = subsOf(cid);
    if (!mihomoAvailable()) {
      return send({ parse_mode: 'HTML', text: `⚠️ <b>测速内核未部署</b>\n\n把 mihomo 二进制放到 <code>${esc(MIHOMO_BIN)}</code> 即可启用 /speed。\n<i>下载: github.com/MetaCubeX/mihomo/releases (linux-amd64)</i>` });
    }
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' });
    if (!sp[1]) return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: `用法: /speed &lt;编号&gt;\n测出各节点真实延迟，标记存活/不可用。\n\n${listHead(subs, cid)}` });
    const sub = subs[Number(sp[1]) - 1];
    if (!sub) return send({ parse_mode: 'HTML', text: `没有编号 ${sp[1]}。\n\n${listHead(subs, cid)}` });
    setSubs(cid, subs); // 保存 bindCode 写入的 code
    const code = bindCode('sub', cid, sub);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: `⚡ <b>准备测速</b> · ${esc(short(subTitle(sub)))}\n<blockquote>📦 ${sub.flow?.nodes || '?'} 个节点\n⏱ 预计 10-60 秒</blockquote>`,
      reply_markup: { inline_keyboard: [[{ text: '▶️ 开始测速', callback_data: `speed:${code}` }], [{ text: '⬅️ 返回', callback_data: `back:${code}` }]] },
    });
  }

  // /nodes —— 查看单节点合集清单
  if (/^\/nodes(\s|$)/i.test(text)) return send(bundleListText(cid));

  // /delnode [n] —— 从合集移除单个节点
  const dn = text.match(/^\/delnode(?:\s+(\d+))?/i);
  if (dn) {
    if (!dn[1]) {
      const b = bundleOf(cid);
      return send({ parse_mode: 'HTML', text: `用法: /delnode &lt;编号&gt;\n\n${b ? bundleListText(cid).text : '还没有单节点合集。'}` });
    }
    const r = await dropBundleNode(cid, dn[1]);
    return send({ parse_mode: 'HTML', text: r.text });
  }

  // /agg [target]
  const agg = text.match(/^\/agg(?:\s+(\S+))?$/i);
  if (agg) {
    if (!subsOf(cid).length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' });
    let target = 'Clash';
    if (agg[1]) {
      const t = normTarget(agg[1]);
      if (!t) return send({ parse_mode: 'HTML', text: `格式「${esc(agg[1])}」不支持。\n可选: <code>${esc(fmtHint())}</code>` });
      target = t;
    }
    await ensureCollection(cid);
    const page = aggPageLink(cid);
    const aggCode = bindCode('agg', String(cid));
    const direct = clientLink({ kind: 'agg', cid: String(cid), code: aggCode }, target);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `🔗 <b>聚合订阅</b>`,
        `<i>${esc(subsOf(cid).length)} 个订阅已合并 · ${esc(target)} 格式</i>`,
        '',
        `🎯 选格式页`,
        `${esc(page)}`,
        '',
        `📎 ${esc(target)} 直链`,
        `<blockquote><code>${esc(direct)}</code></blockquote>`,
        '',
        '<i>已自动去重（重复节点只保留一份）</i>',
      ].join('\n'),
    });
  }

  // /share [n] [target] —— 无编号时先列出来
  const sh = text.match(/^\/share(?:\s+(\d+))?(?:\s+(\S+))?$/i);
  if (sh) {
    const subs = subsOf(cid);
    if (!sh[1]) return send({ parse_mode: 'HTML', text: `用法: /share &lt;编号&gt; [格式]\n\n${listHead(subs, cid)}\n\n格式可选: <code>${esc(fmtHint())}</code>，默认 Clash` });
    const sub = subs[Number(sh[1]) - 1];
    if (!sub) return send({ parse_mode: 'HTML', text: `没有编号 ${sh[1]}。\n\n${listHead(subs, cid)}` });
    setSubs(cid, subs); // 保存 bindCode 写入的 code
    const page = subPageLink(cid, sub);
    if (!sh[2]) {
      return send({
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: [
          `📤 <b>${esc(short(subTitle(sub)))}</b>`,
          '',
          `🎯 选格式页`,
          `${esc(page)}`,
          '',
          `<i>打开后可点任意格式一键复制 · 也可 /share ${sh[1]} Clash</i>`,
        ].join('\n'),
      });
    }
    const t = normTarget(sh[2]);
    if (!t) return send({ parse_mode: 'HTML', text: `格式「${esc(sh[2])}」不支持。\n可选: <code>${esc(fmtHint())}</code>` });
    const direct = clientLink({ kind: 'sub', cid: String(cid), name: sub.name, code: sub.code }, t);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `📤 <b>${esc(short(subTitle(sub)))}</b> · ${esc(t)}`,
        '',
        `<blockquote><code>${esc(direct)}</code></blockquote>`,
        '',
        `全部格式：${esc(page)}`,
        '<i>长按复制后在客户端粘贴导入</i>',
      ].join('\n'),
    });
  }

  // /formats —— 全部可用格式（按系统 / 客户端分类）
  if (/^\/formats?$/i.test(text.trim())) return send(formatsText());

  // /upstream —— 检查 Sub-Store 上游是否有新格式
  if (/^\/upstream$/i.test(text.trim())) return send(await upstreamText());

  // /ad [lite|full|off] —— 去广告开关（影响 /d/ 输出的配置）
  const adm = text.trim().match(/^\/ad(?:\s+(\S+))?$/i);
  if (adm) {
    const arg = (adm[1] || '').toLowerCase();
    const cur = adModeOf(cid);
    if (!arg) return send(adPanelText(cid));
    const map = { off: 'off', close: 'off', 关: 'off', 关闭: 'off', lite: 'lite', 精简: 'lite', 国内: 'lite', full: 'full', 全量: 'full', on: 'lite', 开: 'lite', 开启: 'lite' };
    const mode = map[arg];
    if (!mode) return send({ parse_mode: 'HTML', text: `用法：<code>/ad lite</code> · <code>/ad full</code> · <code>/ad off</code>\n\n当前：<b>${cur === 'off' ? '关闭' : cur === 'full' ? '全量' : '精简'}</b>` });
    setAdMode(cid, mode);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: mode === 'off'
        ? `🚫 <b>去广告已关闭</b>\n\n<i>已有配置会在下次更新时移除广告规则</i>`
        : `🛡 <b>去广告已开启 · ${mode === 'full' ? '全量' : '精简（仅国内）'}</b>\n\n`
          + `规则源：<i>AdGuard / EasyList / OISD 等 20+ 合并</i>\n`
          + `生效方式：配置里引用远程规则集，客户端自动更新\n\n`
          + `<blockquote>📱 安卓：Clash Meta · Surfboard · sing-box\n`
          + `🍎 苹果：Surge · Loon · 圈X · Stash · 小火箭\n`
          + `💻 电脑：Clash Meta · sing-box · Surge Mac</blockquote>\n\n`
          + `<i>到订阅里「更新」一下配置即可生效 · /ad off 关闭</i>`,
    });
  }

  // /routes [on|off] —— 分流规则开关
  const rtm = text.trim().match(/^\/routes?(?:\s+(\S+))?$/i);
  if (rtm) {
    const arg = (rtm[1] || '').toLowerCase();
    const cur = routeModeOf(cid);
    if (!arg) return send(routePanelText(cid));
    const map = { off: 'off', close: 'off', 关: 'off', 关闭: 'off', on: 'on', 开: 'on', 开启: 'on', lite: 'on', 分流: 'on' };
    const mode = map[arg];
    if (!mode) return send({ parse_mode: 'HTML', text: `用法：<code>/route on</code> · <code>/route off</code>\n\n当前：<b>${cur === 'on' ? '已开启' : '已关闭'}</b>` });
    setRouteMode(cid, mode);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: mode === 'off'
        ? `🚦 <b>分流规则已关闭</b>\n\n<i>已有配置会在下次更新时移除分流规则</i>`
        : `🚦 <b>分流规则已开启</b>\n\n`
          + `生效方式：配置里引用远程规则集，客户端自动更新\n\n`
          + `<blockquote>🤖 AI 服务 → OpenAI · Claude · Gemini · Copilot\n`
          + `🌍 国外媒体 → Netflix · YouTube · Disney+ · Spotify\n`
          + `📲 Telegram → 全系客户端\n`
          + `🏠 国内域名 / 局域网 → 直连</blockquote>\n\n`
          + `<i>到订阅里「更新」一下配置即可生效 · /route off 关闭</i>`,
    });
  }


  // /short [url] —— 无参数时提示用法
  const so = text.match(/^\/short(?:\s+(.+))?$/is);
  if (so) {
    if (!so[1]) return send({ parse_mode: 'HTML', text: `用法:\n<code>/short https://…</code>\n\n生成 ${esc(PUBLIC_BASE)}/s/xxxxxx 短链。` });
    const url = pickUrl(so[1]);
    if (!url) return send({ text: '请给一个 http(s) 链接。例: /short https://example.com/sub' });
    const code = await makeShort(url);
    // 裸域名 /s/ 归 subs-bot(8787)，通用短链仍走 PUBLIC_BASE；SHORT_BASE 只承载 /g 与 /d
    const link = `${PUBLIC_BASE}/s/${code}`;
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: `<b>短链已生成</b>\n<code>${esc(link)}</code>\n\n访问即跳转:\n${esc(url)}` });
  }
  // 兼容 /k /s 短命令
  if (/^\/(k|s)(\s|$)/i.test(text)) {
    const url = pickUrl(text);
    if (!url) return send({ parse_mode: 'HTML', text: `用法:\n<code>/short https://…</code>` });
    const code = await makeShort(url);
    return send({ parse_mode: 'HTML', text: `<b>短链已生成</b>\n<code>${esc(`${PUBLIC_BASE}/s/${code}`)}</code>` });
  }

  // 文字快捷入口(兼容旧版键盘点击/直接输入中文)
  // 底部键盘按钮的文字匹配（键盘发来的是纯文本消息）
  // ReplyKeyboard 文本会携带 emoji 的变体选择符（U+FE0E/U+FE0F）和 ZWJ，
  // 仅删除固定 emoji 容易留下不可见字符，导致中文快捷入口匹配失败。
  const tnorm = text
    .replace(/[\s\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]+/gu, '')
    .replace(/[✖]/g, '');
  if (/^(订阅列表|列表)$/.test(tnorm)) { return send(listPagePayload(subsOf(cid), cid, 1)); }
  if (/^(主菜单|菜单|开始)$/.test(tnorm)) return send(menuText(subsOf(cid), cid));
  if (/^(临期列表|临期提醒|临期|到期)$/.test(tnorm)) return send(subsOf(cid).length ? soonText(subsOf(cid)) : { text: '还没有订阅。' });
  if (/^(聚合链接|聚合)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/agg' });
  if (/^(更新订阅|刷新流量|刷新|更新所有)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/r' });
  // 📦 自建合集：管理本地合集（查看/整合/导出）
  if (/^(自建合集|合集|单节点合集)$/.test(tnorm)) return send(bundlePanelText(cid));
  // 🛡 去广告：打开面板（点一次看状态，用 /ad lite|full|off 切换）
  if (/^(去广告|广告过滤|adblock)$/.test(tnorm)) return send(adPanelText(cid));
  // 🚦 分流规则：打开面板（带开关按钮）
  if (/^(分流规则|分流|规则分流|routing)$/.test(tnorm)) return send(routePanelText(cid));
  // 🧩 格式列表：按系统分类的全部格式
  if (/^(格式列表|格式|全部格式)$/.test(tnorm)) return send(formatsText());
  // ⚡ 节点测速：列出当前页订阅供选择（只针对选定订阅测速）
  if (/^(节点测速|测速)$/.test(tnorm)) return send(speedPickerText(cid));
  if (/^(帮助|帮助菜单|使用帮助)$/.test(tnorm)) return send(helpText());

  // 粘贴节点链接 → 并入单节点合集；粘贴订阅正文(base64/YAML) → 独立本地订阅
  if (looksLikeNodes(text) || looksLikeB64Sub(text)) {
    const uris = nodeUris(text);
    if (uris.length) {
      const { text: head, entry } = await addSingleNodes(cid, uris);
      return send({
        parse_mode: 'HTML', disable_web_page_preview: true, text: head,
        ...(entry ? { reply_markup: actionButtons(entry) } : {}),
      });
    }
    const { text: head, list } = await importLocal(cid, text);
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: `${head}\n\n${listHead(list, cid)}` });
  }

  const link = pickUrl(text);
  if (link) {
    const { text: head, list, entry } = await addSub(cid, link);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: `${head}\n\n${listHead(list, cid)}`,
      ...(entry ? { reply_markup: actionButtons(entry) } : {}),
    });
  }

  return send(menuText(subsOf(cid), cid));
}

// 处理上传的 TXT/YAML/JSON 文档
async function handleDocument(msg, env) {
  const cid = msg.chat?.id;
  if (!cid || !allowed(cid)) return;
  const fid = msg.document?.file_id;
  const fname = msg.document?.file_name || 'document';
  if (!fid) return tgCall('sendMessage', { chat_id: cid, text: '无法读取该文件。' });

  try {
    const meta = await tgCall('getFile', { file_id: fid });
    const fp = meta?.result?.file_path;
    if (!fp) return tgCall('sendMessage', { chat_id: cid, text: '文件下载失败，请重试。' });
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${fp}`, { signal: AbortSignal.timeout(20000) });
    const buf = await r.text();
    const { text: head, list } = await importLocal(cid, buf, fname.replace(/\.[a-z0-9]+$/i, ''));
    return tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: `${head}\n\n${listHead(list, cid)}`,
    });
  } catch (e) {
    return tgCall('sendMessage', { chat_id: cid, text: `解析失败: ${e.message}` });
  }
}

async function handleUpdate(u) {
  if (u.callback_query) return handleCallback(u.callback_query);
  if (u.message?.document) return handleDocument(u.message);
  if (u.message) return handleMessage(u.message);
}
// ────────── 内联按钮回调 ──────────
async function handleCallback(q) {
  const cid = q.message?.chat?.id;
  const mid = q.message?.message_id;
  if (!cid || !mid) return;
  if (!allowed(cid)) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '未授权', show_alert: true });
  const data = String(q.data || '');
  const [op, code, ...rest] = data.split(':');
  // 列表分页/功能回调：不带 code，需在 resolveCode 之前拦截
  if (op === 'lp' || op === 'np' || op === 'lf') return await cbListAction(q, cid, mid, op, rest);
  // 分流开关：也是无 code 的回调（rt:<目标状态>，在 resolveCode 之前拦截）
  if (op === 'rt') {
    const mode = code === 'on' ? 'on' : 'off';
    setRouteMode(cid, mode);
    await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: mode === 'on' ? '分流已开启' : '分流已关闭' });
    return editMsg(cid, mid, routePanelText(cid));
  }
  const entry = resolveCode(code);
  if (!entry) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '该订阅已不存在', show_alert: true });
  try {
    if (op === 'detail') return await cbDetail(q, cid, mid, entry);
    if (op === 'back') return await cbBack(q, cid, mid, entry);
    if (op === 'link') return await cbLink(q, cid, mid, entry);
    if (op === 'refresh') return await cbRefresh(q, cid, mid, entry);
    if (op === 'b64') return await cbExport(q, cid, mid, entry, 'b64');
    if (op === 'yaml') return await cbExport(q, cid, mid, entry, 'yaml');
    if (op === 'short') return await cbShort(q, cid, mid, entry);
    if (op === 'nodes') return await cbNodes(q, cid, mid, entry);
    if (op === 'save') return await cbSave(q, cid, mid, entry);
    if (op === 'speed') { await tgCall('answerCallbackQuery', { callback_query_id: q.id }); return await runSpeedFlow(cid, entry, mid); }
    if (op === 'sexport') { await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '导出中…' }); const p = await exportAliveSub(cid, entry); return await editMsg(cid, mid, p); }
    if (op === 'sclean') { await tgCall('answerCallbackQuery', { callback_query_id: q.id }); const p = await cleanDeadBundle(cid, entry); return await editMsg(cid, mid, p); }
  } catch (e) {
    // 重复点同一按钮时 Telegram 会回 "message is not modified"，属正常情况，
    // 给个轻提示即可，不要当成失败弹窗
    const msg = String(e.message || '');
    const benign = /not modified/i.test(msg);
    await tgCall('answerCallbackQuery', {
      callback_query_id: q.id,
      text: benign ? '内容没有变化' : `失败: ${short(msg, 60)}`,
      show_alert: !benign,
    });
  }
  return tgCall('answerCallbackQuery', { callback_query_id: q.id });
}

// ────────── 二级菜单：按钮与回调实现 ──────────
// 编辑消息的安全封装：内容与当前完全一致时 Telegram 会返回 400，这里直接跳过
const editCache = new Map();
async function editMsg(cid, mid, payload) {
  const sig = `${cid}:${mid}:${payload.text}:${JSON.stringify(payload.reply_markup || {})}`;
  if (editCache.get(`${cid}:${mid}`) === sig) {
    return { ok: true, skipped: true };   // 与上次渲染完全相同，无需再发
  }
  const r = await tgCall('editMessageText', { chat_id: cid, message_id: mid, ...payload });
  if (r && r.ok) {
    editCache.set(`${cid}:${mid}`, sig);
    if (editCache.size > 500) editCache.clear();
  }
  return r;
}
// 入口按钮(挂在新添加的订阅/节点消息下方)
function actionButtons(entry) {
  return {
    inline_keyboard: [
      [
        { text: '📊 详情', callback_data: `detail:${entry.code}` },
        { text: '🔗 取链接', callback_data: `link:${entry.code}` },
        { text: '🔄 刷新', callback_data: `refresh:${entry.code}` },
      ],
      [
        { text: '⚡ 测速', callback_data: `speed:${entry.code}` },
        { text: '📦 Base64', callback_data: `b64:${entry.code}` },
        { text: '📄 YAML', callback_data: `yaml:${entry.code}` },
      ],
      [
        { text: '✂️ 短链', callback_data: `short:${entry.code}` },
        { text: '📋 节点列表', callback_data: `nodes:${entry.code}` },
        { text: '💾 保存订阅', callback_data: `save:${entry.code}` },
      ],
    ],
  };
}
// 详情卡片的辅助按钮行
function backKeyboard(code, extra = []) {
  return { inline_keyboard: [...extra, [{ text: '⬅️ 返回', callback_data: `back:${code}` }]] };
}
// ⬅️ 返回：回到入口卡片（刚添加订阅时那条带 8 个按钮的消息）
// ────────── 列表翻页与快捷操作回调 ──────────
// 回调数据格式：lp:list:{page} 翻页 | np:list:{page}:{total} 页码提示 | lf:list:{action} 功能
async function cbListAction(q, cid, mid, op, rest) {
  try {
    if (op === 'np') {
      // 点页码按钮：只提示，不重绘
      return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: `第 ${rest[0]} 页 / 共 ${rest[1]} 页` });
    }
    if (op === 'lp') {
      const page = Number(rest[0]) || 1;
      const payload = listPagePayload(subsOf(cid), cid, page);
      await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      return editMsg(cid, mid, payload);
    }
    if (op === 'lf') {
      const action = rest[0];
      if (action === 'agg') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: '🔗 <b>聚合订阅</b>\n<i>把全部订阅合并为一条链接</i>\n\n点下方按钮生成：',
          reply_markup: { inline_keyboard: [
            [{ text: '⚡ 生成聚合链接', callback_data: `lf:list:aggdo` }],
            [{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }],
          ] },
        });
      }
      if (action === 'aggdo') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '生成中…' });
        await ensureCollection(cid);
        const page = aggPageLink(cid);
        const aggCode = bindCode('agg', String(cid));
        const direct = clientLink({ kind: 'agg', cid: String(cid), code: aggCode }, 'Clash');
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: [
            `🔗 <b>聚合订阅</b>`,
            `<i>${subsOf(cid).length} 个订阅已合并 · 已自动去重</i>`,
            '',
            `🎯 选格式页`,
            `${esc(page)}`,
            '',
            `📎 Clash 直链`,
            `<blockquote><code>${esc(direct)}</code></blockquote>`,
          ].join('\n'),
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }]] },
        });
      }
      if (action === 'soon') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const payload = soonText(subsOf(cid));
        return editMsg(cid, mid, {
          ...payload,
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }]] },
        });
      }
      if (action === 'refresh') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '刷新中…' });
        const subs = subsOf(cid);
        const targets = subs.filter((s) => s.url);
        if (!targets.length) {
          return editMsg(cid, mid, {
            parse_mode: 'HTML', disable_web_page_preview: true,
            text: 'ℹ️ 没有可刷新的远程订阅（本地导入/合集无需刷新）。',
            reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }]] },
          });
        }
        // 并发刷新（8 路），带进度更新；全部完成后重绘列表
        let done = 0, okN = 0, failN = 0;
        const upd = async (text) => { try { await editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true, text }); } catch {} };
        await upd(`🔄 <b>刷新中…</b>\n<blockquote>0 / ${targets.length}</blockquote>`);
        await mapPool(targets, 8, async (s) => {
          const f = await fetchFlow(s.url);
          s.flow = f;
          done++;
          if (f?.ok) okN++; else failN++;
          if (done % 5 === 0 || done === targets.length) {
            await upd(`🔄 <b>刷新中…</b>\n<blockquote>${done} / ${targets.length}\n✅ ${okN}${failN ? ` · ⚠️ ${failN}` : ''}</blockquote>`);
          }
        });
        setSubs(cid, subsOf(cid));
        const payload = listPagePayload(subsOf(cid), cid, 1);
        payload.text = `✅ <b>已刷新 ${targets.length} 个订阅</b>${failN ? `（${failN} 个抓取失败）` : ''}\n\n` + payload.text;
        return editMsg(cid, mid, payload);
      }
      // 📋 节点清单：显示合集内节点（分页）
      if (action === 'nodes') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const b = bundleOf(cid);
        if (!b || !b.nodes?.length) {
          return editMsg(cid, mid, { parse_mode: 'HTML', text: '📭 <b>合集为空</b>', reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] } });
        }
        const parsed = bundleNodesOf(b);
        const rows = parsed.slice(0, 20).map(n => {
          const r = n.region || regionOf(n.name);
          const chips = [String(n.type || '?').toLowerCase(), n.tls, n.net].filter(Boolean).join(' · ');
          return `${r.flag || '🌐'} <b>${n.idx}.</b> ${esc(short(nodeLabel(n), 20))}\n     <code>${esc(n.server || '?')}${n.port ? ':' + n.port : ''}</code> · <i>${esc(chips)}</i>`;
        });
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: [
            `📋 <b>${BUNDLE_TITLE}</b> · ${parsed.length} 个节点`,
            '',
            `<blockquote>${rows.join('\n')}${parsed.length > 20 ? `\n<i>…另有 ${parsed.length - 20} 个</i>` : ''}</blockquote>`,
          ].join('\n'),
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] },
        });
      }
      // 🧩 整合小订阅到合集
      if (action === 'merge') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '整合中…' });
        const r = await consolidateSmall(cid);
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: r.text,
          reply_markup: { inline_keyboard: [[{ text: '📦 查看合集', callback_data: 'lf:list:back' }]] },
        });
      }
      // ⬅️ 返回合集面板
      // 📦 自建合集面板（列表底部按钮进入）
      if (action === 'bundle') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, bundlePanelText(cid));
      }
      // ⬅️ 返回列表（合集面板里也可能来）
      if (action === 'back') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, bundlePanelText(cid));
      }
      // 🗑 删除合集（二次确认）
      if (action === 'delbundle') {
        const b = bundleOf(cid);
        if (!b) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '合集不存在' });
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: `🗑 <b>删除合集？</b>\n\n<blockquote>将删除「${BUNDLE_TITLE}」及其中 <b>${b.nodes.length}</b> 个节点\n<i>此操作不可撤销</i></blockquote>`,
          reply_markup: { inline_keyboard: [
            [{ text: '⚠️ 确认删除', callback_data: 'lf:list:delbundleok' }],
            [{ text: '⬅️ 取消', callback_data: 'lf:list:back' }],
          ] },
        });
      }
      if (action === 'delbundleok') {
        const b = bundleOf(cid);
        if (!b) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '合集已不存在' });
        const n = b.nodes.length;
        await ssJson(`/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
        setSubs(cid, subsOf(cid).filter((s) => s !== b));
        unbindCode(b);
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已删除' });
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: `🗑 <b>合集已删除</b>\n<i>移除了 ${n} 个节点</i>`,
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] },
        });
      }
    }
    return tgCall('answerCallbackQuery', { callback_query_id: q.id });
  } catch (e) {
    console.error('cbListAction:', e.message);
    return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '操作失败: ' + short(e.message, 50), show_alert: true });
  }
}

async function cbBack(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id });
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: entrySummaryText(cid, entry),
    reply_markup: actionButtons(entry),
  });
}
// 入口卡片文本（添加订阅时与「返回」时共用，保证两处一致）
function entrySummaryText(cid, entry) {
  const f = entryFlowOf(cid, entry) || {};
  const lines = [`✅ <b>${esc(dispTitle(entry))}</b>`];
  if (entry.kind === 'agg') lines.push(`<i>聚合 ${subsOf(cid).length} 个订阅</i>`);
  lines.push('', `<blockquote>${flowCardText(f)}</blockquote>`);
  return lines.join('\n');
}
function entrySubs(cid, entry) {
  if (entry.kind === 'agg') return subsOf(cid);
  return subsOf(cid).filter(s => s.name === entry.name);
}
function entryFlowOf(cid, entry) {
  if (entry.kind === 'agg') return entryFlow(entry);
  const s = subsOf(cid).find(x => x.name === entry.name);
  return s ? { ...(s.flow || {}), ok: s.flow?.ok !== false } : null;
}

// 📊 详情：流量 / 到期 / 节点构成（blockquote 卡片式布局）
async function cbDetail(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id });
  const f = entryFlowOf(cid, entry) || {};
  const used = (f.upload || 0) + (f.download || 0);
  const total = saneTotal(f);
  const lines = [`📊 <b>${esc(dispTitle(entry))}</b>`];
  if (entry.kind === 'agg') lines.push(`<i>聚合 ${subsOf(cid).length} 个订阅</i>`);
  // 流量卡片
  const card = [];
  if (total) {
    const left = Math.max(total - used, 0);
    const pct = Math.min(100, Math.round(used / total * 100));
    const [lft, tot] = humPair(left, total);
    card.push(`💧 <b>剩 ${lft}</b> / ${tot}`);
    card.push(`<code>${bar(pct)}</code> ${pct}%`);
    card.push(`已用 ${hum(used)}`);
  } else if (used) {
    card.push(`💧 已用 <b>${hum(used)}</b>`);
    card.push('<i>源站未返回总量</i>');
  } else {
    card.push('💧 <i>无流量信息（发 /r 刷新）</i>');
  }
  // 到期行
  if (f.expire) {
    const d = daysLeft(f.expire);
    const when = d < 0 ? `<b>已过期 ${-d} 天</b>` : d === 0 ? '<b>今天到期</b>' : `${date(f.expire)} <i>（剩 ${d} 天）</i>`;
    card.push(`⏰ ${when}`);
  } else {
    card.push('⏰ <i>长期有效</i>');
  }
  // 节点数
  const nodes = entry.kind === 'agg'
    ? subsOf(cid).reduce((n, s) => n + (s.flow?.nodes || s.nodes?.length || 0), 0)
    : (f.nodes || 0);
  card.push(`📦 <b>${nodes}</b> 个节点`);
  lines.push('', `<blockquote>${card.join('\n')}</blockquote>`);
  if (entry.kind === 'sub' && entry.url) lines.push(`<i>来源：${esc(short(entry.url, 40))}</i>`);
  return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: backKeyboard(entry.code, [
      [{ text: '⚡ 测速', callback_data: `speed:${entry.code}` }, { text: '🔄 刷新', callback_data: `refresh:${entry.code}` }, { text: '📋 节点', callback_data: `nodes:${entry.code}` }],
    ]),
  });
}
// 🔗 取链接：给格式选择页网址
async function cbLink(q, cid, mid, entry) {
  const page = codeLink(entry.code);
  // 按平台给常用直链：安卓 / 苹果 / 电脑 各取一个代表，避免列表过长
  const quick = [
    ['📱 安卓', ['Clash Meta', 'Surfboard']],
    ['🍎 苹果', ['小火箭', 'Surge']],
    ['💻 电脑', ['sing-box', 'V2Ray']],
  ];
  const byLabel = {};
  for (const k of TARGET_KEYS) byLabel[TARGETS[k].label] = k;
  const lines = [];
  for (const [plat, labels] of quick) {
    const items = labels.map(l => byLabel[l]).filter(Boolean)
      .map(t => `<code>${esc(`${SHORT_BASE}/d/${entry.code}/${t}`)}</code>`);
    if (items.length) lines.push(`${plat}\n${items.join('\n')}`);
  }
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '链接已展开' });
  return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🔗 <b>${esc(dispTitle(entry))}</b>`,
      `<i>点击链接自动复制 · 粘贴到客户端导入</i>`,
      '',
      `🎯 <b>选格式页</b>（推荐，点一下即复制）`,
      `${esc(page)}`,
      '',
      `📎 <b>常用格式直链</b>`,
      `<blockquote>${lines.join('\n\n')}</blockquote>`,
      '',
      `<i>全部 ${TARGET_KEYS.length} 种格式见选格式页 · 直链随订阅自动更新</i>`,
    ].join('\n'),
    reply_markup: backKeyboard(entry.code),
  });
}
// 🔄 刷新：重新抓取流量
async function cbRefresh(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '刷新中…' });
  const targets = entrySubs(cid, entry);
  for (const s of targets) {
    if (!s.url) continue;
    s.flow = await fetchFlow(s.url);
  }
  if (entry.kind === 'sub') {
    const s = subsOf(cid).find(x => x.name === entry.name);
    const nt = s?.flow?.title;
    if (s && nt && !s.pinned && nt !== s.title && isBetterTitle(s.title, nt, s.url)) s.title = nt;
  }
  setSubs(cid, subsOf(cid));
  return cbDetail(q, cid, mid, resolveCode(entry.code) || entry);
}
// 📋 节点列表：概要 + 跳网页版(带搜索)
async function cbNodes(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '加载节点…' });
  const page = `${SHORT_BASE}/g/${entry.code}/nodes`;
  let nodes = [];
  const subs = entrySubs(cid, entry);
  for (const s of subs) {
    if (s.bundle && s.nodes?.length) { nodes = nodes.concat(parseNodes(s.nodes.join('\n'))); continue; }
    if (s.url) { const r = await fetchNodes(s.url); nodes = nodes.concat(r.nodes || []); }
  }
  const dist = {};
  for (const n of nodes) { const k = String(n.type || '?').toLowerCase(); dist[k] = (dist[k] || 0) + 1; }
  const chips = Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');
  const preview = nodes.slice(0, 8).map(n => {
    const r = n.region || regionOf(n.name);
    return `${r.flag || '🌐'} ${esc(short(nodeLabel(n), 22))}`;
  }).join('\n');
  const body = [];
  if (preview) body.push(preview);
  if (nodes.length > 8) body.push(`<i>…另有 ${nodes.length - 8} 个</i>`);
  return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📋 <b>${esc(dispTitle(entry))}</b>`,
      `<i>共 ${nodes.length} 个节点${chips ? ` · ${esc(chips)}` : ''}</i>`,
      '',
      body.length ? `<blockquote>${body.join('\n')}</blockquote>` : '<i>未能解析出节点</i>',
      '',
      `🔍 <b>完整列表（可搜索 / 筛选）</b>`,
      `${esc(page)}`,
    ].filter(Boolean).join('\n'),
    reply_markup: backKeyboard(entry.code),
  });
}
// ✂️ 短链：为当前订阅生成通用短链
// ⚠️ 必须用 clientLink()（本机 /d/ 短链），不能用 dlLink()（Sub-Store 原始地址）：
//    原始地址只输出节点片段，缺 proxy-groups/rules，客户端导入后 0 节点。
async function cbShort(q, cid, mid, entry) {
  const code = await makeShort(clientLink(entry, DEFAULT_FMT));
  const link = `${PUBLIC_BASE}/s/${code}`;
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '短链已生成' });
  return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `✂️ <b>短链已生成</b>`,
      '',
      `<blockquote><code>${esc(link)}</code></blockquote>`,
      '',
      `<i>指向 ${esc(DEFAULT_FMT)} 格式（已补全配置结构）· 如需其它格式用「取链接」</i>`,
    ].join('\n'),
    reply_markup: backKeyboard(entry.code),
  });
}
// 💾 保存订阅：把配置文件作为文档发送（同样走 /d/ 以保证配置完整）
async function cbSave(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '生成文件中…' });
  const r = await fetch(clientLink(entry, DEFAULT_FMT), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  const body = await r.text();
  const name = `${short(dispTitle(entry), 24).replace(/[^\w\u4e00-\u9fff-]/g, '_') || 'subscription'}.yaml`;
  return tgCall('sendDocument', {
    chat_id: cid,
    document: new Blob([body], { type: 'text/yaml' }),
    file_name: name,
    caption: `💾 <b>${esc(dispTitle(entry))}</b> · ${DEFAULT_FMT}\n<i>已补全配置结构，可直接导入客户端</i>`,
    parse_mode: 'HTML',
  });
}
// 📦/📄 导出：Base64（V2Ray 通用）与 YAML，超长则回退为下载链接
async function cbExport(q, cid, mid, entry, kind) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '生成中…' });
  const target = kind === 'b64' ? 'V2Ray' : 'Clash';
  const link = clientLink(entry, target);
  const r = await fetch(link, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  const body = await r.text();
  const label = kind === 'b64' ? 'Base64' : 'YAML';
  // Telegram 单条消息上限 4096，留出头部空间
  if (body.length <= 3600) {
    return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
      text: `📦 <b>${esc(dispTitle(entry))}</b> · ${label}\n\n<pre>${esc(body)}</pre>`,
      reply_markup: backKeyboard(entry.code),
    });
  }
  const code = await makeShort(link);
  return editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📦 <b>${esc(dispTitle(entry))}</b> · ${label}`,
      '',
      `内容过长（${(body.length / 1024).toFixed(1)}KB），无法作为消息发送。`,
      '',
      `<b>下载链接</b>：`,
      `${esc(PUBLIC_BASE)}/s/${code}`,
      '',
      `<i>点击即下载 ${label} 格式</i>`,
    ].join('\n'),
    reply_markup: backKeyboard(entry.code),
  });
}

import http from 'node:http';
import { gzip } from 'node:zlib';
const gzipAsync = (buf) => new Promise((resolve, reject) => gzip(buf, { level: 6 }, (e, out) => (e ? reject(e) : resolve(out))));

async function httpRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true,"bot":"node-substore-bot"}'); }
  // /adrules/{kind}/{file} —— 广告规则集代理
  // 客户端（尤其国内）直连 raw.githubusercontent.com 经常超时，走本机域名更可靠。
  // 带 6 小时内存缓存，避免每个客户端更新时都回源 GitHub。
  if (p.startsWith('/adrules/')) {
    // 只允许白名单文件，防止被当成任意 URL 代理（SSRF）
    const allow = new Set();
    for (const f of Object.values(AD_RULE_FILES)) { allow.add(f.lite); allow.add(f.full); }
    const rel = decodeURIComponent(p.slice('/adrules/'.length));
    const file = rel.split('/').pop();
    if (!allow.has(file)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    const hit = adRuleCache.get(file);
    if (hit && Date.now() - hit.at < AD_RULE_TTL) {
      res.writeHead(200, { 'content-type': hit.ct, 'cache-control': 'public, max-age=21600', 'x-adrules-cache': 'hit' });
      return res.end(hit.body);
    }
    try {
      // 回源：GitHub 原始地址优先，失败时回退 jsdelivr CDN
      let body = '', ct = 'text/plain; charset=utf-8', ok = false;
      for (const src of [`${AD_RULE_REPO}/${file}`, `${AD_RULE_CDN}/${file}`]) {
        try {
          const r = await fetch(src, { signal: AbortSignal.timeout(25000) });
          if (r.ok) {
            body = await r.text();
            ct = /\.json$/.test(file) ? 'application/json; charset=utf-8'
              : /\.ya?ml$/.test(file) ? 'text/yaml; charset=utf-8' : 'text/plain; charset=utf-8';
            ok = true; break;
          }
        } catch { /* 试下一个源 */ }
      }
      if (!ok) { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('upstream failed'); }
      adRuleCache.set(file, { at: Date.now(), body, ct });
      res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=21600', 'x-adrules-cache': 'miss' });
      return res.end(body);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      return res.end('upstream error: ' + e.message);
    }
  }

  // /rules/{kind}/{file} —— 分流规则集代理（与 /adrules/ 同一套缓存 + 白名单机制）
  // ⚠️ sing-box 的 .srs 是二进制，必须用 arrayBuffer 读取，不能按文本处理。
  if (p.startsWith('/rules/')) {
    const allow = new Map();          // "file:kind" → { group, kind }
    // ⚠️ 必须用「文件名+类型」复合键：clash 和 egern 的代理文件名都是 route-ai.yaml，
    //    只用文件名做键会互相覆盖（egern 覆盖 clash），导致其中一种 404。
    for (const [group, f] of Object.entries(ROUTE_PROXY)) {
      allow.set(f.clash + ':clash', { group, kind: 'clash' });
      allow.set(f.singbox + ':singbox', { group, kind: 'singbox' });
      for (const lk of ['legacy']) allow.set(f[lk] + ':' + lk, { group, kind: 'legacy' });
      if (f.egern) allow.set(f.egern + ':egern', { group, kind: 'egern' });
    }
    const rel = decodeURIComponent(p.slice('/rules/'.length));
    const segs = rel.split('/').filter(Boolean);
    const file = segs.pop() || '';
    // 路径里的 kind 决定回源目标：clash → MetaCubeX yaml / blackmatrix7 Clash，
    // singbox → .json，surge|loon|qx → blackmatrix7 对应目录，egern → Repcz/VPSDance。
    const pathKind = (segs.pop() || '').toLowerCase();
    // legacy 三家共用一份文件名，统一按 legacy 查表
    const lookupKind = ['surge', 'loon', 'qx'].includes(pathKind) ? 'legacy' : pathKind;
    const hitInfo = allow.get(file + ':' + lookupKind);
    if (!hitInfo) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    const targetOf = { singbox: 'sing-box', surge: 'Surge', loon: 'Loon', qx: 'QX',
                       clash: 'ClashMeta', egern: 'Egern' }[pathKind];
    if (!targetOf) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('bad kind'); }
    const cached = routeRuleCache.get(file + ':' + pathKind);
    if (cached && Date.now() - cached.at < ROUTE_RULE_TTL) {
      res.writeHead(200, { 'content-type': cached.ct, 'cache-control': 'public, max-age=21600', 'x-rules-cache': 'hit' });
      return res.end(cached.buf);
    }
    // 回源：原始地址优先，失败回退 jsdelivr CDN
    const src = routeUpstreamUrl(hitInfo.group, targetOf);
    const cdn = src.replace('https://raw.githubusercontent.com/', 'https://gcore.jsdelivr.net/gh/')
      .replace('/master/', '@master/').replace('/meta/', '@meta/')
      .replace('/sing/', '@sing/').replace('/X/', '@X/');
    try {
      let buf = null, ct = 'text/plain; charset=utf-8';
      for (const u of [src, cdn]) {
        if (!u) continue;
        try {
          const r = await fetch(u, { signal: AbortSignal.timeout(40000) });
          if (r.ok) {
            buf = Buffer.from(await r.arrayBuffer());
            ct = /\.json$/.test(file) ? 'application/json; charset=utf-8'
              : /\.ya?ml$/.test(file) ? 'text/yaml; charset=utf-8'
              : /\.srs$/.test(file) ? 'application/octet-stream'
              : 'text/plain; charset=utf-8';
            break;
          }
        } catch { /* 试下一个源 */ }
      }
      if (!buf) { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('upstream failed'); }
      routeRuleCache.set(file + ':' + pathKind, { at: Date.now(), buf, ct });
      res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=21600', 'x-rules-cache': 'miss' });
      return res.end(buf);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      return res.end('upstream error: ' + e.message);
    }
  }

  if (p.startsWith('/s/')) {
    const s = DB.shorts[p.slice(3)];
    if (s) { res.writeHead(302, { location: s.url }); return res.end(); }
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(renderMsgPage('链接不存在', '该短链已失效，请在机器人里重新生成。'));
  }

  // /g/{code} 格式选择页 ; /d/{code}/{target} 直接跳转该格式内容
  if (p.startsWith('/g/') || p.startsWith('/d/')) {
    const isPage = p.startsWith('/g/');
    const seg = decodeURIComponent(p.slice(3)).split('/').filter(Boolean);
    const code = seg[0];
    let entry = resolveCode(code);
    if (!entry && !isPage) { res.writeHead(404); return res.end('not found'); }
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderMsgPage('链接不存在', '短码无效或已被删除，请到机器人 /list 重新获取。'));
    }
    // 聚合需确保 collection 存在(订阅有增删时)
    if (entry.kind === 'agg') await ensureCollection(entry.cid).catch(() => {});
    // 单订阅：用最新派生名(源站改名/历史 hash 名)同步到短码表
    if (entry.kind === 'sub') {
      const cur = subsOf(entry.cid).find(x => x.name === entry.name);
      const t = cur ? subTitle(cur) : '';
      if (t && t !== entry.title) {
        entry.title = t;
        if (DB.codes[code]) { DB.codes[code].title = t; persist(); }
      }
    }
    if (isPage) {
      const page = seg[1] || '';
      // /g/{code}/info 详情页(流量/到期/节点)
      if (page === 'info') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(renderInfoPage(entry));
      }
      // /g/{code}/nodes 节点列表片段(异步填充)
      if (page === 'nodes') {
        let nodes = [], err = '';
        if (entry.kind === 'agg') {
          for (const s of subsOf(entry.cid)) {
            if (s.bundle && s.nodes?.length) {
              nodes = nodes.concat(parseNodes(s.nodes.join('\n')).map(n => ({ ...n, name: `${BUNDLE_TITLE} · ${n.name || ''}` })));
              continue;
            }
            if (!s.url) continue;
            const r = await fetchNodes(s.url);
            nodes = nodes.concat((r.nodes || []).map(n => ({ ...n, name: `${short(subTitle(s))} · ${n.name || ''}` })));
            if (r.err && !nodes.length) err = r.err;
          }
        } else {
          const cur = subsOf(entry.cid).find(x => x.name === entry.name);
          if (!cur) err = '订阅不存在';
          else if (cur.bundle && cur.nodes?.length) {
            nodes = parseNodes(cur.nodes.join('\n'));
            if (!nodes.length) err = '合集内节点格式无法解析';
          } else if (cur.url) {
            const r = await fetchNodes(cur.url); nodes = r.nodes; err = r.err;
          } else {
            // 本地导入的正文存在 Sub-Store 里，转成 URI 列表再解析
            const r = await fetchNodes(linkOf(cur, 'V2Ray'));
            nodes = r.nodes; err = r.err;
          }
        }
        let html = renderNodeFragment(entry, nodes, err);
        const gz = /gzip/.test(String(req.headers?.['accept-encoding'] || '')) && html.length > 2048;
        if (gz) {
          const buf = await gzipAsync(Buffer.from(html, 'utf8'));
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'cache-control': 'no-store' });
          return res.end(buf);
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }
      const meta = entry.kind === 'agg' ? '聚合全部订阅' : (entry.title || '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(renderPickPage({ ...entry, meta }));
    }
    const target = normTarget(seg[1]) || 'Clash';
    const tkey = String(target).toLowerCase();
    // Clash 系客户端一律回源 ClashMeta：老版 Clash target 会过滤掉 hysteria2/vless 等新协议节点，导致导入后 0 节点
    const loc = dlLink(entry, (CLASH_TARGETS.includes(tkey) ? 'ClashMeta' : target));
    // 小火箭：Sub-Store 的 Shadowrocket 输出是 Clash YAML（无法导入），
    // 小火箭实际需要 base64 包装的 URI 列表，这里改用 URI 格式并做 base64
    if (tkey === 'shadowrocket') {
      try {
        const r = await fetch(dlLink(entry, 'URI'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
        if (r.ok) {
          const body = await r.text();
          const uris = nodeUris(body);
          if (uris.length) {
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
              'x-config-completed': String(uris.length),
              'profile-update-interval': '12',
              ...clientMetaHeaders(entry, 'txt'),
            });
            return res.end(Buffer.from(uris.join('\n')).toString('base64'));
          }
        }
      } catch { /* 回退 302 */ }
    }
    // Clash 系 / Surge / Loon / QX / Surfboard：Sub-Store 只输出节点片段，缺结构段会导致
    // 客户端判定配置无效（导入后 0 节点）。这里代理下载并补全结构。
    // 注：Egern / sing-box 的输出本身就是客户端的订阅格式（上游设计如此），不做补全，
    //     但仍走本机代理以便补上 content-disposition / subscription-userinfo 头。
    const adMode = adModeOf(entry.cid);
    const routeMode = routeModeOf(entry.cid);
    if (CLASH_TARGETS.includes(tkey) || PROXY_SECTION_TARGETS[tkey]
        || tkey === 'egern' || tkey === 'singbox' || tkey === 'sing-box'
        || tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2' || tkey === 'json') {
      try {
        const r = await fetch(loc, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
        // Sub-Store 对"含私有 type 且解析后无有效节点"的订阅直接 500，
        // 所以不能只在 r.ok 时处理；Clash 系一律尝试补全 + 私有 type 回退。
        const body = r.ok ? await r.text() : '';
        {
          // Surfboard 的 #!MANAGED-CONFIG 需要指向自身地址才能自动更新
          const selfUrl = clientLink(entry, target);
          let c = body
            ? (CLASH_TARGETS.includes(tkey)
              ? completeClashConfig(body)
              : (PROXY_SECTION_TARGETS[tkey]
                ? completeProxyConfig(body, target, { selfUrl })
                : { body, added: false, count: 0 }))
            : { added: false };
          // 私有 type(如 x365)导致 Sub-Store 输出空 proxies 或直接 500 →
          // 抓源站原文把私有 type 归一化为标准 type 后重试
          if (!c.added && CLASH_TARGETS.includes(tkey)) {
            const raw = await rawClashFallback(entry);
            if (raw) {
              const rc = completeClashConfig(raw);
              // raw 已是完整 Clash(含 proxy-groups) 时 rc.added=false，直接透传 raw
              if (rc.added) c = rc;
              else if (/^\s*proxy-groups\s*:/m.test(raw)) {
                const cnt = (raw.match(/^\s{0,4}-\s/gm) || []).length;
                c = { body: raw, added: true, count: cnt, dup: 0 };
              }
            }
          }
          // 去广告后处理：对最终配置注入远程规则集引用（覆盖"本机补全"与"原样透传"两种情况）
          if (c.body && adMode !== 'off' && AD_RULE_FILES[target]) {
            c = { ...c, body: injectAdRules(c.body, target, adMode) };
          }
          // 分流后处理：注入 private/cn/ai/media/telegram 规则集引用。
          // 放在去广告之后 —— 两者都往 rules 里插行，分流排后面，
          // 于是最终顺序为「去广告 REJECT → 分流规则 → 原规则」。
          if (c.body && routeMode !== 'off' && routeSupported(target)) {
            c = { ...c, body: injectRouteRules(c.body, target, routeMode) };
          }
          if (c.added || c.body) {
            const isClash = CLASH_TARGETS.includes(tkey);
            // 各格式的响应扩展名 / content-type：客户端按这些判断配置类型
            const FMT_META = {
              clashmeta: ['yaml', 'text/yaml; charset=utf-8'],
              stash:     ['yaml', 'text/yaml; charset=utf-8'],
              egern:     ['yaml', 'text/yaml; charset=utf-8'],
              singbox:   ['json', 'application/json; charset=utf-8'],
              'sing-box':['json', 'application/json; charset=utf-8'],
              json:      ['json', 'application/json; charset=utf-8'],
              v2ray:     ['txt',  'text/plain; charset=utf-8'],
              v2:        ['txt',  'text/plain; charset=utf-8'],
              uri:       ['txt',  'text/plain; charset=utf-8'],
            };
            const [ext, ct] = FMT_META[tkey] || ['conf', 'text/plain; charset=utf-8'];
            // 自己生成客户端依赖的响应头（Sub-Store 聚合下载不提供）：
            // 缺 content-disposition → 配置名变成一串数字；缺 subscription-userinfo → 不显示流量
            const meta = clientMetaHeaders(entry, ext);
            res.writeHead(200, {
              'content-type': ct,
              'cache-control': 'no-store',
              [isClash ? 'x-clash-completed' : 'x-config-completed']: String(c.count || 0),
              'profile-update-interval': '12',
              ...meta,
            });
            return res.end(c.body);
          }
        }
      } catch { /* 回退 302 */ }
    }
    // 其余格式保持 302 直连，客户端永远拿最新内容
    res.writeHead(302, { location: loc });
    return res.end();
  }
  if (p === '/tg' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      try { await handleUpdate(JSON.parse(body)); } catch {}
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<h3>TG Sub Bot</h3><p>polling mode · Sub-Store engine</p>');
}
// ────────── 孤儿短链自动对账 ──────────
// 订阅一旦在 Sub-Store 侧不存在（被 /del、被 Sub-Store 前端删、或迁移失联），
// 其 /d/{code} 短链打开必然报错。这里定期拉现存订阅列表，清掉指向"已不存在
// 订阅"的 sub code 及关联 shorts，保证死链不残留。
async function pruneOrphanCodes() {
  try {
    const r = await ssJson('/api/subs');
    if (r?.status !== 'success' || !Array.isArray(r.data)) return; // 拿不到列表时不动，避免误删
    const exist = new Set(r.data.map(s => s.name));
    DB.codes = DB.codes || {};
    DB.shorts = DB.shorts || {};
    const orphans = [];
    for (const [code, v] of Object.entries(DB.codes)) {
      if (v?.kind === 'sub' && v.name && !exist.has(v.name)) orphans.push(code);
    }
    if (!orphans.length) return;
    const oset = new Set(orphans);
    for (const c of orphans) delete DB.codes[c];
    let sh = 0;
    for (const [k, v] of Object.entries(DB.shorts)) {
      const url = (v && v.url) || '';
      for (const oc of oset) {
        if (url.includes(`/d/${oc}/`) || url.endsWith(`/d/${oc}`)) { delete DB.shorts[k]; sh++; break; }
      }
    }
    persist();
    console.log(`pruneOrphanCodes: 清理 ${orphans.length} 个孤儿 code, ${sh} 条短链`);
  } catch (e) { console.error('pruneOrphanCodes:', e.message); }
}
// 启动 15 秒后首扫（等 Sub-Store 就绪），之后每 6 小时一次
if (!process.env.BOT_TEST) {
  setTimeout(pruneOrphanCodes, 15000);
  setInterval(pruneOrphanCodes, 6 * 60 * 60 * 1000);
}

// ────────── 节点测速（mihomo 内核） ──────────
// 用本机 mihomo 对订阅节点跑真实延迟测试：拉取 Clash 配置 → 剥离 proxies 段 →
// 统一改名喂给内核（规避重名/特殊字符）→ 并发探测每个节点的延迟。
// 支持把「仅存活节点」导出为独立订阅、清理「单节点合集」里的死节点。
// 内核未部署时优雅降级（提示部署方法），不影响 bot 其它功能。
const SPEED_TEST_URL = 'http://www.gstatic.com/generate_204';
const SPEED_CONC = 12;          // 并发探测数
const SPEED_TIMEOUT_MS = 5000;  // 单节点探测超时
const SPEED_MAX_NODES = 360;    // 单次测速节点上限(防止全量大订阅把回合拖太久)
const SPEED_CFG_HEAD_LINES = 5; // 测速配置里 proxies 段前的行数(mixed-port..proxies:)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let speedProc = null;       // 当前测速内核进程
let speedRunning = false;   // 全局互斥：同时只跑一场测速
const speedCache = new Map(); // code → 最近一次测速结果(供导出/清理按钮复用)

// 读取某订阅的测速结果：优先内存缓存，其次 DB 持久化(网页节点列表用)。
// DB 里只存 server:port → delay 的精简映射，避免把整个结果塞进 DB。
function speedResultOf(code) {
  if (!code) return null;
  const mem = speedCache.get(code);
  if (mem) return mem;
  const p = DB.speed?.[code];
  if (!p || !p.ts) return null;
  // 超过 6 小时视为过期
  if (Date.now() - p.ts > 6 * 3600 * 1000) return null;
  const ok = (p.nodes || []).filter((x) => x.d != null).map((x) => ({ server: x.s, port: x.p, delay: x.d, rawname: x.n }));
  const dead = (p.nodes || []).filter((x) => x.d == null).map((x) => ({ server: x.s, port: x.p, rawname: x.n }));
  return { ts: p.ts, ok, dead, total: p.total || ok.length + dead.length, count: p.count || ok.length + dead.length, dropped: p.dropped || 0, truncated: p.truncated || 0, elapsed: p.elapsed || 0 };
}
// 把测速结果精简后写入 DB(供网页展示)
function persistSpeedResult(code, c) {
  DB.speed = DB.speed || {};
  DB.speed[code] = {
    ts: c.ts,
    total: c.total, count: c.count, dropped: c.dropped, truncated: c.truncated, elapsed: c.elapsed,
    nodes: [...c.ok.map((r) => ({ s: r.server, p: r.port, d: r.delay, n: short(speedNodeName(r.rawname), 40) })),
            ...c.dead.map((r) => ({ s: r.server, p: r.port, d: null, n: short(speedNodeName(r.rawname), 40) }))],
  };
  // 只保留最近 30 条，避免 DB 无限增长
  const keys = Object.keys(DB.speed);
  if (keys.length > 30) {
    keys.sort((a, b) => (DB.speed[a].ts || 0) - (DB.speed[b].ts || 0));
    for (const k of keys.slice(0, keys.length - 30)) delete DB.speed[k];
  }
  persist();
}

function mihomoAvailable() { try { return fs.existsSync(MIHOMO_BIN); } catch { return false; } }

function killSpeedProc() {
  if (!speedProc) return;
  const p = speedProc;
  speedProc = null;
  try { p.kill('SIGTERM'); } catch {}
  setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 800);
}

// 并发映射(限流)
async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// 从完整 Clash 配置里剥出 proxies 段文本(到下一个顶层 key 或 EOF)
function extractProxiesSection(body) {
  const src = String(body || '');
  const m = src.match(/^\s*proxies\s*:/m);
  if (!m) return '';
  const after = src.slice(m.index + m[0].length);
  const cut = after.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
  const sec = cut > 0 ? after.slice(0, cut) : after;
  return sec.replace(/\s+$/, '');
}

// 把 proxies 段拆成「条目」数组(JSON 单行 或 YAML 块)
function splitProxyEntries(section) {
  const entries = [];
  let cur = null;
  for (const ln of String(section || '').split('\n')) {
    // 条目首行:- {...} 或 - word: ...(排除 YAML 内部列表项如 "    - h2")
    if (/^\s{0,4}-\s*(?:\{|["']?[A-Za-z_][\w.-]*["']?\s*:)/.test(ln)) {
      if (cur) entries.push(cur.join('\n'));
      cur = [ln];
    } else if (cur) cur.push(ln);
  }
  if (cur) entries.push(cur.join('\n'));
  return entries.filter((e) => e.trim());
}

// 从节点条目里读原始名字
function proxyEntryName(entry) {
  let m = String(entry).match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) { try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } }
  m = String(entry).match(/'name'\s*:\s*'([^']*)'/);
  if (m) return m[1];
  m = String(entry).match(/^\s*-\s*name\s*:\s*(.+)$/m);
  if (m) return yval(m[1]);
  return '';
}

// 改写节点条目里的 name(兼容 JSON 单行与 YAML 块)
function renameProxyEntry(entry, newName) {
  const s = String(entry);
  if (/^\s{0,4}-\s*\{/.test(s)) {
    // 名字内嵌到 JSON 时要转义引号/反斜杠
    const jesc = JSON.stringify(String(newName)).slice(1, -1);
    const sesc = String(newName).replace(/'/g, "''");
    let out = s.replace(/("name"\s*:\s*")(?:[^"\\]|\\.)*(")/, (a, b, c) => b + jesc + c);
    if (out === s) out = s.replace(/('name'\s*:\s*')([^']*)(')/, (a, b, c) => b + sesc + c);
    if (out === s) out = s.replace(/(["']?name["']?\s*:\s*)(?!["'])([^,}]+)/, (a, b) => b + JSON.stringify(newName));
    return out;
  }
  let done = false;
  return s.split('\n').map((ln) => {
    if (!done && /^\s*-\s*name\s*:/.test(ln)) {
      done = true;
      return ln.replace(/^(\s*-\s*name\s*:\s*).*$/, (a, b) => b + JSON.stringify(newName));
    }
    return ln;
  }).join('\n');
}

// 处理节点里的 dialer-proxy(前置代理)引用：
// 引用的名字指向本订阅内其它节点时同步改名；指不到任何已知节点时删除该字段
// (测速配置里服务不了这个引用，留着会让整个配置被内核拒绝)
function fixDialerProxy(entry, nameMap) {
  const s = String(entry);
  const m = s.match(/["']?dialer-proxy["']?\s*:\s*["']([^"']+)["']/);
  if (!m) return s;
  const ref = m[1];
  if (nameMap.has(ref)) {
    // JSON 与 YAML 两种写法分别替换
    let out = s.replace(/(["']dialer-proxy["']\s*:\s*["'])([^"']+)(["'])/, (a, b, _c, d) => b + nameMap.get(ref) + d);
    return out;
  }
  // 找不到引用对象：剥掉该字段(JSON 时连同前面逗号；YAML 时整行)
  let out = s.replace(/,\s*["']?dialer-proxy["']?\s*:\s*["'][^"']*["']/, '');
  if (out === s) out = s.replace(/\n\s*dialer-proxy\s*:\s*\S+/, '');
  return out;
}

// 生成临时的「纯测速」配置：只有 proxies + 一条兜底规则，不加载任何规则集
function buildSpeedConfig(mixPort, apiPort, proxiesText) {
  return [
    `mixed-port: ${mixPort}`,
    'mode: rule',
    'log-level: error',
    `external-controller: 127.0.0.1:${apiPort}`,
    'proxies:',
    proxiesText,
    'rules:',
    '  - MATCH,DIRECT',
    '',
  ].join('\n');
}

// mihomo -t 预检；返回 { ok, out }
function runMihomoTest(cfgPath) {
  return new Promise((resolve) => {
    execFile(MIHOMO_BIN, ['-t', '-d', MIHOMO_DIR, '-f', cfgPath], { timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') });
    });
  });
}

// 从 -t 报错里定位「坏节点」在 entries 里的下标(0-based)
function parseBadProxyIdx(out, entries) {
  const idx = new Set();
  const re = /proxy (\d+):/g;
  let m;
  while ((m = re.exec(out))) idx.add(Number(m[1]));
  if (!idx.size) {
    const yl = String(out).match(/yaml: line (\d+):/);
    if (yl) {
      const lineNo = Number(yl[1]);
      let acc = SPEED_CFG_HEAD_LINES;
      for (let i = 0; i < entries.length; i++) {
        const n = String(entries[i]).split('\n').length;
        if (lineNo > acc && lineNo <= acc + n) { idx.add(i); break; }
        acc += n;
      }
    }
  }
  return [...idx].filter((i) => i >= 0 && i < entries.length);
}

// 找一个没被占用的高位端口给内核 API 用(避免和用户自己的 mihomo/别的服务冲突)
async function pickSpeedPort() {
  for (let i = 0; i < 6; i++) {
    const p = 19090 + Math.floor(Math.random() * 250);
    try {
      await fetch(`http://127.0.0.1:${p}/version`, { signal: AbortSignal.timeout(400) });
      // 能连上说明被占用，换一个
    } catch { return p; }
  }
  return 19090 + Math.floor(Math.random() * 250);
}

async function waitMihomo(apiPort, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${apiPort}/version`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

// 单节点延迟探测；delay 为 null = 不可用
async function probeDelay(apiPort, name, timeoutMs) {
  const url = `http://127.0.0.1:${apiPort}/proxies/${encodeURIComponent(name)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent(SPEED_TEST_URL)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs + 4000) });
    const j = await r.json().catch(() => null);
    if (j && Number(j.delay) > 0) return { delay: Number(j.delay) };
    return { delay: null, err: j?.message };
  } catch (e) {
    return { delay: null, err: e.name === 'TimeoutError' ? 'timeout' : e.message };
  }
}

// 带重试的探测：首次失败等 1.2s 再试一次(实测首轮失败常是瞬时抖动，
// 例如同节点上一轮 DEAD 下一轮 59ms)。只有两次都失败才判死，降低误报。
async function probeDelayRetry(apiPort, name, timeoutMs) {
  const first = await probeDelay(apiPort, name, timeoutMs);
  if (first.delay) return first;
  await sleep(1200);
  const second = await probeDelay(apiPort, name, timeoutMs);
  return second.delay ? second : first;
}

// 测速主流程。返回结果对象(含 ok/dead 分区与可导出的原始条目)
async function speedTestEntry(entry, onProgress) {
  const started = Date.now();
  if (entry.kind === 'agg') await ensureCollection(entry.cid).catch(() => {});

  // 1. 拿 Clash 配置(与 /d/ 相同的回退链: Sub-Store → 源站原文)
  let body = '';
  try {
    const r = await fetch(dlLink(entry, 'ClashMeta'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
    body = r.ok ? await r.text() : '';
  } catch {}
  if (!/^\s*proxies\s*:/m.test(body)) {
    const raw = await rawClashFallback(entry);
    if (raw) body = raw;
  }
  if (!/^\s*proxies\s*:/m.test(body)) throw new Error('未能获取 Clash 节点列表(源站可能返回空)');

  const section = extractProxiesSection(body);
  let raws = splitProxyEntries(section);
  if (!raws.length) throw new Error('订阅里没有可测的节点');
  const originalTotal = raws.length;
  let truncated = 0;
  if (raws.length > SPEED_MAX_NODES) { truncated = raws.length - SPEED_MAX_NODES; raws = raws.slice(0, SPEED_MAX_NODES); }

  // 2. 统一改名为 n1..nN(规避重名/零宽字符/长度超限)
  const items = raws.map((t, i) => ({
    orig: t,
    rawname: proxyEntryName(t) || `节点${i + 1}`,
    name: `n${i + 1}`,
    text: renameProxyEntry(t, `n${i + 1}`),
  }));
  // dialer-proxy 引用同步改名(引用指向本订阅内节点时)，无关引用直接剥掉
  const nameMap = new Map(items.map((x) => [x.rawname, x.name]));
  for (const it of items) it.text = fixDialerProxy(it.text, nameMap);

  const apiPort = await pickSpeedPort();
  const mixPort = 17890 + Math.floor(Math.random() * 60);
  const dir = fs.mkdtempSync('/tmp/substore-speed-');
  const cfgPath = `${dir}/config.yaml`;
  const dropped = [];
  try {
    // 3. 预检循环：剔掉内核不支持的节点(unsupport type / YAML 语法坏块)
    let validated = false;
    for (let round = 0; round < 6 && !validated; round++) {
      fs.writeFileSync(cfgPath, buildSpeedConfig(mixPort, apiPort, items.map((x) => x.text).join('\n')));
      const v = await runMihomoTest(cfgPath);
      if (v.ok) { validated = true; break; }
      const badIdx = parseBadProxyIdx(v.out, items.map((x) => x.text));
      if (!badIdx.length) throw new Error('内核拒绝配置: ' + short(v.out.replace(/time="[^"]*"\s*/g, ''), 140));
      for (const i of [...badIdx].sort((a, b) => b - a)) {
        dropped.push(items[i]);
        items.splice(i, 1);
      }
      if (!items.length) throw new Error('所有节点均无法被内核识别');
    }
    if (!validated) throw new Error('配置预检未通过');

    // 4. 启动内核实例
    onProgress?.(`⚡ <b>测速中</b> · ${items.length} 个节点\n<i>启动内核…</i>`);
    speedProc = spawn(MIHOMO_BIN, ['-d', dir, '-f', cfgPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let bootErr = '';
    speedProc.stderr.on('data', (d) => { bootErr += d; if (bootErr.length > 4000) bootErr = bootErr.slice(-4000); });

    const up = await waitMihomo(apiPort, 10000);
    if (!up) throw new Error('内核启动失败' + (bootErr ? '：' + short(bootErr, 100) : ''));

    // 5. 并发探测
    let doneCount = 0;
    const results = await mapPool(items, SPEED_CONC, async (it) => {
      const d = await probeDelayRetry(apiPort, it.name, SPEED_TIMEOUT_MS);
      doneCount++;
      if (onProgress && doneCount % 24 === 0 && doneCount < items.length) {
        try { await onProgress(`⚡ <b>测速中</b> · ${doneCount}/${items.length}\n<i>已用时 ${((Date.now() - started) / 1000).toFixed(0)}s</i>`); } catch {}
      }
      const sp = proxyEntryServer(it.orig);
      return { name: it.name, rawname: it.rawname, orig: it.orig, server: sp.server, port: sp.port, delay: d.delay };
    });

    const ok = results.filter((r) => r.delay).sort((a, b) => a.delay - b.delay);
    const dead = results.filter((r) => !r.delay);
    return {
      ts: Date.now(), kind: entry.kind, title: dispTitle(entry),
      total: originalTotal, count: items.length, dropped: dropped.length, truncated,
      elapsed: Date.now() - started, ok, dead,
    };
  } finally {
    killSpeedProc();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function text(v) { return v == null ? '' : String(v); }

// 延迟质量分级图标：绿=优秀 黄=良好 橙=一般 灰=偏慢
function delayDot(ms) {
  const n = Number(ms) || 0;
  if (n <= 100) return '🟢';
  if (n <= 300) return '🟡';
  if (n <= 600) return '🟠';
  return '⚪';
}

// 节点名清洗(展示用)：去国旗/推广串，去掉序列号前缀
function speedNodeName(raw) {
  return nodeLabel({ name: raw }) || text(raw) || '(未命名)';
}

// 测速报告(含 重测 / 导出存活 / 清理死节点 按钮)
function speedReportPayload(cid, entry, c) {
  const lines = [];
  lines.push(`⚡ <b>测速完成</b> · ${esc(c.title)}`);
  const meta = [`${c.total} 节点`, `用时 ${(c.elapsed / 1000).toFixed(1)}s`];
  if (c.dropped) meta.push(`剔除 ${c.dropped} 个内核不支持`);
  if (c.truncated) meta.push(`仅测前 ${c.count} 个`);
  lines.push(`<i>${meta.join(' · ')}</i>`);

  const okN = c.ok.length, deadN = c.dead.length;
  const avg = okN ? Math.round(c.ok.reduce((s, r) => s + r.delay, 0) / okN) : 0;
  // 总览卡片
  const summary = [];
  const alivePct = c.count ? Math.round(okN / c.count * 100) : 0;
  summary.push(`✅ 存活 <b>${okN}</b>/${c.count} <i>(${alivePct}%)</i>${deadN ? ` · ❌ 不可用 <b>${deadN}</b>` : ''}`);
  if (okN) summary.push(`⚡ 最快 <b>${c.ok[0].delay}ms</b> · 平均 <b>${avg}ms</b>`);
  // 延迟质量分布（只在有存活节点时展示）
  if (okN) {
    const tiers = [0, 0, 0, 0];
    for (const r of c.ok) {
      if (r.delay <= 100) tiers[0]++;
      else if (r.delay <= 300) tiers[1]++;
      else if (r.delay <= 600) tiers[2]++;
      else tiers[3]++;
    }
    const seg = [];
    if (tiers[0]) seg.push(`🟢 ${tiers[0]}`);
    if (tiers[1]) seg.push(`🟡 ${tiers[1]}`);
    if (tiers[2]) seg.push(`🟠 ${tiers[2]}`);
    if (tiers[3]) seg.push(`⚪ ${tiers[3]}`);
    summary.push(`${seg.join('  ')}   <i>≤100/≤300/≤600ms/更慢</i>`);
  }
  lines.push('', `<blockquote>${summary.join('\n')}</blockquote>`);

  const TOP = 8;
  if (okN) {
    const top = [];
    for (const r of c.ok.slice(0, TOP)) top.push(`${delayDot(r.delay)} ${esc(short(speedNodeName(r.rawname), 32))} — <b>${r.delay}ms</b>`);
    if (okN > TOP) top.push(`<i>…另有 ${okN - TOP} 个存活节点</i>`);
    lines.push('', `🏆 <b>最快节点</b>`, `<blockquote>${top.join('\n')}</blockquote>`);
  }
  if (deadN) {
    const dead = [];
    for (const r of c.dead.slice(0, 10)) dead.push(`✕ ${esc(short(speedNodeName(r.rawname), 34))}`);
    if (deadN > 10) dead.push(`<i>…另有 ${deadN - 10} 个</i>`);
    lines.push('', `❌ <b>不可用 ${deadN}</b>`, `<blockquote>${dead.join('\n')}</blockquote>`);
  }
  if (!okN) lines.push('', '⚠️ <i>全部节点不可用——可能是订阅已失效或本机网络异常</i>');

  const rows = [[{ text: '🔄 重测', callback_data: `speed:${entry.code}` }]];
  if (deadN && okN) rows.push([{ text: `📤 导出存活 ${okN} 个`, callback_data: `sexport:${entry.code}` }]);
  const sub = entry.kind === 'sub' ? subsOf(cid).find((s) => s.name === entry.name) : null;
  if (deadN && sub?.bundle) rows.push([{ text: `🧹 清理合集死节点`, callback_data: `sclean:${entry.code}` }]);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n'), reply_markup: backKeyboard(entry.code, rows) };
}

// 测速 UI 流程：进度更新 → 结果报告(edit 同一条消息)
async function runSpeedFlow(cid, entry, mid) {
  const upd = (payload) => editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true, ...payload });
  if (!mihomoAvailable()) {
    return upd({ text: `⚠️ <b>测速内核未部署</b>\n\n需要 mihomo 二进制放到 <code>${esc(MIHOMO_BIN)}</code>\n<i>下载: github.com/MetaCubeX/mihomo/releases</i>` });
  }
  if (speedRunning) return upd({ text: '⏳ <b>已有测速在进行</b>\n请等它完成后再试。' });
  speedRunning = true;
  try {
    await upd({ text: `⚡ <b>正在测速</b> · ${esc(dispTitle(entry))}\n<i>拉取节点列表…</i>` });
    const c = await speedTestEntry(entry, (msg) => upd({ text: msg }).catch(() => {}));
    speedCache.set(entry.code, c);
    persistSpeedResult(entry.code, c);
    if (speedCache.size > 8) speedCache.delete(speedCache.keys().next().value);
    return upd(speedReportPayload(cid, entry, c));
  } catch (e) {
    return upd({ text: `❌ <b>测速失败</b>\n${esc(short(String(e.message || e), 160))}` });
  } finally {
    speedRunning = false;
  }
}

// 导出「仅存活节点」为独立订阅
async function exportAliveSub(cid, entry) {
  const c = speedCache.get(entry.code);
  if (!c) return { parse_mode: 'HTML', text: '⚠️ 测速结果已过期，请重新测速。' };
  if (!c.ok.length) return { parse_mode: 'HTML', text: '⚠️ 没有存活节点，无法导出。' };
  const name = `tg${cid}-alive`;
  const old = subsOf(cid).find((s) => s.name === name);
  if (old) unbindCode(old);
  await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
  // 节点里的 dialer-proxy(前置代理)引用处理：
  // ① 引用的名字在导出集合里 → 保留(自包含，可用)
  // ② 引用不到(dangling) → 必须剥掉，否则客户端/内核拒绝整个配置
  //    实测机场常见缺陷：dialer-proxy 指向"前置中转"但该节点根本不在订阅里
  //    (mihomo -t 直接报 "dialer-proxy [前置中转] not found")
  const aliveSet = new Set(c.ok.map((r) => r.rawname));
  let stripped = 0;
  const exported = c.ok.map((r) => {
    if (!/["']?dialer-proxy["']?\s*:/.test(r.orig)) return r.orig;
    const ref = (r.orig.match(/["']?dialer-proxy["']?\s*:\s*["']([^"']+)["']/) || [])[1];
    if (ref && aliveSet.has(ref)) return r.orig;
    stripped++;
    let out = r.orig.replace(/,\s*["']?dialer-proxy["']?\s*:\s*["'][^"']*["']/, '');
    if (out === r.orig) out = r.orig.replace(/\n\s*dialer-proxy\s*:\s*\S+/, '');
    return out;
  });
  const proxiesText = exported.join('\n');
  const full = completeClashConfig(`proxies:\n${proxiesText}\n`);
  const content = full.added ? full.body : `proxies:\n${proxiesText}\n`;
  const reg = await ssJson('/api/subs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, source: 'local', content }),
  });
  if (!(reg.status === 'success' || reg.status === undefined)) {
    return { parse_mode: 'HTML', text: '❌ <b>导出失败</b>\nSub-Store 注册未成功，请稍后再试。' };
  }
  const subs = subsOf(cid).filter((s) => s.name !== name);
  const item = { name, url: '', title: `⚡ 存活节点·${c.ok.length}个`, flow: { ok: true, nodes: c.ok.length }, ts: Date.now(), local: true };
  subs.unshift(item);
  const code = bindCode('sub', cid, item);
  setSubs(cid, subs);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📤 <b>已导出存活节点</b>`,
      `<i>${c.ok.length} 个节点已保存为独立订阅</i>`,
      '',
      `🎯 选格式页`,
      `${esc(codeLink(code))}`,
      `📎 Clash 直链`,
      `<code>${esc(SHORT_BASE)}/d/${code}/Clash</code>`,
      '',
      '<i>已加入 /list，可随时改名/删除；后续源站更新不影响它</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] },
  };
}

// 清理「单节点合集」里的死节点(按 server:port 匹配 URI)
async function cleanDeadBundle(cid, entry) {
  const c = speedCache.get(entry.code);
  if (!c) return { parse_mode: 'HTML', text: '⚠️ 测速结果已过期，请重新测速。' };
  const b = bundleOf(cid);
  if (!b || !b.nodes?.length) return { parse_mode: 'HTML', text: '⚠️ 单节点合集不存在。' };
  const deadKeys = new Set(c.dead.filter((r) => r.server).map((r) => `${r.server}:${r.port}`));
  if (!deadKeys.size) return { parse_mode: 'HTML', text: 'ℹ️ 没有可清理的死节点(未匹配到 server)。' };
  const before = b.nodes.length;
  b.nodes = b.nodes.filter((uri) => {
    const p = parseNodes(uri)[0];
    if (!p || !p.server) return true;
    return !deadKeys.has(`${p.server}:${p.port}`);
  });
  const removed = before - b.nodes.length;
  if (!removed) return { parse_mode: 'HTML', text: 'ℹ️ 没有匹配到可清理的死节点。' };
  if (!b.nodes.length) {
    await ssJson(`/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
    setSubs(cid, subsOf(cid).filter((s) => s !== b));
    unbindCode(b);
    return { parse_mode: 'HTML', text: `🧹 <b>已清理 ${removed} 个死节点</b>\n合集已空，随之删除。` };
  }
  b.flow = { ok: true, nodes: b.nodes.length };
  b.ts = Date.now();
  await bundleSync(cid, b);
  setSubs(cid, subsOf(cid));
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🧹 <b>已清理 ${removed} 个死节点</b>\n合集剩 ${b.nodes.length} 个节点，已同步到订阅。\n<i>/nodes 查看清单</i>`,
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] },
  };
}

// ────────── 定时自动体检 ──────────
// 每 6 小时自动刷新全部订阅：识别失效/占位/耗尽/过期并自动清理，
// 同时剔除合集占位节点；有清理动作时发一条汇总提醒（无变化则静默）。
async function autoHealthCheck() {
  try {
    for (const cid of Object.keys(DB.users || {})) {
      if (!allowed(cid)) continue;
      const subs = subsOf(cid);
      if (!subs.length) continue;
      const cleaned = [];
      const urgent = [];
      const warnZero = [];
      for (const s of subs) {
        if (!s.url) continue;
        try { s.flow = await fetchFlow(s.url); } catch {}
        let h = subHealth(s);
        if (h.cat === 'invalid') {
          await new Promise(r => setTimeout(r, 1500));
          try { s.flow = await fetchFlow(s.url); } catch {}
          h = subHealth(s);
        }
        if (h.cat === 'invalid' || h.cat === 'placeholder' || h.cat === 'exhausted' || h.cat === 'expired') cleaned.push({ s, why: h.why });
        else if (h.cat === 'zero') {
          // 0 节点可能是网络抖动：连续两次才删，单次只提醒
          s.zeroStrikes = (s.zeroStrikes || 0) + 1;
          if (s.zeroStrikes >= 2) cleaned.push({ s, why: '连续两次未解析到节点' });
          else warnZero.push(s);
        } else if (h.cat === 'ok' && s.zeroStrikes) s.zeroStrikes = 0;
        const d = (s.flow?.expire && s.flow.expire > 946684800) ? daysLeft(s.flow.expire) : null;
        if (d !== null && d >= 0 && d <= 3) urgent.push({ s, d });
      }
      const pruned = await pruneBundleFakeNodes(cid);
      const gone = new Set(cleaned.map(x => x.s.name));
      setSubs(cid, subsOf(cid).filter(s => !gone.has(s.name)));
      for (const x of cleaned) await dropSub(cid, x.s);
      if (!cleaned.length && !pruned) continue;
      console.log(`autoHealthCheck: ${cid} 清理 ${cleaned.length} 个订阅, 占位节点 ${pruned}`);
      const lines = [`🧹 <b>订阅自动体检</b>`];
      if (cleaned.length) {
        lines.push('', `<blockquote>${cleaned.map(x => `❌ <b>${esc(short(subTitle(x.s), 20))}</b>\n     <i>${esc(x.why)}</i>`).join('\n')}</blockquote>`);
      }
      if (pruned) lines.push(`📦 ${BUNDLE_TITLE} 移除 ${pruned} 个占位/无效节点`);
      if (warnZero.length) lines.push(`⚠️ 未解析到节点（暂未删除）：${warnZero.map(s => esc(short(subTitle(s), 16))).join('、')}`);
      if (urgent.length) lines.push('', `⏰ <b>3 天内到期</b>`, `<blockquote>${urgent.map(u => `${esc(short(subTitle(u.s), 14))} — 剩 ${u.d} 天`).join('\n')}</blockquote>`);
      lines.push('', `<i>剩余 ${subsOf(cid).length} 个订阅 · /list 查看 · /soon 临期</i>`);
      await tgCall('sendMessage', { chat_id: cid, parse_mode: 'HTML', text: lines.join('\n') });
    }
  } catch (e) { console.error('autoHealthCheck:', e.message); }
}
if (!process.env.BOT_TEST) {
  setTimeout(autoHealthCheck, 45000);
  setInterval(autoHealthCheck, 6 * 60 * 60 * 1000);
}

const server = http.createServer(httpRequest);
if (!process.env.BOT_TEST) server.listen(PORT, '0.0.0.0', () => console.log(`HTTP on 0.0.0.0:${PORT}`));

// ────────── 长轮询 ──────────
let offset = 0;
let stopping = false;
async function poll() {
  while (!stopping) {
    try {
      const qs = new URLSearchParams({ offset: String(offset), timeout: '50', allowed_updates: '["message","callback_query"]' });
      const r = await fetch(`${TG}/getUpdates?${qs}`, {
        signal: AbortSignal.timeout(70000),
      });
      const j = await r.json();
      if (j.ok) {
        for (const u of j.result || []) {
          offset = u.update_id + 1;
          const kind = u.callback_query
            ? `callback:${u.callback_query.data}`
            : `msg:${(u.message?.text || '').slice(0, 40)}`;
          console.log(`update ${u.update_id} ${kind}`);
          try { await handleUpdate(u); } catch (e) { console.error('handle:', e.stack || e.message); }
        }
      } else {
        // 409: 与其他 getUpdates 短暂冲突，保留 offset 重试即可
        console.error('getUpdates not ok:', JSON.stringify(j).slice(0, 160));
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch (e) {
      console.error('poll:', e.message);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}
process.on('SIGTERM', () => { stopping = true; killSpeedProc(); process.exit(0); });
process.on('SIGINT', () => { stopping = true; killSpeedProc(); process.exit(0); });

export { CLASH_TARGETS, PROXY_SECTION_TARGETS, TARGETS, TARGET_KEYS, FORMAT_GROUPS, formatsText, upstreamText, adPanelText, adRuleUrl, injectAdRules, adModeOf, setAdMode, parseNodeLines, completeProxyConfig, isClashBody, clashProxyNames, completeClashConfig, INVIS, isBetterTitle, parseTitleFromDisposition, flowLine, normSubUrl, handleCallback, handleMessage, handleDocument, handleUpdate, DB, httpRequest, bindCode, resolveCode, dlLink, renderPickPage, parseNodes, fetchFlow, isInvalid, renderInfoPage, renderNodeFragment, pageShell, INFO_CSS, parseTitleHeader, subTitle, regionOf, nodeChips, normTls, REGION_FLAG, listHead, listPayload, listPages, soonText, subStatus, bar, daysLeft, consolidateSmall, SMALL_LIMIT, BUNDLE_TITLE, bundleOf, countNodes, subHealth, placeholderInfo, isFakeUri, pruneBundleFakeNodes, autoHealthCheck, helpText, menuText, speedTestEntry, runSpeedFlow, speedReportPayload, exportAliveSub, cleanDeadBundle, extractProxiesSection, splitProxyEntries, renameProxyEntry, mihomoAvailable, speedResultOf, persistSpeedResult, listPagePayload, mapPool, bundlePanelText, speedPickerText, MAIN_KEYBOARD, normTarget, deepLink, routePanelText, injectRouteRules, routeModeOf, setRouteMode, routeRuleUrl, routeUpstreamUrl, routeSupported, ROUTE_GROUPS, ROUTE_ORDER, ROUTE_PROXY, ROUTE_GROUP_NAMES, routeInjectClash, routeInjectSingbox, routeInjectLegacy, routeKindOf };

if (!process.env.BOT_TEST) {
  (async () => {
    try {
      const me = await (await fetch(`${TG}/getMe`)).json();
      if (me.ok) console.log(`bot @${me.result.username} started`);
      else { console.error('token invalid:', JSON.stringify(me).slice(0, 200)); process.exit(1); }
    } catch (e) { console.error('getMe:', e.message); process.exit(1); }
    // 注册 ☰ 命令菜单（Telegram 原生命令列表，输入 / 或点 ☰ 即可查看用法）
    await tgCall('setMyCommands', {
      scope: { type: 'all_private_chats' },
      // 按使用频率排序：查看 → 取链接 → 管理
      commands: [
        { command: 'list', description: '📋 订阅列表（流量/到期）' },
        { command: 'soon', description: '⏰ 临期订阅提醒' },
        { command: 'nodes', description: '📦 单节点合集' },
        { command: 'agg', description: '🔗 聚合订阅链接' },
        { command: 'share', description: '📤 单个订阅取链接' },
        { command: 'speed', description: '⚡ 节点测速（存活/延迟）' },
        { command: 'short', description: '✂️ 生成短链' },
        { command: 'r', description: '🔄 刷新流量' },
        { command: 'rename', description: '✏️ 重命名订阅' },
        { command: 'del', description: '🗑 删除订阅' },
        { command: 'delnode', description: '✂️ 移除合集内节点' },
        { command: 'merge', description: '🧩 整合小订阅' },
        { command: 'menu', description: '🤖 主菜单' },
        { command: 'help', description: '❓ 使用帮助' },
        { command: 'ad', description: '🛡 去广告（lite/full/off）' },
        { command: 'route', description: '🚦 分流规则开关' },
        { command: 'formats', description: '🧩 全部可用格式' },
      ],
    });
    poll();
  })();
}
