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
const ANDROID_MIHOMO = ['bettbox', 'flclash', 'cmfa', 'clashmetaandroid', 'nekobox', 'karing', 'hiddify'];
const DESKTOP_MIHOMO = ['clashverge', 'verge', 'clash-verge', 'cvr',
                        'mihomoparty', 'party', 'mihomo-party', 'clashparty', 'clash-party',
                        'flclashpc', 'flclash-pc', 'flclashdesktop'];
const MIHOMO_CLIENTS = [...ANDROID_MIHOMO, ...DESKTOP_MIHOMO];
const SINGBOX_CLIENTS = ['anywhere'];

// Aggregate generation is expensive because Sub-Store has to fan out to every
// upstream subscription. Keep the latest rendered body and refresh it in the
// background so clients never wait for the full fan-out.
const AGG_CACHE_TTL_MS = Number(process.env.AGG_CACHE_TTL_MS || 5 * 60 * 1000);
const AGG_CACHE_STALE_MS = Number(process.env.AGG_CACHE_STALE_MS || 30 * 60 * 1000);
const aggCache = new Map();
const aggRefreshing = new Set();
const aggBuilds = new Map();
const aggUrisCache = new Map();
const AGG_URIS_TTL_MS = Number(process.env.AGG_URIS_TTL_MS || 10 * 60 * 1000);
const AGG_SOURCE_TIMEOUT_MS = Number(process.env.AGG_SOURCE_TIMEOUT_MS || 4000);
const AGG_SOURCE_CONC = Number(process.env.AGG_SOURCE_CONC || 24);
// 单条订阅的源站回退结果只缓存很短时间。一个客户端格式矩阵会连续请求
// Clash/Surge/URI/V2Ray 等多个目标；没有这层缓存时每次都要重新回源，
// 机场很容易把它误判成爬虫并返回 403/429。
const RAW_NODE_CACHE_TTL_MS = Number(process.env.RAW_NODE_CACHE_TTL_MS || 10 * 60 * 1000);
const rawNodeCache = new Map();
// 默认开启的「仅元数据」自动刷新：只更新流量、到期和标题，不清理节点。
// 失败时保留旧值；AUTO_HEALTH_CHECK 仍然默认关闭，两者彻底解耦。
const AUTO_FLOW_REFRESH = process.env.AUTO_FLOW_REFRESH !== '0';
const AUTO_FLOW_REFRESH_MINUTES = Math.max(15, Number(process.env.AUTO_FLOW_REFRESH_MINUTES || 60));
const AUTO_FLOW_REFRESH_CONC = Math.max(1, Math.min(4, Number(process.env.AUTO_FLOW_REFRESH_CONC || 2)));

function aggCacheKey(entry, target) {
  return `${entry.cid}:${String(target || '').toLowerCase()}`;
}

function warmAggregate(entry, target) {
  const key = aggCacheKey(entry, target);
  if (aggRefreshing.has(key) || !entry?.code) return;
  aggRefreshing.add(key);
  const url = `http://127.0.0.1:${PORT}/d/${encodeURIComponent(entry.code)}/${encodeURIComponent(target)}`;
  fetch(url, {
    headers: { 'user-agent': SUB_UA, 'x-aggregate-warm': '1' },
    signal: AbortSignal.timeout(180000),
  })
    .then(async (r) => {
      await r.arrayBuffer();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    })
    .catch((err) => {
      console.error('aggregate refresh failed:', err?.stack || err?.message || err);
    })
    .finally(() => aggRefreshing.delete(key));
}

function buildAggregateOnce(entry, target) {
  const key = aggCacheKey(entry, target);
  const running = aggBuilds.get(key);
  if (running) return running;
  const task = buildLocalAggregateBody(entry, target)
    .finally(() => aggBuilds.delete(key));
  aggBuilds.set(key, task);
  return task;
}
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
  Surge:        { label: 'Surge',        aliases: ['surge'], badge: 'SG', desc: 'iPhone · Surge 4/5 配置', dl: 'surge:///install-config?url={url}' },
  SurgeMac:     { label: 'Surge Mac',    aliases: ['surgemac', 'surge-mac'], badge: 'SM', desc: 'macOS 桌面版', dl: 'surge:///install-config?url={url}' },
  QX:           { label: 'Quantumult X', aliases: ['qx', 'quantumultx', 'quantumult'], badge: 'QX', desc: 'iPhone · 圈X 分段配置', dl: 'quantumult-x:///add-resource?remote-resource={qxres}' },
  Loon:         { label: 'Loon',         aliases: ['loon'], badge: 'LO', desc: 'iPhone · Loon 配置', dl: 'loon://import?sub={url}' },
  Stash:        { label: 'Stash',        aliases: ['stash'], badge: 'ST', desc: 'iPhone / Mac · Clash 系', dl: 'stash://install-config?url={url}' },
  // ── 安卓客户端（专属 scheme，精确唤起）──
  // 证据：各客户端源码 AndroidManifest.xml 的 intent-filter
  //   CMFA    clash://  clashmeta://         host=install-config
  //   FlClash clash://  clashmeta:// flclash://  host=install-config
  //   Bettbox clash://  clashmeta:// bettbox://  host=install-config
  //   NekoBox clash://  sn://               host=install-config / subscription
  //   Karing  karing://                     （无 host 限制）
  //   Hiddify clash://  hiddify:// v2rayng:// sing-box://  host=import-remote-profile
  Bettbox: { label: 'Bettbox',   aliases: ['bettbox'], badge: 'BB', desc: '安卓 · 更好用的 Mihomo', dl: 'bettbox://install-config?url={url}&name={name}' },
  FlClash: { label: 'FlClash',   aliases: ['flclash'], badge: 'FC', desc: '安卓/桌面 · Flutter Mihomo', dl: 'flclash://install-config?url={url}&name={name}' },
  CMFA:    { label: 'Clash Meta 安卓', aliases: ['cmfa', 'clashmetaandroid'], badge: 'CM', desc: '安卓 · ClashMetaForAndroid', dl: 'clashmeta://install-config?url={url}&name={name}' },
  NekoBox: { label: 'NekoBox',   aliases: ['nekobox', 'neko'], badge: 'NB', desc: '安卓 · 多协议全能', dl: 'sn://subscription?url={url}&name={name}' },
  Karing:  { label: 'Karing',    aliases: ['karing'], badge: 'KA', desc: '安卓/苹果 · 兼容性强', dl: 'karing://install-config?url={url}' },
  Hiddify: { label: 'Hiddify',   aliases: ['hiddify'], badge: 'HD', desc: '全平台 · sing-box 内核', dl: 'hiddify://import-remote-profile?url={url}#{name}' },
  Shadowrocket: { label: '小火箭',        aliases: ['shadowrocket', 'sr', 'rocket', '小火箭', '火箭'], badge: '🚀', desc: 'Shadowrocket · base64 订阅', dl: 'shadowrocket://add/sub://{b64}' },
  // ── 电脑端客户端（有官方深链的）──
  // Clash Verge Rev：tauri deep-link schemes = clash: / clash-verge:
  ClashVerge:   { label: 'Clash Verge',   aliases: ['clashverge', 'verge', 'clash-verge', 'cvr'], badge: 'CV', desc: 'Win/Mac/Linux · 一键导入', dl: 'clash://install-config?url={url}&name={name}' },
  // Mihomo Party / clash-party：deeplink.ts 接受 clash:// 与 mihomo://
  MihomoParty:  { label: 'Mihomo Party',  aliases: ['mihomoparty', 'party', 'mihomo-party', 'clashparty', 'clash-party'], badge: 'MP', desc: 'Win/Mac/Linux · 一键导入', dl: 'clash://install-config?url={url}&name={name}' },
  // FlClash 桌面版：与安卓同 scheme（clash: / clashmeta: / flclash:）
  FlClashPC:    { label: 'FlClash 桌面',  aliases: ['flclashpc', 'flclash-pc', 'flclashdesktop'], badge: 'FC', desc: 'Win/Mac/Linux · Flutter Mihomo', dl: 'flclash://install-config?url={url}&name={name}' },
  Surfboard:    { label: 'Surfboard',    aliases: ['surfboard', 'surf', '冲浪板'], badge: 'SF', desc: 'Android · Surge 兼容配置', dl: 'surfboard:///install-config?url={url}' },
  Egern:        { label: 'Egern',        aliases: ['egern'], badge: 'EG', desc: 'iPhone / Mac · 高级客户端', dl: 'egern:/profiles/new?name={name}&url={url}' },
  // iOS / macOS · sing-box 内核（NodePass 出品，开源）
  // 官方格式：anywhere://add-proxy?link=<url>，⚠️ link 参数 **不需要** URL 编码
  Anywhere:     { label: 'Anywhere',     aliases: ['anywhere'], badge: 'AW', desc: 'iPhone / Mac · sing-box 内核', dl: 'anywhere://add-proxy?link={rawurl}' },
  V2Ray:        { label: 'v2rayNG',      aliases: ['v2ray', 'v2', 'v2rayng', 'ng'], badge: 'V2', desc: '安卓 · v2rayNG 一键导入', dl: 'v2rayng://install-config?url={url}#{name}' },
  V2RayN:       { label: 'v2rayN',       aliases: ['v2rayn', 'v2ray-n', 'v2rayn-desktop'], badge: 'VN', desc: 'Windows · v2rayN 一键导入', dl: 'v2rayng://install-config?url={url}#{name}' },
  URI:          { label: 'URI 列表',      aliases: ['uri', 'plain', 'link', '链接列表'], badge: '🔗', desc: '通用 · 未编码节点链接', dl: 'shadowrocket://add/sub://{b64}' },
  JSON:         { label: 'JSON 通用',     aliases: ['json'], badge: '{}', desc: 'sing-box JSON 结构', dl: 'sing-box://import-remote-profile?url={url}#{name}' },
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
import { randomBytes } from 'node:crypto';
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
    [{ text: '📋 订阅列表' }, { text: '📦 自建合集' }],
    [{ text: '🔗 聚合链接' }, { text: '🔄 更新订阅' }],
    [{ text: '⚡ 节点测速' }, { text: '🧩 格式列表' }],
    [{ text: '🛡 去广告' }, { text: '🚦 分流规则' }],
    [{ text: '🔐 订阅安全' }, { text: '❓ 使用帮助' }],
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
    // redirect: 'follow' 是显式声明（fetch 默认即 follow，此处防止上游被改动成 manual）；
    // 同时记录最终 URL：有些机场用 302 把链接指向真实订阅地址，排查时要能看到落到哪
    const r = await fetch(link, {
      headers: { 'user-agent': SUB_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    out.finalUrl = r.url || link;
    out.status = r.status;
    if (!r.ok) {
      out.err = `HTTP ${r.status}`;
      out.status = r.status;
      return out;
    }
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
    // hasInfo 只在真的解析出数字时才算有信息：某些机场返回空串或
    // 只有 upload/download 的残缺头，不能据此判定「有流量信息」
    out.hasInfo = out.total > 0 || out.expire > 0;

    // 部分机场不用标准头，改用自定义头说明流量/到期（各家字段名不统一）
    const g = (name) => h.get(name) || '';
    // 到期：秒/毫秒都见过；>1e12 视为毫秒
    if (!out.expire) {
      const expRaw = g('x-expire') || g('x-expire-time') || g('profile-expire')
        || g('x-subscription-expire') || g('x-expired-at');
      if (expRaw) { const v = Number(expRaw); if (v > 0) out.expire = v > 1e12 ? Math.floor(v / 1000) : v; }
    }
    // 总量/已用：x-traffic-total / x-traffic-used 等（字节）
    if (!out.total) {
      const totRaw = g('x-traffic-total') || g('x-subscription-total') || g('x-total-traffic');
      const t = Number(totRaw);
      if (t > 0) {
        // 小于 1e6 的一律按 GB 解释（个别机场给的是 GB 而非字节）
        out.total = t < 1e6 ? t * 1024 ** 3 : t;
        const usedRaw = g('x-traffic-used') || g('x-subscription-used') || g('x-used-traffic');
        const u = Number(usedRaw);
        if (u > 0) out.download = u < 1e6 ? u * 1024 ** 3 : u;
        out.hasInfo = true;
      }
    }

    const body = await r.text();
    out.bytes = body.length;
    out.raw = body;
    out.nodes = countNodes(body);

    // JSON 订阅：名称/流量/到期都在正文里，标准头通常没有
    if (body.trimStart().startsWith('{')) {
      const jm = parseJsonMeta(body);
      if (jm.title && !out.title) out.title = jm.title;
      if (jm.traffic_total && !out.total) {
        out.total = jm.traffic_total;
        out.download = jm.traffic_used || 0;
        out.hasInfo = true;
      }
      if (jm.expire && !out.expire) { out.expire = jm.expire; out.hasInfo = true; }
    }

    // 正文里的流量/到期说明（机场常把信息写进节点名或注释，如 "剩余流量：393.7 GB"）
    // 注意：机场会在关键词里插零宽字符防抓取（"剩\u200b余流量"），必须先清洗
    if (!out.total || !out.expire) {
      // 窗口要给够：很多机场把流量节点放在节点表末尾（实测 0rcn5y/ygovge 在 5000 字节之后）
      const t = body.slice(0, 200000).replace(INVIS, '');
      const sizeRe = '([0-9.]+\\s*(?:TB|GB|MB|KB|T|G|M|K)\\s*B?)';
      const remM = t.match(new RegExp('(?:剩余流量|剩余|Remaining|remain)[：:\\s│|]*' + sizeRe, 'i'));
      if (remM) out.remainHint = remM[1].trim();
      const totM = t.match(new RegExp('(?:总流量|总|总计|Total)[：:\\s│|]*' + sizeRe, 'i'));
      if (totM && !out.total) out.totalHint = totM[1].trim();
      const usedM = t.match(new RegExp('(?:已用流量|已用|已使用|使用流量|Used)[：:\\s│|]*' + sizeRe, 'i'));
      if (usedM) out.usedHint = usedM[1].trim();
      const expM = t.match(/(?:到期时间|过期时间|套餐到期|到期|Expire)[：:\s│|]*([0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2})/i);
      if (expM && !out.expire) out.expireHint = expM[1];
      if (!out.expire && /(?:到期|过期|Expire)[：:\s│|]*(长期有效|永久|不限时|永不过期|不限时间)/i.test(t)) {
        out.expireHint = '长期有效';
      }
      // 「距下次重置剩余 N 天」也是有用信息
      const rstM = t.match(/(?:距离下次重置剩余|距下次重置|重置剩余|重置)[：:\s│|]*([0-9]+)\\s*天/i);
      if (rstM) out.resetDays = parseInt(rstM[1], 10);
      // 正文线索也要参与 hasInfo：有「剩余流量：919 GB」时 UI 才不至于显示 ⚪
      if (out.remainHint || out.totalHint || out.expireHint || out.resetDays) out.hasInfo = true;
    }
    out.ok = !!info || out.bytes >= 20;
    if (!out.ok) {
      out.err = out.status === 204 ? 'HTTP 204（源站无内容，订阅可能已失效或限流）' : 'empty body';
      out.status = out.status || 200;
    }
  } catch (e) {
    out.err = e?.name === 'TimeoutError' ? 'timeout' : (e?.message || String(e));
  }
  return out;
}

// 自动元数据刷新只更新流量、到期和标题，不参与健康检查，也不调用任何删除。
// 上游 403/429/超时/500 时保留上一份 flow，避免客户端里的流量与到期时间被清空。
function mergeFlowMetadata(previous, incoming) {
  if (!incoming?.ok) {
    return {
      ...(previous || {}),
      ok: previous?.ok === true,
      err: incoming?.err || 'fetch failed',
      status: incoming?.status,
      checkedAt: Date.now(),
      preserved: true,
    };
  }
  return {
    ...(previous || {}),
    ...incoming,
    ok: true,
    err: undefined,
    status: incoming.status,
    checkedAt: Date.now(),
    preserved: false,
  };
}

async function refreshFlowEntry(s) {
  if (!s?.url || s.local || s.bundle) return false;
  const incoming = await fetchFlow(s.url);
  s.flow = mergeFlowMetadata(s.flow, incoming);
  const nextTitle = incoming?.ok ? incoming.title : '';
  if (nextTitle && !s.pinned && nextTitle !== s.title && isBetterTitle(s.title, nextTitle, s.url)) {
    s.title = nextTitle;
    if (s.code && DB.codes?.[s.code]) DB.codes[s.code].title = nextTitle;
  }
  return incoming?.ok === true;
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

// ────────── Sub-Store 订阅对账 ──────────
// bot-data.json 是历史状态，Sub-Store 侧可能因重置/迁移/手工删除而少订阅。
// 仅清理 code 会导致下一次列表渲染又把它绑回来；仅信任本地状态又会生成 404 链接。
// 这里统一以 Sub-Store 为事实源：能按保存的源地址恢复就恢复，否则才清掉。
let liveSubCache = { at: 0, names: null };
const LIVE_SUB_TTL = 30_000;

async function liveSubNames(force = false) {
  const now = Date.now();
  if (!force && liveSubCache.names && now - liveSubCache.at < LIVE_SUB_TTL) {
    return liveSubCache.names;
  }
  const r = await ssJson('/api/subs');
  if (r?.status !== 'success' || !Array.isArray(r.data)) {
    return liveSubCache.names;
  }
  liveSubCache = {
    at: now,
    names: new Set(r.data.map(s => s?.name).filter(Boolean)),
  };
  return liveSubCache.names;
}

async function restoreSubInStore(cid, sub) {
  if (!sub?.name) return false;
  if (sub.bundle) {
    if (!Array.isArray(sub.nodes) || !sub.nodes.length) return false;
    return bundleSync(cid, sub).catch(() => false);
  }
  if (!sub.url) return false;
  const reg = await ssJson('/api/subs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: sub.name, source: 'remote', url: sub.url }),
  });
  return reg?.status === 'success' || reg?.status === undefined;
}

// 对单个用户的列表做对账。返回过滤后的列表，并把无法恢复的旧数据移除。
async function reconcileUserSubs(cid, subs = subsOf(cid)) {
  const names = await liveSubNames();
  if (!names) return { list: subs, restored: 0, dropped: 0 };
  const kept = [];
  const stale = [];
  let restored = 0;
  for (const s of subs) {
    if (!s?.name || names.has(s.name)) {
      kept.push(s);
      continue;
    }
    const ok = await restoreSubInStore(cid, s);
    if (ok) {
      names.add(s.name);
      kept.push(s);
      restored++;
    } else {
      // Sub-Store 列表可能只是暂时未刷新。保留本地记录，避免一次查询抖动
      // 就把用户已经导入的旧短链解绑。
      kept.push(s);
      stale.push(s);
    }
  }
  if (stale.length) setSubs(cid, kept);
  return { list: kept, restored, dropped: stale.length };
}

// 取链接/打开网页前校验单订阅的 Sub-Store 后端是否仍在。
// 返回 null 表示已确认失效；返回 entry 表示当前可用或 Sub-Store 暂时不可查询。
async function ensureEntryBacking(entry) {
  if (!entry || entry.kind !== 'sub') return entry;
  const cid = String(entry.cid);
  const sub = subsOf(cid).find(x => x.name === entry.name);
  if (!sub) {
    if (DB.codes?.[entry.code]) {
      delete DB.codes[entry.code];
      persist();
    }
    return null;
  }
  const names = await liveSubNames();
  if (!names) return entry;
  if (names.has(sub.name)) {
    entry.title = subTitle(sub);
    if (DB.codes?.[entry.code]) DB.codes[entry.code].title = entry.title;
    return entry;
  }
  const ok = await restoreSubInStore(cid, sub);
  if (ok) {
    names.add(sub.name);
    entry.title = subTitle(sub);
    if (DB.codes?.[entry.code]) DB.codes[entry.code].title = entry.title;
    persist();
    return entry;
  }
  // 恢复失败通常意味着上游/Sub-Store 暂时不可用。保留原 code、name、
  // title 和绑定，让旧链接在源站恢复后继续可用。
  return entry;
}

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
  if (f.unlimited) {
    out.push(`💧 <b>♾ 不限量</b>${used ? ` · 已用 ${hum(used)}` : ''}`);
    out.push(`<i>${f.manual ? '手动设定' : '机场未设流量上限'}</i>`);
  } else if (st) {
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
  if (f.never) {
    out.push('⏰ <b>♾ 不限时间</b> <i>（手动设定）</i>');
  } else if (f.expire) {
    const d = daysLeft(f.expire);
    out.push(`⏰ ${date(f.expire)}${d >= 0 ? ` <i>（剩 ${d} 天）</i>` : ' <b>（已过期）</b>'}${f.manual ? ' ✍️' : ''}`);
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
  // JSON 订阅里的元信息（名称/流量/到期）优先于文件名
  const jsonMeta = clean.startsWith('{') ? parseJsonMeta(clean) : null;
  const name = makeName(cid, clean);
  const uris = bodyToUris(clean);
  // 小订阅(节点数 < SMALL_LIMIT)：并入单节点合集，不单独占一条
  // 注意：带套餐元信息的 JSON 不并合集 —— 那是有流量/到期的完整订阅，合并会丢信息
  const hasMeta = !!(jsonMeta && (jsonMeta.title || jsonMeta.traffic_total || jsonMeta.expire));
  if (!hasMeta && nodes > 0 && nodes < SMALL_LIMIT && uris.length) {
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

  const title = (jsonMeta?.title) || titleHint || `本地导入-${nodes}节点`;
  const flow = { ok: true, nodes };
  if (jsonMeta) {
    if (jsonMeta.traffic_total) {
      flow.total = jsonMeta.traffic_total;
      flow.upload = 0;
      flow.download = jsonMeta.traffic_used || 0;
      flow.hasInfo = true;
    }
    if (jsonMeta.expire) { flow.expire = jsonMeta.expire; flow.hasInfo = true; }
  }
  const list = subs.filter(s => s.name !== name);
  const item = { name, url: '', title, flow, ts: Date.now(), local: true };
  list.unshift(item);
  bindCode('sub', cid, item);
  setSubs(cid, list);

  const lines = [`✅ <b>已导入</b> · ${esc(title)}`, `<i>${nodes} 个节点</i>`];
  // 展示从 JSON 里读到的套餐信息，让用户确认识别正确
  if (flow.total) {
    const used = (flow.upload || 0) + (flow.download || 0);
    lines.push(`💧 流量: ${hum(used)} / ${hum(flow.total)}（剩 ${hum(Math.max(flow.total - used, 0))}）`);
  }
  if (flow.expire) {
    const d = daysLeft(flow.expire);
    lines.push(`⏰ 到期: ${date(flow.expire)}${d >= 0 ? `（剩 ${d} 天）` : '（已过期）'}`);
  }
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
async function fetchUrisForSub(sub, timeoutMs = FETCH_TIMEOUT){
  // 依次尝试：Sub-Store 的 V2Ray 转换(已归一为 URI) → 原订阅地址。
  // 本地导入的订阅没有 url，但同样能从 V2Ray 转换拿到 URI，所以无需额外分支。
  const candidates = [`${SS}/download/${encodeURIComponent(sub.name)}/V2Ray`, sub.url].filter(Boolean);
  for (const link of candidates) {
    try {
      const r = await fetch(link, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) continue;
      const u = bodyToUris(await r.text());
      if (u.length) return u;
    } catch {}
  }
  return [];
}

function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(String(value == null ? '' : value));
}

function clashProxyFromNode(node) {
  const type = String(node.type || '').toLowerCase();
  const base = {
    name: cleanName(node.name || node.server || 'node'),
    type,
    server: node.server || '',
    port: Number(node.port || 0) || node.port || '',
  };
  if (!base.server || !base.port) return null;
  if (type === 'ss') {
    base.cipher = node.sec || node.cipher || 'aes-256-gcm';
    base.password = node.password || '';
  } else if (type === 'vmess') {
    base.uuid = node.uuid || '';
    base.alterId = Number(node.alterId || 0);
    base.cipher = node.sec || 'auto';
  } else if (type === 'vless') {
    base.uuid = node.uuid || '';
    if (node.flow) base.flow = node.flow;
  } else if (type === 'trojan' || type === 'trojan-go') {
    base.password = node.password || '';
  } else if (type === 'hysteria2' || type === 'hy2') {
    base.type = 'hysteria2';
    base.password = node.password || '';
  } else if (type === 'tuic') {
    base.uuid = node.uuid || '';
    base.password = node.password || '';
  } else if (type === 'anytls') {
    base.password = node.password || '';
  } else if (!['socks5', 'socks'].includes(type)) {
    return null;
  }
  if (node.net) base.network = node.net;
  if (node.path) {
    if (String(node.net).toLowerCase() === 'grpc') base['grpc-opts'] = { 'grpc-service-name': node.path };
    else if (String(node.net).toLowerCase() === 'ws') base['ws-opts'] = { path: node.path };
    else base.path = node.path;
  }
  if (node.tls || node.tlsRaw || node.sni) {
    const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
    base.tls = tls === 'reality' ? true : (tls === 'tls' || tls === 'true');
    if (tls === 'reality') base['reality-opts'] = { 'public-key': node.pbk || '', 'short-id': node.sid || '' };
  }
  if (node.sni) base.servername = node.sni;
  return base;
}

function clashYamlFromNodes(nodes) {
  const proxies = [];
  for (const node of nodes) {
    const proxy = clashProxyFromNode(node);
    if (proxy) proxies.push(proxy);
  }
  if (!proxies.length) return '';
  const lines = ['proxies:'];
  for (const p of proxies) {
    const fields = [];
    for (const [k, v] of Object.entries(p)) {
      if (v === '' || v == null) continue;
      if (typeof v === 'object') fields.push(`${k}: ${JSON.stringify(v)}`);
      else fields.push(`${k}: ${yamlScalar(v)}`);
    }
    lines.push(`  - {${fields.join(', ')}}`);
  }
  return completeClashConfig(lines.join('\n') + '\n').body;
}

// sing-box 支持的 v2ray transport 白名单（其余类型，如 v2ray 的 xhttp，
// 会让内核 fatal「unknown transport type」拒绝整个配置 → 该节点从 sing-box 输出剔除）
const SB_TRANSPORT_OK = new Set(['http', 'ws', 'quic', 'grpc', 'httpupgrade']);
// 支持 / 强制 TLS 的 sing-box 协议（socks / shadowsocks 不接受 tls 字段；
// tuic / hysteria2 / anytls 协议强制 TLS）
const TLS_PROTOS = new Set(['vless', 'vmess', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'anytls']);
const TLS_REQUIRED = new Set(['hysteria', 'hysteria2', 'tuic', 'anytls']);
// uTLS 指纹合法集（sing-box）；reality 客户端内核强制要求 uTLS
const UTLS_FINGERPRINTS = new Set(['chrome', 'firefox', 'edge', 'safari', '360', 'qq', 'ios', 'android', 'random', 'randomized']);
function uTlsFingerprint(src) {
  const f = String((src && (src['client-fingerprint'] || src.fp || (src.utls && src.utls.fingerprint))) || '').toLowerCase();
  return UTLS_FINGERPRINTS.has(f) ? f : 'chrome';
}

function singboxOutboundFromNode(node) {
  const type = String(node.type || '').toLowerCase();
  // sing-box 协议类型名映射（ss→shadowsocks、hy2→hysteria2、socks5→socks…）
  const SB_TYPE = { hy2: 'hysteria2', ss: 'shadowsocks', socks5: 'socks', socks: 'socks', 'trojan-go': 'trojan' };
  const proto = SB_TYPE[type] || type;
  const ob = {
    tag: cleanName(node.name || node.server || 'node'),
    type: proto,
    server: node.server || '',
    server_port: Number(node.port || 0) || node.port || '',
  };
  if (!ob.server || !ob.server_port) return null;
  if (type === 'ss') {
    ob.method = node.sec || node.cipher || 'aes-256-gcm';
    ob.password = node.password || '';
  } else if (type === 'vmess' || type === 'vless') {
    ob.uuid = node.uuid || '';
  } else if (['trojan', 'trojan-go', 'hysteria2', 'hy2', 'tuic', 'anytls'].includes(type)) {
    ob.password = node.password || '';
    if (type === 'tuic') ob.uuid = node.uuid || '';
  } else if (!['socks5', 'socks'].includes(type)) {
    return null;
  }
  if (node.net) {
    const net = String(node.net).toLowerCase();
    // sing-box 没有 "tcp"/"raw"/"none" 这类 transport（TCP 为默认行为）——显式写会被
    // 内核 fatal 拒绝（unknown transport type: tcp）；"h2" 映射到 sing-box 的 "http"。
    if (net && net !== 'tcp' && net !== 'raw' && net !== 'none') {
      const sbNet = net === 'h2' ? 'http' : net;
      // 不支持的 transport（如 xhttp）→ 剔除该节点，避免整个配置被内核拒绝
      if (!SB_TRANSPORT_OK.has(sbNet)) return null;
      ob.transport = { type: sbNet };
      if (node.path) {
        if (net === 'grpc') ob.transport.service_name = node.path;
        else if (net === 'ws') ob.transport.path = node.path;
      }
      if (net === 'xhttp') {
        const xhttp = node['xhttp-opts'] || node.xhttp_opts || node.xhttp || {};
        ob.transport.path = xhttp.path || node.path || '/';
        if (xhttp.host || node.host) ob.transport.host = xhttp.host || node.host;
        if (xhttp.mode || node.xhttpMode) ob.transport.mode = xhttp.mode || node.xhttpMode;
      }
    }
  }
  // TLS：仅对支持 TLS 的协议生成（socks / shadowsocks 带 tls 字段会被内核 fatal 拒绝）；
  // tuic / hysteria2 / anytls 协议强制 TLS，源数据未标注时也要补上。
  // insecure ← skip-cert-verify（自签/域名不匹配的节点不跳过校验会连不上）。
  if (TLS_PROTOS.has(proto) && (node.tls || node.tlsRaw || node.sni || TLS_REQUIRED.has(proto))) {
    const skip = node['skip-cert-verify'] === true || node.skipCertVerify === true
      || node.insecure === true || node.insecure === 1 || node.insecure === '1'
      || node.allowInsecure === 1 || node.allowInsecure === '1'
      || node.allow_insecure === 1 || node.allow_insecure === '1';
    ob.tls = { enabled: true, insecure: !!skip };
    if (node.sni) ob.tls.server_name = node.sni;
    if (String(node.tlsRaw || node.tls).toLowerCase() === 'reality') {
      const rk = node.pbk || (node.reality && (node.reality['public-key'] || node.reality.publicKey)) || '';
      const rs = node.sid || (node.reality && (node.reality['short-id'] || node.reality.shortId)) || '';
      ob.tls.reality = { enabled: true, public_key: rk, short_id: rs };
      // reality 客户端内核强制要求 uTLS（缺了会被 fatal: uTLS is required）
      ob.tls.utls = { enabled: true, fingerprint: uTlsFingerprint(node) };
    }
  }
  // hysteria2 混淆（salamander）——漏掉这一项整条链路连不通
  if (proto === 'hysteria2' && node.obfs) {
    ob.obfs = { type: String(node.obfs).toLowerCase(), password: node['obfs-password'] || '' };
  }
  // tuic：拥塞控制 / UDP 转发模式
  if (proto === 'tuic') {
    if (node['congestion-controller']) ob.congestion_control = String(node['congestion-controller']).toLowerCase();
    if (node['udp-relay-mode']) ob.udp_relay_mode = String(node['udp-relay-mode']).toLowerCase();
  }
  // uuid 消毒（兜底，覆盖非本机解析的来源）：%XX 残留解码；tuic 的 "uuid:password" 组合拆开
  if (ob.uuid) {
    const oldU = String(ob.uuid);
    const oldP = ob.password != null ? String(ob.password) : '';
    let U = oldU; let P = oldP;
    try { U = decodeURIComponent(U); } catch {}
    try { P = decodeURIComponent(P); } catch {}
    if (proto === 'tuic' && U.includes(':')) {
      const i = U.indexOf(':');
      const seg2 = U.slice(i + 1);
      if (!P || P.includes(':') || oldP === oldU) P = seg2;   // password 同源组合/空 → 取后段
      U = U.slice(0, i);
    }
    ob.uuid = U;
    if (proto === 'tuic') ob.password = P;
  }
  return ob;
}

function egernTransport(node) {
  const net = String(node.net || node.network || '').toLowerCase();
  const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
  const secure = tls && tls !== 'none';
  const sni = node.sni || node.servername || '';
  const reality = tls === 'reality'
    ? { public_key: node.pbk || node.publicKey || '', short_id: node.sid || node.shortId || '' }
    : null;
  if (net === 'ws') {
    const opts = node['ws-opts'] || {};
    const headers = opts.headers || {};
    const inner = { path: opts.path || node.path || '/' };
    const host = headers.Host || headers.host || node.host || '';
    if (host) inner.headers = { Host: host };
    if (secure && sni) inner.sni = sni;
    return { [secure ? 'wss' : 'ws']: inner };
  }
  if (net === 'grpc') {
    const opts = node['grpc-opts'] || {};
    const inner = { service_name: opts['grpc-service-name'] || node.path || '' };
    if (secure && sni) inner.sni = sni;
    if (reality) inner.reality = reality;
    return { grpc: inner };
  }
  if (net === 'xhttp') {
    const opts = node['xhttp-opts'] || node.xhttp_opts || node.xhttp || {};
    const inner = { path: opts.path || node.path || '/' };
    const host = opts.host || node.host || '';
    if (host) inner.headers = { Host: host };
    if (opts.mode || node.xhttpMode) inner.mode = opts.mode || node.xhttpMode;
    if (secure && sni) inner.sni = sni;
    if (reality) inner.reality = reality;
    return { xhttp: inner };
  }
  if (net === 'h2' || net === 'http') {
    const opts = node['h2-opts'] || node['http-opts'] || {};
    const picked = opts.path || node.path || '/';
    const path = Array.isArray(picked) ? (picked[0] || '/') : picked;
    const inner = { path };
    if (secure && sni) inner.sni = sni;
    return { [net === 'h2' ? 'http2' : 'http1']: inner };
  }
  if (secure) {
    const inner = {};
    if (sni) inner.sni = sni;
    if (reality) inner.reality = reality;
    const skip = node.skipCertVerify ?? node['skip-cert-verify'];
    if (skip != null) inner.skip_tls_verify = !!skip;
    return { tls: inner };
  }
  return null;
}

function egernProxyFromNode(node) {
  const rawType = String(node.type || '').toLowerCase();
  const type = rawType === 'hy2' ? 'hysteria2' : rawType;
  const name = cleanName(node.name || node.server || 'node');
  const server = node.server || '';
  const port = Number(node.port || 0) || node.port || '';
  if (!server || !port || ['temp', 'unknown'].includes(type)) return null;
  const cfg = { name, server, port };
  let kind = '';
  if (type === 'ss') {
    let cipher = node.sec || node.cipher || node.method || 'aes-256-gcm';
    if (cipher === 'chacha20-ietf-poly1305') cipher = 'chacha20-poly1305';
    cfg.method = cipher;
    cfg.password = node.password || '';
    cfg.udp_relay = true;
    kind = 'shadowsocks';
  } else if (type === 'vmess') {
    cfg.user_id = node.uuid || '';
    cfg.security = node.sec || node.cipher || 'auto';
    cfg.udp_relay = true;
    const transport = egernTransport(node);
    if (transport) cfg.transport = transport;
    kind = 'vmess';
  } else if (type === 'vless') {
    cfg.user_id = node.uuid || '';
    cfg.udp_relay = true;
    if (node.flow) cfg.flow = node.flow;
    const transport = egernTransport(node);
    if (transport) cfg.transport = transport;
    kind = 'vless';
  } else if (type === 'trojan' || type === 'trojan-go') {
    cfg.password = node.password || '';
    cfg.udp_relay = true;
    cfg.sni = node.sni || node.servername || server;
    const skip = node.skipCertVerify ?? node['skip-cert-verify'];
    if (skip != null) cfg.skip_tls_verify = !!skip;
    if (String(node.net || '').toLowerCase() === 'ws') {
      const opts = node['ws-opts'] || {};
      const ws = { path: opts.path || node.path || '/' };
      const host = opts.headers?.Host || opts.headers?.host || node.host || '';
      if (host) ws.host = host;
      cfg.websocket = ws;
    }
    kind = 'trojan';
  } else if (type === 'hysteria2') {
    cfg.auth = node.password || '';
    cfg.sni = node.sni || node.servername || server;
    if (node.obfs) cfg.obfs = node.obfs;
    const obfsPassword = node.obfsPassword ?? node['obfs-password'];
    if (obfsPassword) cfg.obfs_password = obfsPassword;
    const skip = node.skipCertVerify ?? node['skip-cert-verify'];
    if (skip != null) cfg.skip_tls_verify = !!skip;
    kind = 'hysteria2';
  } else if (type === 'tuic') {
    cfg.uuid = node.uuid || '';
    cfg.password = node.password || '';
    cfg.udp_relay_mode = 'native';
    cfg.alpn = ['h3'];
    cfg.sni = node.sni || node.servername || server;
    const skip = node.skipCertVerify ?? node['skip-cert-verify'];
    if (skip != null) cfg.skip_tls_verify = !!skip;
    kind = 'tuic';
  } else if (type === 'anytls') {
    cfg.password = node.password || '';
    cfg.sni = node.sni || node.servername || server;
    cfg.udp_relay = true;
    const skip = node.skipCertVerify ?? node['skip-cert-verify'];
    if (skip != null) cfg.skip_tls_verify = !!skip;
    kind = 'anytls';
  } else if (type === 'socks5' || type === 'socks') {
    cfg.username = node.username || node.user || '';
    cfg.password = node.password || '';
    cfg.udp_relay = true;
    kind = 'socks5';
  } else {
    return null;
  }
  return { kind, cfg };
}

function egernStr(value) {
  const s = String(value == null ? '' : value);
  if (s && /^[A-Za-z0-9_\u4e00-\u9fff./@+-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

function egernScalar(key, value, indent = 6) {
  const pad = ' '.repeat(indent);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const lines = [`${pad}${key}:`];
    for (const [k, v] of Object.entries(value)) lines.push(...egernScalar(k, v, indent + 2));
    return lines;
  }
  if (Array.isArray(value)) {
    const lines = [`${pad}${key}:`];
    for (const item of value) {
      lines.push(`${pad}  - ${typeof item === 'string' ? egernStr(item) : item}`);
    }
    return lines;
  }
  if (typeof value === 'boolean') return [`${pad}${key}: ${value ? 'true' : 'false'}`];
  if (typeof value === 'number') return [`${pad}${key}: ${value}`];
  if (value == null) return [];
  return [`${pad}${key}: ${egernStr(value)}`];
}

function egernYamlFromNodes(nodes) {
  const proxies = [];
  for (const node of nodes) {
    const proxy = egernProxyFromNode(node);
    if (proxy) proxies.push(proxy);
  }
  if (!proxies.length) return '';
  const usedNames = new Map();
  for (const proxy of proxies) {
    const base = proxy.cfg.name;
    const seen = (usedNames.get(base) || 0) + 1;
    usedNames.set(base, seen);
    if (seen > 1) proxy.cfg.name = `${base} #${seen}`;
  }
  const names = proxies.map((proxy) => proxy.cfg.name);
  const lines = ['proxies:'];
  for (const { kind, cfg } of proxies) {
    lines.push(`  - ${kind}:`);
    for (const [key, value] of Object.entries(cfg)) lines.push(...egernScalar(key, value, 6));
  }
  lines.push('', 'policy_groups:');
  lines.push('  - select:');
  lines.push('      name: 🚀 节点选择');
  lines.push('      policies:');
  for (const name of names) lines.push(`        - ${egernStr(name)}`);
  lines.push('      icon: globe');
  lines.push('  - auto_test:');
  lines.push('      name: ♻️ 自动选择');
  lines.push('      policies:');
  for (const name of names) lines.push(`        - ${egernStr(name)}`);
  lines.push('      interval: 300');
  lines.push('      tolerance: 50');
  lines.push('', 'rules:');
  lines.push('  - geoip:');
  lines.push('      match: CN');
  lines.push('      policy: DIRECT');
  lines.push('  - default:');
  lines.push('      policy: 🚀 节点选择');
  return lines.join('\n') + '\n';
}

// Surge / Loon / Quantumult X line generation. These clients cannot consume
// Clash YAML, and asking Sub-Store to translate a large aggregate can leave the
// request in the 202 warming path. Generate the client-native node lines here
// and let completeProxyConfig() add the required sections.
function legacyProxyLinesFromNodes(nodes, target) {
  const tkey = String(target || '').toLowerCase();
  const isQX = tkey === 'qx';
  const lines = [];
  const used = new Map();
  for (const node of nodes) {
    const type = String(node.type || '').toLowerCase();
    const server = String(node.server || '').trim();
    const port = Number(node.port || 0);
    if (!server || !port) continue;
    const baseName = cleanName(node.name || `${type}-${server}`) || `${type}-${server}`;
    const seen = (used.get(baseName) || 0) + 1;
    used.set(baseName, seen);
    const name = seen > 1 ? `${baseName} #${seen}` : baseName;
    const net = String(node.net || node.network || 'tcp').toLowerCase();
    const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
    const sni = node.sni || node.servername || node.host || server;

    if (isQX) {
      let line = '';
      if (type === 'ss') {
        const method = node.cipher || node.sec || 'aes-256-gcm';
        line = `shadowsocks=${server}:${port}, method=${method}, password=${node.password || ''}, tag=${name}`;
      } else if (type === 'vmess') {
        line = `vmess=${server}:${port}, method=chacha20-ietf-poly1305, password=${node.uuid || ''}, tag=${name}`;
        if (tls === 'tls' || tls === 'true' || node.tls === true) line += ', obfs=over-tls';
        if (sni) line += `, tls-host=${sni}`;
      } else if (type === 'vless') {
        line = `vless=${server}:${port}, method=none, password=${node.uuid || ''}, tag=${name}`;
        if (tls === 'tls' || tls === 'true' || node.tls === true) line += ', obfs=over-tls';
        if (tls === 'reality') line += ', obfs=over-tls';
        if (sni) line += `, tls-host=${sni}`;
      } else if (type === 'trojan' || type === 'trojan-go') {
        line = `trojan=${server}:${port}, password=${node.password || ''}, over-tls=true, tls-host=${sni}, tag=${name}`;
      } else if (type === 'hysteria2' || type === 'hy2') {
        line = `hysteria2=${server}:${port}, password=${node.password || ''}, tag=${name}`;
      } else if (type === 'tuic') {
        line = `tuic=${server}:${port}, token=${node.password || ''}, tag=${name}`;
      } else if (type === 'anytls') {
        line = `anytls=${server}:${port}, password=${node.password || ''}, tag=${name}`;
      }
      if (net === 'ws' && line) line += `, obfs=ws, obfs-uri=${node.path || '/'}, obfs-host=${node.host || sni}`;
      if (net === 'grpc' && line) line += `, obfs=grpc, obfs-uri=${node.path || ''}`;
      if (line) lines.push(line);
      continue;
    }

    let line = '';
    if (type === 'ss') {
      line = `${name} = ss, ${server}, ${port}, encrypt-method=${node.cipher || node.sec || 'aes-256-gcm'}, password=${node.password || ''}`;
    } else if (type === 'vmess') {
      line = `${name} = vmess, ${server}, ${port}, username=${node.uuid || ''}, tls=${tls === 'tls' || tls === 'true' || node.tls === true}`;
      if (sni) line += `, sni=${sni}`;
    } else if (type === 'vless') {
      line = `${name} = vless, ${server}, ${port}, username=${node.uuid || ''}, tls=${tls === 'tls' || tls === 'true' || tls === 'reality' || node.tls === true}`;
      if (sni) line += `, sni=${sni}`;
      if (tls === 'reality') {
        if (node.pbk) line += `, reality-public-key=${node.pbk}`;
        if (node.sid) line += `, reality-short-id=${node.sid}`;
      }
    } else if (type === 'trojan' || type === 'trojan-go') {
      line = `${name} = trojan, ${server}, ${port}, password=${node.password || ''}, sni=${sni}`;
    } else if (type === 'hysteria2' || type === 'hy2') {
      line = `${name} = hysteria2, ${server}, ${port}, password=${node.password || ''}, sni=${sni}`;
    } else if (type === 'tuic') {
      line = `${name} = tuic, ${server}, ${port}, token=${node.password || ''}, sni=${sni}`;
    } else if (type === 'anytls') {
      line = `${name} = anytls, ${server}, ${port}, password=${node.password || ''}, sni=${sni}`;
    }
    if (net === 'ws' && line) line += `, ws=true, ws-path=${node.path || '/'}, ws-headers=Host:${node.host || sni}`;
    if (net === 'grpc' && line) line += `, grpc=true, grpc-service-name=${node.path || ''}`;
    if (line) lines.push(line);
  }
  return lines;
}

async function collectAggregateUris(entry) {
  const cacheKey = String(entry.cid);
  const cached = aggUrisCache.get(cacheKey);
  if (cached && Date.now() - cached.ts <= AGG_URIS_TTL_MS) {
    return Array.isArray(cached) ? { uris: cached, nodes: [] } : cached;
  }

  const uris = [];
  const nodes = [];
  const seen = new Set();
  const seenNodes = new Set();
  const subs = subsOf(entry.cid);
  const results = await mapPool(subs, AGG_SOURCE_CONC, async (sub) => {
    let got = [];
    let parsed = [];
    if (sub.bundle && sub.nodes?.length) {
      parsed = parseNodes(sub.nodes.join('\n'));
      return { got: sub.nodes, parsed };
    }
    if (sub.flow?.raw) {
      parsed = parseNodes(sub.flow.raw);
      got = bodyToUris(sub.flow.raw);
    }
    if (!got.length && sub.url) {
      try {
        const r = await fetch(sub.url, {
          headers: { 'user-agent': SUB_UA },
          signal: AbortSignal.timeout(AGG_SOURCE_TIMEOUT_MS),
        });
        if (r.ok) {
          const raw = await r.text();
          parsed = parseNodes(raw);
          got = bodyToUris(raw);
        }
      } catch {}
    }
    if (!got.length) got = await fetchUrisForSub(sub, AGG_SOURCE_TIMEOUT_MS);
    return { got, parsed };
  });
  for (const result of results) {
    for (const uri of result.got || []) {
      if (isFakeUri(uri)) continue;
      const key = uriKey(uri);
      if (seen.has(key)) continue;
      seen.add(key);
      uris.push(uri);
    }
    for (const node of result.parsed || []) {
      if (isFakeNode(node)) continue;
      const key = proxyIdentity(node);
      if (key && seenNodes.has(key)) continue;
      if (key) seenNodes.add(key);
      nodes.push(node);
    }
  }
  aggUrisCache.set(cacheKey, { ts: Date.now(), uris, nodes });
  return { uris, nodes };
}

async function buildLocalAggregateBody(entry, target) {
  const collected = await collectAggregateUris(entry);
  const uris = collected.uris;
  let nodes = collected.nodes;
  if (!uris.length && !nodes.length) return { body: '', count: 0 };
  const tkey = String(target || '').toLowerCase();
  if (tkey === 'v2ray' || tkey === 'v2' || tkey === 'uri' || tkey === 'v2rayn' || tkey === 'shadowrocket') {
    return { body: Buffer.from(uris.join('\n')).toString('base64'), count: uris.length };
  }
  if (!nodes.length) nodes = parseNodes(uris.join('\n'));
  const isSingbox = tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey);
  const isClash = CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey);
  if (isSingbox || isClash) {
    const seen = new Set();
    nodes = nodes.filter((node) => {
      const key = proxyIdentity(node);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (isSingbox) {
    const outbounds = nodes.map(singboxOutboundFromNode).filter(Boolean);
    if (!outbounds.length) return { body: '', count: 0 };
    return { body: completeSingboxConfig(JSON.stringify({ outbounds }, null, 2)), count: outbounds.length };
  }
  if (isClash) {
    return { body: clashYamlFromNodes(nodes), count: nodes.length };
  }
  // Egern / Surge 族 / Loon / QX 的聚合输出以前未走本地生成，导致冷请求
  // 永远返回 202 warming。这里把已清洗的节点先转成 Clash 源，再交给
  // Sub-Store 的对应 producer；Egern 由本机直接生成，规避其 producer
  // 对部分正常协议误判为空结果的问题。Surge 族继续走本机段落补全。
  if (tkey === 'egern') {
    const body = egernYamlFromNodes(nodes);
    if (!body) return { body: '', count: 0 };
    return { body, count: nodes.length };
  }
  if (PROXY_SECTION_TARGETS[tkey]) {
    const lines = legacyProxyLinesFromNodes(nodes, target);
    if (!lines.length) return { body: '', count: 0 };
    const done = completeProxyConfig(lines.join('\n'), target, { selfUrl: clientLink(entry, target) });
    return { body: done.body, count: done.count || lines.length };
  }
  return { body: '', count: 0 };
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

async function ensureCollection(cid) {
  const name = `tg${cid}-all`;
  const subs = subsOf(cid).map(s => s.name);
  if (!subs.length) return name;
  const current = await ssJson('/api/collections');
  const found = (current?.data || []).find((item) => item?.name === name);
  const currentSubs = Array.isArray(found?.subscriptions) ? found.subscriptions : [];
  if (found && currentSubs.length === subs.length && currentSubs.every((x, i) => x === subs[i])) {
    return name;
  }
  if (found) await ssJson(`/api/collection/${encodeURIComponent(name)}`, { method: 'DELETE' });
  await ssJson('/api/collections', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name, type: 'remote', subscriptions: subs, ignoreFailedRemoteSub: true,
    }),
  });
  return name;
}

function shortCode() {
  // 2026-10-04 安全修复：Math.random 可预测 → crypto 随机，8 字符 ≈ 48bit
  return randomBytes(6).toString('base64url');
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
  do { c = randomBytes(6).toString('base64url'); } while (taken(c));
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
// 把「已消毒的源站内容」推给 Sub-Store，按其转换器输出目标格式。
// 用于私有协议订阅：Sub-Store 原始解析会丢弃这些节点（所有 target 都拿不到内容），
// 但把 x365→vless 归一化后的内容重新注册成临时订阅，就能走正常转换流程。
async function convertViaSource(entry, target, rawContent) {
  const tmpName = `__conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  try {
    // 1) 注册为本地内容型订阅
    const reg = await ssJson('/api/subs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: tmpName, source: 'local', content: rawContent }),
    });
    if (reg?.status && reg.status !== 'success') return '';
    // 2) 等它解析完成（本地订阅是同步的，留一点余量）
    const r = await fetch(`${PUBLIC_BASE || SS}/download/${encodeURIComponent(tmpName)}/${encodeURIComponent(target)}`, {
      headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) return '';
    const body = await r.text();
    return body && body.length > 50 ? body : '';
  } catch {
    return '';
  } finally {
    // 3) 清理临时订阅（无论成功失败都要删，避免堆积）
    ssJson(`/api/sub/${encodeURIComponent(tmpName)}`, { method: 'DELETE' }).catch(() => {});
  }
}

const PRIVATE_TYPE_MAP = { x365: 'vless' };
// 私有 type 消毒（后处理）：源站原文可能带私有 type，内核不认会拒绝加载整个配置
// （报 `unsupport proxy type: x365`）→ 表现为"导入后不能用"。
function sanitizePrivateTypes(body) {
  const text = String(body || '');
  if (!text) return text;
  const keys = Object.keys(PRIVATE_TYPE_MAP);
  if (!keys.some(k => text.includes(k))) return text;      // 快速路径
  let out = text;
  for (const [priv, std] of Object.entries(PRIVATE_TYPE_MAP)) {
    // YAML 写法：type: x365  /  type: "x365"
    out = out.replace(new RegExp(`(\\btype\\s*:\\s*["']?)${priv}(["']?)`, 'g'), `$1${std}$2`);
    // JSON 写法："type":"x365"
    out = out.replace(new RegExp(`("type"\\s*:\\s*")${priv}(")`, 'g'), `$1${std}$2`);
  }
  return out;
}
// 检测「转换后为空」的配置：客户端不支持订阅里的协议时（Surfboard/Surge 不支持
// VLESS/SSR），Sub-Store 会把节点全部过滤，输出只剩段落头。
// 这类配置导入后表现为"0 个节点"，必须显式提示而不是静默回退。
function isEmptyProxyConfig(body, tkey) {
  const text = String(body || '');
  if (!text.trim()) return { empty: true, reason: 'empty-body' };
  const sec = PROXY_SECTION_TARGETS[String(tkey).toLowerCase()];
  if (!sec) return { empty: false };
  const re = new RegExp(`^\\[${sec.head}\\]\\s*$`, 'm');
  if (!re.test(text)) return { empty: true, reason: 'no-section' };
  // ⚠️ 段落头的判定必须严格：节点名可能以 `[` 开头（如 `[69云] ✨ xxx=ss,...`），
  //    用 `/^\[/` 会把节点行误当成下一段，导致节点区被截断成空 → 误报"不支持"。
  //    真正的段落头形如 `[Proxy]` / `[Rule]`，不含 `=`。
  const idx = text.search(re);
  const after = text.slice(idx + sec.head.length + 2);
  const nextSecMatch = after.match(/^\[[A-Za-z][A-Za-z0-9 _-]*\]\s*$/m);
  const seg = nextSecMatch && nextSecMatch.index > 0 ? after.slice(0, nextSecMatch.index) : after;
  const nodeLines = seg.split('\n').filter(l => {
    const t = l.trim();
    if (!t || t.startsWith('#') || t.startsWith(';') || t.startsWith('//')) return false;
    // Only count actual node declarations. Policy groups and section headers
    // must not make an empty proxy section look populated.
    if (/^\[[^\]]+\]$/.test(t)) return false;
    if (/^(?:DIRECT|REJECT|FINAL|GEOIP|DOMAIN|IP-CIDR|USER-AGENT|PROCESS-NAME)\b/i.test(t)) return false;
    return /(?:=|\b(?:ss|vmess|vless|trojan|hysteria2?|tuic|anytls|socks5?)\b)/i.test(t);
  });
  return { empty: nodeLines.length === 0, reason: `nodes=${nodeLines.length}` };
}
async function rawClashFallback(entry) {
  try {
    const info = await ssJson(`/api/sub/${encodeURIComponent(entry.name)}`);
    const srcUrl = info?.data?.url;
    if (!srcUrl) return null;
    const srcUa = info?.data?.ua || SUB_UA;
    const r = await fetch(srcUrl, { headers: { 'user-agent': srcUa }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    let text = await r.text();
    text = sanitizePrivateTypes(text);
    if (!/^\s*proxies\s*:/m.test(text)) return null;
    return text;
  } catch { return null; }
}

function uriQuery(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === '' || value === 0 || value === false) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value === true ? '1' : String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

function uriTransportParams(node) {
  const net = String(node.net || node.network || 'tcp').toLowerCase();
  const out = { type: net };
  if (net === 'ws') {
    const ws = node['ws-opts'] || node.ws_opts || {};
    if (ws.path || node.path) out.path = ws.path || node.path;
    const headers = ws.headers || {};
    const host = headers.Host || headers.host || node.host;
    if (host) out.host = host;
  }
  if (net === 'grpc') {
    const grpc = node['grpc-opts'] || node.grpc_opts || {};
    const service = grpc['grpc-service-name'] || node.path;
    if (service) out.serviceName = service;
  }
  if (net === 'xhttp') {
    const xhttp = node['xhttp-opts'] || node.xhttp_opts || node.xhttp || {};
    if (xhttp.path || node.path) out.path = xhttp.path || node.path;
    if (xhttp.host || node.host) out.host = xhttp.host || node.host;
    if (xhttp.mode || node.xhttpMode) out.mode = xhttp.mode || node.xhttpMode;
  }
  return out;
}

// Rebuild a share URI from a parsed Clash/sing-box node.  This mirrors the
// Python renderer so the fallback path never depends on a second network call.
function uriFromNode(node) {
  if (!node || typeof node !== 'object') return '';
  const type = String(node.type || '').toLowerCase();
  const server = node.server || '';
  const port = node.port || node.server_port || '';
  if (!server || !port) return '';
  const name = cleanName(node.name || server);
  const tag = name ? `#${encodeURIComponent(name)}` : '';

  if (type === 'vless') {
    const reality = node['reality-opts'] || node.reality_opts || {};
    const security = reality['public-key'] ? 'reality' : (node.tls || node.tlsRaw ? 'tls' : 'none');
    const params = {
      encryption: 'none',
      security,
      flow: node.flow,
      sni: node.servername || node.sni,
      fp: node['client-fingerprint'] || node.client_fingerprint,
      pbk: reality['public-key'],
      sid: reality['short-id'],
      alpn: Array.isArray(node.alpn) ? node.alpn.join(',') : node.alpn,
      ...uriTransportParams(node),
    };
    return `vless://${node.uuid || ''}@${server}:${port}${uriQuery(params)}${tag}`;
  }

  if (type === 'vmess') {
    const transport = uriTransportParams(node);
    const payload = {
      v: '2',
      ps: name,
      add: server,
      port,
      id: node.uuid || '',
      aid: node.alterId || 0,
      scy: node.cipher || node.sec || 'auto',
      net: transport.type || 'tcp',
      type: 'none',
      host: transport.host || '',
      path: transport.path || '',
      tls: node.tls || node.tlsRaw ? 'tls' : '',
      sni: node.servername || node.sni || '',
    };
    return `vmess://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
  }

  if (type === 'trojan' || type === 'trojan-go') {
    const params = {
      security: node.tls === false ? 'none' : 'tls',
      sni: node.sni || node.servername,
      allowInsecure: node['skip-cert-verify'] || node.skipCertVerify ? 1 : null,
      alpn: Array.isArray(node.alpn) ? node.alpn.join(',') : node.alpn,
      ...uriTransportParams(node),
    };
    return `trojan://${encodeURIComponent(node.password || '')}@${server}:${port}${uriQuery(params)}${tag}`;
  }

  if (type === 'ss') {
    const method = node.cipher || node.sec || 'aes-256-gcm';
    const password = node.password || '';
    const userinfo = Buffer.from(`${method}:${password}`, 'utf8').toString('base64');
    return `ss://${userinfo}@${server}:${port}${tag}`;
  }

  if (type === 'hysteria2' || type === 'hy2') {
    const params = {
      sni: node.sni || node.servername,
      insecure: node['skip-cert-verify'] || node.skipCertVerify ? 1 : null,
      obfs: node.obfs,
      'obfs-password': node['obfs-password'] || node.obfsPassword,
      alpn: Array.isArray(node.alpn) ? node.alpn.join(',') : node.alpn,
    };
    const auth = node.password || node.auth || '';
    return `hysteria2://${encodeURIComponent(auth)}@${server}:${port}${uriQuery(params)}${tag}`;
  }

  if (type === 'tuic') {
    const params = {
      sni: node.sni || node.servername,
      alpn: Array.isArray(node.alpn) ? node.alpn.join(',') : node.alpn,
      congestion_control: node['congestion-controller'],
      udp_relay_mode: node['udp-relay-mode'],
      allow_insecure: node['skip-cert-verify'] || node.skipCertVerify ? 1 : null,
    };
    return `tuic://${node.uuid || ''}:${encodeURIComponent(node.password || '')}@${server}:${port}${uriQuery(params)}${tag}`;
  }

  if (type === 'anytls') {
    const params = {
      sni: node.sni || node.servername,
      insecure: node['skip-cert-verify'] || node.skipCertVerify ? 1 : null,
    };
    return `anytls://${encodeURIComponent(node.password || '')}@${server}:${port}${uriQuery(params)}${tag}`;
  }

  if (type === 'socks5' || type === 'socks') {
    return `socks5://${server}:${port}${tag}`;
  }

  return '';
}

// 远程源的节点正文 -> 标准 URI 列表。解析失败时再直接扫描原文，兼容 Base64。
function urisFromClashText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const parsed = parseNodes(raw).map(uriFromNode).filter(Boolean);
  if (parsed.length) return parsed;
  return bodyToUris(raw);
}

// 源站能提供 Clash 节点、但 Sub-Store 的 URI/sing-box producer 报错时使用。
// 返回空数组表示没有可靠源内容，调用方仍走原来的 500/错误提示。
async function rawNodeFallback(entry) {
  const cacheKey = String(entry?.code || entry?.name || '').trim();
  const cached = cacheKey ? rawNodeCache.get(cacheKey) : null;
  if (cached && Date.now() - cached.ts <= RAW_NODE_CACHE_TTL_MS) {
    return cached.value;
  }

  // 优先直连源站。此前这里先请求本机 /d/ClashMeta，再回退 Sub-Store：
  // 当其它格式 producer 失败时，这条路径会再次穿过 Sub-Store，导致明明能
  // 解析的源站节点最终仍拿不到内容。源站 Clash 正文是各格式本地生成的
  // 唯一稳定输入，失败时才由 Sub-Store 兜底。
  let raw = await rawClashFallback(entry);
  let uris = [];
  if (!raw || !parseNodes(raw).length) {
    try {
      const r = await fetch(dlLink(entry, 'ClashMeta'), {
        headers: { 'user-agent': SUB_UA },
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) {
        const body = await r.text();
        if (/^\s*proxies\s*:/m.test(body)) raw = body;
      }
    } catch {}
  }
  if (!raw || !parseNodes(raw).length) {
    // Some providers return a Base64 URI list even when a Clash client asks
    // for a subscription. Accept that shape as a first-class source so the
    // legacy Surge/Loon/QX builders can still produce a complete config.
    try {
      const info = await ssJson(`/api/sub/${encodeURIComponent(entry.name)}`);
      const srcUrl = info?.data?.url;
      const srcUa = info?.data?.ua || SUB_UA;
      if (srcUrl) {
        const r = await fetch(srcUrl, {
          headers: { 'user-agent': srcUa },
          signal: AbortSignal.timeout(30000),
        });
        if (r.ok) {
          const body = await r.text();
          uris = bodyToUris(body);
          if (uris.length) raw = body;
        }
      }
    } catch {}
  }
  if (!raw && !uris.length) return { raw: '', uris: [], nodes: [] };
  const nodes = raw ? parseNodes(raw) : parseNodes(uris.join('\n'));
  if (!uris.length) uris = nodes.map(uriFromNode).filter(Boolean);
  if (!uris.length) uris = urisFromClashText(raw);
  const value = {
    raw,
    nodes,
    uris,
  };
  if (cacheKey && (value.nodes.length || value.uris.length)) {
    rawNodeCache.set(cacheKey, { ts: Date.now(), value });
  }
  return value;
}

// 源站 Clash 正文 → 任意目标格式。用于 Sub-Store 的实时 producer 对
// VLESS/Hysteria2/Reality 等节点返回 500，但源站本身仍可正常下载的情况。
// 返回 null 表示无法从源站构建，调用方继续走原有 Sub-Store 路径。
async function buildFromSourceNodes(entry, target) {
  let fallback = await rawNodeFallback(entry);
  let nodes = fallback.nodes;
  // Last-resort source read: Sub-Store may be rate-limited even though the
  // original source URL is reachable. Read that URL directly and parse both
  // Clash YAML and Base64 URI lists before giving up.
  if (!nodes.length) {
    try {
      const info = await ssJson(`/api/sub/${encodeURIComponent(entry.name)}`);
      const srcUrl = info?.data?.url;
      const srcUa = info?.data?.ua || SUB_UA;
      if (srcUrl) {
        const r = await fetch(srcUrl, {
          headers: { 'user-agent': srcUa },
          signal: AbortSignal.timeout(30000),
        });
        if (r.ok) {
          const body = await r.text();
          const parsed = parseNodes(body);
          if (parsed.length) {
            fallback = {
              raw: body,
              nodes: parsed,
              uris: bodyToUris(body).length ? bodyToUris(body) : parsed.map(uriFromNode).filter(Boolean),
            };
            nodes = parsed;
          }
        }
      }
    } catch {}
  }
  if (!nodes.length) return null;
  const tkey = String(target || '').toLowerCase();
  if (tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2' || tkey === 'shadowrocket') {
    const uris = fallback.uris;
    if (!uris.length) return null;
    return {
      body: Buffer.from(uris.join('\n')).toString('base64'),
      added: true,
      count: uris.length,
      dup: 0,
    };
  }
  if (tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey)) {
    const outbounds = nodes.map(singboxOutboundFromNode).filter(Boolean);
    if (!outbounds.length) return null;
    return {
      body: completeSingboxConfig(JSON.stringify({ outbounds }, null, 2)),
      added: true,
      count: outbounds.length,
      dup: 0,
    };
  }
  if (tkey === 'egern') {
    const body = egernYamlFromNodes(nodes);
    return body ? { body, added: true, count: nodes.length, dup: 0 } : null;
  }
  if (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
    const body = clashYamlFromNodes(nodes);
    return body ? { body, added: true, count: nodes.length, dup: 0 } : null;
  }
  if (PROXY_SECTION_TARGETS[tkey]) {
    const lines = legacyProxyLinesFromNodes(nodes, target);
    if (!lines.length) return null;
    const done = completeProxyConfig(lines.join('\n'), target, {
      selfUrl: clientLink(entry, target),
    });
    return String(done.body || '').trim()
      ? { body: done.body, added: true, count: done.count || lines.length, dup: done.dup || 0 }
      : null;
  }
  return null;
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
// 从 "- {…}" flow 行体里提取 name：引号/转义正确解码；带左边界避免误配 servername 之类。
function flowEntryName(body) {
  const s = String(body || '');
  try {
    const j = JSON.parse(s.replace(/,\s*\}\s*$/, '}'));
    if (j && typeof j.name === 'string' && j.name) return j.name;
  } catch {}
  const dec = (t) => { try { return JSON.parse(`"${t}"`); } catch { return t; } };
  let m = s.match(/(?:^|[,{])\s*"name"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) return dec(m[1]);
  m = s.match(/(?:^|[,{])\s*'name'\s*:\s*'([^']*)'/);
  if (m) return m[1];
  m = s.match(/(?:^|[,{])\s*name\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) return dec(m[1]);
  m = s.match(/(?:^|[,{])\s*name\s*:\s*'([^']*)'/);
  if (m) return m[1];
  m = s.match(/(?:^|[,{])\s*name\s*:\s*([^,}]+)/);
  if (m) return yval(m[1]);
  return '';
}

// 只替换 flow 行里 name 的值段（保留其余字段），写回用 JSON 字符串（引号+转义），
// 保证对「名字含引号/#/零宽字符」的行输出仍是合法 YAML/JSON。
function flowRewriteName(body, newName) {
  const s = String(body || '');
  const enc = JSON.stringify(String(newName));
  let out = s.replace(/((?:^|[,{])\s*"name"\s*:\s*)"(?:[^"\\]|\\.)*"/, (x, a) => a + enc);
  if (out !== s) return out;
  out = s.replace(/((?:^|[,{])\s*'name'\s*:\s*)'[^']*'/, (x, a) => a + enc);
  if (out !== s) return out;
  out = s.replace(/((?:^|[,{])\s*name\s*:)\s*"(?:[^"\\]|\\.)*"/, (x, a) => a + ' ' + enc);
  if (out !== s) return out;
  out = s.replace(/((?:^|[,{])\s*name\s*:)\s*'[^']*'/, (x, a) => a + ' ' + enc);
  if (out !== s) return out;
  out = s.replace(/((?:^|[,{])\s*name\s*:)\s*[^,}]+/, (x, a) => a + ' ' + enc);
  if (out !== s) return out;
  return s;
}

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
      name = flowEntryName(body);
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
      raw = flowEntryName(body);
    } else {
      const mm = body.match(/^name\s*:\s*(.*)$/);
      if (mm) raw = yval(mm[1]);
    }
    const nm = cleanName(raw);
    if (!nm) return line;
    // 占位节点（到期时间/剩余流量）直接剔除，不进策略组也不进配置
    if (isPlaceholderNode(nm)) return null;
    const n = (used.get(nm) || 0) + 1;
    used.set(nm, n);
    // 两种情况都要回写名字：
    //  1) 原名含零宽字符 → 策略组引用清洗后的名字，但节点还是原名，Clash 会报 not found 拒绝加载
    //  2) 重名 → Clash 直接 fatal "duplicate name"
    if (n === 1 && nm === raw) {
      names.push(nm);
      // 名字无需变化的行也做一次「flow 形态小修」：name:"X"（冒号后无空格）
      // 在 YAML 流式映射里是歧义写法，统一补空格；无变化则原样返回。
      if (body.startsWith('{')) {
        const fixedPeace = flowRewriteName(body, nm);
        if (fixedPeace !== body) return line.replace(body, () => fixedPeace);
      }
      return line;
    }
    const nn = n > 1 ? `${nm} #${n}` : nm;
    if (n > 1) dup++;
    names.push(nn);
    if (body.startsWith('{')) {
      const fixed = flowRewriteName(body, nn);
      if (fixed === body) return line;
      return line.replace(body, () => fixed);
    }
    return line.replace(/^(\s*(?:-\s*)?name\s*:\s*).*$/, (s, a) => a + JSON.stringify(nn));
  }).filter((x) => x !== null).join('\n');

  // 没有任何节点时不做补全（避免生成空策略组）
  if (!names.length) return { body: text, added: false, dup: 0 };
  const q = (s) => JSON.stringify(String(s));
  // headEnd 落在 "proxies:" 之后，newSection 以换行开头，这里保留它
  const out = [text.slice(0, headEnd) + newSection];
  const outLines = [];
  outLines.push('proxy-groups:');
  // ── 三层策略组结构 ──
  //   第一层 主控：节点选择 / 自动选择 / 延迟最低
  //   第二层 地区：🇭🇰 香港节点 / 🇺🇸 美国节点 …（按订阅实际地区动态生成）
  //   第三层 用途：AI 服务 / 国外媒体 / Telegram / 漏网之鱼
  // 好处：用途组指向地区组而不是堆几百个节点，改一处全局生效；
  //       AI 组可排除被 OpenAI 屏蔽的地区（香港等），避免选中后报「地区不支持」。
  const regionGroups = buildRegionGroups(names);
  const regionNames = regionGroups.map((g) => `${g.flag} ${g.cn}节点`);
  const hasRegions = regionGroups.length > 0;

  // 第一层：主控组
  outLines.push('  - name: 🚀 节点选择');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  outLines.push('      - ♻️ 自动选择');
  if (hasRegions) outLines.push('      - ⚡ 延迟最低');
  for (const rn of regionNames) outLines.push(`      - ${rn}`);
  outLines.push('      - DIRECT');
  if (!hasRegions) for (const n of names) outLines.push(`      - ${q(n)}`);

  outLines.push('  - name: ♻️ 自动选择');
  outLines.push('    type: url-test');
  outLines.push('    url: http://www.gstatic.com/generate_204');
  outLines.push('    interval: 300');
  outLines.push('    tolerance: 50');
  outLines.push('    proxies:');
  for (const n of names) outLines.push(`      - ${q(n)}`);

  if (hasRegions) {
    outLines.push('  - name: ⚡ 延迟最低');
    outLines.push('    type: url-test');
    outLines.push('    url: http://www.gstatic.com/generate_204');
    outLines.push('    interval: 120');
    outLines.push('    tolerance: 30');
    outLines.push('    proxies:');
    for (const n of names) outLines.push(`      - ${q(n)}`);
  }

  // 第二层：地区组（每个是 url-test，组内只放该地区节点）
  for (const g of regionGroups) {
    outLines.push(`  - name: ${g.flag} ${g.cn}节点`);
    outLines.push('    type: url-test');
    outLines.push('    url: http://www.gstatic.com/generate_204');
    outLines.push('    interval: 300');
    outLines.push('    tolerance: 50');
    outLines.push('    proxies:');
    for (const n of g.nodes) outLines.push(`      - ${q(n)}`);
  }

  // 第三层：用途组 —— 指向地区组，不再堆节点
  //   候选池 = 主控 + 自动 + 延迟最低 + 地区组
  const commonRefs = ['🚀 节点选择', '♻️ 自动选择'];
  if (hasRegions) commonRefs.push('⚡ 延迟最低');

  // AI 组：排除被屏蔽的地区
  const aiRegions = regionGroups.filter((g) => !AI_BLOCKED_REGIONS.includes(g.key));
  const aiBlocked = regionGroups.filter((g) => AI_BLOCKED_REGIONS.includes(g.key));
  outLines.push('  - name: 🤖 AI 服务');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  for (const r of commonRefs) outLines.push(`      - ${r}`);
  for (const g of aiRegions) outLines.push(`      - ${g.flag} ${g.cn}节点`);
  if (!hasRegions) for (const n of names) outLines.push(`      - ${q(n)}`);
  outLines.push('      - DIRECT');

  // 媒体 / Telegram：不排除地区（流媒体/TG 对地区没 AI 那么严）
  for (const gn of [RG_MEDIA, RG_TG]) {
    outLines.push(`  - name: ${gn}`);
    outLines.push('    type: select');
    outLines.push('    proxies:');
    for (const r of commonRefs) outLines.push(`      - ${r}`);
    for (const g of regionGroups) outLines.push(`      - ${g.flag} ${g.cn}节点`);
    if (!hasRegions) for (const n of names) outLines.push(`      - ${q(n)}`);
    outLines.push('      - DIRECT');
  }

  // 兜底组：只指向主控，改节点选择全局生效
  outLines.push('  - name: 🐟 漏网之鱼');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  outLines.push('      - 🚀 节点选择');
  if (hasRegions) outLines.push('      - ♻️ 自动选择');
  outLines.push('      - DIRECT');
  outLines.push('rules:');
  outLines.push('  - GEOIP,CN,DIRECT');
  outLines.push('  - MATCH,🐟 漏网之鱼');

  // ── DNS / 运行模式（前置到配置顶部）──
  // Sub-Store 只输出 proxies 段，缺 DNS 会导致：
  //   ① 国内域名走国外 DNS 解析 → 慢、可能被污染
  //   ② 无 fake-ip → TUN 模式下部分 App 异常
  //   ③ 节点域名可能走代理解析自身 → 环路
  const dnsHead = [
    'mode: rule',
    'log-level: info',
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    '  fake-ip-filter:',
    '    - "*.lan"',
    '    - "*.local"',
    '    - "+.stun.*.*"',
    '    - "time.*.com"',
    '    - "ntp.*.com"',
    '  default-nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '  nameserver:',
    '    - https://dns.alidns.com/dns-query',
    '    - https://doh.pub/dns-query',
    '  fallback:',
    '    - https://1.1.1.1/dns-query',
    '    - https://8.8.8.8/dns-query',
    '  fallback-filter:',
    '    geoip: true',
    '    geoip-code: CN',
    '    ipcidr:',
    '      - 240.0.0.0/4',
    '      - 0.0.0.0/32',
    '',
  ].join('\n') + '\n';

  const body2 = dnsHead + out[0].replace(/\s+$/, '') + '\n' + outLines.join('\n') + '\n' + (tail ? tail.replace(/^\n+/, '') : '');
  return { body: body2, added: true, count: names.length, dup };
}

// 聚合订阅本机去重：Sub-Store 的 Script Operator 在当前 Node 部署中不可用，
// 所以由本机在最终 Clash 配置上按节点指纹去重（相同协议/地址/端口/凭据/传输参数视为同一节点）。
function dedupeClashProxies(text) {
  const src = String(text || '');
  const m = src.match(/^proxies\s*:/m);
  if (!m) return { body: src, removed: 0 };
  const headEnd = m.index + m[0].length;
  const after = src.slice(headEnd);
  const cut = after.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
  const secEnd = cut > 0 ? headEnd + cut : src.length;
  const section = src.slice(headEnd, secEnd);
  const tail = src.slice(secEnd);
  const lines = section.split('\n');
  const kept = [];
  const seen = new Set();
  let removed = 0;

  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('-')) {
      if (!t) kept.push(line);
      continue;
    }
    let node = null;
    const body = t.replace(/^-\s*/, '');
    if (body.startsWith('{')) {
      try {
        node = JSON.parse(body.replace(/,\s*\}\s*$/, '}'));
      } catch {
        const get = (key) => {
          const mm = body.match(new RegExp(`["']?${key}["']?\\s*:\\s*(?:"([^"]*)"|'([^']*)'|([^,}]+))`, 'i'));
          return mm ? (mm[1] ?? mm[2] ?? mm[3] ?? '').trim() : '';
        };
        node = {
          type: get('type'), server: get('server'), port: get('port'),
          uuid: get('uuid'), password: get('password'), cipher: get('cipher'),
          psk: get('psk'), network: get('network'), path: get('path'),
          sni: get('sni') || get('servername'),
        };
      }
    }
    if (!node) { kept.push(line); continue; }
    if (placeholderHost(node.server) || PLACEHOLDER_NAME_RE.test(cleanName(node.name || ''))) {
      removed++;
      continue;
    }
    const fingerprint = [
      node.type || '', node.server || '', String(node.port || ''),
      node.uuid || node.password || node.cipher || node.psk || '',
      (node.network || '') + (node.path || '') + (node.sni || node.servername || ''),
    ].join('|');
    if (seen.has(fingerprint)) { removed++; continue; }
    seen.add(fingerprint);
    kept.push(line);
  }
  return { body: src.slice(0, headEnd) + kept.join('\n') + tail, removed };
}

// 聚合最终输出的通用清洗：
//   1) 剔除上游用 127.0.0.1/0.0.0.0/localhost 伪造的占位节点；
//   2) 按连接指纹去重，避免同一节点因多个上游订阅重复出现。
// Sub-Store 的 Script Operator 在当前部署不可用，所以放在本机最终输出层处理，
// 并覆盖 Clash / sing-box / JSON / V2Ray 等所有格式。
const LOCAL_PLACEHOLDER_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', '::1']);
function placeholderHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOCAL_PLACEHOLDER_HOSTS.has(h) || /^127\./.test(h);
}
function proxyIdentity(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const type = obj.type || obj.protocol || '';
  const server = obj.server || obj.add || obj.address || '';
  const port = obj.port || obj.server_port || obj.serverPort || '';
  const secret = obj.uuid || obj.password || obj.cipher || obj.method || obj.psk || '';
  const network = obj.network || obj.net || '';
  const path = obj.path || obj['ws-opts']?.path || obj.ws_opts?.path || obj['grpc-opts']?.['grpc-service-name'] || '';
  const tls = obj.sni || obj.servername || obj.tls?.server_name || obj.tls?.serverName || '';
  return [type, server, port, secret, network, path, tls].join('|').toLowerCase();
}
function cleanAggregateProxyObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const server = obj.server || obj.address || obj.add || '';
  if (placeholderHost(server)) return null;
  const name = cleanName(obj.name || obj.tag || '');
  if (name && PLACEHOLDER_NAME_RE.test(name)) return null;
  return obj;
}
function dedupeAggregateJson(text) {
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data)) {
      const seen = new Set();
      const out = [];
      let removed = 0;
      for (const item of data) {
        if (!cleanAggregateProxyObject(item)) { removed++; continue; }
        const key = proxyIdentity(item);
        if (key && seen.has(key)) { removed++; continue; }
        if (key) seen.add(key);
        out.push(item);
      }
      return { body: JSON.stringify(out, null, 2), removed };
    }
    if (!data || typeof data !== 'object') return { body: text, removed: 0 };
    let removed = 0;
    if (Array.isArray(data.outbounds)) {
      const seen = new Set();
      const out = [];
      for (const item of data.outbounds) {
        if (!item || typeof item !== 'object') { out.push(item); continue; }
        const kind = String(item.type || '').toLowerCase();
        const builtin = ['selector', 'urltest', 'direct', 'block', 'dns', 'mixed', 'tun'].includes(kind);
        if (!builtin) {
          if (!cleanAggregateProxyObject(item)) { removed++; continue; }
          const key = proxyIdentity(item);
          if (key && seen.has(key)) { removed++; continue; }
          if (key) seen.add(key);
        }
        out.push(item);
      }
      data.outbounds = out;
      const realTags = new Set(out.filter((o) => {
        if (!o || !o.tag) return false;
        const k = String(o.type || '').toLowerCase();
        return !['selector', 'urltest', 'direct', 'block', 'dns'].includes(k);
      }).map((o) => o.tag));
      for (const o of out) {
        if (o && (String(o.type || '').toLowerCase() === 'selector' || String(o.type || '').toLowerCase() === 'urltest') && Array.isArray(o.outbounds)) {
          o.outbounds = o.outbounds.filter((tag) => realTags.has(tag) || ['direct', 'block', 'proxy', 'auto'].includes(tag));
        }
      }
    }
    return { body: JSON.stringify(data, null, 2), removed };
  } catch {
    return { body: text, removed: 0 };
  }
}
function dedupeAggregateUris(text) {
  const decoded = (() => {
    const t = String(text || '').trim();
    const d = b64dec(t);
    return d ? { raw: d, base64: true } : { raw: t, base64: false };
  })();
  const lines = decoded.raw.split('\n');
  const seen = new Set();
  const out = [];
  let removed = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t || !/^[a-z0-9]+:\/\//i.test(t)) { out.push(line); continue; }
    if (isFakeUri(t)) { removed++; continue; }
    const key = uriKey(t);
    if (seen.has(key)) { removed++; continue; }
    seen.add(key);
    out.push(t);
  }
  const body = out.join('\n');
  return { body: decoded.base64 ? Buffer.from(body).toString('base64') : body, removed };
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
  // 一键开关按钮：面板本身是只读说明，用户常找不到怎么开
  const toggle = mode === 'off'
    ? { text: '🛡 一键开启去广告（精简版）', callback_data: 'ad:lite' }
    : { text: '🚫 关闭去广告', callback_data: 'ad:off' };
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[toggle]] },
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
🍎 Surge · Loon · 圈X · Stash · Egern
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
    // ⚠️ 分流注入器也会加同一行，这里先查重避免重复。
    let host = '';
    try { host = new URL(adUrl).hostname; } catch {}
    const directLine = (host && !text.includes(`DOMAIN,${host},DIRECT`)) ? `  - DOMAIN,${host},DIRECT` : '';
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

  // ── Egern：rules 段插入 rule_set 引用（REJECT）──
  // ⚠️ Egern 是 YAML 结构（不是 [Rule] 段），必须在 Surge 分支之前拦截，
  //    否则会掉进下面按 [Rule] 处理，把 YAML 改坏。
  if (f.kind === 'egern') {
    if (text.includes(adUrl)) return text;              // 已注入过
    // 与 Clash 侧同样的顺序：本机域名 DIRECT → 去广告 REJECT → 其余。
    // ⚠️ routeInjectEgern 已经加过「本机域名 DIRECT」（它跑在前面），
    //    所以这里只补去广告一条，插到 rules 段最前即可 ——
    //    最终顺序自然是「本机 DIRECT → 去广告 → 分流」，不会重复。
    const entry = [
      '  - rule_set:',
      `      match: "${adUrl}"`,
      '      policy: REJECT',
      '      update_interval: 86400',
    ].join('\n');
    // 插到 rules 段最前：国内广告域也在 route-cn 名单里，
    // 分流在前会让广告先命中直连，去广告永远轮不到。
    if (/^rules\s*:\s*$/m.test(text)) {
      return text.replace(/^(rules\s*:\s*$)/m, (s) => s + '\n' + entry);
    }
    return text.replace(/\s+$/, '') + '\nrules:\n' + entry + '\n';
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
// Egern 的广告规则在另一个仓库（217heidai 没有 Egern 原生格式）。
// 规则集本身就是 Egern 原生 YAML：domain_set / domain_keyword_set。
const EGERN_AD_REPO = 'https://raw.githubusercontent.com/Repcz/EgernRules/X/Rules/Advertising';
const EGERN_AD_CDN = 'https://gcore.jsdelivr.net/gh/Repcz/EgernRules@X/Rules/Advertising';
const EGERN_AD_FILES = {
  'adblockegernlite.yaml': `${EGERN_AD_REPO}/Advertising.yaml`,
  // ⚠️ full 用 Advertising_All.yaml（域名集 ∪ 关键词集）；
  //    只用 Advertising_Domain.yaml 会漏掉 umeng 这类关键词规则。
  'adblockegern.yaml': `${EGERN_AD_REPO}/Advertising_All.yaml`,
};
const EGERN_AD_CDN_FILES = {
  'adblockegernlite.yaml': `${EGERN_AD_CDN}/Advertising.yaml`,
  'adblockegern.yaml': `${EGERN_AD_CDN}/Advertising_All.yaml`,
};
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
  // Egern：上游 217heidai 没有 Egern 原生格式，改用 Repcz/EgernRules
  // （规则集本身就是 Egern 原生 YAML：domain_set / domain_keyword_set）。
  // ⚠️ 上游仓库不同，见 EGERN_AD_REPO，回源时不能用 AD_RULE_REPO 拼。
  Egern:        { lite: 'adblockegernlite.yaml', full: 'adblockegern.yaml', kind: 'egern' },
  // 安卓 Mihomo 系客户端（与 ClashMeta 同款规则集）
  Bettbox:      { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  FlClash:      { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  CMFA:         { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  NekoBox:      { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  Karing:       { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  Hiddify:      { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  Anywhere:     { lite: 'adblocksingboxlite.json', full: 'adblocksingbox.json', kind: 'singbox' },
  // 电脑端 Mihomo 系
  ClashVerge:   { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  MihomoParty:  { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
  FlClashPC:    { lite: 'adblockmihomolite.yaml', full: 'adblockmihomo.yaml', kind: 'clash' },
};
// ── anti-AD（补充规则源）──
// privacy-protection-tools/anti-AD（10764★）
// 与 217heidai 互补性最好：70 个广告域探针，单独 85.7% vs 84.3%，并集 87.1%。
// ⚠️ 各格式分属两个仓库：文本格式在主仓库，二进制 .srs 在 github.io 仓库。
const ANTIAD_REPO = 'https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/master';
const ANTIAD_BIN  = 'https://raw.githubusercontent.com/privacy-protection-tools/anti-ad.github.io/master/docs';
// kind → 代理文件名 / 上游地址 / 是否二进制
const ANTIAD_FILES = {
  clash:   { file: 'antiad-clash.yaml',  url: `${ANTIAD_REPO}/anti-ad-clash.yaml`, binary: false },
  surge:   { file: 'antiad-surge.list',  url: `${ANTIAD_REPO}/anti-ad-surge.txt`,  binary: false },
  loon:    { file: 'antiad-surge.list',  url: `${ANTIAD_REPO}/anti-ad-surge.txt`,  binary: false },
  qx:      { file: 'antiad-quanx.conf',  url: `${ANTIAD_REPO}/anti-ad-quanx.txt`,  binary: false },
  singbox: { file: 'antiad-singbox.srs', url: `${ANTIAD_BIN}/anti-ad-sing-box.srs`, binary: true },
};
// 该格式是否有 anti-AD 补充源
function antiAdSupported(target) {
  const f = AD_RULE_FILES[target];
  return !!(f && ANTIAD_FILES[f.kind]);
}
// anti-AD 规则集地址：同样走本机 /adrules/ 代理
function antiAdRuleUrl(target) {
  const f = AD_RULE_FILES[target];
  if (!f) return '';
  const spec = ANTIAD_FILES[f.kind];
  if (!spec) return '';
  const base = SHORT_BASE || PUBLIC_BASE || '';
  if (!base) return spec.url;
  return `${base}/adrules/antiad/${encodeURIComponent(spec.file)}`;
}
// GitHub raw → jsdelivr CDN 回退
function ghCdn(u) {
  return String(u)
    .replace('https://raw.githubusercontent.com/', 'https://gcore.jsdelivr.net/gh/')
    .replace('/master/', '@master/').replace('/main/', '@main/')
    .replace('/meta/', '@meta/').replace('/sing/', '@sing/').replace('/X/', '@X/');
}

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
  // Egern 的规则在另一个仓库（217heidai 没有 Egern 原生格式）
  const up = f.kind === 'egern' ? (EGERN_AD_FILES[file] || '') : `${AD_RULE_REPO}/${file}`;
  if (opts.upstream) return up;
  const base = SHORT_BASE || PUBLIC_BASE || '';
  if (!base) return up;
  return `${base}/adrules/${encodeURIComponent(f.kind)}/${encodeURIComponent(file)}`;
}
// 上游真实地址（本机代理时用于回源）
function adRuleUpstreamUrl(kind, file) {
  if (EGERN_AD_FILES[file]) return EGERN_AD_FILES[file];
  return `${AD_RULE_REPO}/${file}`;
}
// 规则集本地缓存（避免每次请求都回源 GitHub）
// 存 Buffer：anti-AD 的 sing-box 规则集是二进制 .srs，不能按文本处理
const adRuleCache = new Map();   // file -> { at, buf, ct }
const AD_RULE_TTL = 6 * 3600 * 1000;
// 分流规则集缓存（存 Buffer，.srs 是二进制）
const routeRuleCache = new Map();   // file -> { at, buf, ct }
const ROUTE_RULE_TTL = 6 * 3600 * 1000;
// 去广告策略：off（关闭）/ lite（仅国内）/ full（全量）
// 默认 lite（未设置过的用户走精简版）：只拦国内广告域名，体积小、误拦率低
// 已显式设过 off 的仍保持 off（这里只决定「从未设置」时的默认值）
function adModeOf(cid) {
  const m = DB.adblock?.[String(cid)];
  if (m === 'off') return 'off';
  return m === 'full' ? 'full' : 'lite';
}
function setAdMode(cid, mode) {
  DB.adblock = DB.adblock || {};
  // 显式记录 'off'（而不是删除键），这样用户主动关闭后不会被默认值重新打开
  DB.adblock[String(cid)] = (mode === 'full' || mode === 'lite') ? mode : 'off';
  persist();
}

// ══════════════════ 订阅防盗用（guard）══════════════════
// 设计原则：**默认全部关闭，只记录不拦截** —— 升级不能误伤已有订阅者。
// 用户在 /lock 面板里逐项开启，开启后立即生效。
//
// 三项能力：
//   ① IP 绑定     —— 首次访问记录 IP，之后换 IP 直接 403
//   ② UA 白名单   —— 只放行已知客户端 UA（挡爬虫/脚本盗链）
//   ③ 频率限制    —— 单订阅每分钟上限（挡批量刷取）
// 另有访问审计：记录最近 N 次访问的 IP / UA / 格式，便于排查泄露源。

const CLIENT_UA_HINTS = [
  'clash', 'mihomo', 'stash', 'surge', 'loon', 'quantumult', 'shadowrocket',
  'sing-box', 'singbox', 'v2ray', 'v2rayng', 'nekobox', 'nekoray', 'hiddify',
  'karing', 'bettbox', 'flclash', 'anywhere', 'egern', 'streisand', 'oneclick',
  'sub-store', 'substore', 'sfa', 'sfi', 'sfm', 'hysteria', 'tuic', 'xray',
];
function isKnownClientUa(ua) {
  const u = String(ua || '').toLowerCase();
  if (!u) return false;
  return CLIENT_UA_HINTS.some((h) => u.includes(h));
}

// 频率限制：code → [timestamps]
const rateBucket = new Map();
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = Number(process.env.SUB_RATE_MAX || 30);
function rateLimited(key) {
  const now = Date.now();
  const arr = (rateBucket.get(key) || []).filter((t) => now - t < RATE_WINDOW);
  arr.push(now);
  rateBucket.set(key, arr);
  if (rateBucket.size > 5000) {
    for (const [k, v] of rateBucket) if (!v.length || now - v[v.length - 1] > RATE_WINDOW) rateBucket.delete(k);
  }
  return arr.length > RATE_MAX;
}

// 取真实客户端 IP（走 CDN 时用转发头）
function clientIp(req) {
  const h = req.headers || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || h['cf-connecting-ip'] || h['x-real-ip'] || req.socket?.remoteAddress || '';
}

function ipLockOf(cid) { return DB.iplock?.[String(cid)] || null; }
function setIpLock(cid, obj) {
  DB.iplock = DB.iplock || {};
  if (!obj) delete DB.iplock[String(cid)];
  else DB.iplock[String(cid)] = obj;
  persist();
}

// 访问审计：最近 N 条
const ACCESS_LOG_MAX = 50;
function logAccess(cid, rec) {
  DB.access = DB.access || {};
  const arr = DB.access[String(cid)] || [];
  arr.unshift({ ...rec, at: Date.now() });
  DB.access[String(cid)] = arr.slice(0, ACCESS_LOG_MAX);
  persist();
}
function accessLogOf(cid) { return DB.access?.[String(cid)] || []; }

// 主检查：返回 null=放行，否则 {code, msg}
function guardSubRequest(req, entry, target) {
  const ua = String(req.headers?.['user-agent'] || '');
  const ip = clientIp(req);
  const cid = String(entry.cid || '');
  const lock = ipLockOf(cid) || {};

  // ⓪ 授权检查：订阅主人被收回授权后，其订阅链接立即失效
  if (!allowed(cid)) {
    return { code: 403, msg: 'owner unauthorized' };
  }
  // ① UA 白名单（默认关）
  if (lock.uaCheck && !isKnownClientUa(ua)) {
    return { code: 403, msg: 'unsupported client' };
  }
  // ② 频率限制（默认关）
  if (lock.rateLimit && rateLimited(`sub:${entry.code}`)) {
    return { code: 429, msg: 'too many requests' };
  }
  // ③ IP 绑定（默认关）
  if (lock.on) {
    if (!lock.ip) {
      setIpLock(cid, { ...lock, ip, at: Date.now() });
    } else if (lock.ip !== ip) {
      return { code: 403, msg: 'ip locked' };
    }
  }
  logAccess(cid, { ip, ua: ua.slice(0, 80), code: entry.code, fmt: target });
  return null;
}

// 安全面板文本
function guardPanelText(cid) {
  const lock = ipLockOf(cid) || {};
  const logs = accessLogOf(cid);
  const on = (v) => (v ? '🟢 已开启' : '⚪ 已关闭');
  const recent = logs.slice(0, 5).map((r) => {
    const t = new Date(r.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    return `· <code>${esc(String(r.ip).slice(0, 22))}</code> ${esc(String(r.ua).slice(0, 26))} <i>${t}</i>`;
  });
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [
      [{ text: `${lock.on ? '🔓 解绑 IP' : '🔒 绑定 IP'}`, callback_data: 'lk:ip' },
       { text: `${lock.uaCheck ? '关闭' : '开启'} UA 检查`, callback_data: 'lk:ua' }],
      [{ text: `${lock.rateLimit ? '关闭' : '开启'} 频率限制`, callback_data: 'lk:rate' },
       { text: '🔄 刷新', callback_data: 'lk:re' }],
    ] },
    text: [
      '🔐 <b>订阅防盗用</b>',
      '',
      `<b>IP 绑定</b>　${on(lock.on)}${lock.ip ? `　<code>${esc(lock.ip)}</code>` : ''}`,
      '<i>开启后首次访问的 IP 会被记住，换 IP 直接拒绝</i>',
      '',
      `<b>UA 检查</b>　${on(lock.uaCheck)}`,
      '<i>只放行已知代理客户端，挡爬虫和脚本盗链</i>',
      '',
      `<b>频率限制</b>　${on(lock.rateLimit)}`,
      `<i>单订阅每分钟 ${RATE_MAX} 次上限</i>`,
      '',
      '<b>最近访问</b>',
      recent.length ? recent.join('\n') : '<i>暂无记录</i>',
      '',
      '<i>默认全部关闭，不影响正常使用；建议至少开启「频率限制」</i>',
    ].join('\n'),
  };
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
  // 安卓 Mihomo 系客户端（Bettbox / FlClash / CMFA / NekoBox / Karing）输出 Clash 配置
  if (['clash', 'clashmeta', 'mihomo', 'stash',
       'bettbox', 'flclash', 'cmfa', 'clashmetaandroid', 'nekobox', 'karing', 'hiddify',
       'clashverge', 'verge', 'clash-verge', 'cvr',
       'mihomoparty', 'party', 'mihomo-party', 'clashparty', 'clash-party',
       'flclashpc', 'flclash-pc', 'flclashdesktop'].includes(t)) return 'clash';
  if (['singbox', 'sing-box', 'anywhere'].includes(t)) return 'singbox';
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

// 分流开关：默认开（未设置过的用户走 on）
// 已显式设过 off 的仍保持 off（这里只决定「从未设置」时的默认值）
function routeModeOf(cid) {
  const v = DB.routing?.[String(cid)];
  return v === 'off' ? 'off' : 'on';
}
function setRouteMode(cid, mode) {
  DB.routing = DB.routing || {};
  // 显式记录 'off'（而不是删除键），这样用户主动关闭后不会被默认值重新打开
  DB.routing[String(cid)] = mode === 'on' ? 'on' : 'off';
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
  // 补上 CN 直连兜底（IP 兜底）。sing-box 1.12+ 移除了内置 geoip 规则
  // （`parse rule: geoip database is deprecated`，直接 fatal 拒绝配置），
  // 改为引用本机托管规则集 /rules/singbox/geoip-cn.json（本机规则代理同步
  // MetaCubeX 上游）。
  if (!j.route.rules.some(r => r && Array.isArray(r.rule_set) && r.rule_set.includes('route-geoip-cn'))) {
    if (!sets.some(s => s && s.tag === 'route-geoip-cn')) {
      const base = SHORT_BASE || PUBLIC_BASE || '';
      sets.push({
        tag: 'route-geoip-cn',
        type: 'remote',
        format: 'source',
        url: base
          ? `${base}/rules/singbox/geoip-cn.json`
          : 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/cn.json',
        update_interval: '24h',
      });
    }
    j.route.rules.push({ rule_set: ['route-geoip-cn'], outbound: 'direct' });
  }

  // ── 三层策略组（selector 出站）──
  // 与 Clash 侧同构：主控 → 地区 → 用途。地区组按节点名自动识别。
  const obs = j.outbounds = j.outbounds || [];
  const tags = new Set(obs.filter(o => o && o.tag).map(o => o.tag));
  // 现有节点出站（排除内建 selector/urltest/direct/block 等）
  const builtin = new Set(['proxy', 'auto', 'direct', 'block', 'dns-out', 'mixed-in', '🚀 节点选择',
    '♻️ 自动选择', '⚡ 延迟最低', '🐟 漏网之鱼', ...ROUTE_GROUP_NAMES]);
  const nodeTags = obs.filter(o => o && o.tag && !builtin.has(o.tag) && !String(o.tag).startsWith('route-'))
    .map(o => o.tag);

  const regionGroups = buildRegionGroups(nodeTags);
  const hasRg = regionGroups.length > 0;
  const regTag = (g) => `${g.flag} ${g.cn}节点`;

  // 第一层：主控
  if (!tags.has('🚀 节点选择')) {
    obs.push({ type: 'selector', tag: '🚀 节点选择',
      outbounds: ['♻️ 自动选择', ...(hasRg ? ['⚡ 延迟最低', ...regionGroups.map(regTag)] : []), 'direct'] });
  }
  if (!tags.has('♻️ 自动选择') && nodeTags.length) {
    obs.push({ type: 'urltest', tag: '♻️ 自动选择', outbounds: nodeTags,
      url: 'http://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  }
  if (hasRg && !tags.has('⚡ 延迟最低')) {
    obs.push({ type: 'urltest', tag: '⚡ 延迟最低', outbounds: nodeTags,
      url: 'http://www.gstatic.com/generate_204', interval: '2m', tolerance: 30 });
  }
  // 第二层：地区组
  for (const g of regionGroups) {
    if (tags.has(regTag(g))) continue;
    obs.push({ type: 'urltest', tag: regTag(g), outbounds: g.nodes,
      url: 'http://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  }
  // 第三层：用途组（AI 排除受限地区）
  const refs = ['🚀 节点选择', '♻️ 自动选择', ...(hasRg ? ['⚡ 延迟最低'] : [])];
  const aiRefs = [...refs, ...regionGroups.filter(g => !AI_BLOCKED_REGIONS.includes(g.key)).map(regTag), 'direct'];
  const otherRefs = [...refs, ...regionGroups.map(regTag), 'direct'];
  for (const gn of ROUTE_GROUP_NAMES) {
    if (tags.has(gn)) continue;
    const list = gn === RG_AI ? aiRefs : otherRefs;
    obs.push({ type: 'selector', tag: gn, outbounds: hasRg ? list : ['proxy', 'direct'] });
  }
  if (!tags.has('🐟 漏网之鱼')) {
    obs.push({ type: 'selector', tag: '🐟 漏网之鱼',
      outbounds: ['🚀 节点选择', ...(hasRg ? ['♻️ 自动选择'] : []), 'direct'] });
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

  // 补三个策略组
  // ⚠️ Egern 的段名是 policy_groups（不是 proxy_groups），条目是「单键嵌套」写法
  //    `- select: {name, policies}` —— 扁平写法 {name, type, policies} 解析不出组类型。
  // ⚠️ 判断依据必须是「policy_groups 段里有没有」，不能用全局字符串搜索 ——
  //    rules 段里的 policy: 🤖 AI 服务 会让全局搜索误判为「已存在」。
  if (!/^\s*- select:\s*\n\s*name: 🤖 AI 服务/m.test(body)) {
    const grpLines = ROUTE_GROUP_NAMES.map((gn) =>
      `  - select:\n      name: ${gn}\n      policies: [🚀 节点选择, DIRECT]`).join('\n');
    if (/^policy_groups\s*:/m.test(body)) {
      body = body.replace(/^(policy_groups\s*:\s*\n)/m, (s) => s + grpLines + '\n');
    } else {
      body = body.replace(/\s+$/, '') + '\n\npolicy_groups:\n' + grpLines + '\n';
    }
  }
  return body;
}

// ── 去广告补充源注入：anti-AD ──
// 在 217heidai 主源之外再挂一份 anti-AD，两者互补（并集覆盖率 +2.8pp）。
// 独立函数 + 独立 provider 名（antiad），不改动已验证的 injectAdRules 主逻辑。
// 顺序：紧跟在 injectAdRules 之后注入，于是最终为「主源 REJECT → anti-AD REJECT → 分流 → 原规则」。
function injectAntiAd(body, target, mode) {
  const text = String(body || '');
  if (!text.trim() || !mode || mode === 'off') return text;
  const f = AD_RULE_FILES[target];
  const spec = f && ANTIAD_FILES[f.kind];
  if (!spec) return text;
  const url = antiAdRuleUrl(target);
  if (!url || text.includes(url)) return text;        // 已注入

  // ── Clash 系 ──
  if (f.kind === 'clash') {
    const prov = [
      '  antiad:',
      '    type: http',
      '    behavior: domain',
      '    format: yaml',
      `    url: ${JSON.stringify(url)}`,
      '    path: ./ruleset/antiad.yaml',
      '    interval: 86400',
    ];
    // 规则集自身走直连的行由 injectAdRules 加过了（同一域名），这里只补 provider + rule
    const ruleLine = '  - RULE-SET,antiad,REJECT';
    if (/^rule-providers\s*:/m.test(text)) {
      return text
        .replace(/^(rule-providers\s*:\s*\n)/m, (m) => m + prov.join('\n') + '\n')
        .replace(/^(rules\s*:\s*\n)/m, (m) => m + ruleLine + '\n');
    }
    const block = 'rule-providers:\n' + prov.join('\n') + '\n';
    if (/^rules\s*:/m.test(text)) {
      return text
        .replace(/^rules\s*:/m, block + 'rules:')
        .replace(/^(rules\s*:\s*\n)/m, (m) => m + ruleLine + '\n');
    }
    return text.replace(/\s+$/, '') + '\n' + block + 'rules:\n' + ruleLine + '\n  - MATCH,🐟 漏网之鱼\n';
  }

  // ── sing-box：二进制 .srs ──
  if (f.kind === 'singbox') {
    let j;
    try { j = JSON.parse(text); } catch { return text; }
    j.route = j.route || {};
    j.route.rule_set = j.route.rule_set || [];
    if (j.route.rule_set.some((x) => x && x.tag === 'antiad')) return text;
    j.route.rule_set.push({
      tag: 'antiad',
      type: 'remote',
      format: 'binary',          // .srs 二进制（与主源的 source json 不同）
      url,
      update_interval: '24h',
    });
    j.route.rules = j.route.rules || [];
    const rule = { rule_set: ['antiad'], action: 'reject' };
    // 紧跟在主源规则之后（都靠前，广告拦截优先）
    const idx = j.route.rules.findIndex((r) => r && r.rule_set && String(r.rule_set).includes('adblock'));
    if (idx >= 0) j.route.rules.splice(idx + 1, 0, rule);
    else j.route.rules.unshift(rule);
    return JSON.stringify(j, null, 2);
  }

  // ── Quantumult X ──
  if (f.kind === 'qx') {
    const line = `${url}, tag=antiad, force-policy=reject, enabled=true`;
    if (/^\[filter_remote\]/m.test(text)) {
      return text.replace(/^(\[filter_remote\]\s*\n)/m, (m) => m + line + '\n');
    }
    if (/^\[filter_local\]/m.test(text)) {
      return text.replace(/^\[filter_local\]/m, `[filter_remote]\n${line}\n\n[filter_local]`);
    }
    return text.replace(/^(\[policy\]|^\[server_local\]|^\S)/m, (m) => `[filter_remote]\n${line}\n\n` + m);
  }

  // ── Surge / SurgeMac / Surfboard / Loon：[Rule] ──
  const line = `RULE-SET,${url},REJECT`;
  if (/^\[Rule\]/m.test(text)) {
    return text.replace(/^(\[Rule\]\s*\n)/m, (m) => m + line + '\n');
  }
  return text.replace(/\s+$/, '') + `\n\n[Rule]\n${line}\nGEOIP,CN,DIRECT\nFINAL,🚀 节点选择\n`;
}

// ── sing-box 基础结构补全 ──
// Sub-Store 输出的 sing-box 只有 outbounds/endpoints，缺：
//   · inbounds（没有入站 → 客户端无法接管流量）
//   · dns（空对象 → DNS 解析走系统，泄漏且慢）
//   · route.final（无兜底出站 → 未匹配流量行为未定义）
// 这些是客户端能正常工作的最低要求，必须补齐。
// sing-box 出站 tag 唯一化：同名节点加 " #N" 后缀（sing-box 内核遇
// duplicate outbound tag 会 fatal 拒绝加载整个配置），并同步 selector/urltest 引用。
// 内建类型出站（selector/urltest/direct/block/dns）不参与改名。幂等：已唯一则不动。
function uniqueSingboxTags(outbounds) {
  const NON_NODE_TYPES = new Set(['selector', 'urltest', 'direct', 'block', 'dns']);
  const counts = new Map();
  const renameMap = new Map();   // 旧 tag → 新 tag 数组（同名多节点）
  for (const o of outbounds) {
    if (!o || typeof o !== 'object' || typeof o.tag !== 'string' || !o.tag) continue;
    if (NON_NODE_TYPES.has(String(o.type || '').toLowerCase())) continue;
    const base = cleanName(o.tag) || o.tag;
    const n = (counts.get(base) || 0) + 1;
    counts.set(base, n);
    const nt = n > 1 ? `${base} #${n}` : base;
    if (!renameMap.has(o.tag)) renameMap.set(o.tag, []);
    renameMap.get(o.tag).push(nt);
    o.tag = nt;
  }
  for (const o of outbounds) {
    if (!o || typeof o !== 'object') continue;
    const kind = String(o.type || '').toLowerCase();
    if ((kind === 'selector' || kind === 'urltest') && Array.isArray(o.outbounds)) {
      const out = [];
      const seenRef = new Set();
      for (const t of o.outbounds) {
        const nts = renameMap.get(t);
        const add = (nts && nts.length) ? nts : [t];
        for (const x of add) {
          if (!seenRef.has(x)) { seenRef.add(x); out.push(x); }
        }
      }
      o.outbounds = out;
    }
  }
  return outbounds;
}

function completeSingboxConfig(text) {
  let j;
  try { j = JSON.parse(text); } catch { return text; }
  if (!j || typeof j !== 'object') return text;

  // 1) inbounds：TUN + 混合端口（sing-box 1.10+ 的写法）
  if (!Array.isArray(j.inbounds) || !j.inbounds.length) {
    j.inbounds = [
      {
        type: 'tun',
        tag: 'tun-in',
        address: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'],
        mtu: 9000,
        auto_route: true,
        strict_route: true,
        stack: 'mixed',
        sniff: true,
        sniff_override_destination: false,
      },
      {
        type: 'mixed',
        tag: 'mixed-in',
        listen: '127.0.0.1',
        listen_port: 2080,
        sniff: true,
        sniff_override_destination: false,
      },
    ];
  }

  // 2) dns：国内外分流解析
  if (!j.dns || (typeof j.dns === 'object' && !Object.keys(j.dns).length)) {
    j.dns = {
      servers: [
        { tag: 'dns_local', type: 'udp', server: '223.5.5.5', detour: 'direct' },
        { tag: 'dns_local2', type: 'udp', server: '119.29.29.29', detour: 'direct' },
        { tag: 'dns_remote', type: 'https', server: '1.1.1.1', detour: 'proxy' },
      ],
      rules: [
        { rule_set: ['route-cn'], server: 'dns_local' },
        { domain_suffix: ['.cn'], server: 'dns_local' },
        { clash_mode: 'direct', server: 'dns_local' },
        { clash_mode: 'global', server: 'dns_remote' },
      ],
      final: 'dns_remote',
      strategy: 'prefer_ipv4',
      independent_cache: true,
    };
  }

  // 3) 出站结构：确保存在可切换的 selector
  //    Sub-Store 的 sing-box 输出只有裸节点出站，没有 selector/urltest，
  //    导致 route.final 只能兜到 direct → 代理完全不生效。
  const ob = j.outbounds = Array.isArray(j.outbounds) ? j.outbounds : [];
  const PATTERN = /(剩余流量|到期时间|套餐|官网|订阅地址|过期时间|重置|Expire|Traffic|购买|续费)/i;
  const builtinTags = new Set(['direct', 'block', 'dns-out', 'proxy', 'auto']);

  // 剔除占位节点出站（与 Clash 侧一致）
  j.outbounds = ob.filter((o) => !(o && o.tag && PATTERN.test(o.tag)));

  // ★ tag 唯一化：同名出站加 " #N" 并同步已有 selector/urltest 引用——sing-box
  //   内核遇 duplicate outbound tag 会 fatal（表现为「导入后 0 节点/不能用」）。
  //   在提取 nodeTags 之前做，后面新建的 auto/proxy 组天然引用唯一 tag。
  uniqueSingboxTags(j.outbounds);

  // reality 出站内核强制要求 uTLS —— 统一补全（覆盖 Sub-Store 直出等
  // 非本机生成来源；缺了会被 fatal: uTLS is required by reality client）
  for (const o of j.outbounds) {
    const tls = o && o.tls;
    if (tls && typeof tls === 'object' && tls.reality && (tls.reality.enabled || tls.reality.public_key)) {
      if (!tls.utls || !tls.utls.enabled) tls.utls = { enabled: true, fingerprint: uTlsFingerprint(tls) };
    }
  }

  // 真节点 = 非内建、非占位
  const nodeTags = j.outbounds
    .filter((o) => o && o.tag && !builtinTags.has(o.tag))
    .map((o) => o.tag);

  const tags = new Set(j.outbounds.map((o) => o && o.tag).filter(Boolean));
  if (!tags.has('direct')) j.outbounds.push({ type: 'direct', tag: 'direct' });

  // 自动选择（url-test）
  if (nodeTags.length && !tags.has('auto')) {
    j.outbounds.push({
      type: 'urltest', tag: 'auto', outbounds: nodeTags,
      url: 'http://www.gstatic.com/generate_204', interval: '5m', tolerance: 50,
    });
  }
  // 主选择器
  if (!tags.has('proxy')) {
    const sel = ['auto', 'direct'].filter((t) => tags.has(t) || t === 'auto' && nodeTags.length);
    j.outbounds.push({ type: 'selector', tag: 'proxy', outbounds: nodeTags.length ? ['auto', ...nodeTags, 'direct'] : ['direct'] });
  }

  // 4) route.final：指向 selector（保证未匹配流量走代理）
  const route = j.route = j.route || {};
  if (!route.final) {
    route.final = j.outbounds.some((o) => o && o.tag === 'proxy') ? 'proxy' : 'direct';
  }

  return JSON.stringify(j, null, 2);
}

// 分流注入总入口
function injectRouteRules(body, target, mode) {
  const text = String(body || '');
  if (!text.trim() || mode !== 'on') return text;
  const kind = routeKindOf(target);
  if (!kind) return text;
  try {
    if (kind === 'clash') return routeInjectClash(text);
    if (kind === 'singbox') return routeInjectSingbox(completeSingboxConfig(text));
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
// 机场常把「到期时间」「剩余流量」这类信息伪装成节点塞进订阅。
// 它们不是真节点（server 通常是机场官网域名，端口 80），
// 留在配置里会：① 污染地区分组 ② 被测速组当真节点拖慢速度 ③ 某些客户端导入报错。
const PLACEHOLDER_RX = /(剩余流量|到期时间|套餐|官网|订阅地址|过期时间|重置|流量重置|Expire|Traffic|官方网站|购买|续费)/i;
function isPlaceholderNode(name) {
  return PLACEHOLDER_RX.test(String(name || ''));
}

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
    // 占位节点剔除（不是真节点，留着会污染地区分组与测速）
    if (isPlaceholderNode(nm)) continue;
    const n = (used.get(nm) || 0) + 1;
    used.set(nm, n);
    if (n === 1 && nm === rawName) { names.push(nm); out.push(line); continue; }
    // 重名或含零宽字符 → 改写名字（保证策略组引用与节点行一致）
    const nn = n > 1 ? `${nm} #${n}` : nm;
    if (n > 1) dup++;
    names.push(nn);
    out.push(line.replace(rawName, () => nn));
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
    // QX：三层结构。QX 的地区组用 url-latency-benchmark（自带测速）
    const rg = buildRegionGroups(names);
    const rn = rg.map((g) => `${g.flag} ${g.cn}节点`);
    const hasRg = rg.length > 0;
    const nodeList = names.map(q).join(', ');

    lines.push(`static=🚀 节点选择, ${['♻️ 自动选择', ...(hasRg ? ['⚡ 延迟最低', ...rn] : []), 'direct'].join(', ')}`);
    lines.push(`url-latency-benchmark=♻️ 自动选择, ${nodeList}, check-interval=300, tolerance=50`);
    if (hasRg) {
      lines.push(`url-latency-benchmark=⚡ 延迟最低, ${nodeList}, check-interval=120, tolerance=30`);
      for (const g of rg) {
        lines.push(`url-latency-benchmark=${g.flag} ${g.cn}节点, ${g.nodes.map(q).join(', ')}, check-interval=300, tolerance=50`);
      }
    }
    const refs = ['🚀 节点选择', '♻️ 自动选择'].concat(hasRg ? ['⚡ 延迟最低'] : []);
    const aiRefs = refs.concat(rg.filter((g) => !AI_BLOCKED_REGIONS.includes(g.key)).map((g) => `${g.flag} ${g.cn}节点`));
    const otherRefs = refs.concat(rn);
    lines.push(`static=🤖 AI 服务, ${(hasRg ? aiRefs : refs).join(', ')}, direct`);
    lines.push(`static=🌍 国外媒体, ${(hasRg ? otherRefs : refs).join(', ')}, direct`);
    lines.push(`static=📲 Telegram, ${(hasRg ? otherRefs : refs).join(', ')}, direct`);
    lines.push(`static=🐟 漏网之鱼, 🚀 节点选择${hasRg ? ', ♻️ 自动选择' : ''}, direct`);
  } else {
    // Surge / Loon / Surfboard：三层结构（主控 → 地区 → 用途）
    //
    // ⚠️ Surge 系有硬性语法要求：**被引用的策略组必须先定义**。
    //    所以输出顺序必须是「叶子组 → 中间组 → 顶层组」，不能像 Clash 那样随意：
    //      ♻️ 自动选择 / ⚡ 延迟最低 / 各地区组  →  🚀 节点选择  →  用途组
    //    （Clash 不在意定义顺序，Surge/Surfboard 会在导入时报错）
    const rg = buildRegionGroups(names);
    const rn = rg.map((g) => `${g.flag} ${g.cn}节点`);
    const hasRg = rg.length > 0;
    const testSuffix = cfg.testUrl ? `, url = ${cfg.testUrl}` : '';

    // 第 0 层：只含真实节点的叶子组（必须先定义）
    lines.push(`♻️ 自动选择 = url-test, ${names.join(', ')}${testSuffix}, interval = 300, tolerance = 50`);
    if (hasRg) {
      lines.push(`⚡ 延迟最低 = url-test, ${names.join(', ')}${testSuffix}, interval = 120, tolerance = 30`);
      for (const g of rg) {
        lines.push(`${g.flag} ${g.cn}节点 = url-test, ${g.nodes.join(', ')}${testSuffix}, interval = 300, tolerance = 50`);
      }
    }

    // 第 1 层：主控组（引用上面已定义的组）
    lines.push(`🚀 节点选择 = ${cfg.groupType}, ♻️ 自动选择${hasRg ? ', ⚡ 延迟最低' : ''}${rn.length ? ', ' + rn.join(', ') : ''}, DIRECT${(!hasRg && names.length) ? ', ' + names.join(', ') : ''}`);

    // 第 2 层：用途组（引用主控 + 地区组）
    const refs = ['🚀 节点选择', '♻️ 自动选择'];
    if (hasRg) refs.push('⚡ 延迟最低');
    const aiRefs = refs.concat(rg.filter((g) => !AI_BLOCKED_REGIONS.includes(g.key)).map((g) => `${g.flag} ${g.cn}节点`));
    const otherRefs = refs.concat(rn);
    lines.push(`🤖 AI 服务 = ${cfg.groupType}, ${(hasRg ? aiRefs : refs.concat(names)).join(', ')}, DIRECT`);
    lines.push(`🌍 国外媒体 = ${cfg.groupType}, ${(hasRg ? otherRefs : refs.concat(names)).join(', ')}, DIRECT`);
    lines.push(`📲 Telegram = ${cfg.groupType}, ${(hasRg ? otherRefs : refs.concat(names)).join(', ')}, DIRECT`);
    lines.push(`🐟 漏网之鱼 = ${cfg.groupType}, 🚀 节点选择${hasRg ? ', ♻️ 自动选择' : ''}, DIRECT`);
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

// 客户端按 content-type 判断配置类型。聚合路径和单订阅路径必须使用同一张
// 表，否则 Surge/Loon/QX 等正文正确但会被标记成 YAML。
function formatResponseMeta(target) {
  const tkey = String(target || '').toLowerCase();
  if (tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey)) {
    return { ext: 'json', contentType: 'application/json; charset=utf-8' };
  }
  if (tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2' || tkey === 'shadowrocket') {
    return { ext: 'txt', contentType: 'text/plain; charset=utf-8' };
  }
  if (PROXY_SECTION_TARGETS[tkey]) {
    return { ext: 'conf', contentType: 'text/plain; charset=utf-8' };
  }
  if (tkey === 'egern') {
    return { ext: 'yaml', contentType: 'text/yaml; charset=utf-8' };
  }
  if (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
    return { ext: 'yaml', contentType: 'text/yaml; charset=utf-8' };
  }
  return { ext: 'conf', contentType: 'text/plain; charset=utf-8' };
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
// 地区中文名（用于策略组命名，截图那种「🇭🇰 香港节点」风格）
const REGION_CN = {
  HK: '香港', MO: '澳门', TW: '台湾', JP: '日本', SG: '狮城', US: '美国', KR: '韩国',
  CN: '国内', MY: '马来西亚', TH: '泰国', VN: '越南', PH: '菲律宾', ID: '印尼', IN: '印度',
  AE: '迪拜', TR: '土耳其', DE: '德国', GB: '英国', FR: '法国', NL: '荷兰', IT: '意大利',
  ES: '西班牙', BR: '巴西', AR: '阿根廷', CA: '加拿大', AU: '澳洲', RU: '俄罗斯',
  UA: '乌克兰', PL: '波兰', SE: '瑞典', CH: '瑞士', NZ: '新西兰', MX: '墨西哥',
  ZA: '南非', IL: '以色列', EG: '埃及', CL: '智利', IE: '爱尔兰', FI: '芬兰',
  NO: '挪威', DK: '丹麦', PT: '葡萄牙', AT: '奥地利', CZ: '捷克', RO: '罗马尼亚',
  GR: '希腊', KH: '柬埔寨', PK: '巴基斯坦', BD: '孟加拉', NP: '尼泊尔', KZ: '哈萨克',
  GE: '格鲁吉亚', HU: '匈牙利', SA: '沙特',
};
// ⚠️ OpenAI / Claude 等 AI 服务屏蔽的地区 —— AI 策略组必须排除这些节点，
//    否则用户选中后会直接报「地区不支持」。实测香港、俄罗斯等均被屏蔽。
const AI_BLOCKED_REGIONS = ['HK', 'CN', 'MO', 'RU', 'IR', 'KP', 'CU', 'SY', 'VE', 'BY', 'MM', 'SD'];
// 建地区组的最小节点数（1 = 有节点就建组，让用户能看到所有地区入口）
const REGION_GROUP_MIN = 1;
// 最多建几个地区组（按节点数降序取前 N）
const REGION_GROUP_MAX = 8;

// 把节点名按地区归类 → [{ key, cn, flag, nodes: [name] }]（按节点数降序）
function groupByRegion(names) {
  const buckets = new Map();
  for (const n of names) {
    const r = regionOf(n);
    const key = r.key || 'XX';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(n);
  }
  const out = [];
  for (const [key, nodes] of buckets) {
    out.push({ key, cn: REGION_CN[key] || key, flag: REGION_FLAG[key] || '🌐', nodes });
  }
  // 节点多的排前面；XX（未识别）永远排最后
  out.sort((a, b) => (a.key === 'XX' ? 1 : 0) - (b.key === 'XX' ? 1 : 0) || b.nodes.length - a.nodes.length);
  return out;
}

// 建组：只保留「节点数 >= REGION_GROUP_MIN」且不是 XX 的地区，取前 REGION_GROUP_MAX 个
function buildRegionGroups(names) {
  return groupByRegion(names)
    .filter((g) => g.key !== 'XX' && g.nodes.length >= REGION_GROUP_MIN)
    .slice(0, REGION_GROUP_MAX);
}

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
// ── JSON 订阅配置解析 ──
// 两种常见形态：
//   1) Clash JSON:   { "proxies": [ {name, type, server, port, ...} ] }
//   2) sing-box JSON: { "outbounds": [ {type, tag, server, server_port, ...} ] }
// 节点结构统一成 parseNodes 内部使用的扁平形态（name/type/server/port/sec/sni/...），
// 这样下游的 regionOf / nodeLabel / to_clash 等都能直接复用。
const JSON_SKIP_TYPES = new Set(['direct', 'block', 'dns', 'selector', 'urltest', 'loadbalance', 'fallback', 'wireguard']);
const SINGBOX_PORT_KEYS = ['server_port', 'port'];
function parseJsonConfig(text) {
  let j;
  try { j = JSON.parse(text); } catch { return []; }
  if (!j || typeof j !== 'object') return [];
  const out = [];

  const pushClashNode = (p) => {
    if (!p || typeof p !== 'object') return;
    const name = cleanName(p.name || '');
    const server = String(p.server || '');
    if (!name || !server) return;
    const o = { name, type: String(p.type || '').toLowerCase(), server, port: p.port != null ? String(p.port) : '' };
    o.sec = String(p.cipher || p.encryption || p.method || '');
    o.sni = String(p.servername || p.sni || '');
    o.flow = String(p.flow || '');
    const tls = p.tls;
    if (tls === true || (tls && typeof tls === 'object' && tls.enabled !== false)) o.tlsRaw = 'tls';
    if (String(p.security || '').toLowerCase() === 'reality') o.tls = 'Reality';
    // 传输层参数（ws / grpc / h2）
    const net = String(p.network || p.net || '');
    if (net) o.net = net;
    const ws = p['ws-opts'] || p.wsOpts;
    if (ws && typeof ws === 'object') {
      if (ws.path) o.path = String(ws.path);
      const host = ws.headers?.Host || ws.headers?.host;
      if (host) o.host = String(host);
    }
    const grpc = p['grpc-opts'] || p.grpcOpts;
    if (grpc && typeof grpc === 'object' && (grpc['grpc-service-name'] || grpc.serviceName)) {
      o.path = String(grpc['grpc-service-name'] || grpc.serviceName);
    }
    const ro = p['reality-opts'] || p.realityOpts;
    if (ro && typeof ro === 'object') o.tls = 'Reality';
    out.push(o);
  };

  const pushSingboxNode = (ob) => {
    if (!ob || typeof ob !== 'object') return;
    const type = String(ob.type || '').toLowerCase();
    if (!type || JSON_SKIP_TYPES.has(type)) return;
    const name = cleanName(ob.tag || ob.type || '');
    const server = String(ob.server || ob.address || '');
    if (!name || !server) return;
    let port = '';
    for (const k of SINGBOX_PORT_KEYS) { if (ob[k] != null) { port = String(ob[k]); break; } }
    const o = { name, type, server, port };
    o.sec = String(ob.method || ob.security || ob.cipher || '');
    o.flow = String(ob.flow || '');
    // tls 在 sing-box 里是对象 { enabled, server_name, reality: {...} }
    const tls = ob.tls;
    if (tls && typeof tls === 'object') {
      if (tls.enabled !== false) o.tlsRaw = 'tls';
      if (tls.server_name) o.sni = String(tls.server_name);
      if (tls.reality && typeof tls.reality === 'object') o.tls = 'Reality';
    } else if (tls === true) o.tlsRaw = 'tls';
    const tr = ob.transport;
    if (tr && typeof tr === 'object') {
      o.net = String(tr.type || '');
      if (tr.path) o.path = String(tr.path);
      const host = tr.headers?.Host || tr.headers?.host;
      if (host) o.host = String(host);
      if (tr.service_name) o.path = String(tr.service_name);
    }
    out.push(o);
  };

  if (Array.isArray(j.proxies)) {
    for (const p of j.proxies) pushClashNode(p);
  }
  if (Array.isArray(j.outbounds)) {
    for (const ob of j.outbounds) pushSingboxNode(ob);
  }
  // 有些机场直接给裸数组
  if (!out.length && Array.isArray(j)) {
    for (const p of j) (p && p.server_port != null ? pushSingboxNode : pushClashNode)(p);
  }
  return out;
}

// 从 JSON 订阅配置里提取元信息（名称/流量/到期）
// 机场的 JSON 订阅常把套餐信息放在顶层或嵌套对象里，各家字段名不统一，
// 这里把常见的几种都认一遍，认不出就返回空（不影响节点解析）。
function parseJsonMeta(text) {
  const meta = { title: '', traffic_used: 0, traffic_total: 0, expire: 0 };
  let j;
  try { j = JSON.parse(text); } catch { return meta; }
  if (!j || typeof j !== 'object') return meta;

  // ── 名称：顶层 name/title/remark，或 profile.name / subscription.name ──
  const nameCandidates = [
    j.name, j.title, j.remark, j.profile_name,
    j.profile?.name, j.profile?.title,
    j.subscription?.name, j.subscription?.title,
    j.info?.name, j.info?.title,
  ];
  for (const c of nameCandidates) {
    const s = cleanName(c);
    // 过滤掉明显是内部标识的名字
    if (s && s.length >= 2 && s.length <= 64 && !/^[0-9a-f-]{16,}$/i.test(s)) {
      meta.title = s;
      break;
    }
  }

  // ── 流量：subscription-userinfo 同款字段，可能在顶层或嵌套 ──
  const flowSources = [j, j.subscription, j.traffic, j.info, j.user_info, j.userInfo, j.usage];
  for (const src of flowSources) {
    if (!src || typeof src !== 'object') continue;
    const up = Number(src.upload ?? src.up ?? 0) || 0;
    const dl = Number(src.download ?? src.down ?? 0) || 0;
    const total = Number(src.total ?? src.traffic_total ?? 0) || 0;
    if (total > 0) {
      // 兼容「已经是字节」与「单位是 GB」两种写法：小于 1e9 的一律按 GB 换算
      const factor = total >= 1e9 ? 1 : 1024 ** 3;
      meta.traffic_total = total * factor;
      meta.traffic_used = (up + dl) * factor;
    }
    const exp = Number(src.expire ?? src.expire_at ?? src.expired_at ?? 0) || 0;
    if (exp > 0) {
      // 兼容秒 / 毫秒
      meta.expire = exp > 1e12 ? Math.floor(exp / 1000) : exp;
    }
    if (meta.traffic_total || meta.expire) break;
  }
  // 顶层直接给字段的情况
  if (!meta.expire) {
    const exp = Number(j.expire ?? j.expire_at ?? j.expired_at ?? 0) || 0;
    if (exp > 0) meta.expire = exp > 1e12 ? Math.floor(exp / 1000) : exp;
  }
  return meta;
}

function parseNodes(body) {
  let text = String(body || '').trim();
  if (!text) return [];
  const URI = /^(ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\//i;
  if (!/^\s*proxies\s*:/m.test(text) && !URI.test(text)) {
    const dec = b64dec(text);
    if (dec) text = dec;
  }
  const out = [];

  // ── JSON 配置（Clash JSON 的 proxies[] / sing-box JSON 的 outbounds[]）──
  // 订阅链接带 ?flag=singbox 或客户端要 json 时会返回这两种，原先完全解析不出节点。
  if (text.startsWith('{')) {
    const jsonNodes = parseJsonConfig(text);
    if (jsonNodes.length) return jsonNodes;
  }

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
      if (o._xhttp && (k === 'path' || k === 'host' || k === 'mode')) {
        o.xhttp = o.xhttp || {};
        o.xhttp[k] = s;
        return;
      }
      if (o._m === 're' && /^(public-?key|short-?id)$/.test(k)) {
        o.tls = 'Reality';
        o.reality = o.reality || {};
        if (k === 'public-key' || k === 'publickey') o.reality['public-key'] = s;
        if (k === 'short-id' || k === 'shortid') o.reality['short-id'] = s;
        return;
      }
      o._m = '';
      if (k === 'name') o.name = cleanName(s);
      else if (k === 'type') o.type = s;
      else if (k === 'server') o.server = s;
      else if (k === 'port') o.port = s;
      else if (k === 'uuid' || k === 'id') o.uuid = s;
      else if (k === 'password' || k === 'auth') o.password = s;
      else if (k === 'alterid' || k === 'alter-id') o.alterId = s;
      else if (k === 'username' || k === 'user') o.username = s;
      else if (k === 'cipher' || k === 'method') o.sec = s;
      else if (k === 'network') o.net = s;
      else if (k === 'tls') o.tlsRaw = s;
      else if (k === 'security') o.tlsRaw = s === 'none' ? '' : s;
      else if (k === 'cipher' || k === 'encryption' || k === 'method') o.sec = s;
      else if (k === 'flow') o.flow = s;
      else if (k === 'sni' || k === 'servername') o.sni = s;
      else if (k === 'client-fingerprint' || k === 'clientfingerprint') o['client-fingerprint'] = s;
      else if (k === 'skip-cert-verify' || k === 'skipcertverify') o['skip-cert-verify'] = /^(true|1|yes)$/i.test(s);
      else if (k === 'udp') o.udp = /^(true|1|yes)$/i.test(s);
      else if (k === 'obfs') o.obfs = s;
      else if (k === 'obfs-password' || k === 'obfspassword') o['obfs-password'] = s;
      else if (k === 'congestion-controller' || k === 'congestioncontroller') o['congestion-controller'] = s;
      else if (k === 'udp-relay-mode' || k === 'udprelaymode') o['udp-relay-mode'] = s;
      else if (k === 'ws-opts') o._m = 'ws';
      else if (k === 'grpc-opts') o._m = 'grpc';
      else if (k === 'xhttp-opts') { o._m = ''; o._xhttp = true; }
      else if (k === 'reality-opts') o._m = 're';
    };
    // 流式写法里的嵌套对象单独抠出来(逗号切分会打碎它们)
    const nested = (o, rest) => {
      const w = rest.match(/ws-opts:\s*\{([^}]*)\}/);
      if (w) { const p = w[1].match(/path:\s*([^,}]+)/); if (p) o.path = yval(p[1]); }
      const g = rest.match(/grpc-opts:\s*\{([^}]*)\}/);
      if (g) { const p = g[1].match(/(?:grpc-)?service-?name:\s*([^,}]+)/); if (p) o.path = yval(p[1]); }
      const x = rest.match(/xhttp-opts:\s*\{([^}]*)\}/);
      if (x) {
        o.xhttp = o.xhttp || {};
        const p = x[1].match(/(?:^|,)\s*path:\s*([^,}]+)/);
        const h = x[1].match(/(?:^|,)\s*host:\s*([^,}]+)/);
        const m = x[1].match(/(?:^|,)\s*mode:\s*([^,}]+)/);
        if (p) o.xhttp.path = yval(p[1]);
        if (h) o.xhttp.host = yval(h[1]);
        if (m) o.xhttp.mode = yval(m[1]);
      }
      const r = rest.match(/reality-opts:\s*\{([^}]*)\}/);
      if (r) {
        o.tls = 'Reality';
        o.reality = o.reality || {};
        const pk = r[1].match(/(?:^|,)\s*public-?key:\s*([^,}]+)/);
        const sid = r[1].match(/(?:^|,)\s*short-?id:\s*([^,}]+)/);
        if (pk) o.reality['public-key'] = yval(pk[1]);
        if (sid) o.reality['short-id'] = yval(sid[1]);
      }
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
              if (v && typeof v === 'object') {
                // ⚠️ nested() 的文本正则匹配不到 JSON 形态的 "reality-opts":{...}，
                //    这里就地展开（否则 vless-reality 的公钥/短 ID 整段丢失，
                //    生成的 sing-box 输出缺 reality 字段）
                if (k === 'reality-opts') {
                  cur.tls = 'Reality';
                  cur.reality = cur.reality || {};
                  if (v['public-key']) cur.reality['public-key'] = String(v['public-key']);
                  if (v['short-id']) cur.reality['short-id'] = String(v['short-id']);
                } else if (k === 'ws-opts') {
                  if (v.path) cur.path = String(v.path);
                  const h = v.headers && (v.headers.Host || v.headers.host);
                  if (h) cur.host = String(h);
                } else if (k === 'grpc-opts') {
                  if (v['grpc-service-name']) cur.path = String(v['grpc-service-name']);
                } else if (k === 'xhttp-opts') {
                  cur.xhttp = cur.xhttp || {};
                  if (v.path) cur.xhttp.path = String(v.path);
                  if (v.host) cur.xhttp.host = String(v.host);
                  if (v.mode) cur.xhttp.mode = String(v.mode);
                }
                continue;   // 其余嵌套对象仍交给 nested()
              }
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
        n.uuid = o.id || '';
        n.alterId = o.aid || o.alterId || 0;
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
      if (cm) n.password = ud.slice(cm[1].length + 1);
      if (params.plugin) n.net = n.net || params.plugin.split(/[;?]/)[0].trim();
    } else {
      hostPort(head);
      const at = head.lastIndexOf('@');
      const userinfo = at > 0 ? head.slice(0, at) : '';
      const uiDec = (() => { try { return decodeURIComponent(userinfo); } catch { return userinfo; } })();
      if (scheme === 'vless') n.uuid = uiDec;
      else if (scheme === 'trojan' || scheme === 'trojan-go' || scheme === 'hysteria' || scheme === 'hysteria2' || scheme === 'hy2' || scheme === 'tuic' || scheme === 'anytls') {
        if (scheme === 'tuic') {
          // tuic userinfo 形态："uuid:password" 组合（%3A 编码）/ 仅 uuid（password 在 query）
          const idx = uiDec.indexOf(':');
          if (idx > 0) {
            n.uuid = uiDec.slice(0, idx);
            n.password = params.password || uiDec.slice(idx + 1);
          } else {
            n.uuid = params.uuid || uiDec;
            n.password = params.password || '';
          }
        } else {
          n.password = userinfo;   // 密码保持原样（避免 decode 误伤字面 % 字符）
        }
      }
      n.net = params.type || params.mode || '';
      n.tlsRaw = params.security || (params.pbk ? 'reality' : params.obfs ? 'tls' : '');
      n.sec = params.encryption && params.encryption !== 'none' ? params.encryption : '';
      n.flow = params.flow || '';
      n.sni = params.sni || params.peer || '';
      n.path = params.path || params.serviceName || '';
      n.pbk = params.pbk || '';
      n.sid = params.sid || '';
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

// 详情页节点预览：名称 / 协议 / 地址端口
function nodeDetailLine(n) {
  const r = n.region || regionOf(n.name);
  const type = cleanVal(n.type).toLowerCase() || '未知';
  const host = [n.server, n.port].filter(Boolean).join(':') || '未识别地址';
  return `• ${r.flag || '🌐'} ${esc(short(nodeLabel(n), 22))} · ${esc(type)} · <code>${esc(short(host, 36))}</code>`;
}

// 统一节点来源：已保存正文 → 原订阅地址 → Sub-Store V2Ray 转换。
// 本地导入订阅没有 url，但 Sub-Store 的 V2Ray 转换仍可拿到节点。
async function collectEntryNodes(cid, entry) {
  const nodes = [];
  const errors = [];
  for (const s of entrySubs(cid, entry)) {
    let parsed = [];
    if (s.bundle && s.nodes?.length) parsed = parseNodes(s.nodes.join('\n'));
    else if (s.flow?.raw) parsed = parseNodes(s.flow.raw);
    if (parsed.length) {
      nodes.push(...parsed);
      continue;
    }
    if (s.url) {
      try {
        const r = await fetchNodes(s.url);
        if (r.nodes?.length) { nodes.push(...r.nodes); continue; }
        if (r.err) errors.push(r.err);
      } catch (e) { errors.push(e.message); }
    }
    if (s.name) {
      try {
        const r = await fetchNodes(linkOf(s, 'V2Ray'));
        if (r.nodes?.length) { nodes.push(...r.nodes); continue; }
        if (r.err) errors.push(r.err);
      } catch (e) { errors.push(e.message); }
    }
  }
  return { nodes, errors };
}

// 单个订阅/聚合的流量汇总(取已存 flow，页面不阻塞)
// 手动设定值优先：聚合时逐条用 effTotal/effUsed/effExpire
function entryFlow(entry) {
  if (entry.kind === 'agg') {
    const t = { upload: 0, download: 0, total: 0, expire: 0, nodes: 0, agg: true, count: 0, unlimited: false };
    for (const s of subsOf(entry.cid)) {
      const f = s.flow; if (!f) continue;
      t.count++;
      const used = effUsed(s);
      t.download += used; // 汇总口径：全部算进 download（上传/下载拆分对汇总无意义）
      if (effUnlimited(s)) t.unlimited = true;
      else t.total += effTotal(s);
      t.nodes += f.nodes || 0;
      const e = effExpire(s);
      if (e && !effExpireNever(s) && (!t.expire || e < t.expire)) t.expire = e;
    }
    if (t.unlimited) t.total = 0;
    return t;
  }
  const s = subsOf(entry.cid).find(x => x.name === entry.name);
  if (!s) return null;
  const f = { ...(s.flow || {}) };
  // 用生效值覆盖，页面/卡片直接读这套字段
  f.upload = 0;
  f.download = effUsed(s);
  f.total = effUnlimited(s) ? 0 : effTotal(s);
  f.expire = effExpireNever(s) ? 0 : effExpire(s);
  f.unlimited = effUnlimited(s);
  f.never = effExpireNever(s);
  f.manual = !!manualBadge(s);
  return f;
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
  const unlimited = !!flow.unlimited;
  const total = flow.total || 0;
  const left = total ? Math.max(total - used, 0) : 0;
  const pct = total ? Math.min(100, Math.round(used / total * 100)) : 0;
  const cls = pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : '';
  const nodes = nodesCount ?? flow.nodes ?? 0;
  const expTxt = flow.never ? '♾ 不限时间' : (flow.expire ? date(flow.expire) : '长期有效');

  const head = unlimited
    ? `<div class="big">♾ 不限量<small>${used ? `已用 ${hum(used)}` : ''}</small></div>
       <div class="grid">
         <div class="cell"><div class="k">📈 已用</div><div class="v">${used ? hum(used) : '0B'}</div></div>
         <div class="cell"><div class="k">⏰ 到期</div><div class="v">${expTxt}</div></div>
         <div class="cell"><div class="k">📦 节点</div><div class="v" id="nc">${nodes}</div></div>
         <div class="cell"><div class="k">✍️ 来源</div><div class="v">${flow.manual ? '手动设定' : '机场未设上限'}</div></div>
       </div>`
    : total
    ? `<div class="big">${hum(left)}<small>剩余 / ${hum(total)}</small></div>
       <div class="bar ${cls}"><i style="width:${pct}%"></i></div>
       <div class="grid">
         <div class="cell"><div class="k">📈 已用</div><div class="v">${hum(used)} · ${pct}%</div></div>
         <div class="cell"><div class="k">⏰ 到期</div><div class="v">${expTxt}</div></div>
         <div class="cell"><div class="k">📦 节点</div><div class="v" id="nc">${nodes}</div></div>
         <div class="cell"><div class="k">⬆️ 上行 / ⬇️ 下行</div><div class="v">${hum(flow.upload || 0)} / ${hum(flow.download || 0)}</div></div>
       </div>`
    : `<div class="big gray"><span id="nc">${nodes}</span><small>个节点</small></div>
       <div class="grid">
         <div class="cell"><div class="k">📈 已用流量</div><div class="v">${used ? hum(used) : '未知'}</div></div>
         <div class="cell"><div class="k">⏰ 到期</div><div class="v">${expTxt}</div></div>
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
      const unlimited = effUnlimited(s);
      const never = effExpireNever(s);
      const t = effTotal(s);
      const left = unlimited ? '♾ 不限量'
        : t ? hum(Math.max(t - effUsed(s), 0))
        : never ? '♾ 不限时间'
        : (effExpire(s) ? date(effExpire(s)) : '—');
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
// 分组设计：**每个格式只在一个组里出现**，避免重复项让用户困惑。
// 「一键唤端」组内每一项都带专属 scheme，点了直接拉起对应 App。
// 「通用格式」组只放不绑定特定客户端的输出。
const FORMAT_GROUPS = [
  { name: '📱 手机端 · 安卓', items: [
    'CMFA', 'FlClash', 'Bettbox', 'NekoBox', 'Karing', 'Hiddify', 'V2Ray', 'Surfboard',
  ] },
  { name: '📱 手机端 · iOS', items: [
    '小火箭', 'Surge', 'Quantumult X', 'Loon', 'Stash', 'Egern', 'Anywhere',
  ] },
  { name: '💻 电脑端', items: [
    'Clash Verge', 'Mihomo Party', 'FlClash 桌面', 'Surge Mac', 'V2RayN',
  ] },
  { name: '🧩 通用格式', items: [
    'Clash Meta', 'Clash', 'Sing-box', 'URI 列表', 'JSON 通用',
  ] },
];

// 两级菜单的数据源：Telegram 与网页共用，避免两边客户端列表再次漂移。
const FORMAT_PLATFORMS = [
  { key: 'android', name: '📱 手机端 · 安卓', items: ['CMFA', 'FlClash', 'Bettbox', 'NekoBox', 'Karing', 'Hiddify', 'V2Ray', 'Surfboard'] },
  { key: 'ios', name: '📱 手机端 · iOS', items: ['Shadowrocket', 'Surge', 'QX', 'Loon', 'Stash', 'Egern', 'Anywhere'] },
  { key: 'desktop', name: '💻 电脑端', items: ['ClashVerge', 'MihomoParty', 'FlClashPC', 'SurgeMac', 'V2RayN'] },
  { key: 'generic', name: '🧩 通用格式', items: ['ClashMeta', 'Clash', 'sing-box', 'URI', 'JSON'] },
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
    .replace('{rawurl}', url)          // Anywhere 明确要求不编码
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
.fmt.no{opacity:.62}
.fmt.no .fname{color:var(--warn)}
.warnbox{background:color-mix(in srgb,var(--warn) 12%,transparent);border:1px solid color-mix(in srgb,var(--warn) 35%,transparent);border-radius:14px;padding:13px 15px;margin:14px 0 4px;font-size:13px;line-height:1.75;color:var(--fg);white-space:pre-wrap}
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

// 协议 → 客户端支持矩阵。
// 用于在格式选择页提前标出「该订阅用不了的格式」，避免用户在客户端里
// 导入后发现 0 节点（真实痛点：Surfboard/Surge/Loon/QX 不支持 VLESS/Reality）。
// 注意：多数「客户端条目」（FlClash/CMFA/ClashVerge 等）底层输出的是 ClashMeta
// 配置，协议支持度等同于 ClashMeta —— 这里按「输出格式族」判定，不按客户端名。
const CLASH_FAMILY = ['ClashMeta', 'Clash', 'Stash', 'ClashVerge', 'MihomoParty', 'FlClash', 'FlClashPC', 'CMFA', 'Bettbox', 'NekoBox', 'Karing', 'Hiddify'];
const GENERIC_FAMILY = ['V2Ray', 'V2RayN', 'URI', 'JSON'];
const SINGBOX_FAMILY = ['sing-box', 'Anywhere'];
const PROTO_CLIENTS = {
  vless:     [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', ...GENERIC_FAMILY],
  reality:   [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', ...GENERIC_FAMILY],
  ssr:       [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', ...GENERIC_FAMILY],
  vmess:     [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', ...GENERIC_FAMILY],
  trojan:    [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', 'QX', ...GENERIC_FAMILY],
  ss:        [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', 'QX', ...GENERIC_FAMILY],
  hysteria2: [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', ...GENERIC_FAMILY],
  tuic:      [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', ...GENERIC_FAMILY],
  anytls:    [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', ...GENERIC_FAMILY],
  snell:     [...CLASH_FAMILY, 'Surfboard', 'Egern', ...GENERIC_FAMILY],
};
// 私有协议名 → 实际协议（与 PRIVATE_TYPE_MAP 对应，用于格式页警示）
const PROTO_ALIAS = { x365: 'vless' };
// 检测订阅包含的「挑剔协议」；返回需要警示的格式集合
function detectStrictProtocols(nodes) {
  const found = new Set();
  for (const n of (nodes || [])) {
    let t = String(n.type || '').toLowerCase();
    t = PROTO_ALIAS[t] || t;
    if (PROTO_CLIENTS[t]) found.add(t);
    // reality 是 vless 的增强握手，节点 type 仍是 vless
    if (n['reality-opts'] || n.reality) found.add('reality');
  }
  if (!found.size) return { found: [], blocked: new Set() };
  // 某格式被"封杀" = 它不在任一已出现协议的支持列表里
  const blocked = new Set();
  for (const t of TARGET_KEYS) {
    for (const p of found) {
      if (!PROTO_CLIENTS[p].includes(t)) { blocked.add(t); break; }
    }
  }
  // 只保留「真的挡住某些格式」的协议用于提示。
  // 例：SS 是通用支持的，不该出现在"本订阅含 SS / VLESS"这种文案里。
  const strict = [...found].filter(p =>
    TARGET_KEYS.some(t => !PROTO_CLIENTS[p].includes(t)));
  return { found: strict, blocked };
}

function renderPickPage(entry) {
  entry = { ...entry, title: dispTitle(entry) };
  const isShortPage = !!entry.shortPage;
  const byLabel = {};
  // 标签和键名都接受（FORMAT_GROUPS 里两种写法混用，避免漏项）
  for (const k of TARGET_KEYS) { byLabel[TARGETS[k].label] = k; byLabel[k] = k; }

  // ⚠️ 必须去重：同一格式若被多个组引用，会渲染成多个重复卡片（用户反馈过）。
  //    策略 = 先到先得，后面的组跳过已被前面组占用的格式。
  const groups = [];
  const used = new Set();
  for (const g of FORMAT_GROUPS) {
    const items = g.items.map(l => byLabel[l]).filter(t => t && !used.has(t));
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
    // /s/ 只由 PUBLIC_BASE 承载；SHORT_BASE 只承载 /g/ 与 /d/。
    // 两者混用会生成 haohannb.cc.cd/s/... 这种未配置路由的 404 链接。
    const url = isShortPage
      ? `${PUBLIC_BASE}/s/${entry.code}/${encodeURIComponent(t)}`
      : clientLink(entry, t);
    fmts[t] = { url, open: deepLink(entry, t, url) };
  }

  let rows = '';
  const blocked = entry.strict?.blocked || new Set();
  for (const g of groups) {
    rows += `<div class="sec">${esc(g.name)}</div>`;
    for (const t of g.items) {
      const canOpen = !!fmts[t].open;
      const dft = t === DEFAULT_FMT;
      const warn = blocked.has(t);
      // data-op 用唯一序号做键：同一格式在多个平台组出现时 id 不能重复
      rows += `<div class="fmt${dft ? ' on' : ''}${warn ? ' no' : ''}" data-t="${esc(t)}" onclick="pick('${esc(t)}')">`
        + `<span class="fbadge">${esc(TARGETS[t].badge || t.slice(0, 2).toUpperCase())}</span>`
        + `<span class="fbody"><span class="fname">${esc(TARGETS[t].label)}`
        + (warn ? ' ⚠️' : '') + `</span>`
        + `<span class="fdesc">${esc(warn ? '不支持本订阅的协议，导入后为空' : (TARGETS[t].desc || ''))}</span></span>`
        + (canOpen ? `<a class="fopen" data-op="${esc(t)}" href="${esc(fmts[t].open)}" onclick="openApp(event,'${esc(t)}')">打开</a>` : '')
        + `</div>`;
    }
  }

  // 协议警示条：明确告诉用户哪类格式用不了、该换什么
  const strictHint = blocked.size
    ? `<div class="warnbox">⚠️ 本订阅含 <b>${esc((entry.strict.found || []).join(' / ').toUpperCase())}</b> 协议的节点，`
      + `下面标 ⚠️ 的格式不支持它（导入后会没有节点）。\n`
      + `建议改用：<b>Clash Meta</b> · <b>sing-box</b> · <b>小火箭</b> · <b>Stash</b> · <b>Egern</b></div>`
    : '';

  const body = `<h1>${esc(entry.title || '订阅')}</h1>
${entry.meta ? `<div class="meta">${esc(entry.meta)}</div>` : ''}
${strictHint}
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
      '<blockquote>🧭 <b>订阅列表底部按钮</b> <i>（一点即用）</i>\n'
        + '📦 自建合集 · 🔗 聚合链接\n'
        + '⏰ 临期提醒 · 🔄 更新订阅\n'
        + '⚡ 节点测速 · ❓ 使用帮助</blockquote>',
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
      '/r  刷新流量·到期·标题（不删除任何内容；403/429/超时保留旧值）',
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
  for (const k of TARGET_KEYS) { byLabel[TARGETS[k].label] = k; byLabel[k] = k; }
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
      '🧭 <b>订阅列表底部按钮</b> <i>（一点即用）</i>',
      '📦 自建合集 · 🔗 聚合链接',
      '⏰ 临期提醒 · 🔄 更新订阅',
      '⚡ 节点测速 · ❓ 使用帮助',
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

// ── 手动覆盖（源站不给流量/到期时的兜底）────────────────────────
// 自建/分享类订阅常常没有 subscription-userinfo 头，列表只能显示「源站未提供」。
// 用户知道自己的套餐额度，允许手动设定；也可用「不限量 / 不限时间」表示无限制。
const MANUAL_UNLIMITED = -1; // manual.total 的哨兵：不限量
const MANUAL_NEVER = -1;     // manual.expire 的哨兵：不限时间
// 等待用户输入手动值的状态（chat_id → { code, field }）
// 内存态即可：重启后用户重新点一下按钮就行，无需落盘
const pendingManual = {};

// ── 手动输入解析 ──
// ⚠️ 单位约定：本 bot 内部一律用**字节**（源站头就是字节，hum() 负责换算显示）。
//    用户输入的是 GB/TB，解析后必须乘回 1024^3，否则会显示成 500B 这种笑话。
const GB = 1024 ** 3;
const SIZE_UNITS = {
  B: 1,
  K: 1024, KB: 1024, KIB: 1024,
  M: 1024 ** 2, MB: 1024 ** 2, MIB: 1024 ** 2,
  G: GB, GB: GB, GIB: GB,
  T: 1024 * GB, TB: 1024 * GB, TIB: 1024 * GB,
  P: 1024 * 1024 * GB, PB: 1024 * 1024 * GB,
};
// '500GB' / '1.5TB' / '2T' / '800' → 字节数
function parseSizeToGb(text) {
  const m = String(text || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]{0,3})$/);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = (m[2] || 'GB').toUpperCase();
  if (!(unit in SIZE_UNITS)) return null;
  return num * SIZE_UNITS[unit];
}
// 解析流量设定：'500GB' / '已用 100GB' / '1TB 已用 100GB' / '不限量'
function parseFlowInput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^(不限量?|无限|无限制|unlimited|∞)$/i.test(raw)) return { total: MANUAL_UNLIMITED };
  const out = {};
  const usedM = raw.match(/(?:已用|used)\s*[:：]?\s*([0-9.]+\s*[A-Za-z]{0,3})/i);
  let rest = raw;
  if (usedM) {
    const gb = parseSizeToGb(usedM[1]);
    if (gb !== null) out.used = gb;
    rest = (raw.slice(0, usedM.index) + raw.slice(usedM.index + usedM[0].length)).trim();
  }
  if (rest) {
    const gb = parseSizeToGb(rest);
    if (gb !== null) out.total = gb;
  }
  return Object.keys(out).length ? out : null;
}
// 解析到期设定：'2027-01-01' / '30天' / '不限时间'
// 日期按服务器本地时区解释，与 date() 展示口径一致
function parseExpireInput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^(不限时间|不限|长期|长期有效|永久|永不过期|∞|unlimited)$/i.test(raw)) return MANUAL_NEVER;
  const dm = raw.match(/^([0-9]{1,4})\s*(?:天|d|day|days)?$/i);
  if (dm) {
    const days = Number(dm[1]);
    if (days > 0 && days <= 36500) return Math.floor(Date.now() / 1000) + days * 86400;
  }
  const cm = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (cm) {
    const dt = new Date(Number(cm[1]), Number(cm[2]) - 1, Number(cm[3]), 23, 59, 59);
    if (!Number.isNaN(dt.getTime())) return Math.floor(dt.getTime() / 1000);
  }
  return null;
}

// 生效值解析：手动值优先于源站值
function mTotal(s) {
  const v = s?.manual?.total;
  if (v === undefined || v === null) return null;
  return Number(v);
}
function mUnlimited(s) {
  return mTotal(s) === MANUAL_UNLIMITED;
}
function mExpire(s) {
  const v = s?.manual?.expire;
  if (v === undefined || v === null) return null;
  return Number(v);
}
function mExpireNever(s) {
  return mExpire(s) === MANUAL_NEVER;
}
// 生效总量（GB）：手动优先；不限量返回 0（由 effUnlimited 判断）
function effTotal(s) {
  const m = mTotal(s);
  if (m === MANUAL_UNLIMITED) return 0;
  if (m !== null && m > 0) return m;
  return saneTotal(s?.flow);
}
// 是否不限量：手动设定优先，其次是源站哨兵值
function effUnlimited(s) {
  if (mUnlimited(s)) return true;
  const t = Number(s?.flow?.total) || 0;
  // 源站哨兵值：正常套餐到不了 1PB（字节），超过即视为「不限量」
  return t > SANE_TOTAL_MAX;
}
// 生效已用量（GB）：手动优先
function effUsed(s) {
  const m = s?.manual?.used;
  if (m !== undefined && m !== null && Number.isFinite(Number(m))) return Number(m);
  const f = s?.flow || {};
  return (f.upload || 0) + (f.download || 0);
}
// 生效到期时间戳（秒）：手动优先；不限时间返回 0
function effExpire(s) {
  const m = mExpire(s);
  if (m === MANUAL_NEVER) return 0;
  if (m !== null && m > 0) return m;
  return Number(s?.flow?.expire) || 0;
}
function effExpireNever(s) {
  return mExpireNever(s);
}
// 手动设定标记（提示用户这不是源站数据）
function manualBadge(s) {
  const m = s?.manual;
  if (!m) return '';
  if (m.total !== undefined && m.total !== null) return '✍️ ';
  if (m.expire !== undefined && m.expire !== null) return '✍️ ';
  return '';
}
// 到期展示文案
function expireText(s) {
  if (effExpireNever(s)) return '不限时间';
  const e = effExpire(s);
  if (!e) {
    const hint = s?.flow?.expireHint;
    return hint ? `到期${hint}` : '未知';
  }
  const d = daysLeft(e);
  if (d < 0) return `已过期 ${-d} 天`;
  if (d === 0) return '今天到期';
  if (d > 3650) return date(e);
  return `剩 ${d} 天`;
}
// 流量展示文案（剩余部分）
function flowText(s) {
  if (effUnlimited(s)) {
    const u = effUsed(s);
    return u ? `不限量·已用${hum(u)}` : '不限量';
  }
  const t = effTotal(s);
  if (t) {
    const left = Math.max(t - effUsed(s), 0);
    return `剩 ${humPair(left, t)[0]}`;
  }
  const f = s?.flow || {};
  if (f.remainHint) return `剩 ${f.remainHint}`;
  if (f.totalHint) return `共 ${f.totalHint}`;
  return '';
}

function subStats(subs) {
  let left = 0, hasTotal = false, nodes = 0, warn = 0;
  const counts = { ok: 0, warn: 0, urgent: 0, expired: 0, unknown: 0 };
  for (const s of subs) {
    const f = s.flow || {};
    const t = effTotal(s);
    if (t && !effUnlimited(s)) { hasTotal = true; left += Math.max(t - effUsed(s), 0); }
    nodes += f.nodes || s.nodes?.length || 0;
    const rank = subStatus(s).rank;
    if (rank <= 2) warn++;
    if (rank === 0) counts.expired++;
    else if (rank === 1) counts.urgent++;
    else if (rank === 2) counts.warn++;
    else if (rank === 3) counts.ok++;
    else counts.unknown++;
  }
  return { left, hasTotal, nodes, warn, counts };
}

function soonText(subs) {
  if (!subs.length) return { text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' };
  const list = subs.filter(s => effExpire(s) && !effExpireNever(s))
    .map(s => ({ s, d: daysLeft(effExpire(s)) }))
    .filter(x => x.d <= 14)
    .sort((a, b) => a.d - b.d);
  if (!list.length) {
    const nxt = subs.filter(s => effExpire(s) && !effExpireNever(s))
      .map(s => daysLeft(effExpire(s))).sort((a, b) => a - b)[0];
    return {
      parse_mode: 'HTML',
      text: `⏰ <b>临期订阅</b>\n\n✅ 14 天内没有订阅到期${nxt ? `\n<i>最近一个还有 ${nxt} 天</i>` : ''}`,
    };
  }
  const lines = list.map(x => {
    const f = x.s.flow || {};
    const unlimited = effUnlimited(x.s);
    const used = effUsed(x.s);
    const t = effTotal(x.s);
    const left = (!unlimited && t) ? hum(Math.max(t - used, 0)) : '';
    const when = x.d < 0 ? `<b>已过期 ${-x.d} 天</b>` : x.d === 0 ? '<b>今天到期</b>' : `剩 <b>${x.d}</b> 天`;
    const e = x.d < 0 ? '❌' : x.d <= 3 ? '🔴' : '🟡';
    const info = [`⏰ ${when}`, date(effExpire(x.s)), left ? `剩 ${left}` : ''].filter(Boolean).join(' · ');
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
  const unlimited = effUnlimited(s);
  const st = effTotal(s);
  const used = effUsed(s);
  const exp = effExpire(s);
  const never = effExpireNever(s);
  // 源站既不给流量也不给到期时间，且用户也没手动设 → 无已知状态，别用绿灯误导。
  // 例外：正文线索（剩余/总量/已用/重置天数/到期文字）也算「有信息」——
  // 否则会出现「灯是 ⚪、旁边文字却写剩 919.16 GB」的自相矛盾。
  if (!unlimited && !st && !exp && !never && !used) {
    if (f.remainHint || f.totalHint || f.usedHint || f.resetDays != null) {
      return { e: '🟢', rank: 3 };
    }
    const eh = String(f.expireHint || '');
    if (eh) {
      if (/长期有效|永久|不限时|永不过期/.test(eh)) return { e: '🟢', rank: 3 };
      const m = /^([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})$/.exec(eh);
      if (m) {
        const ts = Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime() / 1000);
        const dd = daysLeft(ts);
        if (dd < 0) return { e: '❌', rank: 0 };
        if (dd <= 7) return { e: '🔴', rank: 1 };
        if (dd <= 30) return { e: '🟡', rank: 2 };
        return { e: '🟢', rank: 3 };
      }
      return { e: '🟢', rank: 3 };
    }
    return { e: '⚪', rank: 4 };
  }
  const d = never ? null : (exp ? daysLeft(exp) : null);
  const pct = (st && !unlimited) ? used / st * 100 : 0;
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
function originHost(s) {
  if (!s?.url) return '';
  try {
    return new URL(s.url).hostname.replace(/^www\./i, '');
  } catch {
    return short(s.url, 28);
  }
}
function originLabel(s) {
  if (!s?.url) return '<i>本地导入</i>';
  const host = originHost(s) || '打开原链';
  return `<a href="${esc(s.url)}">${esc(short(host, 30))} ›</a>`;
}
// 列表拆成「摘要 + 每项 blockquote 卡片」，便于按 TG 4096 上限分页
// 美化要点：blockquote 左侧竖线做视觉分组；标题行粗体+状态灯；数据行用等宽条
function listParts(subs, cid) {
  if (!subs.length) return { head: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。', rows: [] };
  const titles = listTitles(subs);
  const stat = subStats(subs);
  const bits = [`<b>${subs.length}</b> 订阅`];
  if (stat.hasTotal) bits.push(`剩 <b>${hum(stat.left)}</b>`);
  const statusBits = [
    stat.counts.ok ? `🟢 ${stat.counts.ok}` : '',
    stat.counts.warn ? `🟡 ${stat.counts.warn}` : '',
    stat.counts.urgent ? `🔴 ${stat.counts.urgent}` : '',
    stat.counts.expired ? `❌ ${stat.counts.expired}` : '',
    stat.counts.unknown ? `⚪ ${stat.counts.unknown}` : '',
  ].filter(Boolean);
  const head = `📊 <b>订阅列表</b> · <i>${bits.join(' · ')}</i>`
    + (statusBits.length ? `\n${statusBits.join(' · ')}` : '');
  const divider = '<i>──────</i>';
  const rows = subs.map((s, i) => {
    const f = s.flow || {};
    const link = cid ? subPageLink(cid, s) : '';
    const st = subStatus(s);
    const unlimited = effUnlimited(s);
    const used = effUsed(s);
    const exp = effExpire(s);
    const never = effExpireNever(s);
    const d = (!never && exp) ? daysLeft(exp) : null;
    const badge = manualBadge(s);
    // 两行紧凑卡片：标题 / 关键指标（手机端优先保证 8 条订阅可见）
    const l1 = `${st.e} <code>${String(i + 1).padStart(2, '0')}</code> <b>${badge}${esc(short(titles[i], 18))}</b>`
      + (link ? `  <a href="${esc(link)}">取链接 ›</a>` : '');
    const meta = [];
    if (f.nodes) meta.push(`${f.nodes} 节点`);
    if (never) {
      meta.push('♾️ 长期');
    } else if (d != null) {
      const dMark = d < 0 ? '❌' : d <= 7 ? '🔴' : d <= 30 ? '🟡' : '';
      meta.push(d < 0 ? '❌ 过期' : d <= 30 ? `${dMark}${d} 天` : date(exp));
    } else if (f.expireHint) meta.push(`到期${f.expireHint}`);
    if (unlimited) {
      meta.push(used ? `已用 ${hum(used)}` : '♾️ 不限量');
    } else {
      const t = effTotal(s);
      if (t) {
        const pct = used / t * 100;
        const fMark = pct >= 90 ? '🔴' : pct >= 70 ? '🟠' : '';
        meta.push(`${fMark}剩 ${humPair(Math.max(t - used, 0), t)[0]}`);
      } else if (f.remainHint) {
        meta.push(`剩 ${f.remainHint}`);
      } else if (f.totalHint) {
        meta.push(`共 ${f.totalHint}`);
      }
    }
    const body = [l1, `↳ ${meta.join(' · ') || '⚪ 暂无信息'}`].join('\n');
    return i < subs.length - 1 ? `${body}\n${divider}` : body;
  });
  return { head, rows };
}
const LIST_MAX = 3800;
// ────────── 列表分页（单条消息 + 翻页按钮）──────────
// 每页最多显示的订阅条数（同时受 LIST_MAX 字符上限约束）
// 8 条 = 编号按钮 2 行（每行 4 个），手机端一屏能看到完整订阅信息
const LIST_PAGE_SIZE = 8;
// 分页版本：只渲染一页，带翻页与快捷功能按钮
async function listPagePayload(subs, cid, page = 1) {
  if (cid) {
    subs = (await reconcileUserSubs(cid, subsOf(cid))).list;
    subs.forEach(s => bindCode('sub', cid, s));
    setSubs(cid, subs);
  }
  if (!subs.length) return { parse_mode: 'HTML', disable_web_page_preview: true, text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' };
  const { head, rows } = listParts(subs, cid);
  // 按「条数 + 字符数」双重限制切页
  const pages = [];
  let cur = [], curIdx = [], len = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (cur.length && (cur.length >= LIST_PAGE_SIZE || len + r.length > LIST_MAX)) {
      pages.push({ rows: cur, idx: curIdx });
      cur = []; curIdx = []; len = 0;
    }
    cur.push(r); curIdx.push(i); len += r.length + 2;
  }
  if (cur.length) pages.push({ rows: cur, idx: curIdx });
  const total = Math.max(1, pages.length);
  const p = Math.max(1, Math.min(total, Math.round(Number(page)) || 1));
  const current = pages[p - 1] || { rows: [], idx: [] };
  const lines = [head];
  if (total > 1) lines.push(`<i>第 ${p}/${total} 页 · 每页 ${LIST_PAGE_SIZE} 条</i>`);
  lines.push('', ...current.rows);
  const kb = [];
  // 编号快捷行：点数字直接打开对应订阅详情（当前页的条目）
  // 每行 4 个：手机端宽度更稳，编号文字不会被截断
  const nums = [];
  for (const idx of current.idx) {
    const s = subs[idx];
    if (!s) break;
    const st = subStatus(s);
    nums.push({ text: `${st.e}${idx + 1}`, callback_data: `detail:${s.code || bindCode('sub', cid, s)}` });
  }
  for (let i = 0; i < nums.length; i += 4) kb.push(nums.slice(i, i + 4));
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
  ]);
  kb.push([
    { text: '⏰ 临期提醒', callback_data: 'lf:list:soon' },
    { text: '🔄 更新订阅', callback_data: 'lf:list:refresh' },
  ]);
  kb.push([
    { text: '⚡ 节点测速', callback_data: 'lf:list:speed' },
    { text: '❓ 使用帮助', callback_data: 'lf:list:help' },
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
async function listPayload(subs, cid) {
  if (cid) {
    subs = (await reconcileUserSubs(cid, subsOf(cid))).list;
    subs.forEach(s => bindCode('sub', cid, s));
    setSubs(cid, subs);
  }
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
// ══════════════════ 授权认证（access control）══════════════════
// 环境变量 ALLOWED_IDS 里的人 = 管理员（天然可用）；其他人默认无权使用，
// 但可以自助提交申请，由管理员在 TG 里一键批准/拒绝，批准结果落在 DB.auth。
// 这样「谁能用我的 bot」不再需要改环境变量重启服务。
const ADMIN_IDS = ALLOWED.slice();

function authStore() {
  DB.auth = DB.auth || {};
  DB.auth.pending = DB.auth.pending || {};
  DB.auth.approved = DB.auth.approved || {};
  return DB.auth;
}
function isAdmin(cid) { return ADMIN_IDS.includes(String(cid)); }
function isApproved(cid) { return !!authStore().approved[String(cid)]; }
function authPendingOf(cid) { return authStore().pending[String(cid)] || null; }
function authPendingList() { return Object.values(authStore().pending).sort((a, b) => (a.at || 0) - (b.at || 0)); }
function authApprovedList() { return Object.values(authStore().approved).sort((a, b) => (b.at || 0) - (a.at || 0)); }
function fmtAt(ts) {
  const d = new Date(Number(ts) || Date.now());
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function whoLine(u) {
  const nm = esc(u.name || '用户');
  const un = u.username ? ` (@${esc(u.username)})` : '';
  return `${nm}${un} <code>${esc(String(u.id))}</code>`;
}
function authNameOf(from) {
  if (!from) return { name: '', username: '' };
  return {
    name: [from.first_name, from.last_name].filter(Boolean).join(' ').trim(),
    username: from.username || '',
  };
}
function allowed(cid) { return !ALLOWED.length || ALLOWED.includes(String(cid)) || isApproved(cid); }

// 未授权用户看到的引导页：说明需要授权 + 一个自助申请按钮
function authGateText(cid) {
  const p = authPendingOf(cid);
  const lines = [
    p ? '⏳ <b>申请已提交，等待管理员处理</b>' : '🔐 <b>此机器人需要授权才能使用</b>',
    '',
    '<blockquote>这是一个私人的订阅管理机器人。如果你需要使用，' +
    '点下方按钮提交申请，管理员批准后即可正常使用。</blockquote>',
    '',
    `🆔 你的 ID：<code>${esc(String(cid))}</code>`,
  ];
  if (p) lines.push(`🕐 申请时间：${fmtAt(p.at)}`);
  return lines.join('\n');
}
function authGateMarkup(cid) {
  const p = authPendingOf(cid);
  return { inline_keyboard: [[
    p ? { text: '🔄 刷新申请状态', callback_data: 'auth:st' }
      : { text: '🔔 申请使用', callback_data: 'auth:req' },
  ]] };
}

// 管理员面板：待审批 / 已授权，带一键操作按钮
function authPanelText() {
  const pend = authPendingList();
  const appr = authApprovedList();
  const lines = [
    '🔐 <b>授权管理</b>',
    `<blockquote>待审批 <b>${pend.length}</b> 人 · 已授权 <b>${appr.length}</b> 人</blockquote>`,
    '',
  ];
  if (pend.length) {
    lines.push('<b>⏳ 待审批</b>');
    for (const u of pend.slice(0, 10)) lines.push(`· ${whoLine(u)} <i>${fmtAt(u.at)}</i>`);
  } else {
    lines.push('<i>暂无待审批申请</i>');
  }
  lines.push('');
  if (appr.length) {
    lines.push('<b>✅ 已授权</b>');
    for (const u of appr.slice(0, 10)) lines.push(`· ${whoLine(u)} <i>${fmtAt(u.at)}</i>`);
    lines.push('');
  }
  lines.push('<i>别人点「申请使用」后你会收到带按钮的通知，也可以在这里直接处理。</i>');
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n'), reply_markup: authPanelMarkup() };
}
function authPanelMarkup() {
  const rows = [];
  for (const u of authPendingList().slice(0, 6)) {
    const tag = (u.name || u.id).slice(0, 12);
    rows.push([
      { text: `✅ ${tag}`, callback_data: `auth:ok:${u.id}` },
      { text: `❌ ${tag}`, callback_data: `auth:no:${u.id}` },
    ]);
  }
  for (const u of authApprovedList().slice(0, 6)) {
    const tag = (u.name || u.id).slice(0, 14);
    rows.push([{ text: `🚫 收回 ${tag}`, callback_data: `auth:rev:${u.id}` }]);
  }
  rows.push([{ text: '🔄 刷新', callback_data: 'auth:re' }]);
  return { inline_keyboard: rows };
}

async function notifyAdmins(text, markup) {
  for (const id of ADMIN_IDS) {
    try {
      await tgCall('sendMessage', {
        chat_id: id, parse_mode: 'HTML', disable_web_page_preview: true,
        text, ...(markup ? { reply_markup: markup } : {}),
      });
    } catch (e) { console.error('notifyAdmin:', e.message); }
  }
}
async function notifyUser(cid, text) {
  try {
    await tgCall('sendMessage', { chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true, text });
  } catch (e) { console.error('notifyUser:', e.message); }
}

// 授权相关的内联回调。申请人（未授权）也能点，所以必须在 allowed() 之前分流。
async function handleAuthCallback(q, cid, mid, act, rest) {
  const st = authStore();
  const cidS = String(cid);
  const answer = (t, alert) => tgCall('answerCallbackQuery', { callback_query_id: q.id, text: t, show_alert: !!alert });

  // ── 申请人自助：提交申请 / 刷新状态（任何人可点）──
  if (act === 'req' || act === 'st') {
    if (allowed(cid)) return answer('你已经有使用权限了', true);
    let fresh = false;
    if (act === 'req' && !st.pending[cidS]) {
      const { name, username } = authNameOf(q.from);
      st.pending[cidS] = { id: cidS, name, username, at: Date.now() };
      persist();
      fresh = true;
    }
    await answer(fresh ? '申请已提交，请等待管理员处理' : (act === 'req' ? '申请已在队列中' : '状态已刷新'));
    await editMsg(cid, mid, {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: authGateText(cid), reply_markup: authGateMarkup(cid),
    });
    if (fresh) {
      const u = st.pending[cidS];
      await notifyAdmins(
        ['🔔 <b>新的使用申请</b>', '', `👤 ${whoLine(u)}`, `🕐 ${fmtAt(u.at)}`, '', '<i>点下方按钮批准或拒绝。</i>'].join('\n'),
        { inline_keyboard: [[
          { text: '✅ 批准', callback_data: `auth:ok:${cidS}` },
          { text: '❌ 拒绝', callback_data: `auth:no:${cidS}` },
        ]] },
      );
    }
    return;
  }

  // ── 以下仅管理员 ──
  if (!isAdmin(cid)) return answer('仅管理员可操作', true);

  if (act === 'ok' || act === 'no') {
    const target = String(rest[0] || '');
    const u = st.pending[target];
    if (!u) return answer('该申请已处理过了', true);
    delete st.pending[target];
    if (act === 'ok') {
      st.approved[target] = { ...u, at: Date.now(), by: cidS };
      persist();
      await notifyUser(target, [
        '✅ <b>已获授权</b>', '',
        '管理员已批准你的使用申请，现在可以正常使用了。',
        '把订阅链接发给我即可开始；点 🎛 主菜单 查看全部功能。',
      ].join('\n'));
      await answer('已批准');
    } else {
      persist();
      await notifyUser(target, ['🚫 <b>申请未通过</b>', '', '管理员暂未批准你的使用申请。如有疑问请联系管理员。'].join('\n'));
      await answer('已拒绝');
    }
    return editMsg(cid, mid, authPanelText());
  }

  if (act === 'rev') {
    const target = String(rest[0] || '');
    const u = st.approved[target];
    if (!u) return answer('该用户不在授权列表', true);
    delete st.approved[target];
    persist();
    await notifyUser(target, ['🚫 <b>授权已被收回</b>', '', '管理员已收回你的使用权限，如需继续使用请重新申请。'].join('\n'));
    await answer('已收回授权');
    return editMsg(cid, mid, authPanelText());
  }

  if (act === 're') {
    await answer('已刷新');
    return editMsg(cid, mid, authPanelText());
  }
  return answer('未知操作', true);
}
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
// ── 底部键盘文字归一化（按钮分发与「等待输入」排除共用同一套清洗） ──
// ReplyKeyboard 文本携带 emoji 变体选择符（U+FE0E/U+FE0F）与 ZWJ，先清洗再比对。
function menuTextNorm(s) {
  return String(s || '')
    .replace(/[\s\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]+/gu, '')
    .replace(/[✖]/g, '');
}
// 已知底部键盘入口集合。用于「等待输入」状态下放行按钮消息，否则按钮文字会被当成
// 值解析（设到期到一半点「订阅列表」→「格式不对」且等待状态被吞，2026-09-27 修复）。
const MENU_TEXT_RE = /^(订阅列表|列表|主菜单|菜单|开始|临期列表|临期提醒|临期|到期|聚合链接|聚合|更新订阅|刷新流量|刷新|更新所有|自建合集|合集|单节点合集|去广告|广告过滤|adblock|订阅安全|防盗用|安全|lock|授权管理|授权|用户管理|白名单|分流规则|分流|规则分流|routing|格式列表|格式|全部格式|节点测速|测速|帮助|帮助菜单|使用帮助)$/;

async function handleMessage(msg) {
  const cid = msg.chat?.id;
  if (!cid) return;
  if (!allowed(cid)) {
    // 未授权用户不是直接吃闭门羹，而是看到申请入口（自助提交 → 管理员审批）
    return tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: authGateText(cid), reply_markup: authGateMarkup(cid),
    });
  }

  const text = (msg.text || '').trim();
  const send = payload => tgCall('sendMessage', { chat_id: cid, ...payload });

  // ── 手动设定/重命名的等待输入状态 ──────────────
  // 用户点了「✍️ 设置流量 / 📅 设置到期 / ✏️ 重命名」后，下一条消息就是值
  const pend = pendingManual[cid];
  // 菜单按钮/命令消息不放行给「等待输入」解析：命中则退出等待状态、正常走按钮分发
  const pendIsMenuMsg = /^\/(cancel|menu|start|list|help)/i.test(text) || MENU_TEXT_RE.test(menuTextNorm(text));
  if (pend && !pendIsMenuMsg) {
    const entry = resolveCode(pend.code);
    const s = entry ? subsOf(cid).find(x => x.name === entry.name) : null;
    if (entry && s) {
      delete pendingManual[cid];
      let ok = false, errMsg = '';
      if (pend.field === 'flow') {
        const parsed = parseFlowInput(text);
        if (parsed) {
          if (!s.manual) s.manual = {};
          if (parsed.total !== undefined) {
            s.manual.total = parsed.total;
            if (parsed.total === MANUAL_UNLIMITED) s.manual.used = 0;
          }
          if (parsed.used !== undefined) s.manual.used = parsed.used;
          ok = true;
        } else {
          errMsg = '格式不对。示例：<code>500GB</code> / <code>1.5TB</code> / <code>不限量</code>';
        }
      } else if (pend.field === 'expire') {
        const ts = parseExpireInput(text);
        if (ts !== null) {
          if (!s.manual) s.manual = {};
          s.manual.expire = ts;
          ok = true;
        } else {
          errMsg = '格式不对。示例：<code>2027-01-01</code> / <code>30天</code> / <code>不限时间</code>';
        }
      } else if (pend.field === 'name') {
        if (/^(默认|自动|default|auto)$/i.test(text)) {
          delete s.title; delete s.pinned;
          if (s.code && DB.codes?.[s.code]) delete DB.codes[s.code].title;
          ok = true;
        } else {
          const nt = cleanName(text).slice(0, 30);
          if (nt) { s.title = nt; s.pinned = true; if (s.code && DB.codes?.[s.code]) DB.codes[s.code].title = nt; ok = true; }
          else errMsg = '名称为空。';
        }
      }
      if (ok) {
        setSubs(cid, subsOf(cid));
        const label = pend.field === 'flow' ? '流量' : pend.field === 'expire' ? '到期时间' : '名称';
        const kb = { inline_keyboard: [[{ text: '📊 查看详情', callback_data: `detail:${entry.code}` }]] };
        return send({ parse_mode: 'HTML', disable_web_page_preview: true,
          text: `✅ <b>${label}已设定</b>\n\n${listHead(subsOf(cid), cid)}`, reply_markup: kb });
      }
      if (errMsg) return send({ parse_mode: 'HTML', text: `❌ ${errMsg}` });
    } else {
      delete pendingManual[cid];
      return send({ text: '⚠️ 该订阅已不存在，操作已取消。' });
    }
  }
  if (pend && pendIsMenuMsg) delete pendingManual[cid];

  if (/^\/(start|menu)(\s|$)/i.test(text)) return send(menuText(subsOf(cid), cid));
  if (/^\/(help|begin)/i.test(text)) return send(helpText());

  if (/^\/(list|ls|my)(\s|$)/i.test(text)) {
    return send(await listPagePayload(subsOf(cid), cid, 1));
  }

  if (/^\/soon(\s|$)/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    return send(soonText(subs));
  }

  if (/^\/r(\s|$)/i.test(text) || /^\/refresh/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    const targets = subs.filter((s) => s.url && !s.local && !s.bundle);
    if (!targets.length) return send({ parse_mode: 'HTML', text: 'ℹ️ 没有可刷新的远程订阅（本地导入/合集无需刷新）。' });
    let okN = 0, failN = 0;
    await mapPool(targets, 4, async (s) => {
      const success = await refreshFlowEntry(s).catch(() => false);
      if (success) okN++;
      else failN++;
    });
    setSubs(cid, subsOf(cid));
    const list = subsOf(cid);
    const parts = [];
    parts.push(`🔄 <b>已刷新 ${targets.length} 个订阅</b>${failN ? `（${failN} 个抓取失败，已保留旧流量和到期数据）` : ''}`);
    if (failN) parts.push('<i>源站 403 / 429 / 超时不会删除订阅或短码。</i>');
    const extra = parts.length ? parts.join('\n') + '\n' : '';
    const payload = await listPagePayload(list, cid, 1);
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
  // /auth —— 授权管理面板（管理员）；带 approve/revoke 子命令也可直接用
  if (/^\/auth(\s|$)/i.test(text)) {
    const arg = text.replace(/^\/auth\s*/i, '').trim();
    if (!arg) {
      if (!isAdmin(cid)) return send({ parse_mode: 'HTML', text: '🔒 <b>仅管理员可查看授权管理</b>' });
      return send(authPanelText());
    }
    if (!isAdmin(cid)) return send({ parse_mode: 'HTML', text: '🔒 <b>仅管理员可操作</b>' });
    const [sub, target] = arg.split(/\s+/);
    const st = authStore();
    if (sub === 'approve' && target) {
      const u = st.pending[String(target)] || { id: String(target), name: '用户', username: '' };
      delete st.pending[String(target)];
      st.approved[String(target)] = { ...u, at: Date.now(), by: String(cid) };
      persist();
      await notifyUser(target, '✅ <b>已获授权</b>\n\n管理员已批准你的使用申请，现在可以正常使用了。');
      return send({ parse_mode: 'HTML', text: `✅ 已授权 <code>${esc(String(target))}</code>` });
    }
    if (sub === 'revoke' && target) {
      if (!st.approved[String(target)]) return send({ text: '该用户不在授权列表。' });
      delete st.approved[String(target)];
      persist();
      await notifyUser(target, '🚫 <b>授权已被收回</b>\n\n管理员已收回你的使用权限。');
      return send({ parse_mode: 'HTML', text: `🚫 已收回 <code>${esc(String(target))}</code> 的授权` });
    }
    if (sub === 'deny' && target) {
      delete st.pending[String(target)];
      persist();
      await notifyUser(target, '🚫 <b>申请未通过</b>');
      return send({ parse_mode: 'HTML', text: `已拒绝 <code>${esc(String(target))}</code>` });
    }
    return send({ parse_mode: 'HTML', text: '用法：<code>/auth</code> 面板 · <code>/auth approve &lt;id&gt;</code> · <code>/auth revoke &lt;id&gt;</code>' });
  }
  // /lock —— 订阅防盗用面板
  if (/^\/lock$/i.test(text.trim())) {
    return send(guardPanelText(cid));
  }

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
  const tnorm = menuTextNorm(text);
  if (/^(订阅列表|列表)$/.test(tnorm)) { return send(await listPagePayload(subsOf(cid), cid, 1)); }
  if (/^(主菜单|菜单|开始)$/.test(tnorm)) return send(menuText(subsOf(cid), cid));
  if (/^(临期列表|临期提醒|临期|到期)$/.test(tnorm)) return send(subsOf(cid).length ? soonText(subsOf(cid)) : { text: '还没有订阅。' });
  if (/^(聚合链接|聚合)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/agg' });
  if (/^(更新订阅|刷新流量|刷新|更新所有)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/r' });
  // 📦 自建合集：管理本地合集（查看/整合/导出）
  if (/^(自建合集|合集|单节点合集)$/.test(tnorm)) return send(bundlePanelText(cid));
  // 🛡 去广告：打开面板（点一次看状态，用 /ad lite|full|off 切换）
  if (/^(去广告|广告过滤|adblock)$/.test(tnorm)) return send(adPanelText(cid));
  if (/^(订阅安全|防盗用|安全|lock)$/.test(tnorm)) return send(guardPanelText(cid));
  // 👥 授权管理：谁能用这个 bot（管理员专用）
  if (/^(授权管理|授权|用户管理|白名单)$/.test(tnorm)) {
    if (!isAdmin(cid)) return send({ parse_mode: 'HTML', text: '🔒 <b>仅管理员可查看授权管理</b>' });
    return send(authPanelText());
  }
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
  if (!cid) return;
  if (!allowed(cid)) {
    return tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: authGateText(cid), reply_markup: authGateMarkup(cid),
    });
  }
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
  const data0 = String(q.data || '');
  const [op0, code0, ...rest0] = data0.split(':');
  // 授权认证：申请人（尚未授权）也要能点「申请使用 / 刷新状态」，必须在 allowed() 之前分流
  if (op0 === 'auth') return handleAuthCallback(q, cid, mid, code0, rest0);
  if (!allowed(cid)) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '未授权', show_alert: true });
  const data = String(q.data || '');
  const [op, code, ...rest] = data.split(':');
  // 列表分页/功能回调：不带 code，需在 resolveCode 之前拦截
  if (op === 'lp' || op === 'np' || op === 'lf') return await cbListAction(q, cid, mid, op, rest);
  // 分流开关：也是无 code 的回调（rt:<目标状态>，在 resolveCode 之前拦截）
  // 防盗用开关（lk:ip / lk:ua / lk:rate / lk:re）
  if (op === 'lk') {
    const cur = ipLockOf(cid) || {};
    const act = code;
    if (act === 'ip') {
      if (cur.on) setIpLock(cid, { ...cur, on: false, ip: '' });
      else setIpLock(cid, { ...cur, on: true, ip: '', at: 0 });
    } else if (act === 'ua') {
      setIpLock(cid, { ...cur, uaCheck: !cur.uaCheck });
    } else if (act === 'rate') {
      setIpLock(cid, { ...cur, rateLimit: !cur.rateLimit });
    }
    await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已更新' });
    return editMsg(cid, mid, withListBack(guardPanelText(cid)));
  }

  if (op === 'rt') {
    const mode = code === 'on' ? 'on' : 'off';
    setRouteMode(cid, mode);
    await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: mode === 'on' ? '分流已开启' : '分流已关闭' });
    return editMsg(cid, mid, withListBack(routePanelText(cid)));
  }
  // 去广告一键开关：ad:lite（开启精简版）/ ad:off（关闭）
  if (op === 'ad') {
    const mode = (code === 'full' || code === 'lite') ? code : 'off';
    setAdMode(cid, mode);
    await tgCall('answerCallbackQuery', {
      callback_query_id: q.id,
      text: mode === 'off' ? '去广告已关闭' : (mode === 'full' ? '去广告已开启（全量）' : '去广告已开启（精简版）'),
    });
    return editMsg(cid, mid, withListBack(adPanelText(cid)));
  }
  // 手动设置面板：mflow:<code> 流量 / mexp:<code> 到期 / mset:<code>:<field>:<value>
  // 这几个都作用于单条订阅，需要在 resolveCode 之后处理
  const entry0 = resolveCode(code);
  if (!entry0) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '该订阅已不存在', show_alert: true });
  if (op === 'mflow') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return await cbManualFlow(q, cid, mid, entry0);
  }
  if (op === 'mexp') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return await cbManualExpire(q, cid, mid, entry0);
  }
  if (op === 'mset') {
    const field = rest[0], value = rest[1];
    return await cbManualSet(q, cid, mid, entry0, field, value);
  }
  if (op === 'rename') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return await cbRenameAsk(q, cid, mid, entry0);
  }
  if (op === 'delask') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return await cbDeleteAsk(q, cid, mid, entry0);
  }
  if (op === 'delok') {
    return await cbDeleteDo(q, cid, mid, entry0);
  }
  const entry = entry0;
  if (!entry) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '该订阅已不存在', show_alert: true });
  if (op === 'link') {
    const live = await ensureEntryBacking(entry);
    if (!live) {
      return tgCall('answerCallbackQuery', {
        callback_query_id: q.id,
        text: '订阅已失效，请重新添加订阅链接',
        show_alert: true,
      });
    }
    return cbLink(q, cid, mid, live);
  }
  if (op === 'linkfmt') {
    const marker = rest[0] || '';
    const platform = marker === 'platform' ? (rest[1] || '') : '';
    const client = marker && marker !== 'platform' && marker !== 'menu' ? marker : '';
    if (platform) {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '请选择客户端' });
      return editMsg(cid, mid, {
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: formatPlatformText(entry, platform),
        reply_markup: formatPlatformKeyboard('linkfmt', entry.code, platform),
      });
    }
    if (!client) return cbLink(q, cid, mid, entry);
    const live = await ensureEntryBacking(entry);
    if (!live) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅已失效', show_alert: true });
    const target = client === 'smart' ? DEFAULT_FMT : (normTarget(client) || DEFAULT_FMT);
    const link = formatDownloadLink(live, client === 'smart' ? 'smart' : target);
    const label = client === 'smart' ? '智能适配' : (TARGETS[target]?.label || target);
    const dl = client === 'smart' ? '' : formatDeeplink(live, target, link);
    await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: `${label} 链接已生成` });
    return editMsg(cid, mid, {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `🔗 <b>${esc(dispTitle(live))}</b> · 本条订阅`,
        `🏷️ 订阅：${esc(dispTitle(live))}`,
        `🎯 格式：<b>${esc(label)}</b>`,
        '',
        `<code>${esc(link)}</code>`,
        '',
        client === 'smart'
          ? '<i>打开后选择客户端格式；聚合订阅请用「🔗 聚合链接」入口。</i>'
          : '<i>此链接只包含本条订阅，打开后直接下载所选客户端格式。</i>',
        ...(dl ? ['', `<a href="${esc(dl)}">📲 一键导入 ${esc(label)}</a>`] : []),
      ].join('\n'),
      reply_markup: shortOpenKeyboard(client, link, live.code),
    });
  }
    if (op === 'shortfmt') {
    const marker = rest[0] || '';
    const platform = marker === 'platform' ? (rest[1] || '') : '';
    const client = marker && marker !== 'platform' && marker !== 'menu' ? marker : '';
    if (platform) {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '请选择客户端' });
      return editMsg(cid, mid, {
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: formatPlatformText(entry, platform).replace('选择客户端', '生成短链'),
        reply_markup: formatPlatformKeyboard('shortfmt', entry.code, platform),
      });
    }
    if (!client) return cbShort(q, cid, mid, entry);
    const live = await ensureEntryBacking(entry);
    if (!live) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅已失效', show_alert: true });
    const target = client === 'smart' ? DEFAULT_FMT : (normTarget(client) || DEFAULT_FMT);
    const link = formatDownloadLink(live, client === 'smart' ? 'smart' : target);
    const label = client === 'smart' ? '智能适配' : (TARGETS[target]?.label || target);
    const dl = client === 'smart' ? '' : formatDeeplink(live, target, link);
    await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '短链已生成' });
    return editMsg(cid, mid, {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `🔗 <b>${esc(dispTitle(live))}</b> · 本条订阅短链`,
        `🏷️ 订阅：${esc(dispTitle(live))}`,
        `🎯 格式：<b>${esc(label)}</b>`,
        `🌟 短链：<code>${esc(link)}</code>`,
        '📦 此短链只代理当前订阅；打开后直接下载所选客户端格式。',
        ...(dl ? ['', `<a href="${esc(dl)}">📲 一键导入 ${esc(label)}</a>`] : []),
      ].join('\n'),
      reply_markup: shortOpenKeyboard(client, link, live.code),
    });
  }
  try {
    if (op === 'detail') return await cbDetail(q, cid, mid, entry);
    if (op === 'back') return await cbBack(q, cid, mid, entry);
    if (op === 'refresh') return await cbRefresh(q, cid, mid, entry);
    if (op === 'b64') return await cbExport(q, cid, mid, entry, 'b64');
    if (op === 'yaml') return await cbExport(q, cid, mid, entry, 'yaml');
    if (op === 'short') return await cbShort(q, cid, mid, entry);
    if (op === 'nodes') return await cbNodes(q, cid, mid, entry, Number(rest[0]) || 0);
    if (op === 'npage') return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: `第 ${rest[0]} / ${rest[1]} 页` });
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
      const payload = await listPagePayload(subsOf(cid), cid, page);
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
      if (action === 'speed') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(speedPickerText(cid)));
      }
      if (action === 'formats') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(formatsText()));
      }
      if (action === 'ad') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(adPanelText(cid)));
      }
      if (action === 'route') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(routePanelText(cid)));
      }
      if (action === 'guard') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(guardPanelText(cid)));
      }
      if (action === 'help') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(helpText()));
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
        const payload = await listPagePayload(subsOf(cid), cid, 1);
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

function withListBack(payload) {
  const rows = payload?.reply_markup?.inline_keyboard || [];
  const hasListBack = rows.some((row) => row.some((button) => button.callback_data === 'lp:list:1'));
  return hasListBack
    ? payload
    : { ...payload, reply_markup: { inline_keyboard: [...rows, [{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }]] } };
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

// ✍️ 设置流量面板
async function cbManualFlow(q, cid, mid, entry) {
  const s = subsOf(cid).find(x => x.name === entry.name);
  if (!s) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
  const cur = mTotal(s) === MANUAL_UNLIMITED ? '♾ 不限流量（手动）'
    : mTotal(s) !== null ? `${hum(mTotal(s))}（手动）`
    : effTotal(s) ? `${hum(effTotal(s))}（源站）`
    : '无（源站未提供）';
  const kb = [
    [{ text: '♾ 不限流量', callback_data: `mset:${entry.code}:total:unlimited` }],
    [{ text: '🚫 清除手动值', callback_data: `mset:${entry.code}:total:clear` }],
    [{ text: '⬅️ 返回', callback_data: `detail:${entry.code}` }],
  ];
  // 先进入等待输入状态，再渲染面板（避免渲染失败时状态丢失）
  pendingManual[cid] = { code: entry.code, field: 'flow' };
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `✍️ <b>设置流量</b> · ${esc(dispTitle(entry))}`,
      '',
      `<blockquote>当前：${esc(cur)}</blockquote>`,
      '',
      '直接发送总量即可，例如：',
      '<code>500GB</code> · <code>1.5TB</code> · <code>2T</code>',
      '也可带上已用量：<code>1TB 已用 100GB</code>',
      '',
      '<i>手动设定后不会被刷新覆盖 · 发 /cancel 取消</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: kb },
  });
}

// 📅 设置到期面板
async function cbManualExpire(q, cid, mid, entry) {
  const s = subsOf(cid).find(x => x.name === entry.name);
  if (!s) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
  const cur = mExpire(s) === MANUAL_NEVER ? '♾ 不限时间（手动）'
    : mExpire(s) !== null ? `${date(mExpire(s))}（手动）`
    : effExpire(s) ? `${date(effExpire(s))}（源站）`
    : '无（源站未提供）';
  const kb = [
    [{ text: '♾ 不限时间', callback_data: `mset:${entry.code}:expire:unlimited` }],
    [{ text: '🚫 清除手动值', callback_data: `mset:${entry.code}:expire:clear` }],
    [{ text: '⬅️ 返回', callback_data: `detail:${entry.code}` }],
  ];
  pendingManual[cid] = { code: entry.code, field: 'expire' };
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📅 <b>设置到期时间</b> · ${esc(dispTitle(entry))}`,
      '',
      `<blockquote>当前：${esc(cur)}</blockquote>`,
      '',
      '发送日期即可，例如：',
      '<code>2027-01-01</code> · <code>2027/1/1</code>',
      '也可发送天数：<code>30天</code>（从现在起算）',
      '',
      '<i>手动设定后不会被刷新覆盖 · 发 /cancel 取消</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: kb },
  });
}

// 面板上的「不限/清除」按钮
async function cbManualSet(q, cid, mid, entry, field, value) {
  const s = subsOf(cid).find(x => x.name === entry.name);
  if (!s) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
  if (!s.manual) s.manual = {};
  if (field === 'total') {
    if (value === 'unlimited') { s.manual.total = MANUAL_UNLIMITED; s.manual.used = 0; }
    else { delete s.manual.total; delete s.manual.used; }
  } else if (field === 'expire') {
    if (value === 'unlimited') s.manual.expire = MANUAL_NEVER;
    else delete s.manual.expire;
  }
  if (!Object.keys(s.manual).length) delete s.manual;
  setSubs(cid, subsOf(cid));
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已更新' });
  return await cbDetail(q, cid, mid, entry);
}

// ✏️ 重命名面板（详情页入口，配合已有的 /rename 命令）
async function cbRenameAsk(q, cid, mid, entry) {
  const s = subsOf(cid).find(x => x.name === entry.name);
  if (!s) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
  pendingManual[cid] = { code: entry.code, field: 'name' };
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `✏️ <b>重命名</b> · 当前名称：${esc(subTitle(s))}`,
      '',
      '直接发送新名称即可（也可用 <code>/rename 编号 名称</code>）',
      '',
      '<i>改过的名称会被锁定，不再被源站标题覆盖</i>',
      '<i>发送「默认」可恢复自动命名 · 发 /cancel 取消</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `detail:${entry.code}` }]] },
  });
}

// 🗑 删除确认
async function cbDeleteAsk(q, cid, mid, entry) {
  const subs = entrySubs(cid, entry);
  const names = subs.map(s => esc(short(subTitle(s), 20))).join('、');
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🗑 <b>确认删除</b>`,
      '',
      `<blockquote>${names || '（无）'}</blockquote>`,
      '',
      '<i>删除后该订阅及其短链会一并移除，此操作不可撤销。</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[
      { text: '✅ 确认删除', callback_data: `delok:${entry.code}` },
      { text: '❌ 取消', callback_data: `detail:${entry.code}` },
    ]] },
  });
}

// 🗑 执行删除
async function cbDeleteDo(q, cid, mid, entry) {
  const targets = entrySubs(cid, entry);
  if (!targets.length) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅已不存在', show_alert: true });
  const list = subsOf(cid).filter(s => !targets.includes(s));
  setSubs(cid, list);
  for (const s of targets) {
    unbindCode(s);
    if (s.name) await ssJson(`/api/sub/${encodeURIComponent(s.name)}`, { method: 'DELETE' }).catch(() => {});
  }
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已删除' });
  const names = targets.map(s => esc(short(subTitle(s), 20))).join('、');
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🗑 <b>已删除</b>\n<blockquote>${names}</blockquote>\n<i>剩余 ${list.length} 个订阅 · 发 /list 查看</i>`,
    reply_markup: { inline_keyboard: [[{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]] },
  });
}

// 📊 详情：完整信息 + 全部操作按钮（对齐 Python bot 的详情页样式）
async function cbDetail(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id });
  const f = entryFlowOf(cid, entry) || {};
  // 手动设定值优先（聚合卡片取汇总，单订阅取该条）
  const subObj = entry.kind === 'sub' ? subsOf(cid).find(x => x.name === entry.name) : null;
  const manual = !!manualBadge(subObj);
  const unlimited = subObj ? effUnlimited(subObj) : false;
  const used = subObj ? effUsed(subObj) : ((f.upload || 0) + (f.download || 0));
  const total = subObj ? effTotal(subObj) : saneTotal(f);
  const never = subObj ? effExpireNever(subObj) : false;
  const exp = subObj ? effExpire(subObj) : (Number(f.expire) || 0);
  const nodes = entry.kind === 'agg'
    ? subsOf(cid).reduce((n, s) => n + (s.flow?.nodes || s.nodes?.length || 0), 0)
    : (f.nodes || 0);

  const lines = [`📊 <b>${esc(dispTitle(entry))}</b>`];
  if (entry.kind === 'agg') lines.push(`<i>聚合 ${subsOf(cid).length} 个订阅</i>`);

  // ── 流量区块（对齐 Python bot 的「流量详情 / 使用进度 / 剩余可用」三行式）──
  if (unlimited) {
    lines.push(`流量详情: 已用 ${hum(used)} / 不限量`);
    lines.push(`使用进度: ♾ 不限量（${manual ? '手动设定' : '机场未设流量上限'}）`);
    lines.push(`剩余可用: 不限量`);
  } else if (total) {
    const left = Math.max(total - used, 0);
    const pct = Math.min(100, Math.round(used / total * 100));
    const [lft, tot] = humPair(left, total);
    lines.push(`流量详情: ${hum(used)} / ${tot}`);
    lines.push(`使用进度: <code>${bar(pct)}</code> ${pct}%`);
    lines.push(`剩余可用: ${lft}`);
  } else if (used) {
    lines.push(`流量详情: 已用 ${hum(used)}`);
    lines.push('使用进度: <i>未知（源站未返回总量）</i>');
    lines.push('剩余可用: <i>未知 · 可点下方「✍️ 设置流量」手动填</i>');
  } else {
    lines.push('流量详情: <i>未知</i>');
    lines.push('使用进度: <i>未知</i>');
    lines.push('剩余可用: <i>未知 · 可点下方「✍️ 设置流量」手动填</i>');
  }

  // ── 到期区块 ──
  if (never) {
    lines.push('过期时间: ♾ 不限时间（手动设定）');
    lines.push('剩余时间: ♾ 不限时间');
  } else if (exp) {
    const d = daysLeft(exp);
    lines.push(`过期时间: ${date(exp)}${manual ? ' ✍️' : ''}`);
    lines.push(`剩余时间: ${d < 0 ? `<b>已过期 ${-d} 天</b>` : d === 0 ? '<b>今天到期</b>' : `${d} 天`}`);
  } else {
    lines.push('过期时间: <i>未知（源站未提供）</i>');
    lines.push('剩余时间: <i>未知 · 可点下方「📅 设置到期」手动填</i>');
  }

  // ── 原订阅链接 ──
  const sourceSubs = entrySubs(cid, entry);
  lines.push('');
  if (entry.kind === 'agg') {
    lines.push(`🔗 原链接 (${sourceSubs.length} 个):`);
    if (sourceSubs.length) {
      for (const [i, s] of sourceSubs.slice(0, 3).entries()) {
        lines.push(`${i + 1}. ${esc(short(subTitle(s), 18))}`);
        lines.push(s.url ? `<code>${esc(s.url)}</code>` : '<i>本地导入</i>');
      }
      if (sourceSubs.length > 3) lines.push(`<i>…另有 ${sourceSubs.length - 3} 个原链接</i>`);
    } else {
      lines.push('<i>聚合内均为本地导入，无原链接</i>');
    }
  } else {
    lines.push('🔗 原链接:');
    lines.push(subObj?.url ? `<code>${esc(subObj.url)}</code>` : '<i>本地导入</i>');
  }

  // ── 节点信息（可展开引用块，对齐 Python bot）──
  // 优先复用已保存正文，避免每次开详情都重新抓源站。
  const { nodes: allNodes, errors: nodeErrors } = await collectEntryNodes(cid, entry);
  // 展示上限按字符预算算：TG 单消息 4096 字符，留足空间给原链接与按钮
  const displayLimit = 35;
  lines.push('');
  let nodeBlockIdx = -1;
  if (allNodes.length) {
    const shown = allNodes.slice(0, displayLimit).map(n => {
      return nodeDetailLine(n);
    });
    if (allNodes.length > displayLimit) {
      shown.push(`<i>…另有 ${allNodes.length - displayLimit} 个 · 点下方浏览全部节点</i>`);
    }
    nodeBlockIdx = lines.length + 1;
    lines.push(`📡 节点信息 (${allNodes.length} 个，支持下拉展开):`);
    lines.push(`<blockquote expandable>${shown.join('\n')}</blockquote>`);
  } else {
    const cnt = nodes || 0;
    lines.push(`📡 节点信息 (${cnt} 个):`);
    lines.push('<i>未能解析节点详情，点下方「📡 浏览全部节点」重试</i>');
    if (nodeErrors.length) lines.push(`<i>抓取提示: ${esc(short(nodeErrors[0], 60))}</i>`);
  }

  if (manual) lines.push('✍️ <i>含手动设定值（不会被刷新覆盖）</i>');
  if (f.err) lines.push(`⚠️ 刷新错误: ${esc(short(f.err, 60))}`);

  // 原链接和节点名都可能很长：按实际渲染长度回缩节点预览，避免 4096 字符上限。
  let detailText = lines.join('\n');
  if (detailText.length > 3900 && nodeBlockIdx >= 0) {
    const renderNodeBlock = (count) => {
      const shown = allNodes.slice(0, count).map(nodeDetailLine);
      if (allNodes.length > count) {
        shown.push(`<i>…另有 ${allNodes.length - count} 个 · 点下方浏览全部节点</i>`);
      }
      return `<blockquote expandable>${shown.join('\n')}</blockquote>`;
    };
    for (let count = displayLimit; count >= 1; count--) {
      lines[nodeBlockIdx] = renderNodeBlock(count);
      detailText = lines.join('\n');
      if (detailText.length <= 3900) break;
    }
    if (detailText.length > 4000) {
      lines[nodeBlockIdx] = `<blockquote expandable><i>节点过多，点下方浏览全部 ${allNodes.length} 个节点</i></blockquote>`;
      detailText = lines.join('\n');
    }
  }

  // ── 按钮区：只保留订阅管理与取链入口 ──
  const kb = [
    [
      { text: '🔄 刷新订阅', callback_data: `refresh:${entry.code}` },
      { text: '✏️ 重命名', callback_data: `rename:${entry.code}` },
    ],
    [
      { text: '✍️ 设置流量', callback_data: `mflow:${entry.code}` },
      { text: '📅 设置到期', callback_data: `mexp:${entry.code}` },
    ],
    [
      { text: '🔗 取链接', callback_data: `link:${entry.code}` },
      { text: '✂️ 短链', callback_data: `short:${entry.code}` },
    ],
    [
      { text: '⚡ 节点测速', callback_data: `speed:${entry.code}` },
      { text: '💾 保存订阅', callback_data: `save:${entry.code}` },
    ],
  ];
  if (nodes) {
    kb.push([{ text: `📡 浏览全部节点 (${nodes}个)`, callback_data: `nodes:${entry.code}` }]);
  }
  kb.push([
    { text: '🗑 删除订阅', callback_data: `delask:${entry.code}` },
    { text: '⬅️ 返回列表', callback_data: 'lp:list:1' },
  ]);

  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: detailText,
    reply_markup: { inline_keyboard: kb },
  });
}
function formatPlatformKeyboard(action, code, platform = '') {
  const rows = [];
  if (!platform) {
    rows.push([{ text: '✨ 智能适配（推荐）', callback_data: `${action}:${code}:smart` }]);
    for (const p of FORMAT_PLATFORMS) {
      rows.push([{ text: p.name, callback_data: `${action}:${code}:platform:${p.key}` }]);
    }
  } else {
    const group = FORMAT_PLATFORMS.find((p) => p.key === platform);
    for (const key of (group?.items || [])) {
      rows.push([{ text: TARGETS[key]?.label || key, callback_data: `${action}:${code}:${key}` }]);
    }
    rows.push([{ text: '⬅️ 返回平台', callback_data: `${action}:${code}:menu` }]);
  }
  return { inline_keyboard: rows };
}

function formatPlatformText(entry, platform = '') {
  if (!platform) {
    const lines = [`🎯 <b>${esc(dispTitle(entry))}</b> · 选择客户端`, '<i>先选择设备类型，再选择客户端。</i>'];
    for (const p of FORMAT_PLATFORMS) {
      const labels = p.items.map((k) => TARGETS[k]?.label || k);
      lines.push('', `<b>${esc(p.name)}</b>`, `<i>${esc(labels.join(' · '))}</i>`);
    }
    return lines.join('\n');
  }
  const group = FORMAT_PLATFORMS.find((p) => p.key === platform);
  const lines = [`🎯 <b>${esc(dispTitle(entry))}</b> · ${esc(group?.name || '选择客户端')}`, '<i>选择客户端，点一下即生成对应格式的链接。</i>'];
  for (const key of (group?.items || [])) {
    lines.push(`· <b>${esc(TARGETS[key]?.label || key)}</b> <i>${esc(TARGETS[key]?.desc || '')}</i>`);
  }
  return lines.join('\n');
}

function formatDeeplink(entry, client, url) {
  return deepLink(entry, client, url);
}

function shortOpenKeyboard(client, link, code) {
  if (client !== 'smart') return backKeyboard(code);
  return backKeyboard(code, [[{ text: '🌐 打开短链', url: link }]]);
}

function formatDownloadLink(entry, client) {
  return client === 'smart'
    ? `${PUBLIC_BASE}/s/${entry.code}`
    : `${PUBLIC_BASE}/s/${entry.code}/${encodeURIComponent(client === 'V2RayN' ? 'v2rayn' : client)}`;
}

// 🔗 取链接：平台选择 → 客户端 → 对应格式链接
async function cbLink(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '请选择平台' });
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: formatPlatformText(entry),
    reply_markup: backKeyboard(entry.code, formatPlatformKeyboard('linkfmt', entry.code).inline_keyboard),
  });
}
// 🔄 刷新：重新抓取流量
async function cbRefresh(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '刷新中…' });
  const targets = entrySubs(cid, entry);
  for (const s of targets) {
    await refreshFlowEntry(s).catch(() => false);
  }
  setSubs(cid, subsOf(cid));
  return cbDetail(q, cid, mid, resolveCode(entry.code) || entry);
}
// 📋 节点列表：概要 + 跳网页版(带搜索)
// 节点列表分页：每页节点数（同时受 TG 4096 字符上限约束）
const NODES_PAGE_SIZE = 50;
async function cbNodes(q, cid, mid, entry, page = 0) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '加载节点…' });
  const webPage = `${SHORT_BASE}/g/${entry.code}/nodes`;
  const { nodes } = await collectEntryNodes(cid, entry);
  const dist = {};
  for (const n of nodes) { const k = String(n.type || '?').toLowerCase(); dist[k] = (dist[k] || 0) + 1; }
  const chips = Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');

  const totalPages = Math.max(1, Math.ceil(nodes.length / NODES_PAGE_SIZE));
  const pg = Math.max(0, Math.min(totalPages - 1, page));
  const slice = nodes.slice(pg * NODES_PAGE_SIZE, (pg + 1) * NODES_PAGE_SIZE);

  // 全部展示当前页节点（可折叠引用块，客户端原生支持下拉展开）
  const listLines = slice.map(n => {
    const r = n.region || regionOf(n.name);
    return `${r.flag || '🌐'} ${esc(short(nodeLabel(n), 30))}`;
  });

  const lines = [
    `📋 <b>${esc(dispTitle(entry))}</b>`,
    `<i>共 ${nodes.length} 个节点${chips ? ` · ${esc(chips)}` : ''}</i>`,
  ];
  if (totalPages > 1) lines.push(`<i>第 ${pg + 1} / ${totalPages} 页 · 每页 ${NODES_PAGE_SIZE} 个</i>`);
  lines.push('');
  if (listLines.length) {
    lines.push(`<blockquote expandable>${listLines.join('\n')}</blockquote>`);
  } else {
    lines.push('<i>未能解析出节点</i>');
  }
  lines.push('');
  lines.push(`🔍 <b>完整列表（可搜索 / 筛选）</b>`);
  lines.push(`${esc(webPage)}`);

  // 翻页按钮
  const kb = [];
  if (totalPages > 1) {
    const nav = [];
    if (pg > 0) nav.push({ text: '⬅️ 上一页', callback_data: `nodes:${entry.code}:${pg - 1}` });
    nav.push({ text: `${pg + 1} / ${totalPages}`, callback_data: `npage:${entry.code}:${pg + 1}:${totalPages}` });
    if (pg + 1 < totalPages) nav.push({ text: '下一页 ➡️', callback_data: `nodes:${entry.code}:${pg + 1}` });
    kb.push(nav);
  }
  kb.push([{ text: '⬅️ 返回', callback_data: `detail:${entry.code}` }]);

  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: kb },
  });
}
// ✂️ 短链：为当前订阅生成通用短链
// ⚠️ 必须用 clientLink()（本机 /d/ 短链），不能用 dlLink()（Sub-Store 原始地址）：
//    原始地址只输出节点片段，缺 proxy-groups/rules，客户端导入后 0 节点。
async function cbShort(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '请选择平台' });
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: formatPlatformText(entry, '').replace('选择客户端', '生成短链'),
    reply_markup: formatPlatformKeyboard('shortfmt', entry.code),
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
  // ── 诊断端点：/diag/flow?url=<订阅链接> ：用同一套 fetchFlow 实测信息抓取结果。
  // 只允许本机调用，避免被外部拿来当任意 URL 探测工具。
  if (p === '/diag/flow') {
    const remote = (req.socket && (req.socket.remoteAddress || '')) || '';
    // nginx 反代时 remoteAddress 恒为 127.0.0.1，必须同时校验 Host，
    // 否则 https://sub4.haohannb.cc.cd/diag/flow 会变成对外的任意 URL 抓取器
    const hostName = String(req.headers.host || '').split(':')[0].toLowerCase();
    const localHost = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostName);
    if (!/127\.0\.0\.1|::1|::ffff:127\.0\.0\.1/.test(remote) || !localHost) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end('{"ok":false,"error":"local only"}');
    }
    const target = url.searchParams.get('url') || '';
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end('{"ok":false,"error":"need ?url=http(s)://..."}');
    }
    try {
      const f = await fetchFlow(target);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        ok: f.ok, hasInfo: f.hasInfo, status: f.status, err: f.err,
        title: f.title, nodes: f.nodes, bytes: f.bytes,
        total: f.total, upload: f.upload, download: f.download, expire: f.expire,
        remainHint: f.remainHint, totalHint: f.totalHint, usedHint: f.usedHint,
        expireHint: f.expireHint, resetDays: f.resetDays, finalUrl: f.finalUrl,
      }, null, 1));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
    }
  }
  // /adrules/{kind}/{file} —— 广告规则集代理
  // 客户端（尤其国内）直连 raw.githubusercontent.com 经常超时，走本机域名更可靠。
  // 带 6 小时内存缓存，避免每个客户端更新时都回源 GitHub。
  if (p.startsWith('/adrules/')) {
    // 白名单：文件名 → { ups: [上游候选], binary }
    // 防止被当成任意 URL 代理（SSRF）。两个规则源分属不同仓库：
    //   217heidai/adblockfilters   → 主源（lite / full）
    //   privacy-protection-tools/anti-AD → 补充源（antiad-*，含二进制 .srs）
    const allow = new Map();
    for (const f of Object.values(AD_RULE_FILES)) {
      for (const fn of [f.lite, f.full]) {
        // Egern 的规则在另一个仓库，回源地址与 CDN 都要换
        if (f.kind === 'egern') {
          const up = EGERN_AD_FILES[fn];
          const cdn = EGERN_AD_CDN_FILES[fn];
          if (up) allow.set(fn, { ups: [up, cdn].filter(Boolean), binary: false });
          continue;
        }
        allow.set(fn, { ups: [`${AD_RULE_REPO}/${fn}`, `${AD_RULE_CDN}/${fn}`], binary: false });
      }
    }
    for (const spec of Object.values(ANTIAD_FILES)) {
      allow.set(spec.file, { ups: [spec.url, ghCdn(spec.url)], binary: !!spec.binary });
    }
    const rel = decodeURIComponent(p.slice('/adrules/'.length));
    const file = rel.split('/').pop();
    const entry = allow.get(file);
    if (!entry) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    const hit = adRuleCache.get(file);
    if (hit && Date.now() - hit.at < AD_RULE_TTL) {
      res.writeHead(200, { 'content-type': hit.ct, 'cache-control': 'public, max-age=21600', 'x-adrules-cache': 'hit' });
      return res.end(hit.buf);
    }
    try {
      // ⚠️ 统一用 arrayBuffer 读取再转 Buffer —— anti-AD 的 sing-box 规则集是二进制 .srs，
      //    按文本读会损坏；文本类规则用 Buffer 返回同样正确。
      let buf = null, ct = 'text/plain; charset=utf-8';
      for (const src of entry.ups) {
        if (!src) continue;
        try {
          const r = await fetch(src, { signal: AbortSignal.timeout(35000) });
          if (r.ok) {
            buf = Buffer.from(await r.arrayBuffer());
            ct = entry.binary ? 'application/octet-stream'
              : /\.json$/.test(file) ? 'application/json; charset=utf-8'
              : /\.ya?ml$/.test(file) ? 'text/yaml; charset=utf-8'
              : 'text/plain; charset=utf-8';
            break;
          }
        } catch { /* 试下一个源 */ }
      }
      if (!buf) { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('upstream failed'); }
      adRuleCache.set(file, { at: Date.now(), buf, ct });
      res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=21600', 'x-adrules-cache': 'miss' });
      return res.end(buf);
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
    // geoip-cn.json：sing-box 1.12+ 移除了内置 geoip 规则，CN 兜底改为引用
    // 这个规则集（MetaCubeX 的 sing/geo/geoip/cn.json）。走特殊条目，
    // 上游地址不来自 ROUTE_GROUPS，所以单独登记。
    const GEOIP_CN = {
      file: 'geoip-cn.json',
      url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/cn.json',
    };
    allow.set(GEOIP_CN.file + ':singbox', { group: '__geoip', kind: 'singbox' });
    const rel = decodeURIComponent(p.slice('/rules/'.length));
    const segs = rel.split('/').filter(Boolean);
    const file = segs.pop() || '';
    // 路径里的 kind 决定回源目标：clash → MetaCubeX yaml / blackmatrix7 Clash，
    // singbox → .json，surge|loon|qx → blackmatrix7 对应目录，egern → Repcz/VPSDance。
    const pathKind = (segs.pop() || '').toLowerCase();
    // legacy 三家共用一份文件名，统一按 legacy 查表
    // ⚠️ Surfboard 与 Surge 同语法、同规则集，也走 legacy；漏登记会让它 404
    const lookupKind = ['surge', 'loon', 'qx', 'surfboard'].includes(pathKind) ? 'legacy' : pathKind;
    const hitInfo = allow.get(file + ':' + lookupKind);
    if (!hitInfo) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    const targetOf = { singbox: 'sing-box', surge: 'Surge', loon: 'Loon', qx: 'QX',
                       surfboard: 'Surge', clash: 'ClashMeta', egern: 'Egern' }[pathKind];
    if (!targetOf) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('bad kind'); }
    const cached = routeRuleCache.get(file + ':' + pathKind);
    if (cached && Date.now() - cached.at < ROUTE_RULE_TTL) {
      res.writeHead(200, { 'content-type': cached.ct, 'cache-control': 'public, max-age=21600', 'x-rules-cache': 'hit' });
      return res.end(cached.buf);
    }
    // 回源：原始地址优先，失败回退 jsdelivr CDN
    // __geoip 是特殊条目（不在 ROUTE_GROUPS 里），直接用它自带的上游地址
    const src = hitInfo.group === '__geoip' ? GEOIP_CN.url : routeUpstreamUrl(hitInfo.group, targetOf);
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

  // /s/{code} 是格式选择页；/s/{code}/{format} 才直接下载对应格式。
  // 旧 DB.shorts 短码继续兼容，避免已经发出去的历史短链失效。
  if (p.startsWith('/s/')) {
    const sseg = decodeURIComponent(p.slice(3)).split('/').filter(Boolean);
    const scode = sseg[0] || '';
    const sfmt = sseg[1] || '';
    if (!sfmt) {
      const short = DB.shorts[scode];
      if (short) { res.writeHead(302, { location: short.url }); return res.end(); }
      let sentry = resolveCode(scode);
      if (!sentry) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderMsgPage('链接不存在', '该短链已失效，请在机器人里重新生成。'));
      }
      sentry = await ensureEntryBacking(sentry);
      if (!sentry) {
        res.writeHead(410, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderMsgPage('订阅已失效', '请回到机器人重新添加订阅。'));
      }
      if (!allowed(sentry.cid)) {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderMsgPage('链接已失效', '该订阅的授权已被收回，请联系管理员。'));
      }
      let strict = { found: [], blocked: new Set() };
      try {
        const subsForProbe = sentry.kind === 'agg'
          ? subsOf(sentry.cid)
          : [subsOf(sentry.cid).find(x => x.name === sentry.name)].filter(Boolean);
        const probes = [];
        for (const s of subsForProbe) {
          if (s.bundle && s.nodes?.length) { probes.push(...parseNodes(s.nodes.join('\n'))); continue; }
          if (!s.url) continue;
          const r = await fetchNodes(s.url);
          probes.push(...(r.nodes || []));
        }
        strict = detectStrictProtocols(probes);
      } catch { /* 探测失败就不标 */ }
      const meta = sentry.kind === 'agg' ? '聚合全部订阅' : (sentry.title || '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(renderPickPage({ ...sentry, meta, strict, shortPage: true }));
    }
    const sentry = resolveCode(scode);
    if (!sentry) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderMsgPage('链接不存在', '该短链已失效，请在机器人里重新生成。'));
    }
    const shortTarget = String(sfmt).toLowerCase().replace(/[\s_-]+/g, '');
    const target = shortTarget === 'v2rayn' ? 'V2Ray' : (normTarget(sfmt) || 'Clash');
    const loc = clientLink(sentry, target);
    res.writeHead(302, { location: loc }); return res.end();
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
    entry = await ensureEntryBacking(entry);
    if (!entry) {
      res.writeHead(410, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderMsgPage(
        '订阅已失效',
        '该订阅已不在 Sub-Store 中，且保存的源地址无法恢复。请回到机器人重新发送订阅链接添加。',
      ));
    }
    // 授权检查：格式选择页 / 详情页也是订阅入口，归属者被收回授权后一并失效
    if (!allowed(entry.cid)) {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderMsgPage('链接已失效', '该订阅的授权已被收回，请联系管理员。'));
    }
    // 浏览页仍同步 Sub-Store collection；/d/ 下载走本地聚合，不再等待上游 collection。
    if (entry.kind === 'agg' && isPage) await ensureCollection(entry.cid).catch(() => {});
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
      // 探测协议：提前标出「该订阅用不了的格式」，避免导入后 0 节点
      let strict = { found: [], blocked: new Set() };
      try {
        const subsForProbe = entry.kind === 'agg' ? subsOf(entry.cid) : [subsOf(entry.cid).find(x => x.name === entry.name)].filter(Boolean);
        const probes = [];
        for (const s of subsForProbe) {
          if (s.bundle && s.nodes?.length) { probes.push(...parseNodes(s.nodes.join('\n'))); continue; }
          if (!s.url) continue;
          const r = await fetchNodes(s.url);
          probes.push(...(r.nodes || []));
        }
        strict = detectStrictProtocols(probes);
      } catch { /* 探测失败就不标 */ }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(renderPickPage({ ...entry, meta, strict }));
    }
    const targetRaw = normTarget(seg[1]) || 'Clash';
    // v2rayN 与 v2rayNG 共用 Sub-Store 的 V2Ray producer；Sub-Store 没有
    // 单独的 V2RayN target，直接传它会让上游返回 500。
    const target = targetRaw === 'V2RayN' ? 'V2Ray' : targetRaw;
    const tkey = String(target).toLowerCase();
    const aggKey = entry.kind === 'agg' ? aggCacheKey(entry, target) : '';
    const aggWarmRequest = String(req.headers?.['x-aggregate-warm'] || '') === '1';
    if (entry.kind === 'agg') {
      const rec = aggCache.get(aggKey);
      if (!aggWarmRequest && rec && Date.now() - rec.ts <= AGG_CACHE_TTL_MS) {
        res.writeHead(200, {
          'content-type': rec.contentType,
          'cache-control': 'no-store',
          'x-aggregate-cache': 'fresh',
          ...rec.headers,
        });
        return res.end(rec.body);
      }
      if (!aggWarmRequest && rec && Date.now() - rec.ts <= AGG_CACHE_STALE_MS) {
        warmAggregate(entry, target);
        res.writeHead(200, {
          'content-type': rec.contentType,
          'cache-control': 'no-store',
          'x-aggregate-cache': 'stale',
          ...rec.headers,
        });
        return res.end(rec.body);
      } else {
        try {
          const built = await buildAggregateOnce(entry, target);
          const body = built.body;
          if (body) {
            const isClash = CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey);
            const { ext, contentType: ct } = formatResponseMeta(target);
            const headers = {
              'content-type': ct,
              'cache-control': 'no-store',
              [isClash ? 'x-clash-completed' : 'x-config-completed']: String(built.count || 0),
              'profile-update-interval': '12',
              ...clientMetaHeaders(entry, ext),
            };
            aggCache.set(aggKey, { ts: Date.now(), body, contentType: ct, headers });
            res.writeHead(200, { ...headers, 'x-aggregate-cache': 'local' });
            return res.end(body);
          }
        } catch (err) {
          console.error('local aggregate failed:', err?.stack || err?.message || err);
        }
        warmAggregate(entry, target);
        res.writeHead(202, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '10',
          'x-aggregate-cache': 'warming',
        });
        return res.end('Aggregate subscription is warming up. Retry in 10 seconds.\n');
      }
    }
    // ── 防盗用检查（只对 /d/ 下载生效；默认全关，开启后生效）──
    {
      const g = guardSubRequest(req, entry, target);
      if (g) { res.writeHead(g.code, { 'content-type': 'text/plain' }); return res.end(g.msg); }
    }
    // 安卓客户端（Bettbox / FlClash / CMFA / NekoBox / Karing / Hiddify）都是 Mihomo 系，
    // 统一输出 ClashMeta 配置 —— 这也是它们唯一能直接吃的格式。
    // Clash 系客户端一律回源 ClashMeta：老版 Clash target 会过滤掉 hysteria2/vless 等新协议节点，导致导入后 0 节点
    const loc = dlLink(entry, (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey) ? 'ClashMeta'
      : SINGBOX_CLIENTS.includes(tkey) ? 'sing-box' : target));
    // 小火箭：Sub-Store 的 Shadowrocket 输出是 Clash YAML（无法导入），
    // 小火箭实际需要 base64 包装的 URI 列表，这里改用 URI 格式并做 base64
    if (tkey === 'shadowrocket') {
      try {
        const r = await fetch(dlLink(entry, 'URI'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
        let uris = [];
        if (r.ok) {
          // Sub-Store 的 URI producer 可能返回 Base64 正文；只扫描明文行会
          // 把它误判为空并落到 302。bodyToUris 同时覆盖明文、Base64 和
          // 混合正文。
          uris = bodyToUris(await r.text());
        }
        // 部分上游的 URI producer 会报错，但同一条订阅的 Clash 输出正常。
        // 从源站 Clash 正文重建标准 URI，保证小火箭旧链接仍能更新。
        if (!uris.length) {
          uris = (await rawNodeFallback(entry)).uris;
        }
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
      } catch (err) {
        // Keep the request fallback path intact, but expose the reason instead
        // of silently turning a local generator failure into a 302.
        console.error(`local format fallback failed: entry=${entry.code} target=${target} error=${err?.message || err}`);
      }
    }
    // Clash 系 / Surge / Loon / QX / Surfboard：Sub-Store 只输出节点片段，缺结构段会导致
    // 客户端判定配置无效（导入后 0 节点）。这里代理下载并补全结构。
    // 注：Egern / sing-box 的输出本身就是客户端的订阅格式（上游设计如此），不做补全，
    //     但仍走本机代理以便补上 content-disposition / subscription-userinfo 头。
    const adMode = adModeOf(entry.cid);
    const routeMode = routeModeOf(entry.cid);
    if (CLASH_TARGETS.includes(tkey) || PROXY_SECTION_TARGETS[tkey]
        || tkey === 'egern' || tkey === 'singbox' || tkey === 'sing-box' || SINGBOX_CLIENTS.includes(tkey)
        || tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2' || tkey === 'json'
        || ANDROID_MIHOMO.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
      try {
        // 源站可用时优先本地构建：机场的 Sub-Store producer 对 VLESS/
        // Hysteria2/Reality 组合可能实时返回 500，但节点本身完全有效。
        // 只有本地无法构建时才回落到原 Sub-Store 链路。
        // Local-first for every format this bot can render. Some Sub-Store
        // producers return 500 for VLESS/Hysteria2 mixes even though the
        // source is healthy; relying on `added` also drops valid configs when
        // the completion helper returns a populated body with `added=false`.
        const sourceBuilt = await buildFromSourceNodes(entry, target).catch((err) => {
          console.error(`local source build failed: entry=${entry.code} target=${target} error=${err?.message || err}`);
          return null;
        });
        console.log(`local source build: entry=${entry.code} target=${target} ok=${!!sourceBuilt?.body} count=${sourceBuilt?.count || 0}`);
        if (sourceBuilt?.body) {
          let built = sourceBuilt;
          if (PROXY_SECTION_TARGETS[tkey]) {
            const done = completeProxyConfig(built.body, target, { selfUrl: clientLink(entry, target) });
            if (done.body) built = { ...built, body: done.body, count: done.count || built.count };
          }
          if (routeMode !== 'off' && routeSupported(target)) {
            built = { ...built, body: injectRouteRules(built.body, target, routeMode) };
          }
          if (adMode !== 'off' && AD_RULE_FILES[target]) {
            built = { ...built, body: injectAdRules(built.body, target, adMode) };
            built = { ...built, body: injectAntiAd(built.body, target, adMode) };
          }
          const { ext, contentType: ct } = formatResponseMeta(target);
          res.writeHead(200, {
            'content-type': ct,
            'cache-control': 'no-store',
            [CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey) ? 'x-clash-completed' : 'x-config-completed']: String(built.count || 0),
            'profile-update-interval': '12',
            ...clientMetaHeaders(entry, ext),
          });
          return res.end(built.body);
        }
        // Direct legacy fallback: if the source read succeeded but the
        // producer path is still failing, build the client-native config here
        // instead of allowing a transient Sub-Store 500 to produce HTML.
        if (PROXY_SECTION_TARGETS[tkey]) {
          const direct = await rawNodeFallback(entry).catch(() => null);
          if (direct?.nodes?.length) {
            const lines = legacyProxyLinesFromNodes(direct.nodes, target);
            if (lines.length) {
              const done = completeProxyConfig(lines.join('\n'), target, {
                selfUrl: clientLink(entry, target),
              });
              if (done.body) {
                const { ext, contentType: ct } = formatResponseMeta(target);
                res.writeHead(200, {
                  'content-type': ct,
                  'cache-control': 'no-store',
                  'x-config-completed': String(done.count || lines.length),
                  'profile-update-interval': '12',
                  ...clientMetaHeaders(entry, ext),
                });
                return res.end(done.body);
              }
            }
          }
        }
        const r = await fetch(loc, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
        if (!r.ok) {
          // Temporary diagnostic: distinguish upstream producer failure from
          // local fallback failure without leaking subscription contents.
          console.error(`producer failed: entry=${entry.code} target=${target} status=${r.status}`);
        }
        // Sub-Store 对"含私有 type 且解析后无有效节点"的订阅直接 500，
        // 所以不能只在 r.ok 时处理；Clash 系一律尝试补全 + 私有 type 回退。
        const body = r.ok ? await r.text() : '';
        {
          // Surfboard 的 #!MANAGED-CONFIG 需要指向自身地址才能自动更新
          const selfUrl = clientLink(entry, target);
          let c = body
            ? ((CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey))
              ? completeClashConfig(body)
              : (PROXY_SECTION_TARGETS[tkey]
                ? completeProxyConfig(body, target, { selfUrl })
                : ((tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey))
                  ? { body: completeSingboxConfig(body), added: true, count: 0 }   // 补 inbounds/dns/route.final
                  : { body, added: false, count: 0 })))
            : { added: false };
          // 私有 type(如 x365)导致 Sub-Store 输出空 proxies 或直接 500 →
          // 抓源站原文，把私有 type 归一化为标准 type 后重试。
          // ⚠️ 不能只对 Clash 系做：Sub-Store 在「解析阶段」就丢弃私有节点，
          //    所有 target 都会失败（sing-box / Egern / 小火箭 / Surfboard 全拿不到内容）。
          //    这里对所有格式都尝试回退，只是转换方式不同：
          //      Clash 系 → 直接补全源站 Clash 配置
          //      其他格式 → 把归一化后的节点喂回 Sub-Store 转换
          // Anywhere/sing-box 的 producer 同样可能被单个协议拖成 500。
          // 用本机 sing-box 结构补全器重建，保持原格式和原链接不变。
          if ((tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey))
              && !String(c.body || '').trim()) {
            const fallback = await rawNodeFallback(entry);
            const outbounds = fallback.nodes.map(singboxOutboundFromNode).filter(Boolean);
            if (outbounds.length) {
              c = {
                body: completeSingboxConfig(JSON.stringify({ outbounds }, null, 2)),
                added: true,
                count: outbounds.length,
                dup: 0,
              };
            }
          }
          if (tkey === 'egern' && !String(c.body || '').trim()) {
            const fallback = await rawNodeFallback(entry);
            const egern = egernYamlFromNodes(fallback.nodes);
            if (egern) {
              c = { body: egern, added: true, count: fallback.nodes.length, dup: 0 };
            }
          }
          if ((tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2' || tkey === 'shadowrocket') && !String(c.body || '').trim()) {
            const fallback = await rawNodeFallback(entry);
            const uris = fallback.uris;
            if (uris.length) {
              c = {
                body: Buffer.from(uris.join('\n')).toString('base64'),
                added: true,
                count: uris.length,
                dup: 0,
              };
            }
          }
          if (!c.added && !String(c.body || '').trim()) {
            const fallback = await rawNodeFallback(entry);
            const raw = fallback.raw;
            if (raw) {
              if (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
                const rc = completeClashConfig(raw);
                if (rc.added) {
                  c = rc;
                } else if (/^\s*proxy-groups\s*:/m.test(raw)) {
                  const cnt = (raw.match(/^\s{0,4}-\s/gm) || []).length;
                  c = { body: raw, added: true, count: cnt, dup: 0 };
                } else {
                  const clash = clashYamlFromNodes(fallback.nodes);
                  if (clash) c = { body: clash, added: true, count: fallback.nodes.length, dup: 0 };
                }
              } else {
                // 非 Clash 系：把源站原文（已消毒）推给 Sub-Store 重新转换
                const alt = await convertViaSource(entry, target, raw);
                if (alt) c = { body: alt, added: true, count: 0, dup: 0 };
              }
            }
          }
          // 私有 type 消毒（在补全/透传后、注入规则前）：
          // 源站原文可能带 x365 这类私有协议，内核不认会拒绝加载整个配置
          // （报 `unsupport proxy type: x365`）→ 表现为"导入后不能用"。
          if (c.body && (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey))) {
            const fixed = sanitizePrivateTypes(c.body);
            if (fixed !== c.body) c = { ...c, body: fixed };
          }
          // 聚合订阅：Sub-Store 的 Script Operator 在当前 Node 部署不可用，
          // 改在最终输出上本机清洗，避免占位节点与重复节点进入客户端。
          if (entry.kind === 'agg' && c.body) {
            if (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
              const dd = dedupeClashProxies(c.body);
              if (dd.removed) c = { ...c, body: dd.body, deduped: dd.removed };
            } else if (tkey === 'singbox' || tkey === 'sing-box' || tkey === 'json' || SINGBOX_CLIENTS.includes(tkey)) {
              const dd = dedupeAggregateJson(c.body);
              if (dd.removed) c = { ...c, body: dd.body, deduped: dd.removed };
            } else if (tkey === 'uri' || tkey === 'v2ray' || tkey === 'v2') {
              const dd = dedupeAggregateUris(c.body);
              if (dd.removed) c = { ...c, body: dd.body, deduped: dd.removed };
            }
          }
          // ⚠️ 注入顺序决定规则优先级（两个函数都是「prepend 到 rules 头部」，后调用的排更前）：
          //    先分流、后去广告 → 最终顺序「去广告 REJECT → 分流 → 原规则」。
          //    反过来会出错：国内广告域（umeng.com / cnzz.com 等）也在 route-cn 名单里，
          //    若分流排在前面就会先命中 route-cn,DIRECT，广告永远拦不住（真机实测踩过）。

          // 分流后处理：注入 private/cn-ai/ai/cn/media/telegram 规则集引用
          if (c.body && routeMode !== 'off' && routeSupported(target)) {
            c = { ...c, body: injectRouteRules(c.body, target, routeMode) };
          }
          // 去广告后处理：对最终配置注入远程规则集引用（覆盖"本机补全"与"原样透传"两种情况）
          if (c.body && adMode !== 'off' && AD_RULE_FILES[target]) {
            c = { ...c, body: injectAdRules(c.body, target, adMode) };
            // 补充源：anti-AD（与 217heidai 互补，并集覆盖率更高）
            c = { ...c, body: injectAntiAd(c.body, target, adMode) };
          }
          // 空结果检测：Sub-Store 对「订阅里全是客户端不支持的协议」会返回 200 + 空 body。
          // Surfboard / Surge / Loon / QX 都不支持 VLESS / Reality / SSR（架构限制，非 bug）。
          if (PROXY_SECTION_TARGETS[tkey]) {
            const chk = isEmptyProxyConfig(c.body || body, tkey);
            if (chk.empty) {
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
              return res.end(renderMsgPage(
                `${target} 用不了这条订阅`,
                `${target} 不支持该订阅的节点协议，转换后没有可用节点。\n\n`
                + `最常见原因：订阅是 VLESS / Reality 协议 —— Surfboard · Surge · Loon · 圈X `
                + `都不支持（官方限制），Sub-Store 会把这些节点全部过滤掉。\n\n`
                + `✅ 改用这些客户端（支持 VLESS / Reality）：\n`
                + `   📱 安卓：v2rayNG · NekoBox · FlClash · Hiddify\n`
                + `   🍎 苹果：小火箭(Shadowrocket) · Stash · sing-box\n`
                + `   💻 电脑：Clash Verge · Mihomo Party · v2rayN\n\n`
                + `👉 回到聊天点「🧩 格式列表」或「📋 完整列表」换格式即可。`
              ));
            }
          }
          if (c.added || c.body) {
            const isClash = CLASH_TARGETS.includes(tkey);
            // 各格式的响应扩展名 / content-type：客户端按这些判断配置类型
            const { ext, contentType: ct } = formatResponseMeta(target);
            // 自己生成客户端依赖的响应头（Sub-Store 聚合下载不提供）：
            // 缺 content-disposition → 配置名变成一串数字；缺 subscription-userinfo → 不显示流量
            const meta = clientMetaHeaders(entry, ext);
            const responseHeaders = {
              'content-type': ct,
              'cache-control': 'no-store',
              [isClash ? 'x-clash-completed' : 'x-config-completed']: String(c.count || 0),
              'profile-update-interval': '12',
              ...meta,
            };
            if (entry.kind === 'agg') {
              aggCache.set(aggKey, {
                ts: Date.now(),
                body: c.body,
                contentType: ct,
                headers: responseHeaders,
              });
            }
            res.writeHead(200, responseHeaders);
            return res.end(c.body);
          }
        }
      } catch (err) {
        // Keep the legacy redirect fallback, but expose enough context to
        // distinguish a producer outage from a local-builder regression.
        console.error(`download fallback failed: entry=${entry.code} target=${target} error=${err?.stack || err?.message || err}`);
      }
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
    const exist = await liveSubNames(true);
    if (!exist) return; // 拿不到列表时不动，避免误删
    DB.codes = DB.codes || {};
    DB.shorts = DB.shorts || {};
    let restored = 0, dropped = 0;
    for (const [cid, subs] of Object.entries(DB.users || {})) {
      const result = await reconcileUserSubs(cid, subs);
      restored += result.restored;
      dropped += result.dropped;
    }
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
    console.log(
      `pruneOrphanCodes: 恢复 ${restored} 个订阅, 清理 ${dropped} 个失效订阅, ` +
      `${orphans.length} 个孤儿 code, ${sh} 条短链`,
    );
  } catch (e) { console.error('pruneOrphanCodes:', e.message); }
}
// 孤儿清理默认关闭。它依赖 Sub-Store 列表的一致性，历史上曾因上游瞬时
// 异常误删订阅/短码；仅显式设置 PRUNE_ORPHAN_CODES=1 时才自动执行。
if (!process.env.BOT_TEST && process.env.PRUNE_ORPHAN_CODES === '1') {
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
    if (out === s) out = s.replace(/((?:^|[,{])\s*["']?name["']?\s*:\s*)[^,}]+/, (a, b) => b + JSON.stringify(newName));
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

// ────────── 定时自动刷新流量 / 到期 ──────────
// 默认开启，低并发只刷新远程订阅的元数据。失败保留旧值，不清理、不解绑。
let autoFlowRunning = false;
async function autoFlowRefresh() {
  if (autoFlowRunning) return { checked: 0, ok: 0, failed: 0 };
  autoFlowRunning = true;
  let checked = 0, ok = 0, failed = 0;
  try {
    const jobs = [];
    for (const cid of Object.keys(DB.users || {})) {
      if (!allowed(cid)) continue;
      for (const s of subsOf(cid)) {
        if (!s?.url || s.local || s.bundle) continue;
        jobs.push({ cid, s });
      }
    }
    await mapPool(jobs, AUTO_FLOW_REFRESH_CONC, async ({ s }) => {
      const success = await refreshFlowEntry(s).catch(() => false);
      checked++;
      if (success) ok++;
      else failed++;
    });
    if (checked) persist();
    console.log(`autoFlowRefresh: checked=${checked} ok=${ok} failed=${failed}`);
  } catch (e) {
    console.error('autoFlowRefresh:', e?.stack || e?.message || e);
  } finally {
    autoFlowRunning = false;
  }
  return { checked, ok, failed };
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
// 自动清理默认关闭。历史上它会在源站短时 403/限流时误删订阅和短码，
// 与“旧链接必须继续可更新”的目标冲突；保留函数供 /r 手动体检复用。
if (!process.env.BOT_TEST && process.env.AUTO_HEALTH_CHECK === '1') {
  setTimeout(autoHealthCheck, 45000);
  setInterval(autoHealthCheck, 6 * 60 * 60 * 1000);
}
if (!process.env.BOT_TEST && AUTO_FLOW_REFRESH) {
  setTimeout(autoFlowRefresh, 30000);
  setInterval(autoFlowRefresh, AUTO_FLOW_REFRESH_MINUTES * 60 * 1000);
}

const server = http.createServer(httpRequest);
if (!process.env.BOT_TEST) {
  server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
    console.log(`HTTP on ${process.env.HOST || '127.0.0.1'}:${PORT}`);
    setTimeout(() => {
      for (const [cid, code] of Object.entries(DB.index || {})) {
        if (!String(cid).startsWith('agg:')) continue;
        const entry = DB.codes?.[code];
        if (entry?.kind === 'agg') {
          warmAggregate(entry, 'ClashMeta');
          warmAggregate(entry, 'sing-box');
          warmAggregate(entry, 'V2Ray');
        }
      }
    }, 5000);
  });
}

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

export { parseFlowInput, parseExpireInput, parseSizeToGb, parseJsonMeta, parseJsonConfig, importLocal, listParts, MANUAL_UNLIMITED, MANUAL_NEVER, effTotal, effUsed, effExpire, effUnlimited, effExpireNever, manualBadge, expireText, flowText, subStats as subStatsFn, detectStrictProtocols, PROTO_CLIENTS, isEmptyProxyConfig, sanitizePrivateTypes, CLASH_TARGETS, PROXY_SECTION_TARGETS, formatResponseMeta, bodyToUris, TARGETS, TARGET_KEYS, FORMAT_GROUPS, formatsText, upstreamText, adPanelText, adRuleUrl, injectAdRules, adModeOf, setAdMode, injectAntiAd, antiAdRuleUrl, antiAdSupported, ANTIAD_FILES, ghCdn, parseNodeLines, completeProxyConfig, isClashBody, clashProxyNames, completeClashConfig, INVIS, isBetterTitle, parseTitleFromDisposition, flowLine, normSubUrl, handleCallback, handleMessage, handleDocument, handleUpdate, DB, httpRequest, bindCode, resolveCode, dlLink, renderPickPage, parseNodes, fetchFlow, mergeFlowMetadata, refreshFlowEntry, autoFlowRefresh, rawNodeFallback, buildFromSourceNodes, legacyProxyLinesFromNodes, singboxOutboundFromNode, isInvalid, renderInfoPage, renderNodeFragment, pageShell, INFO_CSS, parseTitleHeader, subTitle, regionOf, nodeChips, normTls, REGION_FLAG, listHead, listPayload, listPages, soonText, subStatus, bar, daysLeft, consolidateSmall, SMALL_LIMIT, BUNDLE_TITLE, bundleOf, countNodes, subHealth, placeholderInfo, isFakeUri, pruneBundleFakeNodes, autoHealthCheck, helpText, menuText, speedTestEntry, runSpeedFlow, speedReportPayload, exportAliveSub, cleanDeadBundle, extractProxiesSection, splitProxyEntries, renameProxyEntry, mihomoAvailable, speedResultOf, persistSpeedResult, listPagePayload, mapPool, bundlePanelText, speedPickerText, MAIN_KEYBOARD, normTarget, deepLink, routePanelText, injectRouteRules, routeModeOf, setRouteMode, routeRuleUrl, routeUpstreamUrl, routeSupported, ROUTE_GROUPS, ROUTE_ORDER, ROUTE_PROXY, ROUTE_GROUP_NAMES, routeInjectClash, routeInjectSingbox, routeInjectLegacy, routeKindOf, completeSingboxConfig, groupByRegion, buildRegionGroups, REGION_CN, AI_BLOCKED_REGIONS, REGION_GROUP_MIN, guardPanelText, guardSubRequest, isKnownClientUa, ipLockOf, setIpLock, accessLogOf, logAccess, clientIp, rateLimited, CLIENT_UA_HINTS, RATE_MAX, isAdmin, isApproved, authPanelText, authPanelMarkup, authGateText, authGateMarkup, authPendingList, authPendingOf, authApprovedList, handleAuthCallback, authStore, ADMIN_IDS, notifyAdmins, notifyUser, allowed, authNameOf, whoLine, liveSubNames, reconcileUserSubs, ensureEntryBacking, withListBack };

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
        { command: 'lock', description: '🔐 订阅防盗用' },
        { command: 'auth', description: '👥 授权管理（谁能用这个 bot）' },
        { command: 'route', description: '🚦 分流规则开关' },
        { command: 'ad', description: '🛡 去广告（lite/full/off）' },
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
