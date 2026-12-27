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
// 2026-11-08：给客户端的链接必须指向「本 bot 自己的」公网域名。
// SHORT_BASE 在本机指向的是 subs-bot(python, :8787) 的域名 —— 那个服务只认
// 自己的短码，/s/{code} 在那边是 404（实测 2026-11-08）。
// 所以凡是要交给客户端点开/导入的链接，一律用 PUBLIC_BASE。
const CLIENT_BASE = (PUBLIC_BASE || SHORT_BASE || '').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 8790);

// TG_API_BASE 仅供测试注入本地假 Telegram 服务，生产不设置该变量时行为完全不变。
const TG = `${process.env.TG_API_BASE || 'https://api.telegram.org'}/bot${BOT_TOKEN}`;
// 抓订阅统一用客户端 UA(部分机场按 UA 返回不同格式)，超时统一 20s
// 2026-11-05：由 'clash-verge/v1.7.2' 换成不带版本号的 'clash.meta'。
// 机场按 UA 里的版本号判客户端能力：qianlink 对 v1.7.2 只回一条
// 「当前客户端不支持 AnyTLS」提示节点(411B)，整份订阅显示 2 个节点；
// 换 clash.meta 后返回 59 个节点(254KB)。subs-bot 同步改了同一个值。
const SUB_UA = 'clash.meta';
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

// ── 单订阅下载缓存 + ETag（2026-11-27，与 Python bot 同款策略）────────────
// /d/{code}/{target} 单订阅链路原本每次都跑 rawNodeFallback（回源/读盘）+
// buildFromSourceNodes + completeProxyConfig + route/ad 注入，多设备并发刷新
// 时 CPU 与源站请求双高。加一层短 TTL 渲染缓存：
//   · 命中在 guardSubRequest 之后 → 授权/防盗/限流语义不变；
//   · 带 If-None-Match 命中直接 304，正文不出网；
//   · 写路径（手动刷新/删除/去广告/分流/anytls）整表清空，即时生效。
const DL_CACHE_TTL_MS = Math.max(0, Number(process.env.DL_CACHE_TTL_MS || 180 * 1000));
const DL_CACHE_MAX = Math.max(32, Number(process.env.DL_CACHE_MAX || 512));
const dlCache = new Map(); // key: code|target → { ts, body, ct, headers, etag }
function invalidateDlCache(reason = '') {
  if (dlCache.size) {
    dlCache.clear();
    if (reason) console.log('dl-cache invalidated:', reason);
  }
}
function dlEtagOf(body) {
  return '"' + createHash('sha1').update(body).digest('hex').slice(0, 27) + '"';
}
// Never trust a public header alone to identify a background warm-up.
const INTERNAL_WARM_TOKEN = randomBytes(24).toString('hex');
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
// 简易 LRU 式刹车：Map 按插入顺序淘汰最老的键。缓存只为省一次重算，丢了只影响性能。
function capMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
const RAW_NODE_CACHE_MAX = Math.max(50, Number(process.env.RAW_NODE_CACHE_MAX || 300));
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
    headers: { 'user-agent': SUB_UA, 'x-aggregate-warm': '1', 'x-internal-warm-token': INTERNAL_WARM_TOKEN },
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

// 聚合输出注入（2026-10-11 修复：聚合路径此前完全不注入分流/去广告，
// 只有单订阅路径有 → 聚合导入后无国内外分流、无广告过滤）。
// 顺序与单订阅路径严格一致：先分流、后去广告（两个去广告函数都 prepend，
// 后调用的排最前 → 最终「antiad → adblock → 分流 → 原规则」）。
function applyAggInjections(body, entry, target) {
  if (!body) return body;
  try {
    const routeMode = routeModeOf(entry?.cid);
    if (routeMode !== 'off' && routeSupported(target)) {
      body = injectRouteRules(body, target, routeMode);
    }
    const adMode = adModeOf(entry?.cid);
    if (adMode !== 'off' && AD_RULE_FILES[target]) {
      body = injectAdRules(body, target, adMode);
      body = injectAntiAd(body, target, adMode);
    }
  } catch (e) {
    console.error('applyAggInjections failed:', e?.message || e);
  }
  return body;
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
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
// 本机 IPv6 只有默认路由、实际不可达（实测 connect 1.5ms 即失败）。
// Node 17+ 默认 verbatim，AAAA 在前会让每次新连接先撞一次死路。
dns.setDefaultResultOrder(process.env.DNS_ORDER || 'ipv4first');
import fs from 'node:fs';
import { decodeQrImage, largestPhoto } from './qr.mjs';
import { qrPngBuffer } from './qr.mjs';
import * as COMPAT from './compat_node.mjs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import * as AI from './ai_probe.mjs';
const DB_FILE = process.env.DB_FILE || new URL('./bot-data.json', import.meta.url).pathname;
let DB = { users: {}, shorts: {} };
try {
  DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!DB || typeof DB !== 'object' || Array.isArray(DB)
      || !DB.users || typeof DB.users !== 'object' || Array.isArray(DB.users)
      || !DB.shorts || typeof DB.shorts !== 'object' || Array.isArray(DB.shorts)) {
    throw new Error('invalid database shape');
  }
} catch (e) {
  // A corrupt/unreadable database must never silently become an empty DB.
  if (e.code !== 'ENOENT') throw new Error(`Cannot load bot database ${DB_FILE}: ${e.message}`);
}
// ── 2026-12-26：合集名称统一「单节点合集」──
// 旧数据里合集的 title 还留着旧名「自建合集」，和底部键盘 / 命令 / 面板的「单节点合集」
// 对不上。加载时一次性归一：只改这一个旧名，用户自己起的名字（如「极速100节点」）不动。
for (const _list of Object.values(DB.users || {})) {
  if (!Array.isArray(_list)) continue;
  for (const _s of _list) if (_s && _s.bundle && _s.title === '自建合集') _s.title = '单节点合集';
}
// ── 订阅正文外置（2026-11-26，P1）──
// 16MB 库里有约 12MB 是订阅原始正文（flow.raw）：66 条在线订阅 6.97MB（最大 818KB）
// + 250 条回收站副本。它们只读、体量大、几乎不变，却被卷进每次 JSON.stringify。
// 处理：raw 落盘为 data/raw/<name>-<hash>.txt，DB 里只留 rawFile 相对路径；
// 进程启动时读回内存（读写调用点零改动），RAW_IN_DB=1 可回退旧行为。
const DB_DIR = path.dirname(DB_FILE);
const RAW_DIR = process.env.RAW_DIR || path.join(DB_DIR, 'raw');
const RAW_IN_DB = process.env.RAW_IN_DB === '1';
const RAW_GC = process.env.RAW_GC !== '0';
const rawHashes = new Map(); // 文件名 -> sha1，避免每 60s 把 7MB 重写一遍
let rawDirReady = false;

function rawFileName(sub, flow) {
  if (flow.rawFile) return path.basename(flow.rawFile);
  const seed = String(sub?.name || sub?.code || sub?.url || 'raw');
  const hash = createHash('sha1').update(seed).digest('hex').slice(0, 10);
  const safe = seed.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'raw';
  return `${safe}-${hash}.txt`;
}

function walkFlows(fn) {
  const lists = DB.users && typeof DB.users === 'object' ? Object.values(DB.users) : [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const sub of list) if (sub && sub.flow && typeof sub.flow === 'object') fn(sub.flow, sub);
  }
  const trash = DB.trash && typeof DB.trash === 'object' ? Object.values(DB.trash) : [];
  for (const item of trash) {
    const sub = item && item.sub;
    if (sub && sub.flow && typeof sub.flow === 'object') fn(sub.flow, sub);
  }
}

function writeRawFile(name, text) {
  if (!rawDirReady) { fs.mkdirSync(RAW_DIR, { recursive: true }); rawDirReady = true; }
  const hash = createHash('sha1').update(text).digest('hex');
  if (rawHashes.get(name) === hash && fs.existsSync(path.join(RAW_DIR, name))) return;
  const dest = path.join(RAW_DIR, name);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, dest);
  rawHashes.set(name, hash);
}

// 启动时把外置正文读回内存；读不到就保持 undefined（调用点按「没有缓存」处理，会重新拉）。
function hydrateRaw() {
  if (RAW_IN_DB) return;
  let missing = 0;
  walkFlows((flow) => {
    if (typeof flow.raw === 'string' || !flow.rawFile) return;
    try {
      flow.raw = fs.readFileSync(path.join(DB_DIR, flow.rawFile), 'utf8');
      rawHashes.set(path.basename(flow.rawFile), createHash('sha1').update(flow.raw).digest('hex'));
    } catch { missing++; }
  });
  if (missing) console.error(`raw: ${missing} 个正文文件缺失（对应订阅将重新拉取）`);
  // 老库里的内联正文：启动后主动迁移一次，不必等用户操作触发写盘。
  let inline = 0;
  // 只统计真正内联在 DB 里的（hydrate 之后每一条都有 raw，但带 rawFile 的不算）
  walkFlows((flow) => { if (typeof flow.raw === 'string' && !flow.rawFile) inline++; });
  if (inline && process.env.BOT_TEST !== '1') {
    console.log(`raw: ${inline} 条内联正文待外置，2s 后执行一次迁移写盘`);
    dbDirty = true;
    const t = setTimeout(() => { try { flushDb(); } catch (e) { console.error('raw migrate:', e.message); } }, 2000);
    if (t.unref) t.unref();
  }
}

// 只有被 DB 引用的正文文件才保留；删订阅/清回收站后的孤儿文件在这里清掉。
function gcRawFiles() {
  if (RAW_IN_DB || !RAW_GC) return;
  // [2026-12-26] 测试进程永不跑 GC：单测把 DB_FILE 放 /tmp 时 RAW_DIR 会跟着落到 /tmp/raw，
  // 若 /tmp/raw 被符号链接到生产 raw 目录，测试库（无 rawFile 引用）会把生产正文全删光。
  if (process.env.BOT_TEST === '1') return;
  // 同理：RAW_DIR 本身是符号链接时拒删（生产目录是真实目录，不是链接）。
  try { if (fs.lstatSync(RAW_DIR).isSymbolicLink()) return; } catch {}
  const keep = new Set();
  walkFlows((flow) => { if (flow.rawFile) keep.add(path.basename(flow.rawFile)); });
  // [2026-11-27 P0#5-C] 备份 DB（bak-*）的 JSON 里也引用 raw 正文 —— GC 若只看
  // 当前库，会把备份还能恢复出来的文件删掉，备份恢复后节点全空。扫描现有备份
  // 里的 rawFile 引用一并保留。
  try {
    const dir = path.dirname(DB_FILE);
    const base = path.basename(DB_FILE) + '.bak-';
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(base)) continue;
      try {
        const txt = fs.readFileSync(path.join(dir, f), 'utf8');
        for (const m of txt.matchAll(/"rawFile"\s*:\s*"raw\/([^"]+)"/g)) keep.add(m[1]);
      } catch {}
    }
  } catch {}
  let names = [];
  try { names = fs.readdirSync(RAW_DIR); } catch { return; }
  for (const n of names) {
    if (keep.has(n) || !n.endsWith('.txt')) continue;
    try { fs.unlinkSync(path.join(RAW_DIR, n)); } catch {}
  }
}

let flushTimer = null;
let dbDirty = false;
// ── 写放大治理（2026-11-26）──
// 订阅每次下载都会 logAccess()，而 logAccess 以前直接 persist()：DB 已 16MB，
// 线上实测一次 JSON.stringify 170-230ms、fsync 落盘约 200ms，全是同步调用，
// 整个 event loop 会被按住。客户端刷一次格式矩阵（Clash/Sing-box/V2Ray…）
// 就是连续多次全量重写，期间 getUpdates 与所有 HTTP 请求一起卡住。
// 访问日志允许丢最后一分钟，改成合并落盘；业务数据仍走 500ms 快落盘。
let accessFlushTimer = null;
const ACCESS_FLUSH_MS = Math.max(1000, Number(process.env.ACCESS_FLUSH_MS || 60000));
// BOT_NO_START=1：只加载模块，不起轮询/定时器/长轮询（供 node:test 做进程内回归）。
const NO_START = process.env.BOT_NO_START === '1';
hydrateRaw();
const dbStats = { flushes: 0, lastFlushMs: 0, downloads: 0 };
function forceFlushEx() { dbDirty = true; return flushDb(); }
function flushDb() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (accessFlushTimer) { clearTimeout(accessFlushTimer); accessFlushTimer = null; }
  if (!dbDirty) return true;
  const t0 = process.hrtime.bigint();
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  let fd;
  // 正文外置：序列化期间临时摘掉 flow.raw，内存对象本身不动（读写调用点无需改）。
  const detached = [];
  if (!RAW_IN_DB) {
    walkFlows((flow, sub) => {
      if (typeof flow.raw !== 'string') return;
      const name = rawFileName(sub, flow);
      try { writeRawFile(name, flow.raw); } catch (e) {
        // [2026-11-27 P0#5-B] 写失败就保持 flow.raw 内联进 JSON：宁可 DB 大一点，
        // 也不能让 DB 引用一个不存在的 raw 文件（hydrate 读空 → 节点全丢）。
        console.error('raw write inline-fallback:', name, e.message);
        return;
      }
      detached.push([flow, flow.raw]);
      flow.rawFile = `raw/${name}`;
      delete flow.raw;
    });
  }
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(DB));
    // 2026-11-26 实测（/opt 所在盘）：1.6MB 落盘 fsync 207ms、fdatasync 34ms。
    // rename 本身是原子的，fdatasync 已保证数据块落盘；目录项丢失最多回到上一版，
    // 不会出现半个 JSON。需要更严格时用 DB_SYNC=fsync。
    const syncMode = String(process.env.DB_SYNC || 'fdatasync').toLowerCase();
    if (syncMode === 'fsync') fs.fsyncSync(fd);
    else if (syncMode !== 'none') (fs.fdatasyncSync || fs.fsyncSync)(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, DB_FILE);
    dbDirty = false;
    dbStats.flushes++;
    dbStats.lastFlushMs = Number(process.hrtime.bigint() - t0) / 1e6;
    rotateDbBackup();
    gcRawFiles();
    return true;
  } catch (e) {
    console.error('persist:', e.message);
    return false;
  } finally {
    for (const [flow, raw] of detached) flow.raw = raw;
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
  }
}
// 2026-10-30 存储加固：原子写之外再加「每小时一份备份、保留最近 6 份」。
// 单文件 13MB 全量重写一旦被 SIGKILL/磁盘满打断，至少还能回滚到上一小时。
let lastDbBackupAt = 0;
function rotateDbBackup() {
  const now = Date.now();
  if (now - lastDbBackupAt < 3600e3) return;
  lastDbBackupAt = now;
  try {
    const stamp = new Date(now).toISOString().slice(0, 13).replace('T', '-');
    const dest = `${DB_FILE}.bak-${stamp}`;
    if (!fs.existsSync(dest)) fs.copyFileSync(DB_FILE, dest);
    const dir = path.dirname(DB_FILE);
    const base = path.basename(DB_FILE) + '.bak-';
    const olds = fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort();
    while (olds.length > 6) {
      const victim = olds.shift();
      try { fs.unlinkSync(path.join(dir, victim)); } catch {}
    }
  } catch (e) { console.error('db-backup:', e.message); }
}
function persist() {
  dbDirty = true;
  // 测试进程绝不写真实库：BOT_TEST=1 时只标脏、不落盘。
  if (process.env.BOT_TEST === '1') return;
  // Bound the write delay even under continuous traffic (no debounce starvation).
  if (!flushTimer) flushTimer = setTimeout(() => {
    // [2026-11-27 P0#5-D] 旧实现失败后只重试一次，那次再失败（如磁盘瞬时满）
    // 就永久停摆，脏数据滞留内存直到重启。改为指数退避持续重试，上限 60s。
    let delay = 1000;
    const retry = () => {
      if (!dbDirty) { flushTimer = null; return; }
      if (!flushDb()) {
        delay = Math.min(delay * 2, 60000);
        flushTimer = setTimeout(retry, delay);
      } else flushTimer = null;
    };
    if (!flushDb()) { delay = Math.min(delay * 2, 60000); flushTimer = setTimeout(retry, delay); }
    else flushTimer = null;
  }, 500);
}

// 低优先级写入：只标脏 + 合并到下一次 flush，用于访问日志这类「丢一点无所谓」
// 的数据。业务改动仍走 persist()（500ms 内落盘）。
function persistLazy(ms = ACCESS_FLUSH_MS) {
  dbDirty = true;
  if (process.env.BOT_TEST === '1') return;
  if (accessFlushTimer) return;
  accessFlushTimer = setTimeout(() => {
    accessFlushTimer = null;
    if (!flushDb()) persistLazy(Math.min(ms, 5000));
  }, ms);
  if (accessFlushTimer.unref) accessFlushTimer.unref();
}

// /health 的数据源。字段只读、不做任何业务动作，方便 curl / 监控直接采样。
function healthPayload() {
  let dbBytes = 0, dbMtime = 0;
  try { const st = fs.statSync(DB_FILE); dbBytes = st.size; dbMtime = st.mtimeMs; } catch {}
  const mu = process.memoryUsage();
  return {
    ok: true,
    bot: 'node-substore-bot',
    pid: process.pid,
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round(mu.rss / 1048576),
    heapUsedMB: Math.round(mu.heapUsed / 1048576),
    db: {
      bytes: dbBytes,
      dirty: dbDirty,
      flushes: dbStats.flushes,
      lastFlushMs: Math.round(dbStats.lastFlushMs),
      mtime: dbMtime,
    },
    accessFlushMs: ACCESS_FLUSH_MS,
    downloads: dbStats.downloads,
    raw: { dir: RAW_DIR, mode: RAW_IN_DB ? 'inline' : 'file', files: rawHashes.size },
    caches: {
      agg: aggCache.size,
      aggUris: aggUrisCache.size,
      raw: rawNodeCache.size,
      speed: speedCache.size,
      rateBuckets: rateBucket.size,
    },
    liveSubs: liveSubCache.names ? liveSubCache.names.size : null,
  };
}

// ────────── Telegram API ──────────
// 底部常驻键盘（ReplyKeyboard）：常用功能一键直达，无需记命令。
// 参考 sublinkPro / wizwiz 等项目的做法——把高频操作放在输入框下方。
// 说明：ReplyKeyboard 的按钮文本会作为普通消息发出，由 handleMessage 的文字匹配处理。
const TG_API_TIMEOUT = Number(process.env.TG_API_TIMEOUT || 20000);
const TG_FILE_TIMEOUT = Number(process.env.TG_FILE_TIMEOUT || 60000);
const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '📦 订阅列表' }, { text: '🟠 临期列表' }],
    [{ text: '📦 聚合订阅' }, { text: '🔄 更新所有' }],
    [{ text: '♻️ 撤销删除' }, { text: '🧩 单节点合集' }],
    [{ text: '🔑 重置令牌' }, { text: '🛡 去广告' }],
    [{ text: '🚦 分流规则' }, { text: '🧩 格式列表' }],
    [{ text: '📶 延迟测试' }, { text: '🔐 订阅安全' }],
    [{ text: '👥 授权管理' }, { text: '❓ 帮助菜单' }],
  ],
  resize_keyboard: true,
  input_field_placeholder: '发送订阅链接即可添加 · 或点下方按钮',
};
const HIDE_KEYBOARD = { remove_keyboard: true };
// ────────── Telegram 传输层：网络失败重试 ──────────
// 背景（2026-11-26）：journal 里每天 30–50 条 "tg xxx: fetch failed"。实测 30 次串行
// 请求 0 失败，说明不是链路不通，而是 keep-alive 连接被中间设备提前掐断后，undici 把
// 错误冒成 "fetch failed"，下一次请求直接失败。处理：连接级错误自动重试（默认 2 次，
// 400ms/1200ms 退避）；超时类错误只对幂等方法重试，避免"其实已送达又发一次"。
const TG_NET_RETRY = Math.min(5, Math.max(0, Number(process.env.TG_NET_RETRY ?? 2)));
const NET_CONNECT_LEVEL = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED',
]);
const NET_RETRYABLE = new Set([
  ...NET_CONNECT_LEVEL, 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'TIMEOUT',
]);
function netErrCode(e) {
  if (!e) return '';
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'TIMEOUT';
  return e.cause?.code || e.code || '';
}
// API descriptions, JSON parser messages and stacks can contain echoed payloads.
function tgStatus(result) {
  return Number.isSafeInteger(result?.error_code) ? result.error_code : 'unknown';
}
function tgNetworkFailure(error) {
  const code = netErrCode(error);
  return NET_RETRYABLE.has(code) ? code : 'request failed';
}
// sendMessage/sendPhoto/... 不是幂等的：只有"连接都没建立"才敢重试。
function isIdempotentTgMethod(method) {
  return !/^(send|forward|copy)/i.test(String(method || ''));
}
async function fetchTg(method, init) {
  let lastErr;
  for (let i = 0; i <= TG_NET_RETRY; i++) {
    try {
      return await fetch(`${TG}/${method}`, init);
    } catch (e) {
      lastErr = e;
      const code = netErrCode(e);
      const retryable = NET_RETRYABLE.has(code) && (isIdempotentTgMethod(method) || NET_CONNECT_LEVEL.has(code));
      if (i === TG_NET_RETRY || !retryable) throw e;
      console.error(`tg ${method}: ${code || e.message} → 第 ${i + 1} 次重试`);
      await new Promise((r) => setTimeout(r, 400 * Math.pow(3, i)));
    }
  }
  throw lastErr;
}

async function tgCall(method, payload) {
  // 2026-11-30：所有出站消息统一过一遍非法字符清洗（孤立代理项/NUL 会让
  // Telegram 报 "text must be encoded in UTF-8"，整条消息静默丢失）。
  payload = sanitizeTgValue(payload);
  // 列表等 Rich Message 统一切到 Telegram 原生 sendRichMessage；旧客户端由文本字段回退。
  if (method === 'sendMessage' && payload?.rich_message) {
    const { text, parse_mode, disable_web_page_preview, ...richPayload } = payload;
    return tgCall('sendRichMessage', richPayload);
  }
  // 键盘由用户主动打开菜单时随回复发送，不另发刷新提示。
  // 文件类接口走 multipart（JSON 无法发送二进制）
  if (payload && (payload.document || payload.photo) && typeof FormData !== 'undefined') {
    const fd = new FormData();
    for (const [k, v] of Object.entries(payload)) {
      if (k === 'document' || k === 'photo') {
        const blob = v instanceof Blob ? v : new Blob([v]);
        // photo 也要给文件名，否则部分客户端/Fake-DC 会报 wrong file identifier
        fd.append(k, blob, payload.file_name || (k === 'photo' ? 'image.png' : 'file.txt'));
      } else if (v !== undefined && v !== null) {
        // reply_markup / entities 这类对象必须 JSON 序列化，String(obj) 会变成 [object Object]
        fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
    try {
      const r = await fetchTg(method, {
        method: 'POST',
        body: fd,
        signal: AbortSignal.timeout(TG_FILE_TIMEOUT),
      });
      return await r.json();
    } catch (e) {
      console.error('tgCall(multipart):', tgNetworkFailure(e));
      return { ok: false };
    }
  }
  try {
    const r = await fetchTg(method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TG_API_TIMEOUT),
    });
    const j = await r.json();
    // Telegram 的 API 错误以前被静默吞掉，排障时看不到线索。
    // 例外：「message is not modified」是重复点同一按钮的正常现象，不计为错误。
    if (j && j.ok === false && !/not modified/i.test(j.description || '')) {
      console.error(`tg ${method} failed: ${tgStatus(j)}`);
    }
    return j;
  } catch (e) {
    console.error(`tg ${method}:`, tgNetworkFailure(e));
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
function nextPlsName(cid) {
  // SEC-02f: 导入订阅源站未给配置名时的兜底名——PLS-xx 顺序号；
  // 上游哪天给了机场名，refreshFlowEntry/isBetterTitle 会自动升级替换
  let mx = 0;
  for (const s of subsOf(cid)) {
    const m = /^PLS-(\d+)$/.exec(String(s.title || ""));
    if (m) mx = Math.max(mx, parseInt(m[1], 10));
  }
  return `PLS-${String(mx + 1).padStart(2, "0")}`;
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

// ────────── 网络失败归一化 / 源站公告识别（2026-10-27 失效判定加强）──────────
// fetch 抛出的错误信息又碎又长（UND_ERR_CONNECT_TIMEOUT / ENOTFOUND /
// CERT_HAS_EXPIRED / socket hang up…），直接拿来判定订阅是否失效只能靠猜。
// 这里统一归一成固定 kind，健康判定只看 kind + HTTP 状态 + 连续失败次数。
const FETCH_FAIL_LABEL = {
  timeout: '连接超时',
  dns: '域名解析失败',
  'dns-temp': 'DNS 暂时失败',
  refused: '端口拒绝连接',
  reset: '连接被重置',
  tls: 'TLS 证书异常',
  unreach: '网络不可达',
  other: '请求失败',
};
function fetchFailKind(e, code = '') {
  const c = String(code || '').toUpperCase();
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /TIMEOUT/.test(c)) return 'timeout';
  if (/ENOTFOUND|EAI_NONAME|NXDOMAIN/.test(c)) return 'dns';
  if (/EAI_AGAIN/.test(c)) return 'dns-temp';
  if (/ECONNREFUSED/.test(c)) return 'refused';
  if (/ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET/.test(c)) return 'reset';
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c)) return 'tls';
  if (/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN/.test(c)) return 'unreach';
  return 'other';
}
function fetchFailText(kind, code, e) {
  const base = FETCH_FAIL_LABEL[kind] || '请求失败';
  if (code) return `${base}(${String(code).toUpperCase()})`;
  if (kind === 'other') return `${base}: ${short(String(e?.message || e || ''), 80)}`;
  return base;
}

// 源站正文 / 错误页里的状态公告。很多机场直接回 200 页面宣布到期/用尽，
// 或者 CDN 拦一层人机验证页——这些都不是 HTTP 失败，但订阅确实不可用。
// 返回: '' | challenge | html | expired-notice | drained-notice | device-limit | maintenance
function noticeKindOf(raw) {
  const head = String(raw || '').slice(0, 4000).replace(INVIS, '');
  if (!head) return '';
  if (/<(?:!doctype|html)[^>]*>/i.test(head)) {
    if (/just a moment|attention required|cf-browser-verification|cf_chl|enable javascript and cookies|checking your browser/i.test(head)) return 'challenge';
    // HTML 公告页也会写「订阅已到期 / 流量已用尽」，先抽公告再退回 html
    const n = noticeTextKind(head);
    return n || 'html';
  }
  return noticeTextKind(head);
}
function noticeTextKind(t) {
  // 2026-12-24：源站限流公告（429 正文）「订阅拉取已暂停，请在北京时间 … 后重试」
  if (/订阅拉取已暂停|请在北京时间[^\n]{0,30}后重试/.test(t)) return 'rate-limited';
  if (/(套餐|订阅|服务|账号|会员)[^\n。]{0,14}(已)?(到期|过期|失效)|有效期已过|服务已终止|停止服务/i.test(t)) return 'expired-notice';
  if (/(流量|额度)[^\n。]{0,14}(已)?(用尽|用完|耗尽)|超出(套餐)?流量|流量超额/i.test(t)) return 'drained-notice';
  if (/(设备数|设备数量|设备限制|并发|同时在线)[^\n。]{0,16}(超|限制|上限|超出)/i.test(t)) return 'device-limit';
  if (/(系统)?(维护|升级)中|暂停服务|系统繁忙|稍后再试/i.test(t)) return 'maintenance';
  return '';
}
// 连续失败多少次才把「地址不可达」升级为确认失效（防止源站抖一下就误判）
const HEALTH_HARD_STREAK = 3;
// 403 要连续 3 次且 7 天内没成功过才算确认失效。
// 2026-12-05：原值 10，七种 UA 全被源站 403 的订阅（色色小站）连败到 6~7 次就再
// 也涨不上去（刷新会重置计数），永远停在「待确认」，用户删不掉 → 降到 3，与 404 同级。
const HEALTH_403_STREAK = 3;
const HEALTH_403_DAYS = 7;
// 已过期超过 7 天才进一键删除（续费后机场通常当天就恢复）
const HEALTH_EXPIRED_DAYS = 7;
function agoText(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

// ─────────── 受控抓取（2026-11-27 P1#7）───────────
// Python 侧 convert._fetch_subscription_once 早就有三道防线：逐跳 _guard_url、
// 6 跳上限、12MB 流式上限。Node 侧此前完全是裸 fetch（redirect:'follow' +
// r.text() 无上限），两端漂移 —— 有权限的订阅提交者只要交一条自己的地址，
// 就能让 bot 去打内网、或用一个超大响应把内存和事件循环拖死。
// 这里补上同一套约束，常量与 Python 对齐。
const FETCH_MAX_BYTES = 12 * 1024 * 1024;
const FETCH_MAX_HOPS = 6;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
// 本机 mihomo 的 fake-ip 段：系统解析拿到这个网段是常态，它不指向真实内网。
// 与 Python _addr_blocked 同策略 —— 不因此判内网，而是改用 DoH 复核真实地址。
const FAKE_IP_RE = /^198\.1[89]\./;

function ipIsBlocked(raw) {
  const s = String(raw || '').trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!s) return false;
  if (s === '::1' || s === '::') return true;
  if (s.startsWith('::ffff:')) return ipIsBlocked(s.slice(7));
  if (/^fe[89ab]/.test(s)) return true;              // fe80::/10 链路本地
  if (/^f[cd]/.test(s)) return true;                 // fc00::/7 唯一本地
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  if (FAKE_IP_RE.test(s)) return false;              // fake-ip 不判内网
  if (a === 0 || a === 127 || a === 10) return true;
  if (a === 169 && b === 254) return true;           // 链路本地
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true;                         // 组播/保留
  return false;
}

// 主机名 → IP 列表。系统解析优先（快）；只拿到 fake-ip 时用 DoH 复核真实地址，
// 否则「域名指向 127.0.0.1」这类 DNS 重绑定就能绕过字面量检查。
const GUARD_DNS_TTL = 5 * 60 * 1000;
const guardDnsCache = new Map();
async function guardResolveHost(host) {
  const hit = guardDnsCache.get(host);
  if (hit && Date.now() - hit.ts < GUARD_DNS_TTL) return hit.ips;
  let ips = [];
  try {
    const got = await dns.promises.lookup(host, { all: true });
    ips = got.map((x) => x.address);
  } catch { ips = []; }
  const fakeOnly = ips.length > 0 && ips.every((ip) => FAKE_IP_RE.test(String(ip)));
  if (!ips.length || fakeOnly) {
    try {
      const doh = await dohResolve(host, 'A');
      if (doh && Array.isArray(doh.ips) && doh.ips.length) ips = doh.ips;
    } catch { /* DoH 全挂：保留系统解析结果 */ }
  }
  if (guardDnsCache.size > 500) guardDnsCache.clear();
  guardDnsCache.set(host, { ts: Date.now(), ips });
  return ips;
}

// 单跳目标校验：协议、主机名形态、解析结果。任何一项不过就抛错。
// 测试放行：BOT_TEST=1 时允许 loopback（用例起本地 HTTP server 模拟机场），
// 另外 FETCH_HOST_ALLOW 可以显式列白名单（host 或 host:port，逗号分隔），
// 生产环境两者都不设，闸门全开。
function fetchTargetAllowlisted(u) {
  const host = String(u.hostname || '').replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const raw = String(process.env.FETCH_HOST_ALLOW || '');
  for (const item of raw.split(',')) {
    const t = item.trim().toLowerCase();
    if (!t) continue;
    if (t === host || t === `${host}:${port}`) return true;
  }
  if (String(process.env.BOT_TEST || '') === '1' && net.isIP(host)) {
    const s = host;
    if (s === '::1' || s === '127.0.0.1') return true;
    if (/^127\./.test(s)) return true;
  }
  return false;
}

async function assertFetchTarget(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { throw new Error('blocked target: invalid url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`blocked scheme: ${u.protocol}`);
  }
  if (fetchTargetAllowlisted(u)) return u;
  // 本机 Sub-Store（SS 一般是 127.0.0.1:8789）是自家后端，不是 SSRF 目标。
  // 2026-12-04：之前本地导入/合集靠 SS 转换取节点，裸 fetch 被守卫拦成
  // 「blocked internal target: 127.0.0.1」。这里只放行 SS 的 origin，别的一律照拦。
  try { if (SS && new URL(SS).origin === u.origin) return u; } catch {}
  const host = String(u.hostname || '').replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!host) throw new Error('blocked target: empty host');
  if (host === 'localhost' || host.endsWith('.localhost')
      || host === 'ip6-localhost' || host === 'localhost.localdomain') {
    throw new Error(`blocked internal target: ${host}`);
  }
  if (net.isIP(host)) {
    // 字面量 IP 直接判，省一次解析
    if (ipIsBlocked(host)) throw new Error(`blocked internal target: ${host}`);
    return u;
  }
  const ips = await guardResolveHost(host);
  // 解析不到：目标不可达，交给请求本身去报错（与 Python 同策略，不在这里拦）
  for (const ip of ips) {
    if (ipIsBlocked(ip)) throw new Error(`blocked internal target: ${host} -> ${ip}`);
  }
  return u;
}

// 流式读取并封顶。声明长度超限直接拒，分块累积超限立即中止。
async function readBodyCapped(res, maxBytes = FETCH_MAX_BYTES) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new Error(`response too large: ${declared} bytes`);
  // 没有可读流（测试桩、老 polyfill、204）时退回整段读取，再按字节截断。
  // 有流时才是「边收边算」——真流式封顶靠这条，兜底只保证语义一致。
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`response too large: >${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`response too large: >${maxBytes} bytes`);
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { await reader.cancel(); } catch { /* 已读完 */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ── 2026-12-24 订阅抓取代理（SUB_FETCH_PROXY）──────────────────────────
// 背景：源站按出口 IP 封云服务器（Oracle AS31898 返回 403「当前网络不允许拉取订阅」），
// 本机 VPS 直连拿不到正文。设 SUB_FETCH_PROXY=http://<允许的出口>:<port> 后，
// 只有订阅抓取（guardedFetchText）走 HTTP CONNECT 代理，Sub-Store / Telegram 等不受影响。
const SUB_FETCH_PROXY = (process.env.SUB_FETCH_PROXY || '').trim();

function proxyHttpsGet(urlStr, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let pp;
    try { const p = new URL(SUB_FETCH_PROXY); pp = { host: p.hostname, port: Number(p.port) || 80 }; }
    catch { return reject(new Error('bad SUB_FETCH_PROXY')); }
    const u = new URL(urlStr);
    const port = Number(u.port) || 443;
    let done = false;
    const fail = (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } };
    const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
    const creq = http.request({ host: pp.host, port: pp.port, method: 'CONNECT',
      path: `${u.hostname}:${port}`, headers: { host: `${u.hostname}:${port}` } });
    creq.on('connect', (cres, socket) => {
      if (cres.statusCode !== 200) { socket.destroy(); return fail(new Error('proxy CONNECT ' + cres.statusCode)); }
      const tlsSock = tls.connect({ socket, servername: u.hostname });
      const req2 = http.request({
        host: u.hostname, port, path: (u.pathname || '/') + (u.search || ''),
        method: 'GET', headers: headers || {}, createConnection: () => tlsSock,
      }, (res2) => {
        const chunks = [];
        res2.on('data', (c) => chunks.push(c));
        res2.on('end', () => {
          if (done) return;
          done = true; clearTimeout(timer);
          resolve({ res: { status: res2.statusCode, ok: res2.statusCode >= 200 && res2.statusCode < 300,
            headers: { get: (k) => res2.headers[String(k).toLowerCase()] || null } },
            text: Buffer.concat(chunks).toString('utf8') });
        });
      });
      req2.on('error', fail);
      req2.end();
    });
    creq.on('error', fail);
    creq.end();
  });
}

// 受控抓取：逐跳校验 + 限跳数 + 总超时 + 字节上限。返回 { res, text, finalUrl }。
async function guardedFetchText(rawUrl, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : FETCH_TIMEOUT;
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : FETCH_MAX_BYTES;
  const headers = opts.headers || {};
  const deadline = Date.now() + timeoutMs;
  let target = String(rawUrl);
  for (let hop = 0; hop <= FETCH_MAX_HOPS; hop++) {
    await assertFetchTarget(target);            // 每一跳都重新校验，不只第一跳
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timeout');
    if (SUB_FETCH_PROXY && /^https:\/\//i.test(target)) {
      const pr = await proxyHttpsGet(target, headers, left);
      return { res: pr.res, text: pr.text, finalUrl: target };
    }
    const res = await fetch(target, {
      headers,
      redirect: 'manual',                       // 自己跟，才能逐跳校验落点
      signal: AbortSignal.timeout(left),
    });
    const loc = res.headers.get('location');
    if (REDIRECT_CODES.has(res.status) && loc) {
      try { await res.body?.cancel(); } catch { /* 丢弃响应体 */ }
      target = new URL(loc, target).toString();
      continue;
    }
    const text = await readBodyCapped(res, maxBytes);
    return { res, text, finalUrl: target };
  }
  throw new Error('too many redirects');
}

// ── 2026-12-24 订阅源站限流（HTTP 429 + Retry-After）────────────────────
// 实测 session.monikacloud.net：同一订阅 token 30 分钟内成功 4 次 → 429 + retry-after(≈1790s)
// + 正文「订阅拉取已暂停，请在北京时间 2026-12-24 15:04:07 后重试。已导入的节点配置仍可使用。」
// 换 UA、换出口 IP 都是同一个解锁时刻（按 token 的全局冷却，重复打不延长锁定）。
// 旧逻辑把 429 当「可换 UA 重试」→ 一次失败连打 5 个 UA；自动刷新继续撞。
// 这里记下解锁时刻：到点前 fetchFlow 直接返回 429，一个请求都不发。
const RATE_LIMIT_UNTIL = new Map();   // url -> unix 秒

function rateLimitRemember(url, until) {
  const u = Number(until) || 0;
  if (!(u > 0)) return;
  const prev = RATE_LIMIT_UNTIL.get(url) || 0;
  if (u > prev) RATE_LIMIT_UNTIL.set(url, u);
}
function rateLimitRemaining(url) {
  const until = RATE_LIMIT_UNTIL.get(url) || 0;
  return Math.max(0, Math.ceil(until - Date.now() / 1000));
}

// 直接抓订阅响应头拿流量(不依赖 Sub-Store，最快)
async function fetchFlowOnce(link, timeoutMs = FETCH_TIMEOUT, ua = SUB_UA) {
  const out = { ok: false, title: '', upload: 0, download: 0, total: 0, expire: 0, nodes: 0, hasInfo: false };
  try {
    // redirect: 'follow' 是显式声明（fetch 默认即 follow，此处防止上游被改动成 manual）；
    // 同时记录最终 URL：有些机场用 302 把链接指向真实订阅地址，排查时要能看到落到哪
    const _got = await guardedFetchText(link, {
      headers: { 'user-agent': ua },
      timeoutMs,
    });
    const r = _got.res;
    const _bodyText = _got.text;
    out.finalUrl = _got.finalUrl || link;
    out.status = r.status;
    if (!r.ok) {
      out.err = `HTTP ${r.status}`;
      out.errKind = 'http';
      out.status = r.status;
      // 4xx/5xx 的正文里常写着真正原因（到期/用尽/设备超限/CF 验证页）。
      // 只留前 4KB，足够判定又不把 DB 撑大。
      out.bodyHint = String(_bodyText || '').slice(0, 4000);
      out.notice = noticeKindOf(out.bodyHint);
      // 2026-12-24：429 + Retry-After → 记下解锁时刻（秒）；正文是限流公告时打标签
      if (r.status === 429) {
        const ra = Number(r.headers.get('retry-after'));
        if (Number.isFinite(ra) && ra > 0) {
          out.retryAfter = Math.floor(ra);
          out.rateLimitUntil = Math.floor(Date.now() / 1000) + out.retryAfter;
        }
        if (!out.notice && /订阅拉取已暂停|请在北京时间/.test(out.bodyHint)) out.notice = 'rate-limited';
      }
      // 2026-12-24：按出口 IP 封云服务器（403「当前网络不允许拉取订阅」）→ 换 UA 无用
      if (r.status === 403 && /当前网络不允许拉取订阅|请关闭云服务器代理/.test(out.bodyHint || '')) out.errKind = 'dc_blocked';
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

    const body = _bodyText;
    out.bytes = body.length;
    out.raw = body;
    // 2026-10-30：不再拿 Content-Type 当「这是网页」的证据。实测 cdn.heureka.club 用
    // text/html 发标准 Clash YAML，mxlsub.com 用 text/html 发 base64 节点列表，
    // 按响应头判会把正常订阅整批误杀成「返回的是网页」。改以正文开头为准。
    const bodyHead = String(body || '').replace(/^\uFEFF/, '').trimStart().slice(0, 256);
    const ctype = String(h.get('content-type') || '').toLowerCase();
    const htmlResponse = /^<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(bodyHead);
    const validNodes = htmlResponse ? [] : parseNodes(body).filter(n =>
      n?.type && String(n.server || '').trim() && Number.isInteger(Number(n.port)) && Number(n.port) > 0 && Number(n.port) <= 65535);
    out.nodes = validNodes.length;
    if (htmlResponse || !validNodes.length) {
      // 2026-11-22 PATCH-EMPTY-BODY（v2，真正的病灶在这）：
      // 旧逻辑在解析阶段就 return 并把 errKind 定成 'parse'，
      // fetchFlowOnce 的 ok 一直是 false 但 —— 关键是 err 文本是
      // "未解析到有效节点"，而 flowRetriable 虽含该关键字，可
      // fetchFlow 判的是 first.r.ok；这里 err 被赋成「不重试类」文本后，
      // 空正文与真·解析失败混为一谈，无法区分「源站静默空响应（可换 UA 救）」
      // 与「正文确实是坏的（救不回来）」。
      // 新逻辑：正文为空 → errKind='empty'，err='empty body'（明确可重试）；
      //        正文非空但解析不出 → 保持 'parse'（不重试，避免白跑 5 个 UA）。
      const _emptyBody = String(body || '').trim().length === 0;
      if (_emptyBody) {
        out.err = out.status === 204
          ? 'HTTP 204（源站无内容，订阅可能已失效或限流）'
          : 'empty body';
        out.errKind = 'empty';
      } else if (htmlResponse) {
        out.err = `返回的是网页，不是节点订阅${ctype ? `（Content-Type: ${ctype.split(';')[0]}）` : ''}`;
        out.errKind = 'parse';
      } else {
        out.err = '未解析到有效节点';
        out.errKind = 'parse';
      }
      out.status = out.status || 200;
      return out;
    }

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
    const code = String(e?.cause?.code || e?.code || '').toUpperCase();
    const kind = fetchFailKind(e, code);
    out.errKind = kind;
    out.errCode = code || undefined;
    out.err = fetchFailText(kind, code, e);
  }
  return out;
}

// 2026-10-30 UA 兜底：机场常按 UA 决定给哪种格式。实测 ff888.ygpy.cc.cd 用 clash 系 UA
// 会现场生成 700KB Clash 配置（TTFB 5~10s，经常 502 或直接卡死到超时）；换 curl UA
// 0.3s 就返回 16KB base64 节点表，subscription-userinfo 一样完整。首选 UA 失败、
// 或 4 秒还没回来时用备用 UA 再抓一次，取先成功的那份。
const FALLBACK_SUB_UA = 'curl/8.14.1';
const SUB_UA_SLOW_MS = 4000;

// 2026-11-08 UA 轮询表。实测机场源站按 UA 分流行为：
//   - 一分机场 webget.yfjc.xyz : clash.meta -> 403 "Just a moment"(CF 挑战)
//                               ClashforWindows -> 200 (25994B)
//   - 吹雪云 xn--9kqs1lo79d.cc : clash.meta -> 403 CF 挑战
//                               ClashforWindows -> 200 (23737B)
//   - Kitty m1.tohno-0.top     : clash.meta -> 204 空 body
//                               curl/8.14.1  -> 403   （所以单一备用 UA 不够）
//   - 良心云 / 紅葉 / 赔钱机场 : 所有 UA 全 403 "token is error"（token 真死）
// 因此：主 UA 失败后按顺序轮询真实客户端 UA，取第一个真正可用的响应。
// 注意 Clash 客户端的 UA 不含版本号时源站会按能力判定，clash.meta 保留在首位。
const SUB_UA_ROTATION = [
  SUB_UA,
  'ClashforWindows/0.19.23',
  'clash-verge/v2.5.8',
  'Shadowrocket/3488 CFNetwork/3826.500.131 Darwin/24.5.0',
  FALLBACK_SUB_UA,
];

// token 真死：源站正文明确写了 "token is error"。
// 这类响应换任何 UA 都是 403，不必再轮询，直接判定为终止失败。
function isDeadTokenResponse(status, bodyText) {
  if (Number(status) !== 403 && Number(status) !== 401) return false;
  const t = String(bodyText || '').toLowerCase();
  return t.includes('token is error') || t.includes('token is expired') || t.includes('invalid token');
}

// Cloudflare 挑战页：换 UA 有机会绕过，值得重试。
function isCfChallenge(status, bodyText) {
  if (Number(status) !== 403) return false;
  const t = String(bodyText || '');
  return /just a moment|cf-mitigated|challenge-platform|cf_chl|__cf_bm/i.test(t);
}

// 2026-11-11 SB-55：这条响应是否「2xx 但全为占位内容」。
// 与 addSub() 用的 placeholderInfo() 同语义 —— 只有「导入时会被丢弃」的
// 响应才值得继续换 UA，避免把正常订阅误判成占位、多打一轮源站。
function flowPlaceholderOnly(f) {
  if (!f || !f.ok) return false;
  try { return !!placeholderInfo(f); } catch { return false; }
}

// 抓上游正文，带 UA 轮询。
// 返回 { ok, status, text, ua, bodyHint, err, errKind, deadToken }
// - 只有 2xx 且正文非空才算成功（204 空 body / 403 挑战页都算失败）
// - deadToken=true 时不再轮询，直接返回
// - 2xx 但全占位（机场按 UA 给「不支持您的代理软件」提示页）不算最终成功，
//   记为候选继续换 UA；所有 UA 都全占位时才兜底返回该候选
//   （对齐 Python convert.py::_fetch_with_ua_rotation 的占位守卫）
async function fetchWithUaRotation(link, timeoutMs = FETCH_TIMEOUT, uas = SUB_UA_ROTATION) {
  let last = null;
  let phCandidate = null; // 全占位响应候选（见下方占位守卫注释）
  for (const ua of uas) {
    let r = null;
    try {
      r = await fetchFlowOnce(link, timeoutMs, ua);
    } catch (e) {
      last = { ok: false, err: 'fetch failed: ' + String((e && e.message) || e), errKind: 'net' };
      continue;
    }
    if (!r) continue;
    if (r.ok) {
      // 2xx 但正文为空（如 Kitty 的 204）也算失败，继续换 UA。
      // 注意：fetchFlowOnce 的 out.ok = !!info || bytes>=20 —— 只要有流量头
      // 即使正文为空也判 ok，所以这里必须自己再确认 raw 真的有内容。
      const rawText = String(r.raw || '');
      if (rawText.trim().length === 0) {
        last = { ok: false, err: 'empty body', errKind: 'empty', status: r.status, bodyHint: r.bodyHint };
        continue;
      }
      // 2026-11-11 占位守卫：首个 2xx 可能只是「不支持您的代理软件」提示页。
      // 全占位时先存候选、继续换 UA 找含真实节点的响应；都不行再兜底返回候选，
      // 让 addSub()/健康检查照旧按全占位处理。
      if (flowPlaceholderOnly(r)) {
        if (!phCandidate) phCandidate = { ...r, ok: true, ua };
        continue;
      }
      return { ...r, ok: true, ua };
    }
    const bodyText = String(r.bodyHint || '');
    if (isDeadTokenResponse(r.status, bodyText)) {
      return { ...r, ok: false, deadToken: true, ua, errKind: 'dead_token' };
    }
    // 2026-12-24：云服务器 IP 被封（403）与 UA 无关，换 UA 只会多打 4 次
    if (r.errKind === 'dc_blocked') return { ...r, ok: false, ua, errKind: 'dc_blocked' };
    // 2026-12-24：429 + Retry-After 是整条订阅的 token 级全局冷却（换 UA 一样 429），
    // 立刻记下解锁时刻并停止轮询，别再白打剩下 4 个 UA。
    if (r.rateLimitUntil) {
      rateLimitRemember(link, r.rateLimitUntil);
      return { ...r, ok: false, ua, errKind: 'rate_limited' };
    }
    last = { ...r, ua };
    // 5xx / 网络错误 / CF 挑战 -> 换下一个 UA 继续。
    // 其它 4xx（400/404 等）通常与 UA 无关，直接返回。
    const st = Number(r.status);
    if (!(st >= 500 || st === 403 || st === 429 || st === 0 || !st)) break;
  }
  // 所有 UA 都只给全占位内容时，退回占位候选（保持旧语义：健康系统能识别全占位）
  if (phCandidate) return phCandidate;
  return last || { ok: false, err: 'fetch failed', errKind: 'net' };
}

function flowRetriable(f) {
  if (!f) return true;
  // 2026-12-24：429 + Retry-After 的冷却期内换 UA 无意义，直接返回首份结果
  if (f.rateLimitUntil) return false;
  // 2026-12-24：云服务器 IP 被封，换 UA 没用
  if (f.errKind === 'dc_blocked') return false;
  // 2026-11-11 SB-55：主 UA 直接返回「2xx 但全占位」时也必须进 UA 轮询，
  // 否则 fetchFlow 的快路径直接 return，占位守卫根本没机会跑。
  if (flowPlaceholderOnly(f)) return true;
  if (f.ok) return false;
  if (Number(f.status) >= 500) return true;
  // 2026-11-08：403/429 必须算可重试。机场源站常按 UA 分流行为，
  // clash.meta 会被 Cloudflare 挑战（403 Just a moment）或限流（429），
  // 换真实客户端 UA 就能拿到 200。原实现漏了这两个码，导致备用 UA 永不触发。
  const st = Number(f.status);
  if (st === 403 || st === 429) return true;
  const err = String(f.err || '').toLowerCase();
  return ['超时', 'timeout', 'timed out', 'reset', '返回的是网页',
    '未解析到有效节点', 'empty body', 'fetch failed'].some((k) => err.includes(k));
}

async function fetchFlow(link, timeoutMs = FETCH_TIMEOUT) {
  // 2026-12-24：冷却期内直接返回 429，一个请求都不发。
  const _rlLeft = rateLimitRemaining(link);
  if (_rlLeft > 0) {
    return { ok: false, status: 429, err: 'HTTP 429', errKind: 'rate_limited',
      retryAfter: _rlLeft, rateLimitUntil: Math.floor(Date.now() / 1000) + _rlLeft,
      notice: 'rate-limited' };
  }
  const primary = fetchFlowOnce(link, timeoutMs, SUB_UA);
  const settled = primary
    .then((r) => ({ slow: false, r }))
    .catch((e) => ({ slow: false, r: { ok: false, err: 'fetch failed: ' + String((e && e.message) || e) } }));
  const first = await Promise.race([settled, sleep(SUB_UA_SLOW_MS).then(() => ({ slow: true }))]);
  // 2026-12-24：主 UA 就撞到 429+Retry-After → 立刻记下解锁时刻
  // （走快路径直接 return 时不会进 fetchWithUaRotation，那里记不到）
  if (!first.slow && first.r && first.r.rateLimitUntil) rateLimitRemember(link, first.r.rateLimitUntil);
  if (!first.slow && !flowRetriable(first.r)) return first.r;
  // 2026-11-08：备用路径从「单一 FALLBACK_SUB_UA」升级为「UA 轮询」。
  // 实测 curl/8.14.1 对部分源站反而是 403，真实客户端 UA 才稳。
  const alt = await fetchWithUaRotation(link, timeoutMs);
  if (alt && alt.ok) return { ...alt, uaFallback: alt.ua };
  const done = await settled.then((x) => x.r).catch(() => null);
  return done || alt || { ok: false, err: 'fetch failed' };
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
      errKind: incoming?.errKind,
      errCode: incoming?.errCode,
      notice: incoming?.notice,
      retryAfter: incoming?.retryAfter,
      rateLimitUntil: incoming?.rateLimitUntil,
      bodyHint: incoming?.bodyHint ? String(incoming.bodyHint).slice(0, 1000) : undefined,
      checkedAt: Date.now(),
      preserved: true,
    };
  }
  return {
    ...(previous || {}),
    ...incoming,
    ok: true,
    err: undefined,
    errKind: undefined,
    errCode: undefined,
    notice: undefined,
    retryAfter: undefined,
    rateLimitUntil: undefined,
    bodyHint: undefined,
    status: incoming.status,
    checkedAt: Date.now(),
    lastOkAt: Date.now(),
    preserved: false,
  };
}

// 2026-10-25：自动删除逻辑已移除（连续失败不再删订阅/解绑短码）。
// failStreak 仍保留在 flow 里，仅作诊断字段，不驱动任何删除。
async function refreshFlowEntry(s, timeoutMs) {
  if (!s?.url || s.local || s.bundle) return false;
  const incoming = await fetchFlow(s.url, timeoutMs);
  s.flow = mergeFlowMetadata(s.flow, incoming);
  // failStreak 统一在刷新入口维护（自动/手动/定时全部计入），
  // 健康判定靠它区分“偶发失败”和“真的挂了”。
  if (incoming?.ok === true) s.flow.failStreak = 0;
  else s.flow.failStreak = (Number(s.flow.failStreak) || 0) + 1;
  const nextTitle = incoming?.ok ? incoming.title : '';
  if (nextTitle && !s.pinned && nextTitle !== s.title && isBetterTitle(s.title, nextTitle, s.url)) {
    s.title = nextTitle;
    if (s.code && DB.codes?.[s.code]) DB.codes[s.code].title = nextTitle;
  }
  return incoming?.ok === true;
}

// ── 2026-10-28: proxies 段定位 ──
// Mihomo 完整配置里 proxy-groups / proxies_common 内部也有嵌套的 `proxies:` 键
// （如 proxies_common.proxies_reject.proxies）。旧的 /^\s*proxies\s*:/m 会命中
// 这些缩进键，把「默认代理 / 直连 / REJECT …」当成节点表，节点数恒为 6。
// 这里优先取顶格（列 0）的 proxies:，找不到才退回缩进版本。
function proxiesSectionStart(text) {
  const s = String(text || '');
  const top = /^proxies[ \t]*:/m.exec(s);
  if (top) return top.index;
  const loose = /^\s*proxies[ \t]*:/m.exec(s);
  return loose ? loose.index : -1;
}
function hasProxiesSection(text) {
  return proxiesSectionStart(text) >= 0;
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
  if (hasProxiesSection(text)) {
    const sec = text.slice(proxiesSectionStart(text)).replace(/^[^\n]*/, '');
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
let liveSubRefreshing = false;
const LIVE_SUB_TTL = 30_000;

async function refreshLiveSubNames() {
  const r = await ssJson('/api/subs');
  if (r?.status !== 'success' || !Array.isArray(r.data)) {
    return liveSubCache.names;
  }
  liveSubCache = {
    at: Date.now(),
    names: new Set(r.data.map(s => s?.name).filter(Boolean)),
  };
  return liveSubCache.names;
}

async function liveSubNames(force = false) {
  const now = Date.now();
  const fresh = liveSubCache.names && now - liveSubCache.at < LIVE_SUB_TTL;
  if (!force && fresh) return liveSubCache.names;
  // 过期但还有旧值：先把旧值给调用方，后台刷新。
  // 以前 TTL 一到，第一个下载请求要同步等 Sub-Store /api/subs（77 条订阅时
  // 常见 2-5s），表现为「订阅偶发卡住/客户端超时」，和订阅内容本身无关。
  if (!force && liveSubCache.names) {
    if (!liveSubRefreshing) {
      liveSubRefreshing = true;
      refreshLiveSubNames().catch(() => {}).finally(() => { liveSubRefreshing = false; });
    }
    return liveSubCache.names;
  }
  return refreshLiveSubNames();
}

// 2026-11-11 SB-55：注册到 Sub-Store 的远程订阅要带上「实际拿到真实节点的 UA」。
// Sub-Store 自身默认 UA 是 clash.meta/v1.19.31，而部分机场按 UA 分流（如赔钱机场
// clash.meta 403 CF 挑战、clash-verge 才给真节点）。不带 ua 时 /download 会 500/502。
// 只给远程订阅加，local/content 型不需要。
function remoteRegPayload(name, url, flow) {
  const p = { name, source: 'remote', url };
  const ua = String(flow?.uaFallback || flow?.ua || '').trim();
  if (ua) p.ua = ua;
  return p;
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
    body: JSON.stringify(remoteRegPayload(sub.name, sub.url, sub.flow)),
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
//
// ⚠️ 2026-10-25 修复（同一机场订阅只剩一条）：
// 之前把 `token` 当成"追踪参数"删掉了 —— 但 token 恰恰是机场最主要的
// **身份参数**：同一机场给不同用户/不同套餐的链接形如
//   https://sub.yztcloud.cc/getnodeinfo?token=AAA
//   https://sub.yztcloud.com/getnodeinfo?token=BBB
// 删掉 token 后两者归一化成同一个 URL → 同名 → addSub 先 DELETE 再 POST，
// 后添加的把先添加的**覆盖**掉，列表里永远只剩一条。
// 实测现有 24 条订阅里 token 有 7 个不同取值、OwO 有 2 个，都是身份参数。
//
// 现在改为**白名单式**：只删这些确定与内容无关的追踪参数，
// 其余（尤其是 token/access_key/uid/sid/key/uuid/密码类）一律保留。
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'from', 'ref', 'referer', 'spm', 'share_source', 'sharefrom',
]);
function normSubUrl(u) {
  const s = String(u || '').trim();
  try {
    const x = new URL(s);
    x.hash = '';                      // fragment 只是展示用，不影响内容
    x.hostname = x.hostname.toLowerCase();
    // 只删明确的追踪参数（白名单式，避免误删身份参数）
    for (const k of [...x.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(k.toLowerCase())) x.searchParams.delete(k);
    }
    // 查询参数排序：?a=1&b=2 与 ?b=2&a=1 视为同一条（参数顺序不影响内容）
    x.searchParams.sort();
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
// ────────── 节点分类（唯一入口，2026-11-26 统一） ──────────
// 历史问题：探测页、失效清单、体检、配置构建各写一套正则，四份规则两两不等价，
// 同一条订阅在「探测」与「失效清单」里节点数会对不上。现在只有 classifyNode 一处判定：
//   banner      = 本地/垃圾域名，或「名: 值」形式的公告横幅（到期:… / 剩余:… / 官网:…）
//   placeholder = 状态文案节点（下载次数已用尽 / 加入频道 / 维护中 …）
//   real        = 其它
// isBannerNode 只认 banner（探测用，避免误删「试用」这类可能是真节点的名字）；
// isFakeNode / isBannerForDead 认 banner + placeholder（体检、失效清单、构建过滤）。
const NODE_LOCAL_SERVER_RX = /^(127\.0\.0\.1|0\.0\.0\.0|localhost|::1|baidu\.com|360\.com|4399\.com|example\.com|notice\.invalid|invalid)$/i;
const NODE_BANNER_NAME_RX = /(?:^|[|;；·\-–—]\s*)(?:到期|剩余流量|剩余|总流量|官网|公告|通知|订阅|套餐|购买|续费|重置|Expire|Traffic)\s*[:：]/i;
const NODE_PLACEHOLDER_NAME_RX = /下载次数|重新领取|请续费|已到期|已过期|流量.*(用完|用尽)|用完|用尽|请购买|已失效|设备数|超限|试用|维护中|停机|恢复使用|余额不足|套餐.*(到期|过期)|公告|距离下次重置|剩余流量[：:]|^到期[：:]|^官网[：:]|^订阅[：:]|^通知[：:]|加入频道|加入群聊|客服/i;
const NODE_PLACEHOLDER_STRONG_RX = /下载次数已用尽|重新领取|请续费|订阅已失效|流量已用尽|套餐已到期/;

function classifyNode(node) {
  const nm = cleanName(node?.name || '');
  const sv = String(node?.server || '').trim();
  if (NODE_LOCAL_SERVER_RX.test(sv)) return 'banner';
  if (NODE_BANNER_NAME_RX.test(nm)) return 'banner';
  if (NODE_PLACEHOLDER_NAME_RX.test(nm)) return 'placeholder';
  return 'real';
}
function isBannerNode(n) { return classifyNode(n) === 'banner'; }
function isFakeNode(n) { return classifyNode(n) !== 'real'; }
// 兼容旧名（调用点较多，逐步收敛时无需一次性改完）
const PLACEHOLDER_NAME_RE = NODE_PLACEHOLDER_NAME_RX;
const PLACEHOLDER_STRONG_RE = NODE_PLACEHOLDER_STRONG_RX;
const BANNER_NAME_RX = NODE_BANNER_NAME_RX;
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
// 订阅健康分类（2026-10-27 重写）
// ok / suspect（疑似失效，hard=true 为确认失效） / temporary / drained / expired / unknown
//
// 判定输入：HTTP 状态、网络失败 kind（DNS/拒绝/TLS/超时）、源站公告正文、
// 连续失败次数（failStreak）、上次成功时间（lastOkAt）、流量/到期数据、节点数。
// 设计原则：单次软失败（429/超时/5xx）永远是 temporary；只有同类硬错误
// 连续多次（或域名解析持续失败）才升为 hard=确认失效，绝不自动删订阅。
// 2026-11-09 跨 bot 对齐（Python PY-39）：C-28 已把源站正文前 1KB 存进
// s.flow.bodyHint，这里解析 HTTP 错误页的结论标签，只回传结论、不回显正文。
// 名字与上面的 noticeKindOf（200 页面公告识别）区分开，别混用。
function errorEvidenceKindOf(err, bodyHint) {
  const t = String(bodyHint || '').toLowerCase().slice(0, 1024);
  if (!t) return '';
  // 2026-12-24：中文限流正文（「订阅拉取已暂停，请在北京时间 … 后重试」）
  if (t.includes('订阅拉取已暂停') || t.includes('请在北京时间')) return 'rate_limited';
  // 2026-12-24：按出口 IP 封云服务器（实测 Oracle AS31898 → 403，香港家宽 / dedirock 正常）
  if (t.includes('当前网络不允许拉取订阅') || t.includes('请关闭云服务器代理')) return 'dc_blocked';
  if (t.includes('token is error') || t.includes('token is expired') || t.includes('invalid token')) return 'token_error';
  if (t.includes('account has been disabled') || t.includes('account is disabled') || t.includes('account has been suspended')) return 'account_disabled';
  if (t.includes('just a moment') || t.includes('cf-mitigated') || t.includes('challenge-platform') || t.includes('cf_chl_') || t.includes('attention required')) return 'cf_challenge';
  if (t.includes('error 1020') || t.includes('access denied')) return 'waf_blocked';
  return '';
}
const ERROR_EVIDENCE_LABELS = {
  token_error: '源站明确返回：订阅令牌已失效（请重置令牌或重取订阅链接）',
  account_disabled: '源站明确返回：账号已被停用',
  cf_challenge: '源站返回 Cloudflare 人机验证（换 UA 或稍后可恢复）',
  waf_blocked: '源站 WAF 拒绝访问（IP 或地区限制，可能临时）',
  rate_limited: '源站限流：订阅拉取已暂停（到点自动恢复）',
  dc_blocked: '源站禁止云服务器 IP 拉取订阅（当前网络不允许拉取订阅，需换出口）',
};
function noticeSuffixOf(s) {
  const f = s && s.flow;
  const label = ERROR_EVIDENCE_LABELS[errorEvidenceKindOf(f && f.err, f && f.bodyHint)];
  return label ? ' · ' + label : '';
}
function noticeLineOf(s) {
  const f = s && s.flow;
  const label = ERROR_EVIDENCE_LABELS[errorEvidenceKindOf(f && f.err, f && f.bodyHint)];
  return label ? '🔎 ' + esc(label) : '';
}
function subHealth(s) {
  const f = s?.flow;
  if (!f) return { cat: 'unknown', why: '尚未刷新' };
  const streak = Number(f.failStreak) || 0;
  const lastOk = Number(f.lastOkAt) || Number(f.lastOk) || 0; // lastOkAt 是现行字段，lastOk 兼容旧数据/旧测试
  const since = lastOk ? ` · 上次成功 ${agoText(lastOk)}` : '';
  const times = streak > 1 ? ` · 连续 ${streak} 次失败` : '';

  if (f.err) {
    const err = String(f.err);
    const status = Number(f.status) || Number((err.match(/HTTP\s*(\d{3})/i) || [])[1]) || 0;
    const kind = f.errKind || fetchFailKind({ message: err }, f.errCode);
    const notice = f.notice || noticeKindOf(f.bodyHint || '');

    // 2026-10-30 5xx 一定是 CDN/源站层故障，正文必然是错误页（CF 523 那一页就是 HTML）。
    // 之前 notice=html 的判定排在状态码之前，于是 5xx 被误报成「返回的是网页、订阅异常」，
    // 明明缓存里还有几十个可用节点也照样打 ❌。这里把 5xx 提前，并按 temporary 显示。
    if (status >= 500) {
      const cached = Number(f.nodes) || 0;
      const tail = /^52[0-9]$/.test(String(status)) ? '（Cloudflare 回源失败）' : '：源站故障';
      return {
        cat: 'temporary',
        why: `HTTP ${status}${tail}` + times + since
          + (cached ? ` · 缓存 ${cached} 个节点仍可用` : ' · 尚无可用缓存'),
      };
    }

    // 源站已经明确写出原因时优先采信（无论 HTTP 状态码是什么）
    // 2026-11-09：源站正文结论优先拼进 why（f.bodyHint 由 C-28 写入）。
    // 只改展示文案，不动上面任何 cat / hard 判定，避免影响 C-28 六态与一键删除。
    const evidence = noticeSuffixOf(s);
    if (notice === 'expired-notice') return { cat: 'expired', why: '源站公告：套餐已到期' + since };
    if (notice === 'drained-notice') return { cat: 'drained', why: '源站公告：流量已用尽' + since };
    if (notice === 'device-limit') return { cat: 'suspect', why: '源站公告：设备数/并发超限' + since };
    if (notice === 'maintenance') return { cat: 'temporary', why: '源站维护/暂停服务' + since };
    if (notice === 'rate-limited') return { cat: 'temporary', why: '源站限流：订阅拉取已暂停，到点自动恢复' + since };
    if (notice === 'challenge') return { cat: 'suspect', why: '被 CDN 人机验证拦截（不是订阅失效）' + since };
    // 2026-12-05: 403/404/502 等 HTTP 错误页本身就是 HTML，notice=html 会把状态码吞掉，

    // 令牌失效 / 账号停用是源站级 hard 证据，不是存量节点全死的证据。
    const _ev = errorEvidenceKindOf(err, f.bodyHint);
    if (_ev === 'token_error' || _ev === 'account_disabled') {
      const _lbl = ERROR_EVIDENCE_LABELS[_ev].replace('源站明确返回：', '');
      return { cat: 'suspect', hard: true, why: `HTTP ${status || 403}：${_lbl}` + times + since };
    }

    if (status === 404 || status === 410) {
      const hard = streak >= HEALTH_HARD_STREAK;
      return { cat: 'suspect', hard, why: `HTTP ${status}${hard ? '：连续失败，地址已失效' : '：地址可能失效，待确认'}` + times + evidence + since };
    }
    if (status === 401) return { cat: 'suspect', why: 'HTTP 401：认证失败，需核对令牌' + evidence + since };
    if (status === 403) {
      const okRecent = lastOk && Date.now() - lastOk < HEALTH_403_DAYS * 864e5;
      // 2026-12-05：原条件 streak>=10 且 7 天内没成功过，七种 UA 全 403 的源站
      // （如色色小站）连续失败 6~7 次就已经判死，却一直显示「待确认·可能临时」，
      // 用户既等不到 hard 也删不掉。改为：7 天内没成功过 + 连败 >= HEALTH_403_STREAK(3)
      // 即确认失效；近 7 天成功过就按临时处理（源站偶发/换 IP 误伤）。
      const neverRecent = !okRecent;
      const hard = !!(neverRecent && streak >= HEALTH_403_STREAK);
      const whyHard = lastOk
        ? `HTTP 403：源站持续拒绝访问（已连续 ${streak} 次，上次成功 ${agoText(lastOk)}，${HEALTH_403_DAYS} 天内没有成功过）`
        : `HTTP 403：源站持续拒绝访问（已连续 ${streak} 次，从未成功过）`;
      return {
        cat: 'suspect', hard,
        why: (hard ? whyHard : 'HTTP 403：源站拒绝访问（IP/UA/设备限制，可能临时）' + times) + evidence + since,
      };
    }
    if (status === 402) return { cat: 'drained', why: 'HTTP 402：额度不足/需要付费' + since };
    if (status === 429) {
      // 2026-12-24：有解锁时刻就写出来（f.rateLimitUntil 来自 Retry-After）
      const _rlUntil = Number(f.rateLimitUntil) || 0;
      if (_rlUntil * 1000 > Date.now()) {
        const _rlLeft = Math.ceil(_rlUntil - Date.now() / 1000);
        const _rlAt = new Date(_rlUntil * 1000).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
        return { cat: 'temporary', why: `HTTP 429：源站限流，${_rlAt} 后自动恢复（还有 ${Math.ceil(_rlLeft / 60)} 分钟）` + since };
      }
      return { cat: 'temporary', why: 'HTTP 429：被限流，稍后自动恢复' + since };
    }
    if (status === 451) return { cat: 'suspect', why: 'HTTP 451：因合规原因不可用' + since };
    if (status >= 500) return { cat: 'temporary', why: `HTTP ${status}：源站故障` + since };

    if (kind === 'dns') {
      const hard = streak >= 2;
      return { cat: 'suspect', hard, why: `域名解析失败${f.errCode ? `（${f.errCode}）` : ''}${hard ? '：多次失败，域名可能已停用' : '，可能是临时 DNS 问题'}` + since };
    }
    if (kind === 'refused') {
      const hard = streak >= HEALTH_HARD_STREAK;
      return { cat: 'suspect', hard, why: '端口拒绝连接' + (hard ? '：连续失败，服务可能已下线' : '，可能临时宕机') + since };
    }
    if (kind === 'tls') return { cat: 'suspect', why: 'TLS 证书异常（域名/证书不匹配或被劫持）' + since };
    if (kind === 'timeout' || kind === 'reset' || kind === 'unreach' || kind === 'dns-temp') {
      return { cat: 'temporary', why: (FETCH_FAIL_LABEL[kind] || '网络异常') + times + since };
    }
    if (/empty body|HTTP 204|无内容/i.test(err)) return { cat: 'suspect', why: '拉取成功但内容为空（可能已失效或限流）' + since };
    if (/invalid.*url|解析|parse/i.test(err)) return { cat: 'unknown', why: '地址或内容待检查' + since };
    return { cat: 'temporary', why: '本次拉取失败：' + short(err, 90) + evidence + since };
  }

  if (f.ok !== true) return { cat: 'unknown', why: '尚未成功刷新' };

  // 太久没刷新过的数据不能当“正常”用（自动刷新被关掉时会出现）
  const age = Number(f.checkedAt) ? Date.now() - Number(f.checkedAt) : 0;
  if (age > 48 * 3600e3) return { cat: 'unknown', why: `数据已 ${Math.floor(age / 3600e3)} 小时未更新` };

  // 先认源站公告：节点很少时，正文里的「已到期/流量用尽」比占位判断更具体
  const smallSub = (f.nodes || 0) <= 3;
  const notice = smallSub ? noticeKindOf(f.raw) : '';
  if (notice === 'expired-notice') return { cat: 'expired', why: '源站公告：套餐已到期' };
  if (notice === 'drained-notice') return { cat: 'drained', why: '源站公告：流量已用尽' };

  // 再看内容是不是全占位（节点名里常写「到期时间：…」「剩余流量：…」，
  // 这类名字不能当成整站公告，否则会被误判成过期）
  const ph = placeholderInfo(f);
  if (ph) return { cat: 'suspect', why: ph + '，不代表永久失效' };

  // 200 也可能是公告页/验证页；只在节点很少时判定，避免把某个节点名当整站公告
  if (smallSub) {
    if (notice === 'challenge') return { cat: 'suspect', why: '被 CDN 人机验证拦截（不是订阅失效）' };
    if (notice === 'html') return { cat: 'suspect', why: '返回的是网页而不是订阅正文' };
    if (notice === 'device-limit') return { cat: 'suspect', why: '源站公告：设备数/并发超限' };
  }

  const exp = effExpire(s), total = effTotal(s), used = effUsed(s);
  if (!effExpireNever(s) && exp > 946684800 && exp * 1000 < Date.now()) {
    const days = Math.floor((Date.now() - exp * 1000) / 864e5);
    return { cat: 'expired', hard: days >= HEALTH_EXPIRED_DAYS, why: days >= 1 ? `已过期 ${days} 天` : '刚过期' };
  }
  if (!effUnlimited(s) && total > 0 && used >= total) {
    // 剩 0 也分两种：真耗尽（还有节点列表，机场只是停流量）和解析失败（正文拿不到节点）
    const hasNodes = (f.nodes || 0) > 0 || (s.nodes?.length || 0) > 0;
    return {
      cat: 'exhausted',
      hard: hasNodes,
      why: hasNodes ? '流量已耗尽（余 ' + hum(Math.max(total - used, 0)) + '）'
        : '流量已耗尽且无可用节点',
    };
  }
  if ((f.nodes || s.nodes?.length || 0) <= 0) {
    if ((f.bytes || 0) > 0 && (f.bytes || 0) < 200) return { cat: 'suspect', why: `正文仅 ${f.bytes} 字节，疑似占位/错误页` };
    return { cat: 'unknown', why: '未解析到节点，不计入正常' };
  }
  return { cat: 'ok', why: '' };
}
// 2026-12-05：确认失效只升不降。
// 连续失败计数（failStreak）在部分刷新路径里会被重置（批量刷新从不同字段起算），
// 导致已经「确认失效」的订阅在下一次刷新后又变回「待确认/暂时失败」，用户反复看到
// 「连续 2 次失败」却永远删不掉。这里记住被判过硬失败的订阅，直到重新成功或删除
// 为止都保持 hard，避免硬失败判定随刷新抖动。
const HARD_DEAD = new Set();
function rememberHardDead(s, h) {
  if (!s || !s.name || !h) return h;
  if (h.cat === 'suspect' && h.hard) { HARD_DEAD.add(s.name); return h; }
  if (HARD_DEAD.has(s.name)) {
    const f = s.flow || {};
    if (f.ok === true && !f.err) { HARD_DEAD.delete(s.name); return h; }
    // 仍是失败（哪怕这次只算软失败）→ 保持确认失效，原因沿用旧判定
    return { ...h, cat: 'suspect', hard: true, why: (h.why || '') + ' · 此前已确认失效' };
  }
  return h;
}
function healthGroups(subs) {
  const g = { valid: [], drained: [], expired: [], failed: [], temporary: [], unknown: [] };
  const map = { ok: 'valid', exhausted: 'drained', expired: 'expired', suspect: 'failed', temporary: 'temporary', unknown: 'unknown' };
  for (const s of subs) {
    const h = rememberHardDead(s, subHealth(s));
    g[map[h.cat] || 'unknown'].push({ s, why: h.why, hard: !!h.hard });
  }
  return g;
}
function healthStatsLine(g) {
  const hard = g.failed.filter((x) => x.hard).length;
  return '正常:' + g.valid.length
    + ' | 暂时失败:' + g.temporary.length
    + ' | 疑似失效:' + g.failed.length + (hard ? `（确认 ${hard}）` : '')
    + ' | 耗尽:' + g.drained.length
    + ' | 过期:' + g.expired.length
    + ' | 待检查:' + g.unknown.length;
}

// 列表页用的轻量失败标记（不做正文解析，逐条渲染也不会拖慢）
// 耗尽也走这里：🚫，rank 0（和已过期同级）
function flowFailBadge(f) {
  if (f?.ok === true) {
    const total = Number(f.total) || 0;
    const used = (Number(f.upload) || 0) + (Number(f.download) || 0);
    if (total > 0 && total <= 1024 ** 5 && used >= total && (f.nodes || 0) > 0) {
      return { e: '🚫', rank: 0, drained: true, text: '已耗尽' };
    }
  }
  if (!f) return null;
  if (f.err) {
    const err = String(f.err);
    const status = Number(f.status) || Number((err.match(/HTTP\s*(\d{3})/i) || [])[1]) || 0;
    const kind = f.errKind || fetchFailKind({ message: err }, f.errCode);
    const streak = Number(f.failStreak) || 0;
    const hard = ([404, 410].includes(status) || kind === 'refused') ? streak >= HEALTH_HARD_STREAK
      : kind === 'dns' ? streak >= 2 : false;
    if (hard) return { e: '⛔', rank: 4, dead: true, text: '已失效' };
    if ([404, 410, 401, 403, 451].includes(status) || ['dns', 'refused', 'tls'].includes(kind)) {
      return { e: '❌', rank: 4, text: '无法访问' };
    }
    return { e: '⚠️', rank: 4, text: '暂时失败' };
  }
  if (f.ok !== true) return { e: '⚪', rank: 4, text: '未检查' };
  return null;
}
// 列表状态灯（与 subHealth 同一判定）。只处理失败 / 耗尽，其余交给 subStatus 的流量/到期灯
function healthBadge(s) {
  const f = s?.flow;
  if (!f) return null;
  const h = subHealth(s);
  if (h.cat === 'exhausted') return { e: '🚫', rank: 0, drained: true, text: h.hard ? '已耗尽' : '耗尽无节点' };
  if (!f.err) return f.ok !== true ? { e: '⚪', rank: 4, text: '未检查' } : null;
  if (h.cat === 'suspect' && h.hard) return { e: '⛔', rank: 4, dead: true, text: '已失效' };
  if (h.cat === 'suspect') return { e: '❌', rank: 4, text: '无法访问' };
  if (h.cat === 'expired') return { e: '❌', rank: 0, text: '源站公告已到期' };
  if (h.cat === 'drained') return { e: '🚫', rank: 0, drained: true, text: '源站公告流量用尽' };
  return { e: '⚠️', rank: 4, text: '暂时失败' };
}
function healthPendingText(cid,g) {
  const pos=new Map(subsOf(cid).map((s,i)=>[s.name,i+1]));
  const rows=[...g.temporary,...g.unknown];
  if(!rows.length) return '';
  return '\n\n⚠️ 暂时失败 / 待检查（不自动删除）\n'+rows.slice(0,8).map(({s,why})=>String(pos.get(s.name)||'?')+'. '+esc(short(subTitle(s),24))+' · '+esc(short(why,100))).join('\n')+(rows.length>8?'\n其余见 failed_subs.txt':'');
}

// 疑似失效订阅明细：列出具体是哪几条（列表编号 + 名称 + 原因）
// 编号 = 订阅列表里的序号（全列表 1..N，与列表页一致）
function validateSubscriptionUrl(text) {
  const u = String(text || '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, reason: '请发送 http/https 开头的订阅地址' };
  if (/\s/.test(u)) return { ok: false, reason: '订阅地址里不能有空格或换行' };
  return { ok: true, url: u };
}

// 2026-11-09 跨 bot 对齐（Python PY-39）：原地换链接。
// 保留 code / 短链 / 名称 / 手动流量与到期 / 规则 / 排除名单 / 编号；
// 新链接验证失败时原对象一个字节都不动。fetcher 可注入，便于离线回归。
function changeSubUrlSync(sub, newUrl, probe) {
  const chk = validateSubscriptionUrl(newUrl);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  if (chk.url === String(sub.url || '')) return { ok: false, reason: '新链接与当前链接相同，无需更换' };
  const nodes = probe && (probe.list || probe.nodes);
  if (!Array.isArray(nodes) || nodes.length < 1) {
    return { ok: false, reason: '新链接验证失败：未解析到可用节点' };
  }
  const prevFlow = sub.flow || {};
  const keep = {
    url: chk.url,
    flow: Object.fromEntries(Object.entries(prevFlow).filter(([k]) =>
      !['err', 'errKind', 'errCode', 'bodyHint'].includes(k))),
    failStreak: 0, lastOk: Date.now(),
  };
  const before = JSON.stringify(sub);
  Object.assign(sub, keep);
  return { ok: true, sub, nodeCount: nodes.length, before };
}

async function tryChangeSubUrl(cid, sub, newUrl) {
  const chk = validateSubscriptionUrl(newUrl);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  if (chk.url === String(sub.url || '')) return { ok: false, reason: '新链接与当前链接相同，无需更换' };
  let probe;
  try {
    // 2026-12-01 修复：这里原先调 fetchSubscription()，本模块没有这个函数，
    // 换链必然抛 ReferenceError → 用户看到"新链接验证失败：fetchSubscription is not defined"，
    // 旧链接保留但功能整体不可用。fetchNodes() 才是本模块的取节点入口，
    // 返回 {ts,nodes,err}，正好满足 changeSubUrlSync 对 probe.list/probe.nodes 的取用。
    probe = await fetchNodes(chk.url);
  } catch (e) {
    return { ok: false, reason: '新链接验证失败：' + short(String(e && e.message || e), 160) };
  }
  if (!(probe && Array.isArray(probe.nodes) && probe.nodes.length)) {
    return { ok: false, reason: '新链接验证失败：' + (probe && probe.err ? short(probe.err, 160) : '未解析到可用节点') };
  }
  const r = changeSubUrlSync(sub, newUrl, probe);
  if (!r.ok) return r;
  // 新链接验证通过后立刻拉一次真实 flow；失败则整体回滚到换链前。
  try {
    const fresh = await fetchFlow(sub, { force: true });
    if (fresh) sub.flow = Object.assign({}, fresh, {
      err: undefined, errKind: undefined, errCode: undefined, bodyHint: undefined });
  } catch (e) {
    Object.assign(sub, JSON.parse(r.before));
    return { ok: false, reason: '新链接刷新失败：' + short(String(e && e.message || e), 160) };
  }
  await setSubs(cid, subsOf(cid));
  return { ok: true, sub, nodeCount: r.nodeCount };
}

function failedDetailText(cid, groups, maxShow = 15, title = '疑似失效订阅') {
  if (!groups || !groups.length) return '';
  const list = subsOf(cid);
  const pos = new Map(list.map((x, i) => [x, i + 1]));
  const rows = groups.slice(0, maxShow).map(({ s, why, hard }) => {
    const n = pos.get(s) || 0;
    return '<code>' + String(n).padStart(2, '0') + '</code> ' + (hard ? '⛔ ' : '') + esc(short(subTitle(s), 20)) + ' · <i>' + esc(why + noticeSuffixOf(s)) + '</i>';
  });
  const more = groups.length > maxShow ? '… 其余 ' + (groups.length - maxShow) + ' 条见 failed_subs.txt' : '';
  return '❌ <b>' + title + ' ' + groups.length + ' 条</b>' + String.fromCharCode(10) + rows.join(String.fromCharCode(10)) + (more ? String.fromCharCode(10) + '<i>' + more + '</i>' : '');
}
// 体检面板：不发文件，只回统计 + 失效明细
function filterPanelPayload(cid, mode = 'all', page = 1) {
  const all = subsOf(cid);
  const modes = {all:'全部', ok:'正常', failed:'疑似失效', temporary:'暂时失败', unknown:'待检查', exhausted:'耗尽', expired:'过期'};
  if (!modes[mode]) mode = 'all';
  const hits = all.map((s,i)=>({s,i,h:subHealth(s)})).filter(x => mode === 'all' || (mode === 'failed' ? x.h.cat === 'suspect' : x.h.cat === mode));
  const pages = Math.max(1, Math.ceil(hits.length/8));
  page = Math.max(1,Math.min(pages,Number(page)||1));
  const chunk=hits.slice((page-1)*8,page*8);
  const rows=chunk.map(x=>[{text: String(x.i+1)+'. '+short(subTitle(x.s),24),callback_data:'detail:'+bindCode('sub',cid,x.s)}]);
  rows.push(Object.entries(modes).map(([k,v])=>({text:v,callback_data:'lf:list:filters:'+k+':1'})));
  const nav=[];
  if(page>1) nav.push({text:'⬅️ 上一页',callback_data:'lf:list:filters:'+mode+':'+(page-1)});
  if(page<pages) nav.push({text:'下一页 ➡️',callback_data:'lf:list:filters:'+mode+':'+(page+1)});
  if(nav.length) rows.push(nav);
  rows.push([{text:'📋 订阅列表',callback_data:'lp:list:1'}]);
  return {parse_mode:'HTML',text:'🔎 <b>订阅筛选 · '+modes[mode]+'</b>\n命中 '+hits.length+' 条 · 第 '+page+'/'+pages+' 页\n'+chunk.map(x=>String(x.i+1)+'. '+esc(subTitle(x.s))+(x.h.why?' · '+esc(short(x.h.why,60)):'')).join('\n'),reply_markup:{inline_keyboard:rows}};
}

// 🔄 更新订阅确认页：更新前先让用户确认，避免误触后干等。
// 更新范围、上次刷新时间、上次结果都摆出来，用户知道点下去会动什么。
function refreshConfirmPayload(cid) {
  const all = subsOf(cid);
  const targets = all.filter((s) => s.url && !s.local && !s.bundle);
  const skipped = all.length - targets.length;
  const lines = [
    '🔄 <b>确认更新订阅</b>',
    `范围：<b>${targets.length}</b> 条远程订阅${skipped ? `（另有 ${skipped} 条本地导入/合集跳过）` : ''}`,
  ];
  const lastAt = Math.max(0, ...targets.map((s) => Number(s.flow?.checkedAt) || 0));
  // checkedAt 存的是毫秒时间戳，date() 吃的是秒级，这里必须换算，否则会算出公元 5 万年
  if (lastAt) {
    const d = new Date(lastAt);
    lines.push(`上次刷新：${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`);
  }
  const g = healthGroups(targets);
  lines.push(healthStatsLine(g));
  lines.push('');
  lines.push('<i>更新会重新抓取每条订阅的流量、到期和节点，抓取失败的会保留旧数据，不会删除订阅。</i>');
  return {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    text: lines.join(String.fromCharCode(10)),
    reply_markup: {
      inline_keyboard: [
        [
          { text: `✅ 确认更新 ${targets.length} 条`, callback_data: 'lf:list:refreshdo' },
          { text: '❌ 取消', callback_data: 'lp:list:1' },
        ],
      ],
    },
  };
}

// hard 描述源站/套餐，并不描述缓存节点的连通性。当前体检没有逐节点全量复核，
// 保留旧导出给调用方，但这些分组没有任何批删资格（包括无缓存、抽样失败）。
function deletableGroups() { return []; }
function healthReviewText(cid, g) {
  return [
    failedDetailText(cid, [...g.failed, ...g.drained, ...g.expired], 15, '待复核（已保留订阅）'),
    healthPendingText(cid, g),
  ].filter(Boolean).join('\n\n');
}
// 2026-12-04 用户要求：体检报告直接给「一键删除」。只收「确认失效」（hard）+
// 「已过期」两组，占位/网页/403/超时这些疑似项永远不进批删——它们只说明源站这一刻
// 答得不对，不代表订阅废了。删走的全部进回收站 30 天，可 ♻️ 撤销删除 整批恢复。
function healthCleanupGroups(cid, g) {
  const pos = new Map(subsOf(cid).map((s, i) => [s.name, i + 1]));
  const seen = new Set();
  const out = [];
  const push = (list, kind) => {
    for (const x of list || []) {
      if (!x || !x.s || seen.has(x.s.name)) continue;
      seen.add(x.s.name);
      out.push({ s: x.s, why: x.why || '', kind, no: pos.get(x.s.name) || 0 });
    }
  };
  push((g.failed || []).filter(x => x.hard), 'failed');
  push(g.expired, 'expired');
  // 2026-12-04 用户追加：耗尽也废了。只收 hard（有节点、机场只是停流量）；
  // 「耗尽且无节点」多是正文没解析出节点，可能是假耗尽，留着不动。
  push((g.drained || []).filter(x => x.hard), 'drained');
  return out.sort((a, b) => a.no - b.no);
}
function healthCleanupNames(g) {
  const names = new Set();
  for (const x of (g.failed || []).filter(x => x.hard)) names.add(x.s.name);
  for (const x of g.expired || []) names.add(x.s.name);
  for (const x of (g.drained || []).filter(x => x.hard)) names.add(x.s.name);
  return names;
}
// ── 2026-12-25：拉取失败但「存量节点还能连」的订阅 → 不用管（不进体检/更新报告的检查清单）──
// 与 Python bot 的 sub_alive_ids 同一口径：抽样真连一次（起 mihomo 打延迟 API），连得上就算活。
function subCachedNodes(sub) {
  try {
    if (sub && sub.bundle && Array.isArray(sub.nodes) && sub.nodes.length) return parseNodes(sub.nodes.join('\n'));
    if (sub && sub.flow && sub.flow.raw) return parseNodes(String(sub.flow.raw));
    if (sub && Array.isArray(sub.nodes) && sub.nodes.length) return parseNodes(sub.nodes.join('\n'));
  } catch {}
  return [];
}
// 抽样最多 limit 个节点，起一次 mihomo 真连；返回能连上的个数
async function probeNodesAlive(nodes, opts = {}) {
  const limit = Math.max(1, Math.min(16, Number(opts.limit) || 10));
  const timeoutMs = Math.max(800, Number(opts.timeoutMs) || 2500);
  const list = (nodes || []).filter((n) => n && n.server && Number(n.port));
  if (!list.length) return 0;
  const pick = [];
  const step = Math.max(1, Math.floor(list.length / limit));
  for (let i = 0; i < list.length && pick.length < limit; i += step) pick.push(list[i]);
  let entries = [];
  try { entries = splitProxyEntries(extractProxiesSection(clashYamlFromNodes(pick))); } catch {}
  if (!entries.length) return 0;
  const items = entries.slice(0, limit).map((t, i) => {
    const nm = `a${i + 1}`;
    let text = renameProxyEntry(t, nm);
    // 与 speedTestEntry 同：强制 skip-cert-verify（自签/过期证书的机场节点也能测）
    const m = text.match(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/i);
    if (m) text = text.replace(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/gi, 'skip-cert-verify: true');
    else {
      const cut = text.replace(/\s*$/, '');
      const brace = cut.lastIndexOf('}');
      text = brace > 0 ? cut.slice(0, brace) + ',skip-cert-verify: true' + cut.slice(brace) : cut + '\n    skip-cert-verify: true';
    }
    return { name: nm, text };
  });
  const apiPort = await pickSpeedPort();
  const mixPort = 17890 + Math.floor(Math.random() * 60);
  const dir = fs.mkdtempSync('/tmp/substore-alive-');
  const cfgPath = `${dir}/config.yaml`;
  let proc = null;
  try {
    fs.writeFileSync(cfgPath, buildSpeedConfig(mixPort, apiPort, items.map((x) => x.text).join('\n')));
    const v = await runMihomoTest(cfgPath);
    if (!v.ok) return 0;
    proc = spawn(MIHOMO_BIN, ['-d', dir, '-f', cfgPath], { stdio: ['ignore', 'ignore', 'ignore'] });
    const up = await waitMihomo(apiPort, 10000);
    if (!up) return 0;
    const hits = await mapPool(items, 6, async (it) => ((await probeDelay(apiPort, it.name, timeoutMs)).delay ? 1 : 0));
    return hits.reduce((a, b) => a + b, 0);
  } finally {
    try { proc && proc.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { proc && proc.kill('SIGKILL'); } catch {} }, 600).unref?.();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
// 这批失败订阅里，存量节点还能连上的名字集合（并发 2，整体预算 budgetMs）
let aliveProbeFn = null; // 测试注入：async (nodes, sub) => alive 数
function setAliveProbe(fn) { aliveProbeFn = fn; }
async function aliveIgnoreNames(subs, opts = {}) {
  const ignored = new Set();
  const list = (subs || []).filter((s) => s && s.name);
  if (!list.length) return ignored;
  const deadline = Date.now() + (Number(opts.budgetMs) || 120000);
  const probe = opts.probe || aliveProbeFn || probeNodesAlive;
  await mapPool(list, 2, async (s) => {
    if (Date.now() > deadline) return;
    const nodes = subCachedNodes(s);
    if (!nodes.length) return;
    try {
      const n = await probe(nodes, s);
      if (n > 0) ignored.add(s.name);
    } catch {}
  });
  return ignored;
}
// 把「有活节点」的订阅从各失败分组里摘掉；返回 { g, ignored }
async function applyAliveIgnore(g, opts = {}) {
  const cand = [
    ...(g.failed || []), ...(g.temporary || []), ...(g.unknown || []),
    ...(g.expired || []), ...(g.drained || []),
  ].map((x) => x && x.s).filter(Boolean);
  const ignored = await aliveIgnoreNames(cand, opts);
  if (!ignored.size) return { g, ignored };
  const out = {};
  for (const k of Object.keys(g)) out[k] = (g[k] || []).filter((x) => !ignored.has(x && x.s && x.s.name));
  return { g: out, ignored };
}
const aliveIgnoredNote = (n) => `<i>另有 ${n} 条拉取失败，但存量节点仍可连接，已忽略（不用管）。</i>`;
const HEALTH_RETAIN_NOTE = '体检只检查源站和套餐，未证实存量节点全部失效。疑似失效/暂时失败不会进一键删除；删除的订阅进回收站 30 天，可整批恢复。';
// 真正的批量删除：先整批进回收站，再从列表/短码/Sub-Store 摘掉。
// 键用 DB.codes 的短码（体检/报告里渲染的编号是列表序号，删完会整体位移，不能当键）。
async function purgeSubs(cid, subs) {
  const list = (subs || []).filter(Boolean);
  if (!list.length) return { n: 0, left: subsOf(cid).length };
  for (const s of list) {
    const code = s.code || (DB.codes && Object.keys(DB.codes).find(k => {
      const v = DB.codes[k];
      return v && v.kind === 'sub' && v.name === s.name && String(v.cid) === String(cid);
    }));
    pushTrash(cid, s, code || '');
  }
  const names = new Set(list.map(s => s.name));
  setSubs(cid, subsOf(cid).filter(s => !names.has(s.name)));
  for (const s of list) {
    unbindCode(s);
    if (s.name) await ssJson(`/api/sub/${encodeURIComponent(s.name)}`, { method: 'DELETE' }).catch(() => {});
  }
  invalidateDlCache('purge');
  return { n: list.length, left: subsOf(cid).length };
}
function cleanupAskPayload(cid, g) {
  const rows = healthCleanupGroups(cid, g);
  if (!rows.length) return null;
  const lines = ['🗑 <b>确认一键删除</b> · ' + rows.length + ' 条'];
  for (const r of rows.slice(0, 20)) {
    lines.push('<code>' + String(r.no).padStart(2, '0') + '</code> ' + (r.kind === 'failed' ? '⛔ ' : r.kind === 'drained' ? '🚫 ' : '❌ ')
      + esc(short(subTitle(r.s), 20)) + ' · <i>' + esc(short(r.why + noticeSuffixOf(r.s), 40)) + '</i>');
  }
  if (rows.length > 20) lines.push('… 其余 ' + (rows.length - 20) + ' 条一并删除');
  lines.push('', '<i>只删「确认失效」「已过期」「确认耗尽」，疑似失效/暂时失败/耗尽无节点一律保留。删除的订阅进回收站 30 天，可 ♻️ 撤销删除 整批恢复。</i>');
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '✅ 确认删除 ' + rows.length + ' 条', callback_data: 'lf:list:healthdelok' }],
      [{ text: '❌ 取消', callback_data: 'lf:list:health' }],
    ] },
  };
}
async function healthCleanupDo(q, cid, mid) {
  const remote = subsOf(cid).filter(s => s.url && !s.local && !s.bundle);
  // 2026-12-25：有活节点的不删（与体检面板同一口径，防止确认页之后节点复活/漏过滤）
  const g = (await applyAliveIgnore(healthGroups(remote))).g;
  const rows = healthCleanupGroups(cid, g);
  if (!rows.length) {
    if (q && q.id) await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '没有可删除的订阅' });
    return editMsg(cid, mid, await healthPanelPayload(cid));
  }
  const r = await purgeSubs(cid, rows.map(x => x.s));
  if (q && q.id) await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已删除 ' + r.n + ' 条' });
  const shown = rows.slice(0, 15).map(x => esc(short(subTitle(x.s), 20))).join('、');
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: '🗑 <b>已删除 ' + r.n + ' 条</b>\n<blockquote>' + shown + (rows.length > 15 ? '…' : '') + '</blockquote>\n'
      + '<i>剩余 ' + r.left + ' 条订阅 · 30 天内可点「♻️ 撤销删除」整批恢复</i>',
    reply_markup: { inline_keyboard: [
      [{ text: '♻️ 撤销删除', callback_data: 'undo:list' }],
      [{ text: '🩺 再体检', callback_data: 'lf:list:health' }],
      [{ text: '📋 订阅列表', callback_data: 'lp:list:1' }],
    ] },
  });
}
async function healthPanelPayload(cid) {
  const remote = subsOf(cid).filter(s => s.url && !s.local && !s.bundle);
  let g = healthGroups(remote);
  // 2026-12-25：拉取失败但存量节点还能连 → 不用管（不进待复核/暂时失败/一键删除）
  const _ai = await applyAliveIgnore(g);
  g = _ai.g;
  const lines = ['🩺 <b>订阅体检</b> · ' + remote.length + ' 条远程订阅', healthStatsLine(g)];
  const det = healthReviewText(cid, g);
  if (det) lines.push('', det);
  if (_ai.ignored.size) lines.push('', aliveIgnoredNote(_ai.ignored.size));
  lines.push('', HEALTH_RETAIN_NOTE);
  const clean = healthCleanupGroups(cid, g);
  const kb = [];
  if (clean.length) kb.push([{ text: '🗑 一键删除 ' + clean.length + ' 条（失效/过期/耗尽）', callback_data: 'lf:list:healthdelask' }]);
  kb.push([{ text: '🔄 更新订阅', callback_data: 'lf:list:refresh' }]);
  kb.push([{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: kb },
  };
}
// 剔除合集里的占位/无效节点；返回移除数
async function pruneBundleFakeNodes(cid) {
  const b = bundleOf(cid);
  if (!b || !Array.isArray(b.nodes) || !b.nodes.length) return 0;
  const keep = b.nodes.filter(u => !isFakeUri(u));
  const n = b.nodes.length - keep.length;
  if (!n) return 0;
  if (!keep.length) { pushTrash(cid, b, b.code); await dropSub(cid, b); return n; }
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
  invalidateDlCache('drop');
  const list = subsOf(cid).filter(s => s.name !== sub.name);
  setSubs(cid, list);
  unbindCode(sub);
  await ssJson(`/api/sub/${encodeURIComponent(sub.name)}`, { method: 'DELETE' }).catch(() => {});
  return list;
}

// ────────── 回收站（撤销删除）──────────
// 用户删除订阅时保留快照 30 天，可一键恢复（含原短码与 Sub-Store 注册）。
// 注意：系统清理（整合小订阅/体检）走 dropSub，不进回收站——只收录用户主动删除。
const TRASH_KEEP_DAYS = 30;
const TRASH_MAX = 50;
function trashOf(cid) {
  DB.trash = DB.trash || [];
  const cutoff = Date.now() - TRASH_KEEP_DAYS * 86400 * 1000;
  return DB.trash.filter(t => String(t.cid) === String(cid) && (t.at || 0) >= cutoff);
}
function pushTrash(cid, sub, code) {
  DB.trash = DB.trash || [];
  const cutoff = Date.now() - TRASH_KEEP_DAYS * 86400 * 1000;
  // 清理过期 + 同名旧记录（重复删除同名只保留最新一条）
  DB.trash = DB.trash.filter(t => (t.at || 0) >= cutoff
    && !(String(t.cid) === String(cid) && t.sub && t.sub.name === sub.name));
  DB.trash.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    cid: String(cid),
    sub: JSON.parse(JSON.stringify(sub)),
    code: code || sub.code || '',
    at: Date.now(),
  });
  if (DB.trash.length > TRASH_MAX) DB.trash = DB.trash.slice(-TRASH_MAX);
  persist();
}
function trashPanelText(cid) {
  const list = trashOf(cid);
  if (!list.length) {
    return {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: '♻️ <b>回收站为空</b>\n<i>最近 30 天没有可恢复的订阅。</i>',
      reply_markup: { inline_keyboard: [[{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]] },
    };
  }
  const lines = [
    '♻️ <b>回收站</b>（' + list.length + '）',
    '<i>最近 30 天内删除的订阅，可一键恢复</i>',
    '',
  ];
  const rows = [];
  for (const [i, t] of list.slice(0, 12).entries()) {
    const when = date(t.at / 1000);
    lines.push(`<b>${i + 1}.</b> ${esc(short(subTitle(t.sub), 24))} <i>· ${when}</i>`);
    rows.push([{ text: `↩️ 恢复 ${i + 1}. ${short(subTitle(t.sub), 16)}`, callback_data: `undo:do:${t.id}` }]);
  }
  rows.push([{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}
async function restoreFromTrash(cid, tid) {
  DB.trash = DB.trash || [];
  const idx = DB.trash.findIndex(t => String(t.cid) === String(cid) && t.id === tid);
  if (idx < 0) return { ok: false, why: '记录不存在或已过期' };
  const item = DB.trash[idx];
  const sub = item.sub;
  if (!sub || !sub.name) return { ok: false, why: '记录损坏' };
  if (subsOf(cid).some(s => s.name === sub.name)) {
    DB.trash.splice(idx, 1);
    persist();
    return { ok: false, why: '同名订阅已存在（可能已重新添加）' };
  }
  // 1) 加回用户列表
  // [2026-11-27 P0#5-A] 垃圾箱副本与 active 订阅可能共享同一 rawFile 名（删除时
  // JSON 深拷贝带走了 rawFile 路径）。恢复后若两者内容各自更新，写盘时互相覆盖。
  // 这里把副本正文读回内联，摘掉 rawFile 引用，下次 flush 写成新文件。
  if (sub.flow && sub.flow.rawFile && typeof sub.flow.raw !== 'string') {
    try {
      sub.flow.raw = fs.readFileSync(path.join(DB_DIR, sub.flow.rawFile), 'utf8');
    } catch (e) { console.error('trash-restore raw read:', e.message); }
    delete sub.flow.rawFile;
  }
  const subs = subsOf(cid);
  subs.push(sub);
  setSubs(cid, subs);
  // 2) 恢复短码（原 code 未被占用则复用，否则新绑定）
  if (item.code && !(DB.codes && DB.codes[item.code]) && !(DB.shorts && DB.shorts[item.code])) {
    DB.codes = DB.codes || {};
    DB.codes[item.code] = { code: item.code, kind: 'sub', cid: String(cid), name: sub.name, title: subTitle(sub), ts: Date.now() };
    sub.code = item.code;
    persist();
  } else {
    bindCode('sub', cid, sub);
  }
  // 3) 重新注册到 Sub-Store（bundle 走 bundleSync；普通订阅走 restoreSubInStore）
  let regOk = true;
  if (sub.bundle || sub.url) {
    regOk = await restoreSubInStore(cid, sub).catch(() => false);
  }
  // 4) 从回收站移除
  DB.trash.splice(idx, 1);
  persist();
  return { ok: true, sub, regOk };
}

async function addSub(cid, link) {
  const subs = subsOf(cid);
  const name = makeName(cid, link);
  let regOk = true;

  // ⚠️ 2026-10-25 防护（配合 normSubUrl 修复）：
  // 只有「确实是同一条订阅（URL 归一化后完全一致）」才允许覆盖。
  // 旧代码无条件 DELETE 同名，一旦 makeName 因归一化过宽产生碰撞，
  // 就会把用户已有的另一条订阅悄悄删掉。
  // 这里再兜一层：同名但 URL 不同 → 说明是碰撞，改用唯一名，绝不删别人的。
  let finalName = name;
  const clash = subs.find((x) => x.name === name);
  if (clash) {
    const sameUrl = normSubUrl(clash.url) === normSubUrl(link);
    if (!sameUrl) {
      // 名称碰撞但订阅不同：追加后缀保证唯一（同时保持可预测性）
      let n = 2;
      while (subs.some((x) => x.name === `${name}-${n}`)) n++;
      finalName = `${name}-${n}`;
      console.warn('addSub 名称碰撞：已改用唯一名称');
    }
  }
  const useName = finalName;

  // 验证前不注册、不删除已有 Sub-Store 记录。
  const flow = await fetchFlow(link);

  // 无效订阅不入库，也不修改已有远程注册。
  if (isInvalid(flow)) {
    const why = flow.err === 'empty body' ? '返回内容为空'
      : (flow.rateLimitUntil
        ? `源站限流，拉取已暂停（北京时间 ${new Date(flow.rateLimitUntil * 1000).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })} 后可重试）`
        : `无法访问（${esc(flow.err || '未知错误')}）`);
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

  // 2026-12-18：统一命名要带服务商 → 入库前顺手查一遍 ASN（DNS + ip-api 批量，失败不影响添加）
  await warmProviders(parseNodes(flow.raw || '')).catch(() => 0);

  // 验证成功后才更新 Sub-Store 注册。
  if (clash && normSubUrl(clash.url) === normSubUrl(link)) {
    await ssJson(`/api/sub/${encodeURIComponent(useName)}`, { method: 'DELETE' });
  }
  const regBody = JSON.stringify(remoteRegPayload(useName, link, flow));
  let reg = await ssJson('/api/subs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: regBody,
  });
  // 2026-11-15：更新已有订阅时会先 DELETE 再 POST，Sub-Store 落盘/索引有极短窗口，
  // 偶发 DUPLICATE_KEY 或空响应 → 用户看到“Sub-Store 注册失败”。退避后清一次再发。
  if (reg.status !== 'success') {
    await new Promise((r) => setTimeout(r, 400));
    await ssJson(`/api/sub/${encodeURIComponent(useName)}`, { method: 'DELETE' });
    await new Promise((r) => setTimeout(r, 250));
    reg = await ssJson('/api/subs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: regBody,
    });
    if (reg.status !== 'success') console.error('addSub 注册重试仍失败');
  }
  if (reg.status !== 'success' && reg.status !== undefined) regOk = false;

  // 2026-11-15：更新已有订阅时源站若不给 profile-title，旧代码会 nextPlsName 生成全新名字
  // （PLS-52 重贴一次就变 PLS-54），用户看到的标题无端跳号。改为沿用旧标题。
  const prevSub = subs.find((x) => normSubUrl(x.url) === normSubUrl(link));
  const title = flow.title || (prevSub && prevSub.title) || nextPlsName(cid);
  const existed = subs.some(s => normSubUrl(s.url) === normSubUrl(link));
  const list = subs.filter(s => normSubUrl(s.url) !== normSubUrl(link));
  // ⚠️ 必须用 useName（可能是碰撞后加了后缀的名字），否则 DB 记录的名字
  // 与 Sub-Store 里注册的名字不一致，后续删改/刷新会找不到条目。
  const item = { name: useName, url: link, title, flow, ts: Date.now(), nameUnify: true };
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
  lines.push('', `<blockquote>${flowCardText(flow, item.name)}</blockquote>`);
  return { text: lines.join('\n'), list, entry: { kind: 'sub', cid: String(cid), name: item.name, code: item.code, title } };
}

// 流量信息转 blockquote 卡片文本(供添加成功 / 详情复用)
function flowCardText(f, subName) {
  if (!f) return 'ℹ️ 尚无数据，发 /r 刷新';
  if (!f.ok) return `⚠️ 抓取失败${f.err ? '：' + esc(short(f.err, 30)) : ''}\n<i>发 /r 重试</i>`;
  const out = [];
  const used = (f.upload || 0) + (f.download || 0);
  const st = saneTotal(f);
  // 2026-12-18 回执卡片对齐参考样式：
  // 💧 剩 134TB / 134TB 🟢
  // 🟢 ░░░░░░░░░░ 0%
  // ⏰ 长期有效
  if (f.unlimited) {
    out.push(`💧 <b>♾ 不限量</b>${used ? ` · 已用 ${hum(used)}` : ''}`);
    out.push(`<i>${f.manual ? '手动设定' : '机场未设流量上限'}</i>`);
  } else if (st) {
    const left = Math.max(st - used, 0);
    const pct = Math.min(100, Math.round(used / st * 100));
    const [lft, tot] = humPair(left, st);
    out.push(`💧 <b>剩 ${lft}</b> / ${tot} ${flowDotOf(f, pct)}`);
    out.push(`${bar(pct)} ${pct}%`);
  } else if (used) {
    out.push(`💧 已用 <b>${hum(used)}</b> <i>（源站未返回总量）</i>`);
  } else if (f.remainHint) {
    out.push(`💧 剩余 <b>${f.remainHint}</b>`);
  } else if (f.totalHint) {
    out.push(`💧 总量 <b>${f.totalHint}</b>`);
  }
  if (f.never) {
    out.push('⏰ <i>长期有效</i>');
  } else if (f.expire) {
    const d = daysLeft(f.expire);
    out.push(`⏰ <i>${date(f.expire)}${d >= 0 ? `（剩 ${d} 天）` : '（已过期）'}</i>${f.manual ? ' ✍️' : ''}`);
  } else if (f.expireHint) {
    out.push(`⏰ <i>${esc(f.expireHint)}</i>`);
  } else {
    out.push('⏰ <i>长期有效</i>');
  }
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
  await warmProviders(parseNodes(clean)).catch(() => 0);
  const list = subs.filter(s => s.name !== name);
  const item = { name, url: '', title, flow, ts: Date.now(), local: true, nameUnify: true };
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
  lines.push('', `🎯 选格式页`, `<code>${esc(codeLink(item.code))}</code>`);
  return { text: lines.join('\n'), list };
}

// 是否为节点链接文本(ss:// vless:// trojan:// vmess:// 等)
const URI_START = /^(ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\//i;
const URI_ANY = /\b(?:ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\/\S+/gi;
// 节点 scheme（不含 http/https —— 那是订阅地址，不是节点）
const NODE_SCHEME = '(?:ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks)';
const NODE_SCHEME_RX = new RegExp(`${NODE_SCHEME}:\\/\\/`, 'i');
const NODE_SCHEME_RX_G = new RegExp(`${NODE_SCHEME}:\\/\\/`, 'gi');

// 2026-11-15：粘贴进来的文本比想象中脏——微信/QQ 转发常带「节点：」前缀、
// 整段被引号或代码块包住、行尾还跟一句「这个很快」。旧实现要求「行首就是 scheme」，
// 这些形态一律识别不了，用户看到的就是「贴了节点没反应 / 被当成订阅链接回主菜单」。
// 现在改为全文扫 scheme：只要出现 vless:// 之类就认，行内嵌链接也能抠出来。
function looksLikeNodes(text) {
  return NODE_SCHEME_RX.test(String(text || ''));
}
// 从粘贴文本里抠出节点链接：整行即链接时保留完整名字（名字允许空格），
// 行内嵌链接时按 scheme 位置切片，避免把「这个很快」这类备注吃进节点名。
function nodeUris(text) {
  const out = [];
  for (const raw of String(text || '').split(/[\r\n]+/)) {
    const ln = String(raw).trim()
      .replace(/^[`"'“”‘’、,，;；\s]+/, '')
      .replace(/[`"'“”‘’、,，;；\s]+$/, '')
      .trim();
    if (!ln) continue;
    const starts = [];
    NODE_SCHEME_RX_G.lastIndex = 0;
    let mm;
    while ((mm = NODE_SCHEME_RX_G.exec(ln)) !== null) starts.push(mm.index);
    if (!starts.length) continue;
    if (starts.length === 1 && starts[0] === 0) {
      out.push(trimUriTail(ln));
      continue;
    }
    starts.forEach((pos, idx2) => {
      const end = idx2 + 1 < starts.length ? starts[idx2 + 1] : ln.length;
      const seg = trimUriTail(ln.slice(pos, end).trim());
      if (seg) out.push(seg);
    });
  }
  return out;
}
// URI 尾部清理：没有 #名字 时截到第一个空白；有 #名字 时只砍明显的附加说明
// （节点名里常见「🇭🇰 香港 01」这种单空格，连续两个以上空白才视为备注分界）。
function trimUriTail(s) {
  let u = String(s || '').trim().replace(/[`"'<>）)\]】]+$/g, '');
  const hash = u.indexOf('#');
  if (hash < 0) {
    const sp = u.search(/\s/);
    if (sp > 0) u = u.slice(0, sp);
    return u.trim();
  }
  const tail = u.slice(hash + 1);
  const cut = tail.search(/\s{2,}/);
  if (cut > 0) u = u.slice(0, hash + 1 + cut);
  return u.trim();
}
// 从节点条目文本解析 server/port(JSON 单行 与 YAML 块两种写法)
// 注意：mihomo 的 /proxies API 出于安全不返回 server/port，必须从原文提取
function proxyEntryServer(entry) {
  const s = String(entry);
  // 2026-12-26：本地 clashYamlFromNodes 生成的是 YAML flow 风格（键不带引号：
  // `- {name: "…", server: "1.2.3.4", port: 443, …}`），旧正则只认 `"server"` 带引号的
  // JSON 形态 → server/port 全空，测速报告里地址是空的。键的引号改成可选。
  let m = s.match(/(?:^|[{,\s])["']?server["']?\s*:\s*"([^"]+)"/) || s.match(/(?:^|[{,\s])["']?server["']?\s*:\s*'([^']+)'/);
  if (m) {
    const mp = s.match(/(?:^|[{,\s])["']?port["']?\s*:\s*["']?(\d+)/);
    return { server: m[1], port: mp ? Number(mp[1]) : null };
  }
  m = s.match(/^\s+server\s*:\s*(\S+)/m);
  if (m) {
    const mp = s.match(/^\s+port\s*:\s*(\d+)/m);
    return { server: m[1].replace(/^["']|["']$/g, ''), port: mp ? Number(mp[1]) : null };
  }
  m = s.match(/(?:^|[{,\s])["']?server["']?\s*:\s*([^,}\s]+)/);
  if (m) {
    const mp = s.match(/(?:^|[{,\s])["']?port["']?\s*:\s*["']?(\d+)/);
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
  // 2026-11-08：走原订阅地址时启用 UA 轮询 —— 源站按 UA 分流行为，
  // clash.meta 撞 CF 挑战就拿不到节点，正文抓取和元数据抓取必须同策略。
  const ssLink = `${SS}/download/${encodeURIComponent(sub.name)}/V2Ray`;
  if (sub.name) {
    try {
      const r = await fetch(ssLink, { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) {
        const u = bodyToUris(await r.text());
        if (u.length) return u;
      }
    } catch {}
  }
  if (sub.url) {
    const rot = await fetchWithUaRotation(sub.url, timeoutMs);
    if (rot && rot.ok) {
      const u = bodyToUris(rot.raw || '');
      if (u.length) return u;
    }
  }
  return [];
}

function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(String(value == null ? '' : value));
}

// 必填字段校验（警示 #23 同族，2026-10-11 实锤：聚合里 1 个 ss 缺 password
// → mihomo `proxy 4129: '' has unset fields: password` 拒载整份配置）。
// 缺必填字段的节点在渲染前丢弃，一个坏节点不能再炸掉几千节点的聚合。
// 矩阵对齐 PY-15 `_required_fields_ok`（两 bot 同类问题同规则）。
// SS2022 密钥校验：源数据可能是 URL 编码形态，解码后再验 base64。
// 返回 true 表示「不是 SS2022」或「是 SS2022 且密钥合法」。
const SS2022_RE = /^2022-blake3-/;
function ss2022KeyOk(node) {
  const cipher = String(node.sec || node.cipher || '').toLowerCase();
  if (!SS2022_RE.test(cipher)) return true;
  let key = String(node.password == null ? '' : node.password);
  try { key = decodeURIComponent(key); } catch {}
  key = key.trim();
  // blake3-aes-128-gcm → 16 字节；blake3-aes-256-gcm → 32 字节；均为 4 的倍数且合法 base64
  if (!key || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) return false;
  try {
    const buf = Buffer.from(key, 'base64');
    if (!buf.length) return false;
    const round = buf.toString('base64').replace(/=+$/, '');
    if (round !== key.replace(/=+$/, '')) return false;
    return buf.length === 16 || buf.length === 32 || buf.length === 43;
  } catch { return false; }
}
function requiredFieldsOk(node) {
  if (!node || typeof node !== 'object') return false;
  const type = String(node.type || '').toLowerCase();
  const name = String(node.name || node.server || '').trim();
  if (!name || !String(node.server || '').trim() || !Number(node.port)) return false;
  const secretOk = (v) => v !== undefined && v !== null && String(v).trim() !== '';
  if (type === 'ss' || type === 'ssr') {
    if (!secretOk(node.password)) return false;
    // 2026-11-05：SS2022 密钥必须是合法 base64。源订阅偶尔把密码写成
    // URL 编码形态（如 "...%3D%3D"），mihomo 报
    // `decode key: illegal base64 data at input byte 22` 并**拒载整份配置**
    // （不是一个节点失效，是整条订阅导入失败）。这里做解码 + base64 校验，
    // 不合法的节点在渲染前丢弃。
    if (ss2022KeyOk(node)) return true;
    return false;
  }
  if (type === 'snell') return secretOk(node.psk || node.password);
  if (type === 'vmess' || type === 'vless') return secretOk(node.uuid);
  if (type === 'trojan' || type === 'trojan-go' || type === 'anytls') return secretOk(node.password);
  if (type === 'hysteria2' || type === 'hy2') return secretOk(node.password);
  if (type === 'tuic') return secretOk(node.uuid) && secretOk(node.password);
  return true; // 其余类型保守放行（内核按协议自校验）
}

function clashProxyFromNode(node) {
  if (!requiredFieldsOk(node)) return null;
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
    // 2026-11-05：SS2022 密钥可能是 URL 编码形态，解码后写回
    let _pw = String(node.password || '');
    if (SS2022_RE.test(String(base.cipher).toLowerCase())) {
      try { _pw = decodeURIComponent(_pw); } catch {}
    }
    base.password = _pw;
  } else if (type === 'ssr') {
    // 2026-10-25：SSR 以前在 clashProxyFromNode 里直接 return null（被丢掉）。
    base.cipher = node.sec || node.cipher || 'aes-256-cfb';
    base.password = node.password || '';
    base.protocol = node.protocol || 'origin';
    if (node['protocol-param'] || node.protocol_param) base['protocol-param'] = node['protocol-param'] || node.protocol_param;
    base.obfs = node.obfs || 'plain';
    if (node['obfs-param'] || node.obfs_param) base['obfs-param'] = node['obfs-param'] || node.obfs_param;
  } else if (type === 'vmess') {
    base.uuid = node.uuid || '';
    base.alterId = Number(node.alterId || 0);
    base.cipher = node.sec || 'auto';
  } else if (type === 'vless') {
    base.uuid = node.uuid || '';
    if (node.flow) base.flow = node.flow;
    // 2026-10-18：vless 的 encryption 字段此前被吞（解析时存进 sec），
    // 带 mlkem768x25519plus 的节点缺了它直接握手失败。
    // 2026-10-25：加白名单 —— mihomo 只认 none / mlkem*。Clash/JSON 解析器
    // 会把 cipher 类值（如 "auto"）塞进 sec，透传出去整份聚合配置被内核
    // 拒载（"invaild vless encryption value: auto"，实测 /d/ 聚合不可用）。
    const _enc = String(node.encryption || node.sec || 'none');
    base.encryption = (_enc === 'none' || _enc.startsWith('mlkem')) ? _enc : 'none';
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
    // anytls 协议**强制 TLS**：服务端一律做 TLS 握手。源订阅（如 qianlink）
    // 通常只写 sni、不写 tls 字段，下面那段 if (node.tls || node.tlsRaw || node.sni)
    // 会因为 tls/tlsRaw 都是空串而算出 tls: false —— 客户端按明文去连，握手必失败。
    base.tls = true;
  } else if (type === 'snell') {
    // 2026-10-25：mihomo 支持 snell（含 v4/v5/v6），以前整类被 return null 丢掉。
    base.psk = node.psk || node.password || '';
    if (node.version != null) base.version = node.version;
  } else if (!['socks5', 'socks'].includes(type)) {
    return null;
  }
  if (node.net) base.network = node.net;
  // ── 2026-10-18：传输层参数补全 ──
  // 此前 ws 只写 path，丢掉 headers.Host 与 early-data：走 CDN 的 ws 节点
  // 少了 Host 头会被回落站直接拒绝（表现为超时）。xhttp 则完全没输出。
  {
    const netL = String(node.net || node.network || '').toLowerCase();
    if (netL === 'grpc' && node.path) {
      base['grpc-opts'] = { 'grpc-service-name': node.path };
    } else if (netL === 'ws') {
      const ws = { path: node.path || '/' };
      if (node.host) ws.headers = { Host: node.host };
      if (node['max-early-data'] != null) ws['max-early-data'] = node['max-early-data'];
      if (node['early-data-header-name']) ws['early-data-header-name'] = node['early-data-header-name'];
      base['ws-opts'] = ws;
    } else if (netL === 'xhttp') {
      const x = node.xhttp || {};
      const xo = {};
      if (x.path || node.path) xo.path = x.path || node.path;
      if (x.host || node.host) xo.host = x.host || node.host;
      if (x.mode) xo.mode = x.mode;
      if (Object.keys(xo).length) base['xhttp-opts'] = xo;
    } else if (node.path) {
      base.path = node.path;
    }
  }
  if (node.tls || node.tlsRaw || node.sni) {
    const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
    // 2026-11-05：强制 TLS 协议（anytls / tuic / hy2 / hysteria）不能被源数据的
    // 空 tls 字段覆盖成 false。源订阅（qianlink 等）只写 sni 不写 tls，
    // 此处会算出 tls:false → 客户端按明文握手，节点全灭。
    base.tls = TLS_REQUIRED.has(type) ? true : (tls === 'reality' ? true : (tls === 'tls' || tls === 'true'));
    if (tls === 'reality') {
      // ⚠️ 2026-10-18 修复：URI 来源把公钥放在 node.pbk/node.sid，
      //    但 Clash/JSON 来源（Sub-Store producer 回读、本地兜底重建）
      //    把公钥放在 node.reality['public-key']/['short-id']。
      //    此前只读 node.pbk，导致 Reality 节点生成的 reality-opts 公钥恒为空，
      //    客户端连接必然失败（单节点合集 34 个 Reality 节点全灭的根因）。
      const rk = realityKeys(node);
      base['reality-opts'] = { 'public-key': rk.pbk, 'short-id': rk.sid };
      // ⚠️ 2026-10-18：REALITY 客户端强制要求 uTLS。缺 client-fingerprint 时
      //    内核握手直接失败，现象与「节点已死」完全一样（单节点合集大面积假死的第二根因）。
      if (!base['client-fingerprint']) base['client-fingerprint'] = 'chrome';
    }
  }
  if (node.sni) base.servername = node.sni;

  // ── 2026-10-18：原样透传影响连通性的可选字段 ──
  // 此前只保留 uuid/password/network/tls/servername，把下面这些一起丢掉：
  //   · client-fingerprint → REALITY 无 uTLS，握手必失败
  //   · alpn               → TUIC5 缺 h3 协商失败
  //   · skip-cert-verify / fingerprint → 自签证书被拒
  //   · udp / packet-encoding / congestion-controller / udp-relay-mode / version
  // 结果是一批完全正常的节点在客户端里表现为「超时/不可用」。
  for (const k of [
    'client-fingerprint', 'alpn', 'udp', 'skip-cert-verify', 'fingerprint',
    'packet-encoding', 'congestion-controller', 'udp-relay-mode', 'version',
    'tfo', 'obfs', 'obfs-password', 'up', 'down', 'ports', 'hop-interval',
    'encryption',
  ]) {
    if (node[k] !== undefined && node[k] !== null && node[k] !== '') base[k] = node[k];
  }
  // ── 2026-10-25：_raw 透传 ──
  // 从 Clash YAML 解析来的节点保留着完整原始对象（_raw）。凡是没被上面显式
  // 映射过的键，原样写回去 —— 这样 mihomo 新增的参数（restls-opts / jls-opts /
  // ech-opts / shadow-tls-opts / smux 参数 / 各种 xhttp 高级项 …）不用改代码就能透传。
  // 以前是白名单式硬编码，上游每加一个字段就要改一次，漏了就整类节点连不上。
  const raw = node._raw;
  if (raw && typeof raw === 'object') {
    // 这些键由本函数自己生成，不参与透传（避免旧值覆盖归一化后的值）
    const SKIP = new Set([
      'name', 'type', 'server', 'port', 'uuid', 'password', 'cipher', 'alterId',
      'network', 'tls', 'servername', 'sni', 'flow', 'reality-opts', 'ws-opts',
      'grpc-opts', 'h2-opts', 'http-opts', 'xhttp-opts', 'obfs-opts',
    ]);
    for (const [k, v] of Object.entries(raw)) {
      if (SKIP.has(k)) continue;
      if (v === undefined || v === null || v === '') continue;
      if (base[k] !== undefined) continue;   // 已被显式映射，不覆盖
      base[k] = v;
    }
  }
  return base;
}

function clashYamlFromNodes(nodes) {
  // 2026-10-25：渲染前用**真实出口国家**校正国旗（有探测缓存时生效，无缓存零开销）
  nodes = applyExitFlags(nodes);
  const proxies = [];
  for (const node of nodes) {
    const proxy = clashProxyFromNode(node);
    if (proxy) proxies.push(proxy);
  }
  if (!proxies.length) return '';
  // 2026-10-25：dialer-proxy 必须指向**本份配置里存在**的节点或策略组，
  // 否则 mihomo 报 `dialer-proxy [X] not found` 并拒载整份配置。
  // 源站里 dialer-proxy 常指向机场自己的中转组名，我们生成的是自己的组，
  // 名字对不上 → 要么解析出同名节点就保留，要么直接丢掉这个字段。
  const nameSet = new Set(proxies.map((p) => String(p.name)));
  for (const p of proxies) {
    const dp = p['dialer-proxy'];
    if (dp == null) continue;
    const target = String(dp);
    if (!nameSet.has(target)) delete p['dialer-proxy'];
  }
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
  if (!requiredFieldsOk(node)) return null;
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
      const rr = realityKeys(node);
      ob.tls.reality = { enabled: true, public_key: rr.pbk, short_id: rr.sid };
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

// ── Reality 字段统一解析（2026-10-18）──
// 节点对象里公钥有四种落法，历史上各输出路径各读一种，导致「同一份数据、
// 换个格式就丢公钥」：
//   node.pbk / node.sid            ← URI 解析器
//   node.publicKey / node.shortId  ← 部分 JSON 来源
//   node.reality['public-key']     ← Clash YAML / JSON 流式解析器
//   node['reality-opts']['public-key'] ← Sub-Store 直出、原始 Clash 对象
// 任何输出 Reality 的地方都必须走这里，不要各写各的。
function realityKeys(node) {
  if (!node || typeof node !== 'object') return { pbk: '', sid: '' };
  const ro = node.reality || node.realityOpts || node['reality-opts'] || node.reality_opts || {};
  const pick = (...vals) => {
    for (const v of vals) {
      if (v === undefined || v === null) continue;
      const t = String(v).trim();
      if (t) return t;
    }
    return '';
  };
  return {
    pbk: pick(node.pbk, node.publicKey, ro['public-key'], ro.publicKey, ro.public_key),
    sid: pick(node.sid, node.shortId, ro['short-id'], ro.shortId, ro.short_id),
  };
}
// 该节点是否真的是 Reality（tls 标记可能是 'Reality'/'reality'/true+reality-opts）
function isRealityNode(node) {
  if (!node || typeof node !== 'object') return false;
  const t = String(node.tlsRaw || node.tls || '').toLowerCase();
  if (t === 'reality') return true;
  const { pbk } = realityKeys(node);
  return !!pbk;
}

function egernTransport(node) {
  const net = String(node.net || node.network || '').toLowerCase();
  const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
  const secure = tls && tls !== 'none';
  const sni = node.sni || node.servername || '';
  const rk = realityKeys(node);
  const reality = (tls === 'reality' && rk.pbk)
    ? { public_key: rk.pbk, short_id: rk.sid }
    : null;
  if (net === 'ws') {
    const opts = node['ws-opts'] || {};
    const headers = opts.headers || {};
    const inner = { path: opts.path || node.path || '/' };
    const host = headers.Host || headers.host || node.host || '';
    if (host) inner.headers = { Host: host };
    if (secure && sni) inner.sni = sni;
    if (reality) inner.reality = reality;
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
    if (reality) inner.reality = reality;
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
  } else if (type === 'ssr') {
    // 2026-10-25：Sub-Store 2026-09-07 加了「Egern 输出支持 shadowsocksr」。
    // Egern 的 SSR 字段用下划线（Clash 用连字符）。
    cfg.method = node.sec || node.cipher || 'aes-256-cfb';
    cfg.password = node.password || '';
    cfg.protocol = node.protocol || 'origin';
    cfg.protocol_param = node['protocol-param'] || node.protocol_param || '';
    cfg.obfs = node.obfs || 'plain';
    cfg.obfs_param = node['obfs-param'] || node.obfs_param || '';
    cfg.udp_relay = true;
    kind = 'shadowsocksr';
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
// 2026-10-25：Surge / Loon / Surfboard / QX 都是**逗号分隔**的 key=value 行。
// 密码里带逗号（a,b,c）时不加引号会被拆成多个字段：password 只取到 a，
// b/c 成了非法键 → 节点配置错乱。含逗号/双引号/换行的值统一用双引号包裹。
// （Sub-Store 2026-09-04 修了同一个问题：preserve commas in QX passwords）
function csvSafe(v) {
  const s = v == null ? '' : String(v);
  const NL = String.fromCharCode(10), CR = String.fromCharCode(13), BS = String.fromCharCode(92);
  const needsQuote = s.indexOf(',') >= 0 || s.indexOf('"') >= 0 || s.indexOf(NL) >= 0 || s.indexOf(CR) >= 0;
  if (!needsQuote) return s;
  return '"' + s.split('"').join(BS + '"') + '"';
}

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
      // crossutility/Quantumult-X sample.conf: native VLESS + Reality are
      // supported by current QX. Never disguise VLESS as VMess or TLS as WS.
      if (!['ss', 'vmess', 'vless', 'trojan', 'trojan-go', 'anytls'].includes(type)
          || !['tcp', 'ws'].includes(net)) continue;
      const address = server.includes(':') ? `[${server}]:${port}` : `${server}:${port}`;
      const proto = type === 'ss' ? 'shadowsocks' : type === 'trojan-go' ? 'trojan' : type;
      const parts = [`${proto}=${address}`];
      if (type === 'ss') parts.push(`method=${node.cipher || node.sec || 'aes-256-gcm'}`);
      if (type === 'vless') parts.push('method=none');
      if (type === 'vmess') {
        const cipher = node.cipher || node.sec || 'none';
        parts.push(`method=${cipher === 'chacha20-ietf-poly1305' ? 'chacha20-poly1305' : cipher === 'auto' ? 'chacha20-poly1305' : cipher}`);
      }
      parts.push(`password=${['vmess', 'vless'].includes(type) ? node.uuid || '' : node.password || ''}`);
      const rk = realityKeys(node);
      const tlsOn = isRealityNode(node) || tls === 'tls' || tls === 'true'
        || ['trojan', 'trojan-go', 'anytls'].includes(type);
      const ws = node['ws-opts'] || node.wsOpts || {};
      const wsHost = ws.headers?.Host || ws.headers?.host || node.host || sni;
      if (net === 'ws') {
        parts.push(`obfs=${tlsOn ? 'wss' : 'ws'}`, `obfs-uri=${ws.path || node.path || '/'}`);
        if (wsHost) parts.push(`obfs-host=${wsHost}`);
      } else if (tlsOn) {
        parts.push(['trojan', 'trojan-go', 'anytls'].includes(type) ? 'over-tls=true' : 'obfs=over-tls');
        if (sni) parts.push(`${['trojan', 'trojan-go', 'anytls'].includes(type) ? 'tls-host' : 'obfs-host'}=${sni}`);
      }
      if (rk.pbk) parts.push(`reality-base64-pubkey=${rk.pbk}`, `reality-hex-shortid=${rk.sid}`, 'fast-open=false');
      if (type === 'vless' && node.flow) parts.push(`vless-flow=${node.flow}`);
      if (tlsOn && (node['skip-cert-verify'] === true || node.insecure === true)) parts.push('tls-verification=false');
      parts.push(`tag=${name}`); // parseNodeLines needs tag at end.
      lines.push(parts.join(', '));
      continue;
    }

    let line = '';
    if (type === 'ss') {
      line = `${name} = ss, ${server}, ${port}, encrypt-method=${node.cipher || node.sec || 'aes-256-gcm'}, password=${csvSafe(node.password || '')}`;
    } else if (type === 'vmess') {
      line = `${name} = vmess, ${server}, ${port}, username=${node.uuid || ''}, tls=${tls === 'tls' || tls === 'true' || node.tls === true}`;
      if (sni) line += `, sni=${sni}`;
    } else if (type === 'vless') {
      line = `${name} = vless, ${server}, ${port}, username=${node.uuid || ''}, tls=${tls === 'tls' || tls === 'true' || tls === 'reality' || node.tls === true}`;
      if (sni) line += `, sni=${sni}`;
      if (tls === 'reality') {
        const rk = realityKeys(node);
        if (rk.pbk) line += `, reality-public-key=${rk.pbk}`;
        if (rk.sid) line += `, reality-short-id=${rk.sid}`;
      }
    } else if (type === 'trojan' || type === 'trojan-go') {
      line = `${name} = trojan, ${server}, ${port}, password=${csvSafe(node.password || '')}, sni=${sni}`;
    } else if (type === 'hysteria2' || type === 'hy2') {
      line = `${name} = hysteria2, ${server}, ${port}, password=${csvSafe(node.password || '')}, sni=${sni}`;
    } else if (type === 'tuic') {
      line = `${name} = tuic, ${server}, ${port}, token=${csvSafe(node.password || '')}, sni=${sni}`;
    } else if (type === 'anytls') {
      line = `${name} = anytls, ${server}, ${port}, password=${csvSafe(node.password || '')}, sni=${sni}`;
    }
    if (net === 'ws' && line) line += `, ws=true, ws-path=${node.path || '/'}, ws-headers=Host:${node.host || sni}`;
    if (net === 'grpc' && line) line += `, grpc=true, grpc-service-name=${node.path || ''}`;
    if (line) lines.push(line);
  }
  return lines;
}

// ── 私密分享（移植自 subs-bot）：一次性/限次领取的分享码 ──
// DB.shares[code] = { cid, title, content, maxViews, claimed: [cid...], ts, expireAt }
let BOT_USERNAME = '';
function shareCodeNew() {
  return Math.random().toString(36).slice(2, 8);
}
function shareLinkOf(code) {
  return BOT_USERNAME ? `https://t.me/${BOT_USERNAME}?start=claim_${code}` : `claim_${code}`;
}
function shareCleanup() {
  if (!DB.shares) return;
  const now = Date.now();
  for (const [k, v] of Object.entries(DB.shares)) {
    if (!v || Number(v.expireAt || 0) < now) delete DB.shares[k];
  }
}
// ── 路径映射（/path，2026-10-30 移植自 subs-bot）──
// 按关键词把节点名批量改成固定备注，方便分流规则按名字命中（如「香港」→「HK」）。
// 数据：DB.pathMaps[cid] = [{ kw, remark }]；最长关键词优先，和 Node 版 /nf 同一套手感。
function pathMapsOf(cid) {
  const arr = DB.pathMaps?.[String(cid || '')];
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((m) => m && String(m.kw || '').trim() && String(m.remark || '').trim())
    .map((m) => ({ kw: String(m.kw).trim(), remark: String(m.remark).trim() }))
    .sort((a, b) => b.kw.length - a.kw.length);
}

function applyPathName(name, hay, maps) {
  const h = (String(name || '') + ' ' + String(hay || '')).toLowerCase();
  for (const m of maps) {
    if (h.includes(m.kw.toLowerCase())) return m.remark;
  }
  return name;
}

function renameUriFragment(uri, maps) {
  const s = String(uri || '');
  const hashAt = s.indexOf('#');
  if (hashAt < 0) return s;
  let nm = s.slice(hashAt + 1);
  try { nm = decodeURIComponent(nm); } catch {}
  const renamed = applyPathName(nm, s.slice(0, hashAt), maps);
  if (!renamed || renamed === nm) return s;
  return s.slice(0, hashAt) + '#' + encodeURIComponent(renamed);
}

function mapNodesByPath(cid, nodes) {
  const maps = pathMapsOf(cid);
  if (!maps.length || !Array.isArray(nodes) || !nodes.length) return nodes;
  return nodes.map((n) => ({ ...n, name: applyPathName(n && n.name, n && n.server, maps) }));
}

// ── 2026-12-18：节点名统一（🇭🇰 香港 01）──
// 爸爸要求：后续导入的订阅（addSub / importLocal / 合集 都会打 nameUnify 标）
// 节点名统一成「国旗 中文地区 两位序号」；bot 显示与导出给客户端的订阅同一套名字。
// 老订阅没有 nameUnify 标记 → 完全不受影响。
// 注意：REGION_CN / REGION_RX 在文件后面才定义（const），这里只能在函数里用，别在顶层展开。
const NODE_REGION_CN_OVERRIDE = { SG: '新加坡', CN: '中国', AE: '阿联酋' };
function nodeRegionCn(key) {
  return NODE_REGION_CN_OVERRIDE[key] || REGION_CN[key] || key;
}
function unifyRegionKey(name) {
  const s = String(name || '');
  if (!s || isPlaceholderNode(s)) return '';
  // 地区关键词优先（「🇨🇳 台湾 01」这种旗子与地名不一致的，按地名算）
  for (const [key, cjk, rx] of REGION_RX) {
    if (cjk.some((w) => s.includes(w)) || (rx && rx.test(s))) return key;
  }
  return flagKey(s) || '';
}
// 输入节点数组 → { nodes: 改名后的节点, pairs: [{old, nw}]（给 URI fragment 同步用） }
// 占位/公告/官网节点（不是真节点）不改名、不占编号
function isUnifySkipName(name) {
  const s = cleanName(name);
  if (!s) return true;
  if (isPlaceholderNode(s)) return true;
  if (NODE_BANNER_NAME_RX.test(s)) return true;
  if (SITE_NODE_RX.test(s)) return true;
  return false;
}
function unifyNodeNames(nodes) {
  const counts = new Map();
  const pairs = [];
  const out = (nodes || []).map((n) => {
    const old = String((n && n.name) || '');
    if (isUnifySkipName(old)) {
      pairs.push({ old: cleanName(old), nw: old });
      return n;
    }
    const key = regionKeyOfNode(old, n);
    const cn = key ? nodeRegionCn(key) : '其他';
    // flagKey() 返回的是两位字母码（如 HK），要转成国旗 emoji
    const fk = flagKey(old);
    // 2026-12-20：地区键优先于原旗标（原节点名「🇩🇪 新加坡 …」这类旗标与地名不一致时，按地名定旗）
    const flag = (key && REGION_FLAG[key]) || (fk && REGION_FLAG[fk]) || '🌐';
    const ck = key || 'XX';
    const seq = (counts.get(ck) || 0) + 1;
    counts.set(ck, seq);
    // 服务提供商（ASN 组织短名，如 DMIT）—— 查到了就带上：🇺🇸 美国 DMIT 01
    const prov = providerOfHost(n && n.server);
    const provTxt = prov && prov.p ? ` ${prov.p}` : '';
    const proto = protoLabelOf(n);
    const protoTxt = proto ? ` ${proto}` : '';
    const nw = `${flag} ${cn}${provTxt}${protoTxt} ${String(seq).padStart(2, '0')}`;
    pairs.push({ old: cleanName(old), nw });
    return { ...(n || {}), name: nw, origName: (n && n.origName) || old, region: regionOf(nw) };
  });
  return { nodes: out, pairs };
}
// 2026-12-25：统一名形状判定（「🇭🇰 香港 DMIT vless 01」/「🌐 其他 05」）。
// 测速正文（buildFromSourceNodes）本来就是统一名，再 unify 一次会把服务商/协议抹掉
// 并重新编号 —— 报告名字与卡片对不上，「删除不可用」按名字也匹配不到。
const UNIFIED_NAME_RX = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|🌐)\s+\S[^\n]*\s\d{2}$/u;
function isUnifiedNodeName(name) {
  return UNIFIED_NAME_RX.test(cleanName(name));
}
// 合集「删除不可用」宽松身份指纹：type|server|port|secret|sni。
// 测速结果来自 Clash 正文（path 被归一化：/vless-argo?ed=2560 → /vless-argo、
// 627ba572 → /627ba572），和合集里原始 URI 的 path 对不上；sni/uuid 是稳的。
function looseProxyId(n) {
  if (!n || !n.server) return '';
  const secret = n.uuid || n.password || n.cipher || n.method || n.psk || '';
  return [
    String(n.type || n.protocol || '').toLowerCase(),
    String(n.server).toLowerCase(),
    String(Number(n.port) || ''),
    String(secret).toLowerCase(),
    String(n.sni || n.servername || '').trim().toLowerCase(),
  ].join('|');
}
// URL 型合集条目（https://host/path）→ host+path（对齐 mihomo 把 https://… 转成
// http 代理时写进 server 的 "host/path"）
function urlHostPathOf(s) {
  try {
    const u = new URL(String(s || '').trim());
    if (!/^https?:$/i.test(u.protocol)) return '';
    return (u.host + u.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch { return ''; }
}
// 按 old→nw 对照表改 URI 的 #fragment（顺序配对，重名不串）
function renameUrisByPairs(uris, pairs) {
  const list = pairs || [];
  if (!list.length) return uris;
  const used = new Array(list.length).fill(false);
  return (uris || []).map((u) => {
    const s = String(u || '');
    const i = s.indexOf('#');
    if (i < 0) return s;
    let nm = s.slice(i + 1);
    try { nm = decodeURIComponent(nm); } catch {}
    nm = cleanName(nm);
    for (let k = 0; k < list.length; k++) {
      if (!used[k] && list[k].old === nm) {
        used[k] = true;
        return s.slice(0, i) + '#' + encodeURIComponent(list[k].nw);
      }
    }
    return s;
  });
}
// 2026-12-20：聚合全局重编号。各子订阅先各自 unify（都从 01 起号），合并后
// 「🇯🇵 日本 AWS 01」会来自好几家，被补成 " #2/#3" 后缀，和单订阅/合集样式不一致。
// 这里按合并后的最终顺序，对每个地区桶整体重排 01、02…，并同步 URI 的 #fragment。
// 只处理已统一的节点（带 origName）；占位/公告节点保持原名、不占号。
function renumberAggregateNames(nodes, uris) {
  const counts = new Map();
  const pairs = [];
  const out = (nodes || []).map((n) => {
    const cur = String((n && n.name) || '');
    if (!n || !n.origName || isUnifySkipName(cur)) return n;
    const key = regionKeyOfNode(String(n.origName || cur), n);
    const cn = key ? nodeRegionCn(key) : '其他';
    const flag = (key && REGION_FLAG[key]) || '🌐';
    const ck = key || 'XX';
    const seq = (counts.get(ck) || 0) + 1;
    counts.set(ck, seq);
    const prov = providerOfHost(n.server);
    const provTxt = prov && prov.p ? ` ${prov.p}` : '';
    const proto = protoLabelOf(n);
    const protoTxt = proto ? ` ${proto}` : '';
    const nw = `${flag} ${cn}${provTxt}${protoTxt} ${String(seq).padStart(2, '0')}`;
    pairs.push({ old: cleanName(cur), nw });
    return { ...n, name: nw, region: regionOf(nw) };
  });
  return { nodes: out, uris: renameUrisByPairs(uris, pairs) };
}
// 取 entry 对应的订阅对象（聚合/不存在返回 null）
function subOfEntry(entry) {
  if (!entry || entry.kind !== 'sub') return null;
  return subsOf(entry.cid).find((x) => x.name === entry.name) || null;
}

// ── 2026-12-18：节点「服务提供商」（ASN 组织名）──
// 名字统一成「🇭🇰 香港 DMIT 01」：国旗 + 国家 + 服务商 + 序号
// 数据：ip-api 的 as 字段（"AS54574 DMIT, Inc."）→ 短名 "DMIT"；缓存 DB.asn[host] = { p, cc, asn, ts }
const ASN_TTL_MS = 30 * 86400 * 1000;
function asnCacheOf() { if (!DB.asn || typeof DB.asn !== 'object') DB.asn = {}; return DB.asn; }
// 2026-12-20：统一命名带上协议类型：{国旗} {国家} {服务商} {协议} {序号}
function protoLabelOf(n) {
  let t = String((n && n.type) || '').toLowerCase().trim();
  if (t === 'hy2') t = 'hysteria2';
  if (!t || t === 'unknown' || t === '?') return '';
  return t;
}
function providerOfHost(host) {
  const c = asnCacheOf()[String(host || '').trim().toLowerCase()];
  // 2026-12-20：p 只是 AS 号（"AS63286"）的旧缓存不算可读服务商 → 当作未查到
  if (!c || !c.p || /^AS\d+$/i.test(String(c.p))) return null;
  return Date.now() - Number(c.ts || 0) < ASN_TTL_MS ? c : null;
}
// 2026-12-20：名字里认不出地区时，用真实出口国家 / 服务商缓存里的 IP 国家码兜底 → 真国旗 + 真国家
// 例：「其他 Oracle 14」→ 140.245.93.164 缓存 cc=JP → 🇯🇵 日本 Oracle 14
function regionKeyOfNode(name, node) {
  const k = unifyRegionKey(name);
  if (k) return k;
  const ec = exitCCOf(node);
  if (ec && REGION_FLAG[ec]) return ec;
  const c = asnCacheOf()[String((node && node.server) || '').trim().toLowerCase()];
  if (c && Date.now() - Number(c.ts || 0) < ASN_TTL_MS) {
    const cc = String(c.cc || '').toUpperCase();
    if (REGION_FLAG[cc]) return cc;
  }
  return '';
}
// 少数大厂的 as 名字太泛（"Data Communication Business Group"）→ 直接给短名
const ASN_SHORT_OVERRIDE = {
  AS3462: '中华电信', AS46997: 'BlackMesa', AS400618: 'Prime', AS151407: 'Hytron',
  AS16509: 'AWS', AS396982: 'Google', AS45102: '阿里云', AS37963: '阿里云',
  AS2497: 'IIJ', AS7602: 'SPT',
  AS20473: 'Vultr', AS63949: 'Akamai', AS30058: 'FDCservers', AS31898: 'Oracle',
  AS63023: 'GTHost', AS202662: 'Hytron', AS16276: 'OVH', AS61112: 'Akile',
  AS401075: 'Skyspark', AS199524: 'GCore', AS4760: 'HKT', AS53667: 'FranTech',
  AS23470: 'ReliableSite', AS149513: 'Vertex', AS136258: 'BrainStorm',
  AS212238: 'Datacamp', AS36352: 'HostPapa', AS63737: 'Vietserver',
  AS979: 'NetLab', AS48266: 'Catixs', AS9848: 'Sejong', AS142002: 'Scloud',
  AS63286: 'UTE', AS9304: 'HGC', AS132203: 'Tencent', AS24429: 'Alibaba',
  AS45899: 'VNPT', AS7552: 'Viettel', AS131428: 'DVTON', AS58807: 'ChinaUnicom',
  AS13335: 'Cloudflare', AS25820: 'IT7', AS45090: 'Tencent', AS5650: 'Verizon',
};
function providerShortOf(geo) {
  const as = String(geo?.as || '').trim();
  const asn = (as.match(/AS\d+/i) || [''])[0].toUpperCase();
  if (asn && ASN_SHORT_OVERRIDE[asn]) return ASN_SHORT_OVERRIDE[asn];
  let s = as.replace(/^AS\d+\s*/i, '').trim() || String(geo?.org || geo?.isp || '').trim();
  if (!s) return '';
  s = s.split(',')[0].trim();
  s = s.replace(/\.(com|net|org|io|co|jp|cn|info|xyz)$/i, '');
  s = s.replace(/\b(?:inc|ltd|llc|corp|corporation|limited|company|gmbh|s\.a\.|sas|plc|group|holdings?|technologies|technology|services|network|networks|cloud|hosting|solutions|labs?|communications|telecom)\b\.?/gi, ' ').replace(/\s+/g, ' ').trim();
  const first = s.split(' ')[0] || '';
  // 2026-12-20：ip-api 偶尔只给 "AS63286"（无组织名）→ 不是可读服务商名，省略不显示
  if (/^AS\d+$/i.test(first)) return '';
  return (first || '').slice(0, 16);
}
// 给一批节点查服务商（DNS→IP→ip-api 批量→DB.asn 缓存）。失败不抛错。
async function warmProviders(nodes) {
  try {
    const hosts = [...new Set((nodes || []).map((n) => String(n?.server || '').trim().toLowerCase()).filter(Boolean))];
    if (!hosts.length) return 0;
    const cache = asnCacheOf();
    const miss = hosts.filter((h) => {
      const c = cache[h];
      if (!c || Date.now() - Number(c.ts || 0) >= ASN_TTL_MS) return true;
      if (c.p && !/^AS\d+$/i.test(String(c.p))) return false;   // 已有可读服务商
      return !c.cc;                                             // 2026-12-20：没服务商也没国家码才算缺
    }).slice(0, 600);
    if (!miss.length) return 0;
    const ipOf = new Map();
    await Promise.all(miss.map(async (h) => {
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) { ipOf.set(h, h); return; }
      try {
        const r = await Promise.race([
          dns.promises.lookup(h, { all: false }),
          new Promise((res) => setTimeout(() => res(null), 2000)),
        ]);
        if (r?.address) ipOf.set(h, r.address);
      } catch {}
    }));
    const ips = [...new Set([...ipOf.values()])];
    if (!ips.length) return 0;
    const geo = await ipApiBatch(ips);
    let n = 0;
    for (const h of miss) {
      const ip = ipOf.get(h);
      const g = ip ? geo.get(ip) : null;
      if (!g) continue;
      const p = providerShortOf(g);
      const cc = String(g.countryCode || '').toUpperCase();
      // 2026-12-20：p 为空（ip-api 只给 AS 号）也缓存 cc —— 名字兜底要用国家码
      if (!p && !cc) continue;
      cache[h] = {
        p: p || '',
        cc,
        asn: (String(g.as || '').match(/AS\d+/i) || [''])[0].toUpperCase(),
        ts: Date.now(),
      };
      n++;
    }
    if (n) persist();
    return n;
  } catch { return 0; }
}

// ── 订阅节点过滤（/nf，2026-10-13）──
// 按关键词剔除订阅内节点：匹配「解码后的节点名」，不分大小写。
// 数据：DB.nodeFilters[subName] = [关键词...]。
// URI 侧匹配：原文 + percent-encoded 形式 + vmess base64 解码体，三路兜底
// （vmess 整段 base64，名字不在明文里，字符串匹配会漏）。
function nodeFilterKeywords(subName) {
  const arr = DB.nodeFilters?.[String(subName || '')];
  return Array.isArray(arr) ? arr.map((k) => String(k).trim()).filter(Boolean) : [];
}
// 精确排除名单：DB.nodeExclude[subName] = [完整节点名...]
// 与关键词过滤（模糊包含）不同，这里按节点名**完全相等**剔除，用于
// 测速报告里的「删除不可用」——避免 HK-1 这种短名误伤 HK-10/HK-11。
function nodeExcludeNames(subName) {
  const arr = DB.nodeExclude?.[String(subName || '')];
  return Array.isArray(arr) ? arr.map((s) => String(s)) : [];
}
function setNodeExcludeNames(subName, list) {
  DB.nodeExclude = DB.nodeExclude || {};
  const key = String(subName || '');
  const uniq = [...new Set((list || []).map((s) => cleanName(s)).filter(Boolean))];
  if (!uniq.length) delete DB.nodeExclude[key];
  else DB.nodeExclude[key] = uniq;
  persist();
}
function nameHitKw(name, kwl) {
  const nm = String(name || '').toLowerCase();
  return kwl.some((k) => nm.includes(k));
}
function uriHitKw(uri, kwl) {
  const u = String(uri || '');
  const lower = u.toLowerCase();
  for (const k of kwl) {
    if (lower.includes(k)) return true;
    const enc = encodeURIComponent(k).toLowerCase();
    if (enc !== k && lower.includes(enc)) return true;
    if (/^vmess:\/\//i.test(u)) {
      try {
        const dec = Buffer.from(u.slice(8).split('#')[0], 'base64').toString('utf8');
        if (dec.toLowerCase().includes(k)) return true;
      } catch { /* 非法 base64 按不匹配处理 */ }
    }
  }
  return false;
}
function filterSubBundle(subName, got, parsed) {
  const kwl = nodeFilterKeywords(subName).map((k) => k.toLowerCase());
  // 2026-10-25：精确排除名单（测速页「删除不可用」写入）。
  // 关键词是模糊匹配（HK-1 会连 HK-10/HK-11 一起剔掉），按完整节点名精确匹配更安全。
  const exact = new Set(nodeExcludeNames(subName));
  if (!kwl.length && !exact.size) return { got, parsed, removed: 0 };
  const g = (got || []).filter((u) => {
    if (exact.size && exact.has(cleanName(uriName(u)))) return false;
    return !uriHitKw(u, kwl);
  });
  const p = (parsed || []).filter((n) => {
    if (exact.size && exact.has(cleanName(n && n.name))) return false;
    return !nameHitKw(n && n.name, kwl);
  });
  // removed 取两侧最大值：同一个节点会在 got（原文）和 parsed（结构化）各算一次，
  // 相加会双计（实测 5 个节点显示成 10）。目前调用方只用 got/parsed，不影响功能。
  const removed = Math.max((got?.length || 0) - g.length, (parsed?.length || 0) - p.length);
  return { got: g, parsed: p, removed };
}

// 2026-10-29：统一排除名单过滤。
// 「删除不可用」写进 DB.nodeExclude 之后，原来只有生成聚合链接时才过滤，
// 网页节点列表 / bot 节点清单 / 启动重算节点数全都绕过它，导致删掉的节点"又回来了"。
// 三处统一走这里：先按 cleanName 精确匹配（与写入端一致），再按 server:port 兜底
// （源站改名后名字对不上，但地址没变）。
function applyExcludes(subName, nodes) {
  const list = nodes || [];
  const exact = new Set(nodeExcludeNames(subName).map((n) => cleanName(n)).filter(Boolean));
  if (!exact.size) return list;
  const eps = new Set(DB.nodeExcludeEps?.[String(subName || '')] || []);
  const kept = list.filter((n) => {
    const nm = cleanName(n && n.name);
    if (nm && exact.has(nm)) return false;
    if (n && n.server) {
      const ep = `${n.server}:${n.port || ''}`;
      if (eps.has(ep)) return false;
    }
    return true;
  });
  return kept;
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
      let got0 = sub.nodes;
      if (sub.nameUnify && parsed.length) {
        const u = unifyNodeNames(parsed);
        parsed = u.nodes;
        got0 = renameUrisByPairs(got0, u.pairs);
      }
      const f = filterSubBundle(sub.name, got0, parsed);
      return { got: f.got, parsed: f.parsed };
    }
    if (sub.flow?.raw) {
      parsed = parseNodes(sub.flow.raw);
      got = bodyToUris(sub.flow.raw);
    }
    if (!got.length && sub.url) {
      // 2026-11-08：UA 轮询（同 fetchUrisForSub）。原来写死 SUB_UA，
      // CF 挑战的源站这里永远拿不到节点，只能落到陈旧缓存。
      try {
        const rot = await fetchWithUaRotation(sub.url, AGG_SOURCE_TIMEOUT_MS);
        if (rot && rot.ok) {
          const raw = rot.raw || '';
          parsed = parseNodes(raw);
          got = bodyToUris(raw);
        }
      } catch {}
    }
    if (!got.length) got = await fetchUrisForSub(sub, AGG_SOURCE_TIMEOUT_MS);
    if (sub.nameUnify && parsed.length) {
      const u = unifyNodeNames(parsed);
      parsed = u.nodes;
      got = renameUrisByPairs(got, u.pairs);
    }
    const f = filterSubBundle(sub.name, got, parsed);
    return { got: f.got, parsed: f.parsed };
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

// 2026-10-25：聚合输出节点上限。py 侧有 AGG_NODE_LIMIT=2000，node 侧以前没有，
// 当前已 2753 节点 / 1.1MB，继续涨到上万节点时配置体积和客户端加载都会出问题。
// 可用 AGG_NODE_LIMIT 环境变量覆盖；0 = 不限制。
const AGG_NODE_LIMIT = Number(process.env.AGG_NODE_LIMIT ?? 3000);

async function buildLocalAggregateBody(entry, target) {
  const collected = await collectAggregateUris(entry);
  let uris = collected.uris;
  let nodes = collected.nodes;
  if (!uris.length && !nodes.length) return { body: '', count: 0 };
  // 2026-11-05：anytls 兼容开关。聚合走的是 collectAggregateUris 这条独立
  // 路径（不经过 rawNodeFallback），必须在这里同样过滤，否则 /anytls hide
  // 对聚合订阅无效 —— 旧内核用户照样导入失败。
  if (anytlsModeOf(entry.cid) === 'hide') {
    const before = nodes.length;
    const f = filterAnytls(nodes, uris, 'hide');
    nodes = f.nodes;
    uris = f.uris;
    if (nodes.length !== before) console.log('anytls-hide(agg): removed ' + (before - nodes.length) + ' node(s)');
  }
  // 截断（保持原顺序，前面的是用户最关心的）
  let aggTruncated = 0;
  if (AGG_NODE_LIMIT > 0) {
    if (nodes.length > AGG_NODE_LIMIT) { aggTruncated = nodes.length - AGG_NODE_LIMIT; nodes = nodes.slice(0, AGG_NODE_LIMIT); }
    if (uris.length > AGG_NODE_LIMIT) { aggTruncated = Math.max(aggTruncated, uris.length - AGG_NODE_LIMIT); }
  }
  // 2026-12-20：合并 + 截断后全局重编号（同一地区跨订阅连续 01、02…，不再出现 " #2"）
  {
    const rn = renumberAggregateNames(nodes, uris);
    nodes = rn.nodes;
    uris = rn.uris;
  }
  const tkey = String(target || '').toLowerCase();
  // 2026-10-25：URI 是「明文未编码节点链接」，不能和 v2ray/小火箭一起走 base64。
  // 之前四者共用 base64 分支，导致 /d/{code}/URI 与 /d/{code}/V2Ray 输出
  // MD5 完全一致（用户拿 URI 去粘脚本，得到的是 base64 用不了）。
  if (tkey === 'uri') {
    const list = AGG_NODE_LIMIT > 0 ? uris.slice(0, AGG_NODE_LIMIT) : uris;
    return { body: list.join('\n'), count: list.length, truncated: aggTruncated };
  }
  if (tkey === 'v2ray' || tkey === 'v2' || tkey === 'v2rayn' || tkey === 'shadowrocket') {
    const list = AGG_NODE_LIMIT > 0 ? uris.slice(0, AGG_NODE_LIMIT) : uris;
    return { body: Buffer.from(list.join('\n')).toString('base64'), count: list.length, truncated: aggTruncated };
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
    return { body: applyAggInjections(completeSingboxConfig(JSON.stringify({ outbounds }, null, 2)), entry, target), count: outbounds.length, truncated: aggTruncated };
  }
  if (isClash) {
    return { body: applyAggInjections(clashYamlFromNodes(nodes), entry, target), count: nodes.length, truncated: aggTruncated };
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

// 🔄 刷新去重：按连接指纹清理合集内的存量重复（保留首见）。
// 与入库去重（addSingleNodes/uriKey）互补——这里面向已入库的存量数据：
// 用 parseNodes 语义解析，同节点换名/参数乱序也能识别；无法解析的条目
// 用原始 URL 判重，不与正常节点互相误伤。
function dedupeBundleNow(cid, b) {
  if (!b || !Array.isArray(b.nodes) || !b.nodes.length) return 0;
  const seen = new Set();
  const keep = [];
  let removed = 0;
  for (const u of b.nodes) {
    const parsed = parseNodes(u);
    let key;
    if (!parsed.length || !parsed[0].server) {
      key = 'raw|' + String(u || '').trim().toLowerCase();
    } else {
      key = 'id|' + proxyIdentity(parsed[0]);
    }
    if (seen.has(key)) { removed++; continue; }
    seen.add(key);
    keep.push(u);
  }
  if (removed) {
    b.nodes = keep;
    b.flow = { ...(b.flow || {}), ok: true, nodes: keep.length };
  }
  return removed;
}
// 2026-12-26：存量合集体检 —— 把「转不成代理」的条目从合集里清掉：
//   · 公告/占位节点（剩余流量、套餐到期…）→ classifyNode 非 real
//   · 坏链接（base64 断掉、修不好、解析不出 server）→ server 空
// 与入库拦截（addSingleNodes 的 fake 过滤）互补：老数据在「🔄 更新」时收口，
// 面板的「可测节点 / 合集共 N 条」与测速/导出看到的是同一批节点。
function sanitizeBundleNow(cid, b) {
  if (!b || !Array.isArray(b.nodes) || !b.nodes.length) return 0;
  const keep = [];
  let removed = 0;
  for (const u of b.nodes) {
    const p = parseNodes(u)[0];
    if (p && p.server && classifyNode(p) === 'real') { keep.push(u); continue; }
    removed++;
  }
  if (removed) {
    b.nodes = keep;
    b.flow = { ...(b.flow || {}), ok: true, nodes: keep.length };
  }
  return removed;
}
async function addSingleNodes(cid, uris) {
  const subs = subsOf(cid);
  let b = subs.find(s => s.bundle);
  if (!b) {
    b = { name: `tg${cid}-single`, url: '', title: BUNDLE_TITLE, local: true, bundle: true, nodes: [], flow: { ok: true, nodes: 0 }, ts: Date.now(), nameUnify: true };
    subs.unshift(b);
  }
  b.nodes = b.nodes || [];
  const seen = new Set(b.nodes.map(uriKey));
  const added = [], dup = [], fake = [];
  for (const u of uris) {
    // 占位通知类节点（127.0.0.1 / "下载次数已用尽"等）不进合集
    if (isFakeUri(u)) { fake.push(u); continue; }
    // 2026-12-25：公告/占位节点（剩余流量、套餐到期…）和坏链接（base64 断掉的 vmess →
    // 解析不出 server）也转不成 Clash 代理 —— 放进合集只会让「合集 116 条 / 测速 114」
    // 对不上，直接挡在门外。
    {
      const _p = parseNodes(u)[0];
      if (_p && (!_p.server || classifyNode(_p) !== 'real')) { fake.push(u); continue; }
    }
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
// 2026-12-25：合集里能真正转成 Clash 代理的节点数（坏链接/公告/占位不算）。
// 测速只测这些 —— 面板/清单标出「可测 N」，和测速报告的节点数就对得上了。
function bundleUsableCount(parsed) {
  // 2026-12-26：再加一道 clashProxyFromNode —— 合集下发/测速走的是本地 Clash 生成，
  // 转不出代理的节点（协议不支持等）测不到，不能算进「可测」。
  return (parsed || []).filter((n) => n && n.server && classifyNode(n) === 'real' && clashProxyFromNode(n)).length;
}
function bundleNodesOf(sub) {
  let list = parseNodes((sub.nodes || []).join('\n'));
  // 2026-12-25：nameUnify 合集 → 面板/节点清单也走统一名（和测速报告/导出/客户端同一套）。
  // 之前这里直接 parseNodes → 面板预览还是源站原名（新加坡·甲骨云-Hysteria2 / AWS-Argo-VLESS），
  // 和测速/导出的「🇸🇬 新加坡 Oracle hysteria2 01」对不上，地区分布也全落到 🌐。
  if (sub.nameUnify && list.length) {
    try { list = unifyNodeNames(list).nodes; } catch (e) { console.error('bundleNodesOf unify:', e?.message || e); }
  }
  return list.map((n, i) => ({ ...n, idx: i + 1 }));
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
  const usable = bundleUsableCount(parsed);
  const badN = Math.max(0, b.nodes.length - usable);
  const chips = bundleRegionChips(parsed);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: `📦 <b>${BUNDLE_TITLE}</b> · ${b.nodes.length} 个节点${badN ? `（可测 ${usable} · ${badN} 条坏链接/公告）` : ''}${chips ? `\n🌏 ${chips}` : ''}\n\n${body}\n\n<i>/delnode &lt;编号&gt; 移除单个 · /del 编号 删除整个合集</i>`,
  };
}

// 2026-12-27：地区分布小标签（🇭🇰14 🇯🇵13 …，取前 8 个地区）—— 合集面板 / 节点清单共用
function bundleRegionChips(parsed) {
  const dist = {};
  for (const n of parsed || []) {
    const r = n.region || regionOf(n.name);
    const k = r.key || 'other';
    dist[k] = (dist[k] || 0) + 1;
  }
  return Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([k, v]) => `${REGION_FLAG[k] || '🌐'}${v}`).join(' ');
}

// 📦 单节点合集面板（底部键盘「🧩 单节点合集」入口）
// 展示合集概况 + 快捷操作按钮（查看节点 / 整合小订阅 / 导出 / 删除）
function bundlePanelText(cid) {
  const b = bundleOf(cid);
  if (!b || !b.nodes || !b.nodes.length) {
    return {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `📦 <b>${BUNDLE_TITLE}</b>`,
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
  // 2026-12-25：合集条目里可能混着坏链接（base64 断掉的 vmess）和公告/占位节点 ——
  // 它们进不了 Clash 配置，测速只测能转出来的那些（116 条 → 测 114）。
  // 面板把「可测」标出来，数量就对得上了。
  const usable = bundleUsableCount(parsed);
  const badN = Math.max(0, b.nodes.length - usable);
  const countLine = badN
    ? `🔢 <b>${usable}</b> 个可测节点\n<i>合集共 ${b.nodes.length} 条 · ${badN} 条坏链接/公告无法转成代理</i>`
    : `🔢 <b>${b.nodes.length}</b> 个节点`;
  // 地区分布统计（2026-12-27 抽出 bundleRegionChips 与节点清单共用）
  const chips = bundleRegionChips(parsed);
  const preview = parsed.slice(0, 6).map(n => {
    const r = n.region || regionOf(n.name);
    return `${r.flag || '🌐'} ${esc(short(nodeLabel(n), 24))}`;
  }).join('\n');
  const page = b.code ? codeLink(b.code) : '';
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📦 <b>${BUNDLE_TITLE}</b>`,
      `<i>零散节点自动汇集 · 可独立导出</i>`,
      '',
      `<blockquote>${countLine}\n${chips ? `🌏 ${chips}\n` : ''}${preview}${parsed.length > 6 ? `\n<i>…另有 ${parsed.length - 6} 个</i>` : ''}</blockquote>`,
      '',
      page ? `🎯 选格式页\n<code>${esc(page)}</code>` : '',
    ].filter(Boolean).join('\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '📋 节点清单', callback_data: 'lf:list:nodes' }, { text: '🔗 取链接', callback_data: `link:${b.code || ''}` }],
      [{ text: '⚡ 延迟测试', callback_data: 'lf:list:bspeed' }, { text: '🔄 更新', callback_data: 'lf:list:bupdate' }],
      [{ text: '🧩 整合小订阅', callback_data: 'lf:list:merge' }, { text: '🗑 删除合集', callback_data: 'lf:list:delbundle' }],
      [{ text: '🔍 入口/出口测试', callback_data: `exitprobe:${b.code || ''}` }],
      [{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }],
    ] },
  };
}

// ⚡ 延迟测试选择器（底部键盘「延迟测试」入口）
// 只列出订阅供选择，用户点编号后仅对该订阅测延迟（不批量测所有）
function speedPickerText(cid) {
  const subs = subsOf(cid);
  if (!subs.length) return { parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' };
  // 延迟测试只有一种口径：手机（国内）网络实测，没有手机侧执行器就测不了
  if (!cnAvailable()) {
    return { parse_mode: 'HTML', disable_web_page_preview: true, text: CN_MISSING_TEXT };
  }
  // 只列前 8 个（当前页），带按钮选择
  const page = subs.slice(0, LIST_PAGE_SIZE);
  const rows = page.map((s, i) => {
    const f = s.flow || {};
    const st = subStatus(s);
    return `${st.e} <b>${i + 1}.</b> ${esc(short(subTitle(s), 20))} · <i>${liveNodeCount(s.name, s.nodes) || '?'} 节点</i>`;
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
      `📶 <b>延迟测试</b>`,
      `<i>选一个订阅开始延迟测试</i>`,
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
// 2026-11-15 修复三处：
//  ① 用户常带一句说明再粘正文（「订阅内容：\nxxxxx」），旧 ^...$ 整段匹配直接否掉；
//  ② urlsafe base64（- _）不被字符类接受；
//  ③ 纯长 ASCII（如 260 个 A）曾被当成订阅，解码后是乱码。
// 判定改为「字符类 + 解码后语义确认」：解出来要么含节点 scheme，要么含 Clash/Sing-box 结构键。
function b64LooksLikeConfig(cand) {
  try {
    const plain = Buffer.from(String(cand).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (!plain) return false;
    if (NODE_SCHEME_RX.test(plain)) return true;
    // Clash / Sing-box / v2ray 配置结构键（base64 包裹的 YAML/JSON）
    if (/["']?(proxies|proxy-groups|proxy-providers|outbounds|inbounds|server|settings)["']?\s*:/i.test(plain)) return true;
    if (/^\s*\{\s*["']?(version|log|dns)["']?\s*:/im.test(plain)) return true;
    return false;
  } catch { return false; }
}

function looksLikeB64Sub(text) {
  const t = String(text).trim();
  if (!t) return false;
  if (/^https?:\/\//i.test(t)) return false;
  // 整段就是 base64（含折行空白）
  if (/^[A-Za-z0-9+/=_-\s]{40,}$/.test(t)) {
    // 短段（<200）直接放行，交给 importLocal 兜底；长段必须解得出配置，防误判长 ASCII
    return t.length < 200 ? true : b64LooksLikeConfig(t);
  }
  // 带说明前缀：抓文本里的长 base64 段，逐段语义确认
  const cands = t.match(/[A-Za-z0-9+/=_-]{100,}/g);
  if (!cands) return false;
  return cands.some((c) => b64LooksLikeConfig(c));
}

// 2026-11-15：明文 Clash / Sing-box / v2ray 配置（YAML·JSON）此前进不了 importLocal ——
// 既不含节点 scheme 也不是 base64，handleMessage 直接落到「没识别到」。
// 判据只看结构键 + 节点字段，实测对中文句子、节点链接、订阅链接零误判。
function looksLikeConfigText(text) {
  const s = String(text || '');
  if (s.length < 40) return false;
  if (/^\s*[{\[]/.test(s)) {
    // JSON 配置：能 parse 且带节点容器键
    try {
      const o = JSON.parse(s);
      return !!(o && (o.proxies || o.outbounds || o.servers || o.proxy || o.nodes));
    } catch { return false; }
  }
  const hasSection = /(^|\n)\s*(proxies|proxy-groups|proxy-providers|outbounds|inbounds)\s*:/i.test(s);
  const hasNode = /(^|\n)\s*(-\s+)?(name|server|type|server_port|port)\s*:/i.test(s);
  return hasSection && hasNode;
}

function linkOf(sub, target) {
  // Sub-Store 转换下载链接(SEC-02b: 一律走本机 SS——/download/ 公网面已 444)
  const base = SS;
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
  // 2026-10-04 安全修复：Math.random 可预测 → crypto 随机
  // 2026-11-22 加固：8→12 字符（randomBytes 9 = 72bit 熵），旧 8 位码仍在 DB 可解析
  return randomBytes(9).toString('base64url');
}

async function makeShort(url) {
  let code = shortCode();
  DB.shorts[code] = { url, ts: Date.now() };
  persist();
  return code;
}

// ────────── 短码: 订阅/聚合 → 格式选择页 ──────────
function codeLink(code) { return `${SHORT_BASE}/g/${code}`; }

// ────────── 二维码导出 ──────────
// 支持的导出格式与 /d/{code}/{target} 一一对应。
// 只列出「扫码后客户端能直接用」的格式：远程订阅链接类。
// 从 TARGETS 动态生成，避免写死清单与选页格式不同步
const QR_TARGETS = new Set(TARGET_KEYS.map((k) => k.toLowerCase()));
const QR_ALIAS = new Map();
for (const k of TARGET_KEYS) {
  QR_ALIAS.set(k.toLowerCase(), k);
  for (const a of (TARGETS[k].aliases || [])) QR_ALIAS.set(String(a).toLowerCase().replace(/[\s_-]+/g, ''), k);
}

function qrLinkOf(code, target) {
  return `${PUBLIC_BASE}/d/${code}/${target}`;
}

function escAttr(v) {
  // 属性值里的转义：比正文多处理双引号与单引号
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function qrErrorPage(title, msg) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${escAttr(title)}</title><style>`
    + `body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;`
    + `background:#0f1115;color:#e6e8ee;font:15px/1.7 -apple-system,"PingFang SC",sans-serif;padding:32px;text-align:center}`
    + `.t{font-size:18px;font-weight:600;margin-bottom:8px}.m{color:#8b93a7;font-size:14px;max-width:360px}`
    + `</style></head><body><div class="t">${escAttr(title)}</div><div class="m">${escAttr(msg)}</div></body></html>`;
}

async function serveQrRoute(req, res, p, url) {
  const segs = p.split('/').filter(Boolean); // ['q', code, ...]
  const code = decodeURIComponent(segs[1] || '');
  if (!code) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('缺少订阅码');
    return true;
  }
  const entry = (DB.codes || {})[code];
  if (!entry) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(qrErrorPage('链接不存在', '该订阅码已失效，请在机器人里重新生成短链。'));
    return true;
  }

  const rest = segs.slice(2).join('/');
  // /q/{code}/{target}.png → 二维码图片
  const m = /^([a-z0-9_-]+)\.png$/i.exec(rest);
  if (m) {
    const target = m[1].toLowerCase();
    // 用别名表归一化：既接受 cmfa/clashmeta 这类写法，也还原成规范格式名
    const canon = QR_ALIAS.get(String(target).toLowerCase().replace(/[\s_-]+/g, '')) || null;
    if (!canon) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(qrErrorPage('不支持该格式', '没有找到「' + target + '」对应的二维码格式，请回到选页重新选择。'));
      return true;
    }
    const r = await qrPngBuffer(qrLinkOf(code, canon));
    if (!r.ok) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(r.error);
      return true;
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'cache-control': 'public, max-age=300',
      'content-length': r.buffer.length,
    });
    res.end(r.buffer);
    return true;
  }

  // /q/{code} → 中转页：大图 + 一键保存 + 当前格式切换
  const cur = QR_TARGETS.has(String(url.searchParams.get('t') || '').toLowerCase())
    ? String(url.searchParams.get('t')).toLowerCase() : 'clashmeta';
  const title = escAttr(entry.title || code);
  const tabs = [...QR_TARGETS].map((t) =>
    `<a class="t${t === cur ? ' on' : ''}" href="/q/${encodeURIComponent(code)}?t=${t}">${escAttr(t)}</a>`).join('');
  const img = `/q/${encodeURIComponent(code)}/${cur}.png`;
  const link = qrLinkOf(code, cur);

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} 二维码</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
background:#0f1115;color:#e6e8ee;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;padding:24px}
h1{font-size:17px;font-weight:600;margin:0 0 4px;text-align:center;word-break:break-all}
.sub{color:#8b93a7;font-size:13px;margin-bottom:18px}
.tabs{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:18px;max-width:420px}
.tabs a{padding:6px 13px;border-radius:999px;background:#1b1f29;color:#9aa3b8;text-decoration:none;font-size:13px;border:1px solid #262c3a}
.tabs a.on{background:#2b6cf6;border-color:#2b6cf6;color:#fff}
.card{background:#fff;padding:18px;border-radius:16px;box-shadow:0 8px 40px rgba(0,0,0,.45)}
.card img{display:block;width:min(78vw,320px);height:auto;image-rendering:pixelated}
.act{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap;justify-content:center}
.btn{padding:10px 20px;border-radius:11px;background:#2b6cf6;color:#fff;text-decoration:none;font-size:14px;font-weight:500}
.btn.ghost{background:#1b1f29;color:#c4cbdb;border:1px solid #262c3a}
.url{margin-top:16px;font-size:12px;color:#6b7488;word-break:break-all;max-width:420px;text-align:center}
</style></head><body>
<h1>${title}</h1>
<div class="sub">选择订阅格式，然后用客户端扫码导入</div>
<div class="tabs">${tabs}</div>
<div class="card"><img src="${img}" alt="订阅二维码" width="320" height="320"></div>
<div class="act">
  <a class="btn" href="${img}" download="${escAttr(code)}-${cur}.png">保存二维码</a>
  <a class="btn ghost" href="${escAttr(link)}">直接打开链接</a>
</div>
<div class="url">${escAttr(link)}</div>
</body></html>`;

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
  return true;
}

function taken(c) { return !!(DB.codes && DB.codes[c]) || !!(DB.shorts && DB.shorts[c]); }
function genCode() {
  let c = '';
  // 2026-11-22 加固：8→12 字符（randomBytes 9 = 72bit 熵），旧 8 位码查表兼容
  do { c = randomBytes(9).toString('base64url'); } while (taken(c));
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
    if (!srcUrl) {
      // local-import subscription: content lives in data.content (raw clash yaml)
      const localBody = String(info?.data?.content ?? info?.content ?? "");
      if (/^\s*proxies\s*:/m.test(localBody)) return sanitizePrivateTypes(localBody);
      return null;
    }
    const srcUa = info?.data?.ua || SUB_UA;
    const _got = await guardedFetchText(srcUrl, {
      headers: { 'user-agent': srcUa },
      timeoutMs: 30000,
    });
    if (!_got.res.ok) return null;
    let text = _got.text;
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
    if (ws['max-early-data'] != null) out.ed = ws['max-early-data'];
    if (ws['early-data-header-name']) out.eh = ws['early-data-header-name'];
  }
  if (net === 'grpc') {
    const grpc = node['grpc-opts'] || node.grpc_opts || {};
    const service = grpc['grpc-service-name'] || node.path;
    if (service) out.serviceName = service;
  }
  // 2026-10-25：h2/http 传输以前完全没处理 → 导出后 host/path 全空，客户端连不上。
  // Sub-Store 2026-10-24 修了同一个 bug（fix(vmess): keep all h2 hosts in the URI）。
  // 多 host 用逗号拼接（v2rayN/v2rayNG 认这个形式），只留第一个会丢 CDN 备用域名。
  if (net === 'h2' || net === 'http') {
    const h2 = node['h2-opts'] || node.h2_opts || node['http-opts'] || node.http_opts || {};
    let p = h2.path;
    if (Array.isArray(p)) p = p[0];
    if (p || node.path) out.path = p || node.path;
    let host = h2.host;
    if (Array.isArray(host)) host = host.filter(Boolean).join(',');
    if (host || node.host) out.host = host || node.host;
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
    const rk = realityKeys(node);
    const isReality = !!rk.pbk || String(node.tlsRaw || node.tls || '').toLowerCase() === 'reality';
    const security = isReality ? 'reality' : (node.tls || node.tlsRaw ? 'tls' : 'none');
    const params = {
      // 2026-10-25：同 clashProxyFromNode，encryption 白名单（none/mlkem*）
      encryption: (() => { const e = String(node.encryption || node.sec || 'none'); return (e === 'none' || e.startsWith('mlkem')) ? e : 'none'; })(),
      security,
      flow: node.flow,
      sni: node.servername || node.sni,
      fp: node['client-fingerprint'] || node.client_fingerprint,
      pbk: rk.pbk,
      sid: rk.sid,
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

  if (type === 'ssr') {
    // 2026-10-25：SSR 回写。以前只能靠原 share 字段，从 Clash 导入的
    // SSR 节点导出 Base64 时会被默默丢掉。
    const b64u = (v) => Buffer.from(String(v == null ? '' : v), 'utf8')
      .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const main = [
      server, String(port),
      node.protocol || 'origin',
      node.sec || node.cipher || 'aes-256-cfb',
      node.obfs || 'plain',
      b64u(node.password || ''),
    ].join(':');
    const qs = [];
    const op = node['obfs-param'] || node.obfs_param;
    const pp = node['protocol-param'] || node.protocol_param;
    if (op) qs.push('obfsparam=' + b64u(op));
    if (pp) qs.push('protoparam=' + b64u(pp));
    if (name) qs.push('remarks=' + b64u(name));
    if (node.group) qs.push('group=' + b64u(node.group));
    const payload = qs.length ? main + '/?' + qs.join('&') : main + '/';
    return 'ssr://' + b64u(payload);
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
    const rk = realityKeys(node);
    const params = {
      sni: node.sni || node.servername,
      insecure: node['skip-cert-verify'] || node.skipCertVerify ? 1 : null,
      // 2026-12-26：anytls 也有 reality 节点 —— 原来只写 sni/insecure，pbk/sid/fp 全丢，
      // 导出的 anytls:// 到客户端里 reality 参数没了（延迟测试/URI 导出同受此影响）。
      pbk: rk.pbk,
      sid: rk.sid,
      fp: node['client-fingerprint'] || node.client_fingerprint,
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

// 2026-12-26：单节点合集本地生成 Clash 正文（绕开 Sub-Store 的 ClashMeta 转换）。
// 实测 Sub-Store 的 ClashMeta producer 会把「anytls + reality(pbk/sid)」节点整条丢掉
// （合集 109 条只出 108 个 proxies，/download/<name>/ClashMeta 实测 proxies 少一条）：
// 于是 /d/ 下发、延迟测试、导出全都比合集少一条，面板写 109 个节点、测速却只测 108。
// 合集正文本来就在本地 sub.nodes，直接本地构建（clashYamlFromNodes 会保留 reality-opts，
// mihomo v1.19.31 `-t` 实测可载入）。
function localBundleClash(entry) {
  try {
    if (!entry || entry.kind !== 'sub') return '';
    const su = subOfEntry(entry);
    if (!su || !su.bundle || !Array.isArray(su.nodes) || !su.nodes.length) return '';
    const y = clashYamlFromNodes(parseNodes(su.nodes.join('\n')));
    return /^\s*proxies\s*:/m.test(y) ? y : '';
  } catch { return ''; }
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
  // 2026-12-26：单节点合集本地优先（Sub-Store 的 ClashMeta 转换会丢 anytls+reality 节点）
  let raw = localBundleClash(entry) || await rawClashFallback(entry);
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
        const _got = await guardedFetchText(srcUrl, {
          headers: { 'user-agent': srcUa },
          timeoutMs: 30000,
        });
        if (_got.res.ok) {
          const body = _got.text;
          uris = bodyToUris(body);
          if (uris.length) raw = body;
        }
      }
    } catch {}
  }
  if (!raw && !uris.length) return { raw: '', uris: [], nodes: [] };
  let nodes = raw ? parseNodes(raw) : parseNodes(uris.join('\n'));
  if (!uris.length) uris = nodes.map(uriFromNode).filter(Boolean);
  if (!uris.length) uris = urisFromClashText(raw);
  // 2026-12-18：nameUnify 订阅 → 节点名统一成「🇭🇰 香港 01」（导出给客户端的就是这套名字）
  {
    const _su = subOfEntry(entry);
    if (_su && _su.nameUnify && nodes.length) {
      const _u = unifyNodeNames(nodes);
      nodes = _u.nodes;
      uris = renameUrisByPairs(uris, _u.pairs);
    }
  }
  // 2026-10-29：排除名单（删除不可用）在下发链路生效 —— 之前名单只在聚合源收集时读，
  // 客户端实际拿到的订阅里节点一个没少。
  {
    const before = nodes.length;
    const kept = applyExcludes(entry.name, nodes);
    if (kept.length !== before) {
      const keepSet = new Set(kept.map((n) => `${n.server}:${n.port}|${String(n.name || '').trim()}`));
      const keptUris = uris.filter((u) => {
        const frag = String(u).split('#')[1];
        if (!frag) return true;
        let decoded = frag;
        try { decoded = decodeURIComponent(frag); } catch {}
        const hostport = String(u).replace(/^[a-z0-9+.-]+:\/\//i, '').split(/[?#/]/)[0];
        return keepSet.has(`${hostport.split('@').pop()}|${decoded.trim()}`);
      });
      uris = keptUris.length ? keptUris : kept.map(uriFromNode).filter(Boolean);
      nodes = kept;
      console.log('node-exclude: ' + entry.name + ' removed ' + (before - kept.length) + ' node(s)');
    }
  }
  // 订阅节点过滤（/nf）：在写缓存前剔除命中关键词的节点
  {
    const kwl = nodeFilterKeywords(entry.name).map((k) => k.toLowerCase());
    if (kwl.length) {
      const kb = nodes.length;
      nodes = nodes.filter((n) => !nameHitKw(n && n.name, kwl));
      uris = uris.filter((u) => !uriHitKw(u, kwl));
      if (nodes.length !== kb) console.log(`node-filter: ${entry.name} removed ${kb - nodes.length} node(s)`);
    }
  }
  // anytls 兼容开关：旧内核见到 anytls 会拒载整份配置（/anytls hide 关闭）
  {
    const atl = anytlsModeOf(entry.cid);
    if (atl === 'hide') {
      const before = nodes.length;
      const f = filterAnytls(nodes, uris, atl);
      nodes = f.nodes;
      uris = f.uris;
      if (nodes.length !== before) console.log('anytls-hide: ' + entry.name + ' removed ' + (before - nodes.length) + ' node(s)');
    }
  }
  // 路径映射（/path）：改名后再进缓存，客户端拿到的就是映射后的名字
  {
    const maps = pathMapsOf(entry.cid);
    if (maps.length) {
      nodes = mapNodesByPath(entry.cid, nodes);
      uris = uris.map((u) => renameUriFragment(u, maps));
    }
  }
  const value = {
    raw,
    nodes,
    uris,
  };
  if (cacheKey && (value.nodes.length || value.uris.length)) {
    rawNodeCache.set(cacheKey, { ts: Date.now(), value });
    capMap(rawNodeCache, RAW_NODE_CACHE_MAX);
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
        const _got = await guardedFetchText(srcUrl, {
          headers: { 'user-agent': srcUa },
          timeoutMs: 30000,
        });
        if (_got.res.ok) {
          const body = _got.text;
          let _p0 = parseNodes(body);
          let _pairs3 = null;
          const _su3 = subOfEntry(entry);
          if (_su3 && _su3.nameUnify && _p0.length) {
            const _u3 = unifyNodeNames(_p0);
            _p0 = _u3.nodes;
            _pairs3 = _u3.pairs;
          }
          const parsed = applyExcludes(entry.name, _p0);
          if (parsed.length) {
            let _uris3 = bodyToUris(body);
            if (!_uris3.length) _uris3 = parsed.map(uriFromNode).filter(Boolean);
            if (_pairs3) _uris3 = renameUrisByPairs(_uris3, _pairs3);
            fallback = { raw: body, nodes: parsed, uris: _uris3 };
            nodes = parsed;
          }
        }
      }
    } catch {}
  }
  if (!nodes.length) return null;
  const tkey = String(target || '').toLowerCase();
  // 2026-10-25：URI 要明文（同 buildLocalAggregateBody 的注释）
  if (tkey === 'uri') {
    const uris = fallback.uris;
    if (!uris.length) return null;
    return { body: uris.join('\n'), added: true, count: uris.length, dup: 0 };
  }
  if (tkey === 'v2ray' || tkey === 'v2' || tkey === 'v2rayn' || tkey === 'shadowrocket') {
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
// ── 固定出口候选（2026-10-11）──
// 用户需求：导入即用，出口固定，不按最低延迟自动切换。
// select 组默认选中第一项 → 把偏好节点排最前即「固定出口」。
// 候选优先级：
//   ① PINNED_NAME_HINTS —— 自建链路实测存活节点（2026-10-11 贵州移动串行实测：
//      HongKong-VMess 63ms · cf.haohan6.ccwu.cc-vless-TLS 229ms ·
//      cf.haohan6.ccwu.cc-trojan-TLS 241ms · US-HostPapa 240ms；
//      同批实测死亡勿再加回：Lightsail-Tokyo 系 / Tokyo-VLESS / Vlink-Hysteria2 / 洛杉矶双主力）
//   ② 名称启发式：IPLC/IEPL/专线/自建/Argo 优先，家宽/住宅次之
//   ③ 兜底 names[0]（保证组内永远有合法首选项）
// ★ 铁律：候选必须与本次渲染的 names 求交集 —— 引用不存在的节点会被内核
//   拒载整份配置（警示 #23 同族）。机场改名/删节点后候选自动降级，不会炸配置。
const PINNED_NAME_HINTS = [
  'HongKong-VMess',
  'cf.haohan6.ccwu.cc-vless-TLS',
  'cf.haohan6.ccwu.cc-trojan-TLS',
  'US-HostPapa',
];
const PINNED_PRIMARY_RE = /(自建|argo|argox|专线|iepl|iplc)/i;
const PINNED_SECONDARY_RE = /(家宽|住宅|resident)/i;
function pinnedExitNames(names, pref) {
  const list = Array.isArray(names) ? names : [];
  const set = new Set(list);
  const out = [];
  const push = (n) => {
    const s = String(n || '');
    if (!s || !set.has(s) || out.includes(s) || out.length >= 5) return;
    out.push(s);
  };
  for (const h of PINNED_NAME_HINTS) push(h);
  for (const p of (Array.isArray(pref) ? pref : [])) push(p);
  for (const n of list) { if (out.length >= 5) break; if (PINNED_PRIMARY_RE.test(n)) push(n); }
  if (out.length < 5) for (const n of list) { if (out.length >= 5) break; if (PINNED_SECONDARY_RE.test(n)) push(n); }
  if (!out.length && list.length) out.push(list[0]);
  return out;
}

// 2026-10-28：Clash proxies 段按「条目」切分，而不是逐行。
// 块状写法（- name: X 下面缩进 type/server/…）逐行处理时① 删占位节点只删掉 "- name:" 一行，
// 剩下字段造成缩进错误整份配置解析失败；② 后续所有缩进行被丢弃，节点成空壳。
// 条目 = 从 "- " 行开始，到下一个同级 "- " 行或段尾；空行归入前一个条目。
function clashSectionBounds(text) {
  const m = text.match(/^proxies\s*:/m);
  if (!m) return null;
  const headEnd = m.index + m[0].length;
  const after = text.slice(headEnd);
  const cut = after.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
  const secEnd = cut > 0 ? headEnd + cut : text.length;
  return { headEnd, secEnd, section: text.slice(headEnd, secEnd), tail: text.slice(secEnd) };
}
function clashItems(section) {
  const items = [];
  let cur = null;
  for (const line of String(section || '').split('\n')) {
    if (/^\s*-\s/.test(line)) {
      if (cur) items.push(cur);
      cur = [line];
    } else if (cur) {
      cur.push(line);
    } else if (line.trim()) {
      items.push([line]);
    }
  }
  if (cur) items.push(cur);
  return items;
}
// 从块状条目正文（- 之后到下一个条目之前）取某个键的值；只看第一层缩进
function blockKey(bodyText, key) {
  const re = new RegExp(`^\\s{2,}(?:-\\s*)?${key}\\s*:\\s*(.*)$`, 'm');
  const mm = String(bodyText || '').match(re);
  return mm ? mm[1] : '';
}
function clashItemName(lines) {
  const first = String(lines[0] || '').trim().replace(/^-\s*/, '');
  if (first.startsWith('{')) return flowEntryName(first);
  // name 可能只在某一行出现，按第一层的 name: 取，值做 YAML 标量解码（含转义双引号）
  for (const raw of lines) {
    const mm = String(raw).match(/^\s*(?:-\s*)?name\s*:\s*(.*)$/);
    if (mm) return decodeYamlScalar(mm[1]);
  }
  return '';
}

// YAML 标量解码：双引号串按 JSON 转义解；单引号串里 '' 表示一个 '；裸值原样
function decodeYamlScalar(v) {
  const s = String(v ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s.startsWith('"')) {
    // 未闭合（被截断）时尽量解出内容
    try { return JSON.parse(s + '"'); } catch { return s.slice(1); }
  }
  return s;
}

function completeClashConfig(text, opts = {}) {
  text = String(text || '').replace(/\r\n?/g, '\n');
  if (!isClashBody(text)) return { body: text, added: false, dup: 0 };
  const bounds = clashSectionBounds(text);
  if (!bounds) return { body: text, added: false, dup: 0 };
  const { section, tail } = bounds;

  const used = new Map();
  const names = [];
  let dup = 0;
  const newSection = clashItems(section).map((lines) => {
    const line = lines[0];
    const t = line.trim();
    if (!t.startsWith('-')) return lines.join('\n');
    const raw = clashItemName(lines);
    const body = t.replace(/^-\s*/, '');
    const nm = cleanName(raw);
    if (!nm) return lines.join('\n');
    if (isPlaceholderNode(nm)) return null;
    // 名字要回写的两种情况：
    //  1) 原名含零宽字符 → 策略组引用清洗后的名字，节点却是原名，Clash 报 not found 拒载
    //  2) 重名 → Clash fatal "duplicate name"
    // 后缀要避开已占用的名字（订阅本来就有「A #2」时，第二个 A 不能再叫 A #2）
    let nn = nm;
    const isDupName = used.has(nm);
    if (nm !== raw || isDupName) {
      if (!isDupName) nn = nm;
      else {
        let i = 2;
        while (used.has(`${nm} #${i}`)) i++;
        nn = `${nm} #${i}`;
      }
    }
    // dup 统计：名字被清洗过，或与前面节点重名，都算一次改名
    if (nm !== raw || isDupName) dup++;
    used.set(nm, (used.get(nm) || 0) + 1);
    if (nn !== nm) used.set(nn, (used.get(nn) || 0) + 1);
    names.push(nn);
    if (nn === nm && !body.startsWith('{')) return lines.join('\n');
    if (body.startsWith('{')) {
      // flow 写法：name:"X"（冒号后无空格）在 YAML 流式映射里是歧义写法，顺带补空格
      const fixed = flowRewriteName(body, nn);
      if (fixed === body) return lines.join('\n');
      return lines.map((l, i) => (i === 0 ? l.replace(body, () => fixed) : l)).join('\n');
    }
    // 块状：name 可能在第一条以外的行，改命中的那一行，保留缩进
    let hit = false;
    return lines.map((l) => {
      if (hit) return l;
      const mm = l.match(/^(\s*(?:-\s*)?name\s*:\s*)(.*)$/);
      if (!mm) return l;
      hit = true;
      return mm[1] + JSON.stringify(nn);
    }).join('\n');
  }).filter((x) => x !== null).join('\n');

  // 没有任何节点时不做补全（避免生成空策略组）
  if (!names.length) return { body: text, added: false, dup: 0 };
  const q = (s) => JSON.stringify(String(s));
  // headEnd 落在 "proxies:" 之后，newSection 以换行开头，这里保留它
  // 段前原文单独留一份：dedupeClashProxies 会用 headEnd 重新切片，不能复用这一行
  // 段前原文 = "proxies:" 这七个字符本身（headEnd 落在冒号之后）
  // newSection 以行开头、不带前导换行，这里补一个；拼接时绝不能直接字面相加
  const prefix = text.slice(0, bounds.headEnd);
  const out = [prefix + '\n' + newSection.replace(/^\n/, '')];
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
  // 固定出口排最前（默认选中，不自动切换，2026-10-11 用户需求）；
  // 自动/延迟最低/地区组保留在后面，客户端里仍可一键切换（行为不回退）。
  outLines.push('  - name: 🚀 节点选择');
  outLines.push('    type: select');
  outLines.push('    proxies:');
  const pinned = pinnedExitNames(names, opts.pinned);
  const pinnedSet = new Set(pinned);
  for (const p of pinned) outLines.push(`      - ${q(p)}`);
  outLines.push('      - ♻️ 自动选择');
  if (hasRegions) outLines.push('      - ⚡ 延迟最低');
  for (const rn of regionNames) outLines.push(`      - ${rn}`);
  outLines.push('      - DIRECT');
  // [2026-11-26 用户需求] 地区组之后追加全部节点，方便在「节点选择」里逐个手选。
  // 顺序：固定出口 -> 自动/延迟/地区组 -> DIRECT -> 全部节点（去重且不含固定出口）。
  const _seenNs = new Set(pinnedSet);
  for (const n of names) {
    if (_seenNs.has(n)) continue;
    _seenNs.add(n);
    outLines.push(`      - ${q(n)}`);
  }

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

  // 2026-10-28：源站配置自带 mode:/dns:/rules: 时不能重复写顶层键。
  // go-yaml v3（mihomo）遇到重复键直接报 `mapping key already defined`，整份配置拒载。
  let headLines = dnsHead.split('\n');
  if (/^\s*mode\s*:/m.test(tail)) headLines = headLines.filter((l) => !/^mode\s*:/.test(l));
  if (/^\s*log-level\s*:/m.test(tail)) headLines = headLines.filter((l) => !/^log-level\s*:/.test(l));
  if (/^\s*dns\s*:/m.test(tail)) {
    const cutDns = headLines.findIndex((l) => /^dns\s*:/.test(l));
    if (cutDns >= 0) headLines = headLines.slice(0, cutDns);
  }
  const head = headLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
  let rest = tail ? tail.replace(/^\n+/, '') : '';
  // 生成的 GEOIP/MATCH 规则合并进已有 rules 段，而不是再写一个 rules:
  if (/^\s*rules\s*:/m.test(rest)) {
    const idx = outLines.lastIndexOf('rules:');
    if (idx >= 0) outLines.splice(idx, outLines.length - idx);
    rest = rest.replace(/^(\s*rules\s*:)([^\n]*)\n?/m, (s, a, b) => `${a}${b}\n`);
  }
  // 2026-10-28：headEnd 是相对「原 proxies 段前文本」的偏移，必须用保存的原文重新拼，
  // 以前依赖 out[0] 这个巧合，长度一变（新增行、剔除节点）就切错位置。
  const seg = newSection.replace(/^\n+/, '').replace(/\s+$/, '');
  const body2 = head + prefix + '\n' + seg + '\n' + outLines.join('\n') + '\n' + rest;
  return { body: body2, added: true, count: names.length, dup };
}

// 聚合订阅本机去重：Sub-Store 的 Script Operator 在当前 Node 部署中不可用，
// 所以由本机在最终 Clash 配置上按节点指纹去重（相同协议/地址/端口/凭据/传输参数视为同一节点）。
function dedupeClashProxies(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const bounds = clashSectionBounds(src);
  if (!bounds) return { body: src, removed: 0 };
  const { section, tail } = bounds;
  const kept = [];
  const seen = new Set();
  let removed = 0;

  // 按条目而不是逐行处理：块状节点（- name: X 换行缩进 server/type/…）逐行时
  // 只会留下第一行名字行，其余字段全丢，聚合配置直接坏掉。
  for (const lines of clashItems(section)) {
    const first = String(lines[0] || '').trim();
    if (!first.startsWith('-')) { kept.push(lines.join('\n')); continue; }
    const itemText = lines.join('\n');
    const body = first.replace(/^-\s*/, '');
    let node = null;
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
    } else {
      // 块状写法：从缩进行里取键值
      const key = (k) => yval(blockKey(itemText, k) || '');
      const nm = clashItemName(lines);
      node = {
        name: nm, type: key('type'), server: key('server'), port: key('port'),
        uuid: key('uuid'), password: key('password'), cipher: key('cipher'),
        psk: key('psk'), network: key('network'), path: key('path'),
        sni: key('sni') || key('servername'),
      };
      if (!node.type && !node.server) node = null;
    }
    if (!node) { kept.push(itemText); continue; }
    if (placeholderHost(node.server) || PLACEHOLDER_NAME_RE.test(cleanName(node.name || clashItemName(lines)))) {
      removed++;
      continue;
    }
    const fingerprint = proxyFingerprint(node);
    if (fingerprint && seen.has(fingerprint)) { removed++; continue; }
    if (fingerprint) seen.add(fingerprint);
    kept.push(itemText);
  }
  const prefix = src.slice(0, bounds.headEnd);
  const seg = kept.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  return { body: prefix + '\n' + seg + tail, removed };
}

// 去重指纹：同一协议/地址/端口/凭据/传输参数视为同一节点。
// 2026-10-28：把 TLS 与传输层的关键参数一并纳入，否则「同地址同密码、只有 REALITY
// public-key / 加密套件不同」的两个节点会被误判重复，聚合时被删掉一个。
function proxyFingerprint(node) {
  if (!node || typeof node !== 'object') return '';
  const low = (v) => String(v || '').trim().toLowerCase();
  const cred = node.uuid || node.password || node.psk || node.privateKey || '';
  const tlsKey = low(node.realityPublicKey || node.publicKey || node['public-key']);
  const k = [
    low(node.type), low(node.server), String(node.port || ''),
    low(cred), low(node.cipher), low(node.alterId ?? node.alterid ?? ''),
    low(node.network), low(node.path), low(node.host), low(node.sni || node.servername),
    low(node['reality-opts']?.publicKey || tlsKey),
    low(node.encryption), low(node.flow),
    node.tls === true || node.tls === 'true' ? 'tls' : '',
    low(node['client-fingerprint']),
  ];
  // 全空说明解析失败，不参与去重（宁可保留也不误删）
  if (!k.slice(0, 3).join('')) return '';
  return k.join('|');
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
  // 2026-10-25：vless 的 encryption 必须进身份。`none` 与 `mlkem768x25519plus`
  // 是两种不同握手，但旧 key 不含它 —— 同 server+uuid 的两个变体会被判重复，
  // 后一个（通常是 mlkem）被静默丢掉。只对 vless 取，避免污染其他协议的 key。
  const enc = String(type).toLowerCase() === 'vless'
    ? String(obj.encryption || obj.sec || '').toLowerCase()
    : '';
  return [type, server, port, secret, network, path, tls, enc].join('|').toLowerCase();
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
// 订阅域名规则的目标出口（2026-12-25）：不再写死 DIRECT。
// 用户本地直连 Cloudflare 443 被 TLS 重置时（浏览器 ERR_CONNECTION_CLOSED、Clash Verge 导入 tls handshake eof），
// 写死 DIRECT 会让订阅链接在浏览器和客户端里都打不开。改成跟随配置里 MATCH 的出口（代理组），
// 没有 MATCH 或 MATCH 本身就是 DIRECT 时才退回 DIRECT。
function subHostRule(text, host) {
  const src = String(text || '');
  // MATCH 的策略名可能带空格（如「🐟 漏网之鱼」），必须取到行尾
  const m = /^\s*-\s*MATCH\s*,\s*([^\n#]+?)\s*$/m.exec(src);
  if (m && m[1] && m[1].trim() !== 'DIRECT') return `DOMAIN,${host},${m[1].trim()}`;
  // 没有 MATCH 行时退回主选择组；连主组都没有才用 DIRECT
  const g = /^\s*-\s*name:\s*🚀 节点选择\s*$/m.exec(src);
  if (g) return `DOMAIN,${host},🚀 节点选择`;
  return `DOMAIN,${host},DIRECT`;
}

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
    const hostRule = host ? subHostRule(text, host) : '';
    const directLine = (hostRule && !text.includes(hostRule)) ? `  - ${hostRule}` : '';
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
  invalidateSubSettings(cid);
  DB.adblock = DB.adblock || {};
  // 显式记录 'off'（而不是删除键），这样用户主动关闭后不会被默认值重新打开
  DB.adblock[String(cid)] = (mode === 'full' || mode === 'lite') ? mode : 'off';
  persist();
}

// anytls 兼容开关：keep（默认，保留）/ hide（剔除）
// anytls 需要 sing-box 1.12+ 或较新的 mihomo。旧内核遇到 type: anytls 会
// 直接报 "unknown outbound type: anytls" 并拒载 **整份配置**（不是一个节点
// 失效，是整条订阅导入失败）—— 与 Python bot 的 /anytls 开关同一口径。
function anytlsModeOf(cid) {
  const m = DB.anytls?.[String(cid)];
  return m === 'hide' ? 'hide' : 'keep';
}
function setAnytlsMode(cid, mode) {
  invalidateSubSettings(cid);
  DB.anytls = DB.anytls || {};
  DB.anytls[String(cid)] = mode === 'hide' ? 'hide' : 'keep';
  persist();
}
function isAnytlsNode(n) {
  return String(n && n.type || '').toLowerCase() === 'anytls';
}
// 同时过滤 nodes 与 uris，保持两者数量一致（uris 用来生成 base64 / V2Ray 输出，
// 只过滤 nodes 会导致同一个订阅在不同格式里节点数不同）。
function filterAnytls(nodes, uris, mode) {
  if (mode !== 'hide') return { nodes, uris };
  const kept = (nodes || []).filter((n) => !isAnytlsNode(n));
  if (kept.length === (nodes || []).length) return { nodes: nodes || [], uris: uris || [] };
  const keepKey = new Set(kept.map((n) => `${n.server}:${n.port}|${String(n.name || '').trim()}`));
  const keptUris = (uris || []).filter((u) => {
    const s = String(u);
    if (!/^anytls:\/\//i.test(s)) {
      const frag = s.split('#')[1];
      if (!frag) return true;
      let decoded = frag;
      try { decoded = decodeURIComponent(frag); } catch {}
      const hostport = s.replace(/^[a-z0-9+.-]+:\/\//i, '').split(/[?#/]/)[0];
      return keepKey.has(`${hostport.split('@').pop()}|${decoded.trim()}`);
    }
    return false;
  });
  return { nodes: kept, uris: keptUris };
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
const SCANNER_UA_HINTS = [
  'sqlmap', 'nikto', 'nuclei', 'masscan', 'zgrab', 'nmap', 'python-requests',
  'python-urllib', 'aiohttp', 'libwww-perl', 'censys', 'shodan', 'acunetix',
  'netsparker', 'dirbuster', 'gobuster', 'ffuf', 'wfuzz', 'whatweb', 'wpscan',
];
function isScannerUa(ua) {
  const u = String(ua || '').toLowerCase();
  if (!u) return true;
  return SCANNER_UA_HINTS.some((h) => u.includes(h));
}
// 只有真实浏览器（Mozilla 且不是扫描器）才给中文说明页；扫描器继续吃纯文本 403
function isBrowserUa(ua) {
  const u = String(ua || '').toLowerCase();
  return u.includes('mozilla/') && !isScannerUa(ua);
}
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
// 取真实客户端 IP（走 CDN 时用转发头）
// 2026-10-25 安全修复：不能信 X-Forwarded-For 的第一段，也不能信
// CF-Connecting-IP / X-Real-IP。实测（nginx -T + 线上验证）：
//   · nginx 用 $proxy_add_x_forwarded_for → 客户端自带的 XFF 被拼在最前面，
//     所以 XFF[0] 完全可控，旧代码用它做 IP 绑定 = 伪造头直接绕过；
//   · sub4 的 location / 没有 proxy_set_header X-Real-IP，也没清
//     CF-Connecting-IP → 客户端伪造的这两个头会原样透传到后端。
// 唯一可靠的信号是 XFF 的最后一段：那是 nginx 自己追加的 $remote_addr
// （全局 real_ip_header CF-Connecting-IP + set_real_ip_from 已把 CF 边缘
// IP 还原成真实客户端 IP）。信任顺序：
//   XFF 末段 → X-Real-IP → CF-Connecting-IP → socket 地址
function clientIp(req) {
  const h = req.headers || {};
  const xff = String(h['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (xff.length) return xff[xff.length - 1];
  const real = String(h['x-real-ip'] || '').split(',')[0].trim();
  if (real) return real;
  const cf = String(h['cf-connecting-ip'] || '').split(',')[0].trim();
  if (cf) return cf;
  return req.socket?.remoteAddress || '';
}

// 2026-10-28：探测页 /p/{code} 专用限速（单个 IP 12/分钟，全局 120/分钟），
// 与订阅下载的 rateLimited 分开计数，避免互相干扰。
const PROBE_RATE_MAX = Number(process.env.PROBE_RATE_MAX || 12);
const PROBE_RATE_TOTAL = Number(process.env.PROBE_RATE_TOTAL || 120);
const probeBuckets = new Map();
let probeTotalBucket = [];
function probeRateHit(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  const arr = (probeBuckets.get(key) || []).filter((t) => now - t < RATE_WINDOW);
  arr.push(now);
  probeBuckets.set(key, arr);
  probeTotalBucket = probeTotalBucket.filter((t) => now - t < RATE_WINDOW);
  probeTotalBucket.push(now);
  if (probeBuckets.size > 5000) {
    for (const [k, v] of probeBuckets) if (!v.length || now - v[v.length - 1] > RATE_WINDOW) probeBuckets.delete(k);
  }
  return arr.length > PROBE_RATE_MAX || probeTotalBucket.length > PROBE_RATE_TOTAL;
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
  dbStats.downloads++;
  // 关键：这里曾经是 persist()。下载是最高频的写触发点，而每次全量重写要
  // 400ms 左右（16MB 序列化 + fsync），会把 poll 与 HTTP 一起顶住。
  persistLazy();
}
function accessLogOf(cid) { return DB.access?.[String(cid)] || []; }

// 主检查：返回 null=放行，否则 {code, msg}
const SUB_HELP_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>订阅链接说明</title>
<style>body{font:15px/1.75 system-ui,-apple-system,"PingFang SC",sans-serif;max-width:560px;margin:11vh auto;padding:0 22px;color:#222}
h2{font-size:20px;margin:0 0 14px}p{color:#555;margin:0 0 12px}ol{color:#444;padding-left:22px}li{margin:6px 0}
.tip{background:#f8f9fa;border-left:3px solid #4a90d9;padding:12px 14px;border-radius:0 6px 6px 0;color:#444;font-size:14px}</style></head>
<body><h2>✅ 链接正常，请用客户端导入</h2>
<p>这个地址是<b>订阅链接</b>，只给代理客户端读取，浏览器直接打开会被拦截（防止被扫描器抓取节点）。</p>
<div class="tip">你的链接没有坏，节点也在正常更新。把完整链接复制到下面任意一个客户端即可：</div>
<ol><li>Clash Verge / Clash Meta / Mihomo Party</li><li>v2rayN / v2rayNG / NekoBox</li><li>Shadowrocket / Stash / Surge / Loon / Quantumult X</li><li>sing-box / Hiddify / Karing</li></ol>
<p style="margin-top:16px;color:#888;font-size:13px">导入方式：客户端里选「订阅 / 配置 → 从链接导入」，粘贴链接后更新。</p>
</body></html>`;

// [2026-11-28 P1#8] 频率限制默认开启：代码层兜底，不再单纯依赖 nginx limit_req。
// DB 里显式配置过（boolean）则尊重用户选择；从未配置过默认 true。
function rateLimitOf(cid) {
  const lock = ipLockOf(cid);
  return lock && typeof lock.rateLimit === "boolean" ? lock.rateLimit : true;
}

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
    // 真浏览器导航（Sec-Fetch 三件套齐备）放行：链接在浏览器里能正常打开；
    // 扫描器/脚本伪造 UA 也拿不到，因为它们不带这些头。
    const navMode = String(req.headers?.['sec-fetch-mode'] || '').toLowerCase();
    const navDest = String(req.headers?.['sec-fetch-dest'] || '').toLowerCase();
    const navAccept = String(req.headers?.['accept'] || '').toLowerCase();
    const browserNav = navMode === 'navigate' && navDest === 'document' && navAccept.includes('text/html');
    if (!browserNav) {
      return { code: 403, msg: isBrowserUa(ua) ? 'browser view' : 'unsupported client' };
    }
  }
  // ② IP 绑定（默认关）：硬拒绝放最前，被拒的请求不消耗限速配额
  //    （rateLimited 只对通过检查的请求入桶，与 logAccess 只记成功请求一致）
  if (lock.on) {
    if (!lock.ip) {
      setIpLock(cid, { ...lock, ip, at: Date.now() });
    } else if (lock.ip !== ip) {
      return { code: 403, msg: 'ip locked' };
    }
  }
  // ③ 频率限制（[2026-11-28 P1#8] 默认开，见 rateLimitOf）
  if (rateLimitOf(cid) && rateLimited(`sub:${entry.code}`)) {
    return { code: 429, msg: 'too many requests' };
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
      [{ text: `${rateLimitOf(cid) ? '关闭' : '开启'} 频率限制`, callback_data: 'lk:rate' },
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
      `<b>频率限制</b>　${on(rateLimitOf(cid))}`,
      `<i>单订阅每分钟 ${RATE_MAX} 次上限</i>`,
      '',
      '<b>最近访问</b>',
      recent.length ? recent.join('\n') : '<i>暂无记录</i>',
      '',
      `<i>频率限制默认开启（单订阅每分钟 ${RATE_MAX} 次）；IP 绑定与 UA 检查默认关闭</i>`,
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
  // 2026-10-25：12 个细分类目（流媒体/游戏/大厂）。命名规则与旧组一致，
  // 由本进程的 /rules/ 端点按 claudeKind 回源到 blackmatrix7 / meta-rules-dat / lonecale。
  netflix:   { clash: 'route-netflix.yaml',   singbox: 'route-netflix.json',   legacy: 'route-netflix.list',   egern: 'route-netflix.yaml' },
  youtube:   { clash: 'route-youtube.yaml',   singbox: 'route-youtube.json',   legacy: 'route-youtube.list',   egern: 'route-youtube.yaml' },
  disney:    { clash: 'route-disney.yaml',    singbox: 'route-disney.json',    legacy: 'route-disney.list',    egern: 'route-disney.yaml' },
  spotify:   { clash: 'route-spotify.yaml',   singbox: 'route-spotify.json',   legacy: 'route-spotify.list',   egern: 'route-spotify.yaml' },
  bilibili:  { clash: 'route-bilibili.yaml',  singbox: 'route-bilibili.json',  legacy: 'route-bilibili.list',  egern: 'route-bilibili.yaml' },
  steam:     { clash: 'route-steam.yaml',     singbox: 'route-steam.json',     legacy: 'route-steam.list',     egern: 'route-steam.yaml' },
  epic:      { clash: 'route-epic.yaml',      singbox: 'route-epic.json',      legacy: 'route-epic.list',      egern: 'route-epic.yaml' },
  microsoft: { clash: 'route-microsoft.yaml', singbox: 'route-microsoft.json', legacy: 'route-microsoft.list', egern: 'route-microsoft.yaml' },
  apple:     { clash: 'route-apple.yaml',     singbox: 'route-apple.json',     legacy: 'route-apple.list',     egern: 'route-apple.yaml' },
  paypal:    { clash: 'route-paypal.yaml',    singbox: 'route-paypal.json',    legacy: 'route-paypal.list',    egern: 'route-paypal.yaml' },
  tiktok:    { clash: 'route-tiktok.yaml',    singbox: 'route-tiktok.json',    legacy: 'route-tiktok.list',    egern: 'route-tiktok.yaml' },
  openai:    { clash: 'route-openai.yaml',    singbox: 'route-openai.json',    legacy: 'route-openai.list',    egern: 'route-openai.yaml' },
};

// 2026-10-25：新 12 组的上游地址（/rules/ 端点回源用）。
// 与 py 端 routing_ext.ROUTE_GROUPS 的 upstream 保持一致：
//   clash/surge/loon/qx → blackmatrix7
//   singbox            → MetaCubeX geosite json
//   egern              → lonecale/Rules
const BM7_RULE = 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule';
const GEOSITE_RULE = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite';
const LONE_RULE = 'https://raw.githubusercontent.com/lonecale/Rules/main/Egern/Rules';
const PINNED_ROUTE_UPSTREAM = {
  netflix:   { bm7: 'Netflix',   geo: 'netflix' },
  youtube:   { bm7: 'YouTube',   geo: 'youtube' },
  disney:    { bm7: 'Disney',    geo: 'disney' },
  spotify:   { bm7: 'Spotify',   geo: 'spotify' },
  bilibili:  { bm7: 'BiliBili',  geo: 'bilibili' },
  steam:     { bm7: 'Steam',     geo: 'steam' },
  epic:      { bm7: 'Epic',      geo: null },
  microsoft: { bm7: 'Microsoft', geo: 'microsoft' },
  apple:     { bm7: 'Apple',     geo: 'apple' },
  paypal:    { bm7: 'PayPal',    geo: 'paypal' },
  tiktok:    { bm7: 'TikTok',    geo: 'tiktok' },
  openai:    { bm7: 'OpenAI',    geo: 'openai' },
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
  // [2026-11-26] 规则集必须走 PUBLIC_BASE(sub4)：主域 haohannb.cc.cd 的 /rules/
  // 在部分移动网络会被中断，Clash 拉不到规则集 -> 分流组为空。sub4 已补 /rules/ 反代。
  const base = PUBLIC_BASE || SHORT_BASE || '';
  if (!base) return routeUpstreamUrl(group, target);
  const name = files[kind] || files.legacy;
  return `${base}/rules/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`;
}
// 上游真实地址（/rules/ 回源、排障用）
function routeUpstreamUrl(group, target) {
  const kind = routeKindOf(target || 'clash');
  if (!kind) return '';
  // 2026-10-25：新增的 12 组不在 ROUTE_GROUPS（那是硬编码 6 组表），
  // 走 PINNED_ROUTE_UPSTREAM 映射到 blackmatrix7 / meta-rules-dat / lonecale。
  const pin = PINNED_ROUTE_UPSTREAM[group];
  if (pin) {
    if (kind === 'singbox') {
      return pin.geo ? `${GEOSITE_RULE}/${pin.geo}.json` : `${BM7_RULE}/Clash/${pin.bm7}/${pin.bm7}.yaml`;
    }
    if (kind === 'egern') return `${LONE_RULE}/${pin.bm7}.yaml`;
    if (kind === 'surge') return `${BM7_RULE}/Surge/${pin.bm7}/${pin.bm7}.list`;
    if (kind === 'loon') return `${BM7_RULE}/Loon/${pin.bm7}/${pin.bm7}.list`;
    if (kind === 'qx') return `${BM7_RULE}/QuantumultX/${pin.bm7}/${pin.bm7}.list`;
    return `${BM7_RULE}/Clash/${pin.bm7}/${pin.bm7}.yaml`;
  }
  const g = ROUTE_GROUPS[group];
  if (!g) return '';
  return (g.upstream || {})[kind] || '';
}

// 分流开关：默认开（未设置过的用户走 on）
// 已显式设过 off 的仍保持 off（这里只决定「从未设置」时的默认值）
function routeModeOf(cid) {
  const v = DB.routing?.[String(cid)];
  return v === 'off' ? 'off' : 'on';
}
function setRouteMode(cid, mode) {
  invalidateSubSettings(cid);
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
  if (host) ruleLines.push(`  - ${subHostRule(text, host)}`);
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
function isPlaceholderNode(name) {
  return classifyNode({ name }) !== 'real';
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
  // SEC-02b: base 一律本机 SS。内部 producer fetch 与 302 代理都走 127.0.0.1，
  // sub4 /download/ 公网已 444，绝不能再回公网。
  const base = SS;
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
  // 2026-11-08：原来用 SHORT_BASE，导致 /s/{code} 的第一跳落在 subs-bot
  // 域名上（那边没有 /s/ 路由 -> 404）。改用本 bot 自己的公网域名。
  return `${CLIENT_BASE}/d/${encodeURIComponent(code)}/${encodeURIComponent(target)}`;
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
// 按花括号配平截断到第一个完整 JSON 对象，剥离其后的名称/二进制残片
function trimJsonTail(str) {
  const start = str.indexOf('{');
  if (start < 0) {
    // 2026-11-15 修复（拉取不到节点 / 只认 1 个节点）：
    // base64 订阅解码出来的是「多行 URI 列表」，行分隔符 \r \n 落在 \u0000-\u001f 区间里，
    // 旧逻辑把它当"乱码尾巴"整段截断 → 只剩第一行 → parseNodes 认为订阅只有 1 个节点
    // → 小于 SMALL_LIMIT(5) → 被错误并入【单节点合集】，用户感觉"订阅根本没拉取到"。
    // 只截断真正的坏字符（含 \uFFFD 乱码），保留 \t(09) \n(0A) \r(0D)。
    const i = str.search(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/);
    return i < 0 ? str : str.slice(0, i);
  }
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { if (inStr) esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return str.slice(start);
}
function b64dec(s, needUri = true) {
  try {
    // 修复：vmess 的 base64 体后可能跟着 #名称（含 URL 编码），必须先剥离，
    // 否则 # 会被当作 base64 垃圾字符，导致整个节点静默解码失败。
    let raw = String(s);
    const h = raw.indexOf('#');
    if (h >= 0) raw = raw.slice(0, h);
    let t = raw.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
    // 修复：截断到合法 base64 字符，防止尾部粘带的加密流残片污染解码
    t = t.replace(/[^A-Za-z0-9+/=]/g, '');
    const eq = t.indexOf('=');
    if (eq >= 0) t = t.slice(0, eq + 1) + t.slice(eq + 1).replace(/=/g, '');
    while (t.length % 4) t += '=';
    // 2026-11-15：部分机场给的是 urlsafe base64（- _），Buffer 遇非法字符会截断，
    // 表现为「整包订阅解出 0 条」。先归一成标准表。
    if (/[-_]/.test(t)) t = t.replace(/-/g, '+').replace(/_/g, '/');
    const d = Buffer.from(t, 'base64').toString('utf8');
    // 修复：先按花括号配平截断到第一个完整 JSON，再判断乱码，
    // 否则尾部粘带的加密流残片（含 U+FFFD）会让整个节点被误判为坏。
    const trimmed = trimJsonTail(d);
    if (/[\uFFFD]/.test(trimmed)) return '';
    return needUri ? (/:\/\//.test(trimmed) ? trimmed : '') : trimmed;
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
  // 2026-12-20：名字里没写地区、用服务商缓存 countryCode 兜底时会用到
  LV: '🇱🇻', EE: '🇪🇪', LT: '🇱🇹', BG: '🇧🇬', SK: '🇸🇰', SI: '🇸🇮', IS: '🇮🇸',
  LU: '🇱🇺', CO: '🇨🇴', KG: '🇰🇬', MD: '🇲🇩', VE: '🇻🇪', CY: '🇨🇾', UZ: '🇺🇿',
  ME: '🇲🇪', AM: '🇦🇲', TJ: '🇹🇯', GT: '🇬🇹', CM: '🇨🇲', PE: '🇵🇪', EC: '🇪🇨',
  KE: '🇰🇪', KP: '🇰🇵', IR: '🇮🇷', NE: '🇳🇪', RS: '🇷🇸', NG: '🇳🇬', AL: '🇦🇱',
  LY: '🇱🇾', CR: '🇨🇷',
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
  LV: '拉脱维亚', EE: '爱沙尼亚', LT: '立陶宛', BG: '保加利亚', SK: '斯洛伐克', SI: '斯洛文尼亚',
  IS: '冰岛', LU: '卢森堡', CO: '哥伦比亚', KG: '吉尔吉斯斯坦', MD: '摩尔多瓦', VE: '委内瑞拉',
  CY: '塞浦路斯', UZ: '乌兹别克斯坦', ME: '黑山', AM: '亚美尼亚', TJ: '塔吉克斯坦', GT: '危地马拉',
  CM: '喀麦隆', PE: '秘鲁', EC: '厄瓜多尔', KE: '肯尼亚', KP: '朝鲜', IR: '伊朗', NE: '尼日尔',
  RS: '塞尔维亚', NG: '尼日利亚', AL: '阿尔巴尼亚', LY: '利比亚', CR: '哥斯达黎加',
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
  ['CN', ['中国', '中國', '回国', '回國', 'china', 'cn', '北京', '上海', '广州', '深圳', '杭州', '成都', '重庆', '南京', '武汉', '西安', '长沙', '厦门', '福州', '东莞', '宁波', '苏州', '天津', '青岛', '沈阳', '大连', '合肥', '郑州', '昆明', '贵阳', '南宁', '海口', '兰州', '太原', '济南', '南昌', '长春', '哈尔滨', '乌鲁木齐', '呼和浩特', '银川', '西宁', '拉萨', '石家庄', '电信', '联通', '移动', '铁通', '教育网']],
  ['NZ', ['新西兰', '新西蘭', '惠灵顿', 'new zealand', 'wellington', 'nz']],
  ['CA', ['加拿大', '温哥华', '多伦多', 'canada', 'vancouver', 'toronto', 'ca']],
  ['FR', ['法国', '法國', '巴黎', 'france', 'paris', 'fr']],
  ['NL', ['荷兰', '荷蘭', '阿姆斯特丹', 'netherlands', 'amsterdam', 'nl']],
  ['BR', ['巴西', '圣保罗', 'brazil', 'saopaulo', 'br']],
  ['TR', ['土耳其', '伊斯坦布尔', 'turkey', 'istanbul', 'tr']],
  ['PL', ['波兰', '华沙', 'poland', 'warsaw']],
  ['SE', ['瑞典', '斯德哥尔摩', 'sweden', 'stockholm']],
  ['CH', ['瑞士', '苏黎世', 'switzerland', 'zurich']],
  ['MX', ['墨西哥', 'mexico']],
  ['ZA', ['南非', 'south africa']],
  ['IL', ['以色列', 'israel', 'tel aviv']],
  ['EG', ['埃及', 'egypt']],
  ['CL', ['智利', 'santiago', 'chile']],
  ['IE', ['爱尔兰', 'ireland', 'dublin']],
  ['FI', ['芬兰', 'finland', 'helsinki']],
  ['NO', ['挪威', 'norway', 'oslo']],
  ['DK', ['丹麦', 'denmark', 'copenhagen']],
  ['PT', ['葡萄牙', 'portugal', 'lisbon']],
  ['AT', ['奥地利', 'austria', 'vienna']],
  ['CZ', ['捷克', 'czech']],
  ['RO', ['罗马尼亚', 'romania', 'bucharest']],
  ['GR', ['希腊', 'greece', 'athens']],
  ['KH', ['柬埔寨', 'cambodia']],
  ['PK', ['巴基斯坦', 'pakistan']],
  ['BD', ['孟加拉', 'bangladesh']],
  ['NP', ['尼泊尔', 'nepal']],
  ['KZ', ['哈萨克', 'kazakhstan']],
  ['GE', ['格鲁吉亚', 'georgia']],
  ['HU', ['匈牙利', 'hungary', 'budapest']],
  ['SA', ['沙特', 'saudi']],
  ['LV', ['拉脱维亚', 'latvia']],
  ['EE', ['爱沙尼亚', 'estonia']],
  ['LT', ['立陶宛', 'lithuania']],
  ['BG', ['保加利亚', 'bulgaria']],
  ['SK', ['斯洛伐克', 'slovakia']],
  ['SI', ['斯洛文尼亚', 'slovenia']],
  ['IS', ['冰岛', 'iceland']],
  ['LU', ['卢森堡', 'luxembourg']],
  ['CO', ['哥伦比亚', 'colombia']],
  ['KG', ['吉尔吉斯斯坦', 'kyrgyz']],
  ['MD', ['摩尔多瓦', 'moldova']],
  ['VE', ['委内瑞拉', 'venezuela']],
  ['CY', ['塞浦路斯', 'cyprus']],
  ['UZ', ['乌兹别克斯坦', 'uzbekistan']],
  ['ME', ['黑山', 'montenegro']],
  ['AM', ['亚美尼亚', 'armenia']],
  ['TJ', ['塔吉克斯坦', 'tajikistan']],
  ['GT', ['危地马拉', 'guatemala']],
  ['CM', ['喀麦隆', 'cameroon']],
  ['PE', ['秘鲁', 'peru']],
  ['EC', ['厄瓜多尔', 'ecuador']],
  ['KE', ['肯尼亚', 'kenya']],
  ['KP', ['朝鲜', 'north korea']],
  ['IR', ['伊朗', 'iran']],
  ['NE', ['尼日尔', 'niger']],
  ['RS', ['塞尔维亚', 'serbia']],
  ['NG', ['尼日利亚', 'nigeria']],
  ['AL', ['阿尔巴尼亚', 'albania']],
  ['LY', ['利比亚', 'libya']],
  ['CR', ['哥斯达黎加', 'costa rica']],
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
  // 占位/通知名（含「剩余流量 … GB」这类）不参与地区识别：
  // 里面的 GB/MB 是容量单位，会被误判成英国 GB
  if (isPlaceholderNode(s)) return { key: '', flag: '' };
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
// ────────── 出口国家缓存 + 国旗校正（2026-10-25）──────────
// 问题：节点名里的国旗/地区靠正则猜（regionOf），经常错——
//   「剩余流量：1178.77 GB」→ GB 被当成英国；
//   「香港01」实际落地在美国（伪落地）也照样显示香港。
// 做法：**复用已完成的 exitprobe 探测结果**（不额外请求），
// 把 node.server → 出口国家码 缓存起来，渲染时用真实国家覆盖猜测。
//
// 缓存结构：DB.exitCC = { "<server>:<port>": { cc, ts, org } }
// 生效时机：渲染节点名 / 生成配置时调用 applyExitFlags()
const EXIT_CC_TTL_MS = 7 * 24 * 3600 * 1000;   // 7 天过期

function exitCCKey(server, port) {
  return `${String(server || '').toLowerCase()}:${String(port || '')}`;
}

function loadExitCC() {
  DB.exitCC = DB.exitCC || {};
  return DB.exitCC;
}

// 从探测结果写回缓存（runExitProbe 完成后调用）
function saveExitCC(rows) {
  const m = loadExitCC();
  const now = Date.now();
  let n = 0;
  for (const r of (rows || [])) {
    if (!r || !r.xIp) continue;
    const cc = String(r.xCC || r.xGeo?.countryCode || r.exit?.loc || '').toUpperCase();
    if (!cc || cc.length !== 2) continue;
    const key = exitCCKey(r.n?.server, r.n?.port);
    if (!key || key === ':') continue;
    m[key] = { cc, ts: now, org: String(r.xGeo?.as || r.xGeo?.isp || '').slice(0, 60) };
    n++;
  }
  if (n) {
    // 防膨胀：超过 5000 条时清理过期项
    const keys = Object.keys(m);
    if (keys.length > 5000) {
      for (const k of keys) {
        if (!m[k] || now - (m[k].ts || 0) > EXIT_CC_TTL_MS) delete m[k];
      }
    }
    persist();
  }
  return n;
}

// 查某节点的真实出口国家码（无缓存返回 ''）
function exitCCOf(node) {
  if (!node) return '';
  const m = loadExitCC();
  const rec = m[exitCCKey(node.server, node.port)];
  if (!rec) return '';
  if (Date.now() - (rec.ts || 0) > EXIT_CC_TTL_MS) return '';
  return String(rec.cc || '').toUpperCase();
}

// 去掉名字开头的国旗 emoji（可能连空格一起）
function stripLeadingFlag(name) {
  const s = String(name || '');
  // 区域指示符对：U+1F1E6..U+1F1FF
  const flagRx = /^[\u{1F1E6}-\u{1F1FF}]{2}\s*/u;
  return s.replace(flagRx, '');
}

// 用**真实出口国家**覆盖名字里的旗帜；无缓存则原样返回
function applyExitFlag(node) {
  if (!node || typeof node !== 'object') return node;
  const cc = exitCCOf(node);
  if (!cc) return node;
  const flag = REGION_FLAG[cc];
  if (!flag) return node;               // 没有对应国旗就不动
  const bare = stripLeadingFlag(node.name);
  if (!bare) return node;
  const want = `${flag} ${bare}`;
  if (node.name === want) return node;  // 已经是正确旗帜
  const out = { ...node, name: want };
  // 同步原始对象，保证 clashProxyFromNode 用新名字
  if (out._raw && typeof out._raw === 'object') out._raw = { ...out._raw, name: want };
  return out;
}

// 批量应用（渲染前调用）
function applyExitFlags(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return nodes;
  const m = loadExitCC();
  if (!Object.keys(m).length) return nodes;   // 没探测过，零开销
  return nodes.map(applyExitFlag);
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
    if (ro && typeof ro === 'object') {
      o.tls = 'Reality';
      // 2026-10-18：同步扁平字段，供 clashProxyFromNode 输出时使用
      if (ro['public-key'] || ro.publicKey) o.pbk = String(ro['public-key'] || ro.publicKey);
      if (ro['short-id'] || ro.shortId) o.sid = String(ro['short-id'] || ro.shortId);
    }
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

// ── Clash proxies 段的缩进感知解析（2026-10-25 重写）────────────────
// 旧实现是「白名单 put(cur,k,v)」：只认硬编码的几十个键，凡是没登记的一律丢弃。
// 后果是一串连环 bug：reality-opts / alpn / xhttp-opts / restls-opts /
// jls-opts / ech-opts / obfs-opts / client-metadata / handshake-timeout
// 全部被吃掉，节点渲染出去连不上。上游每加一个新参数就要改一次白名单。
// 现在改成通用 YAML 子集解析器：先把整段 proxies 解成完整对象（含任意嵌套），
// 再映射到内部扁平结构，并把原始对象挂在 _raw 上供渲染时原样透传。
function yamlScalarParse(v) {
  let s = String(v == null ? '' : v).trim();
  if (s === '') return '';
  const BS = String.fromCharCode(92);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).split(BS + '"').join('"').split(BS + BS).join(BS);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  const low = s.toLowerCase();
  if (low === 'true' || low === 'yes' || low === 'on') return true;
  if (low === 'false' || low === 'no' || low === 'off') return false;
  if (low === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return Number(s);
  if (/^\[.*\]$/.test(s)) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner).map((x) => yamlScalarParse(x)).filter((x) => x !== '');
  }
  if (/^\{.*\}$/.test(s)) return yamlFlowMap(s);
  return s;
}

// 按顶层逗号切分（忽略引号/括号内的逗号）
function splitFlow(text) {
  const out = [];
  let depth = 0, quote = '', cur = '';
  for (const ch of String(text)) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '{' || ch === '[') { depth++; cur += ch; continue; }
    if (ch === '}' || ch === ']') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// 解析流式 map：{a: 1, b: {c: 2}}
function yamlFlowMap(text) {
  let s = String(text).trim();
  if (s.startsWith('{')) s = s.slice(1);
  if (s.endsWith('}')) s = s.slice(0, -1);
  const obj = {};
  for (const seg of splitFlow(s)) {
    const i = seg.indexOf(':');
    if (i <= 0) continue;
    const k = yamlScalarParse(seg.slice(0, i));
    obj[String(k)] = yamlScalarParse(seg.slice(i + 1));
  }
  return obj;
}

// 解析 "key: value" / "key:" 行
function yamlLineKV(line) {
  const m = String(line).match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+?)\s*:\s*(.*)$/);
  if (!m) return null;
  const key = yamlScalarParse(m[1]);
  const rest = m[2];
  return { key: String(key), value: rest, hasValue: rest.trim() !== '' };
}

// 把 proxies 段解析成对象数组（完整保留嵌套，支持块式 / 流式 / 块状数组）
function parseClashProxyList(sec) {
  const lines = String(sec || '').split('\n');
  const items = [];
  let cur = null;
  let curIndent = -1;
  // 嵌套栈：每层 {indent, obj, parentKey, parentObj}
  let stack = [];

  const isTop = (indent) => indent <= curIndent;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
    let line = raw.trim();

    // ── 列表项 ──
    if (line === '-' || line.startsWith('- ')) {
      const body = line === '-' ? '' : line.slice(2).trim();
      if (!cur || isTop(indent)) {
        // 新节点
        cur = {};
        curIndent = indent;
        items.push(cur);
        stack = [];
        if (body) {
          if (body.startsWith('{')) {
            Object.assign(cur, yamlFlowMap(body));
          } else {
            const kv = yamlLineKV(body);
            if (kv) cur[kv.key] = kv.hasValue ? yamlScalarParse(kv.value) : null;
          }
        }
        continue;
      }
      // 嵌套列表项：把上层的占位对象换成数组
      const top = stack[stack.length - 1];
      if (top && top.arr) {
        // 已经转成数组了，继续追加
        if (!body) { top.arr.push(null); continue; }
        if (body.startsWith('{')) { top.arr.push(yamlFlowMap(body)); continue; }
        const kv2 = yamlLineKV(body);
        if (kv2) {
          const child2 = {};
          child2[kv2.key] = kv2.hasValue ? yamlScalarParse(kv2.value) : null;
          top.arr.push(child2);
          stack.push({ indent, obj: child2, parentObj: null, parentKey: null });
        } else {
          top.arr.push(yamlScalarParse(body));
        }
        continue;
      }
      if (top && top.parentObj) {
        const key = top.parentKey;
        if (!Array.isArray(top.parentObj[key])) {
          top.parentObj[key] = [];
          stack[stack.length - 1] = { indent, arr: top.parentObj[key], parentObj: null, parentKey: null };
        }
        const arr = top.parentObj[key];
        if (!body) { arr.push(null); continue; }
        if (body.startsWith('{')) { arr.push(yamlFlowMap(body)); continue; }
        const kv = yamlLineKV(body);
        if (kv) {
          const child = {};
          child[kv.key] = kv.hasValue ? yamlScalarParse(kv.value) : null;
          arr.push(child);
          stack.push({ indent, obj: child, parentObj: null, parentKey: null });
        } else {
          arr.push(yamlScalarParse(body));
        }
        continue;
      }
      // 无上层占位：当纯值列表处理（忽略）
      continue;
    }

    if (!cur) continue;

    // ── 普通键值行 ──
    // 先按缩进弹出栈
    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
    const container = stack.length
      ? (stack[stack.length - 1].obj || stack[stack.length - 1].arr)
      : cur;
    if (!container || Array.isArray(container)) continue;

    const kv = yamlLineKV(line);
    if (!kv) continue;

    if (!kv.hasValue) {
      // 可能是嵌套 map 或块状数组：先放占位对象，等下一行决定
      const placeholder = {};
      container[kv.key] = placeholder;
      stack.push({ indent, obj: placeholder, parentObj: container, parentKey: kv.key });
      continue;
    }
    container[kv.key] = yamlScalarParse(kv.value);
  }

  return items.filter((o) => o && (o.name || o.server));
}

// 把完整 YAML proxy 对象映射到内部扁平结构。
// 关键：所有字段（含未识别的嵌套参数）都原样保留在 _raw 上，
// 渲染时 clashProxyFromNode 会把 _raw 的未知键透传出去 —— 上游加新参数不用改代码。
function clashObjToNode(o) {
  if (!o || typeof o !== 'object') return null;
  const name = cleanName(o.name || o.server || '');
  const type = String(o.type || '').toLowerCase();
  const server = String(o.server || o.address || '');
  const port = o.port != null ? String(o.port) : '';
  if (!name && !server) return null;
  const n = {
    name,
    type,
    server,
    port,
    _raw: o,
  };
  if (o.uuid != null) n.uuid = String(o.uuid);
  if (o.password != null) n.password = String(o.password);
  if (o.psk != null) n.psk = String(o.psk);
  if (o.alterId != null) n.alterId = o.alterId;
  if (o.cipher != null) n.sec = String(o.cipher);
  if (o.encryption != null) n.encryption = String(o.encryption);
  if (o.network != null) n.net = String(o.network);
  if (o.tls != null) n.tlsRaw = o.tls === true ? 'tls' : String(o.tls);
  if (o.servername != null) n.sni = String(o.servername);
  else if (o.sni != null) n.sni = String(o.sni);
  if (o.flow != null) n.flow = String(o.flow);
  if (o['client-fingerprint'] != null) n['client-fingerprint'] = String(o['client-fingerprint']);
  if (o['skip-cert-verify'] != null) n['skip-cert-verify'] = !!o['skip-cert-verify'];
  if (o.udp != null) n.udp = !!o.udp;
  if (Array.isArray(o.alpn)) n.alpn = o.alpn.map(String);
  else if (typeof o.alpn === 'string') n.alpn = o.alpn.split(',').map((x) => x.trim()).filter(Boolean);
  if (o.fingerprint != null) n.fingerprint = String(o.fingerprint);
  if (o['packet-encoding'] != null) n['packet-encoding'] = String(o['packet-encoding']);
  if (o.version != null) n.version = o.version;
  if (o.obfs != null) n.obfs = String(o.obfs);
  if (o['obfs-password'] != null) n['obfs-password'] = String(o['obfs-password']);
  if (o['congestion-controller'] != null) n['congestion-controller'] = String(o['congestion-controller']);
  if (o['udp-relay-mode'] != null) n['udp-relay-mode'] = String(o['udp-relay-mode']);
  if (o.protocol != null) n.protocol = String(o.protocol);
  if (o['protocol-param'] != null) n['protocol-param'] = String(o['protocol-param']);
  if (o['obfs-param'] != null) n['obfs-param'] = String(o['obfs-param']);
  if (o['client-metadata'] != null) n['client-metadata'] = o['client-metadata'];
  if (o['handshake-timeout'] != null) n['handshake-timeout'] = o['handshake-timeout'];

  // reality
  if (o['reality-opts'] && typeof o['reality-opts'] === 'object') {
    n.tlsRaw = 'reality';
    n.reality = {
      'public-key': o['reality-opts']['public-key'] || o['reality-opts'].publicKey || '',
      'short-id': o['reality-opts']['short-id'] || o['reality-opts'].shortId || '',
    };
  }
  // ws / h2 / http / grpc / xhttp 传输参数
  const net = String(o.network || '').toLowerCase();
  const ws = o['ws-opts'];
  if (ws && typeof ws === 'object') {
    n['ws-opts'] = ws;
    if (ws.path) n.path = String(ws.path);
    const h = ws.headers && (ws.headers.Host || ws.headers.host);
    if (h) n.host = String(h);
    if (ws['max-early-data'] != null) n['max-early-data'] = ws['max-early-data'];
    if (ws['early-data-header-name']) n['early-data-header-name'] = String(ws['early-data-header-name']);
  }
  const h2 = o['h2-opts'] || o['http-opts'];
  if (h2 && typeof h2 === 'object') {
    n[o['h2-opts'] ? 'h2-opts' : 'http-opts'] = h2;
    let p = h2.path;
    if (Array.isArray(p)) p = p[0];
    if (p) n.path = String(p);
    let host = h2.host;
    if (Array.isArray(host)) host = host.filter(Boolean).join(',');
    if (host) n.host = String(host);
  }
  const grpc = o['grpc-opts'];
  if (grpc && typeof grpc === 'object') {
    n['grpc-opts'] = grpc;
    if (grpc['grpc-service-name']) n.path = String(grpc['grpc-service-name']);
  }
  const xhttp = o['xhttp-opts'];
  if (xhttp && typeof xhttp === 'object') {
    n['xhttp-opts'] = xhttp;
    n.xhttp = { ...xhttp };
    if (xhttp.path) n.path = String(xhttp.path);
    if (xhttp.host) n.host = String(xhttp.host);
    if (xhttp.mode) n.xhttpMode = String(xhttp.mode);
  }
  const obfsOpts = o['obfs-opts'];
  if (obfsOpts && typeof obfsOpts === 'object') {
    n['obfs-opts'] = obfsOpts;
    if (obfsOpts.mode) n.obfs = String(obfsOpts.mode);
    if (obfsOpts.host) n.host = String(obfsOpts.host);
  }
  // 兼容旧字段名
  if (!n.path && o.path != null) n.path = String(o.path);
  if (!n.host && o.host != null) n.host = String(o.host);
  return n;
}

// 2026-10-28: 公告/占位节点的 server 常写成 "1" / "2" / 越界 IP，客户端连不上，
// 却会被计入节点数、被丢去测速、写进配置。只剔「明显不可能是地址」的形态；
// 空地址不在这里静默删除（那是源站问题），127.0.0.1 也不动（合法自建内核节点）。
function isUnreachableServer(sv) {
  const s = String(sv || '').trim();
  if (!s) return false;
  if (/^[0-9]{1,9}$/.test(s)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (m && m.slice(1).some((x) => Number(x) > 255)) return true;
  return false;
}
function dropUnreachable(list, dropEmpty) {
  return (list || []).filter((n) => n
    && !isUnreachableServer(n.server)
    && !(dropEmpty && !String(n.server || '').trim()));
}

// 2026-12-26：vmess 链接容错解析 —— 源站 base64 里的 JSON 常带手写错误
// （线上实测：`"port":"443,"id":"…"` 少了一个右引号），JSON.parse 直接抛错被 catch
// 吞掉 → server 空 → 合集面板算「坏链接」、测速/导出都转不成代理。
// 先按原样 JSON.parse；失败则修补「字符串值缺右引号 / 引号写在逗号后」再 parse；
// 仍失败返回 null，由调用方走原有的二次 base64 兜底。
function parseVmessJson(dec) {
  const tryParse = (s) => { try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch { return null; } };
  if (!dec) return null;
  let o = tryParse(dec);
  if (o) return o;
  const K = '"[A-Za-z0-9_]+"\\s*:';   // 下一个键（`"id":` 形态）
  // ① 字符串值缺收尾引号（引号错位到逗号后 / 干脆没写逗号）：
  //    `"port":"443,"id":"…"` → `"port":"443","id":"…"`；`"port":"443"id":"…"` 同理
  let s = dec.replace(
    new RegExp(`("[A-Za-z0-9_]+"\\s*:\\s*")([^"]*?)(,?)(?=${K})`, 'g'),
    (m, a, b, c) => `${a}${b}",`
  );
  o = tryParse(s);
  if (o) return o;
  // ② 值缺收尾引号且后面直接是 `}`：`"port":"443}` → `"port":"443"}`
  s = s.replace(new RegExp(`("[A-Za-z0-9_]+"\\s*:\\s*")([^"]+?)(?=\\s*\\})`, 'g'), (m, a, b) => `${a}${b}"`);
  o = tryParse(s);
  if (o) return o;
  // ③ 多余尾逗号：`{"a":"b",}` → `{"a":"b"}`
  s = s.replace(/,\s*([}\]])/g, '$1');
  return tryParse(s);
}
function parseNodes(body) {
  let text = String(body || '').trim();
  if (!text) return [];
  const URI = /^(ss|ssr|vless|vmess|trojan|trojan-go|hysteria2?|hy2|tuic|anytls|socks5h?|socks|http|https):\/\//i;
  if (!hasProxiesSection(text) && !URI.test(text)) {
    const dec = b64dec(text);
    if (dec) text = dec;
  }
  const out = [];

  // ── JSON 配置（Clash JSON 的 proxies[] / sing-box JSON 的 outbounds[]）──
  // 订阅链接带 ?flag=singbox 或客户端要 json 时会返回这两种，原先完全解析不出节点。
  if (text.startsWith('{')) {
    const jsonNodes = parseJsonConfig(text);
    if (jsonNodes.length) return dropUnreachable(jsonNodes);
  }

  // ── Clash YAML(proxies: 段)，同时支持块式与流式写法 ──
  // ── Clash YAML(proxies: 段)：走通用缩进感知解析（2026-10-25 重写）──
  // 旧的白名单解析器会丢掉所有未登记的嵌套参数（restls/jls/ech/obfs-opts 等），
  // 现在解析成完整对象，再映射到内部扁平结构，原始对象挂 _raw 供渲染透传。
  if (hasProxiesSection(text)) {
    let sec = text.slice(proxiesSectionStart(text)).replace(/^[^\n]*/, '');
    // 截断到下一个顶层键
    const cut = sec.search(/\n[a-zA-Z][a-zA-Z0-9_-]*\s*:/);
    if (cut > 0) sec = sec.slice(0, cut);
    const objs = parseClashProxyList(sec);
    if (objs.length) {
      // 2026-10-25：占位/通知节点（「剩余流量：1178.77 GB」「到期时间」等）
      // 以前只有 Surge/QX 行格式过滤，Clash YAML 来源漏了 → 会被当成真节点
      // 去测速/探测，还会因为名字里的「GB」被地区识别当成英国。
      const mapped = objs
        .map(clashObjToNode)
        .filter((n) => n && !isPlaceholderNode(n.name))
        .map(normTls);
      if (mapped.length) { const keep = dropUnreachable(mapped, true); if (keep.length) return keep; }
    }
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
    // 2026-10-28: 支持 [IPv6]:port（vless/trojan/tuic/hysteria2 共用）
    const hostPort = (s) => {
      const tail = s.slice(s.lastIndexOf('@') + 1);
      const v6 = tail.match(/^\[([0-9a-fA-F:.]+)\]:(\d+)/)
        || tail.match(/^\[([0-9a-fA-F:.]+)\]/);
      if (v6) { n.server = v6[1]; n.port = v6[2] || n.port || ''; return; }
      const m = tail.match(/^([^:/?#]+):(\d+)/);
      if (m) { n.server = m[1]; n.port = m[2]; }
    };

    if (scheme === 'vmess') {
      let o = null;
      try {
        // 2026-12-26：改走容错解析 parseVmessJson —— 源站 JSON 少引号（"port":"443,"id"）时
        // 自动修补后照常出节点；修不好返回 null，落进下方原有兜底分支。
        o = parseVmessJson(b64dec(head, false) || Buffer.from(head, 'base64').toString('utf8'));
      } catch { o = null; }
      if (o) {
        n.server = o.add || ''; n.port = String(o.port || '');
        n.uuid = o.id || '';
        n.alterId = o.aid || o.alterId || 0;
        n.net = o.net || ''; n.tlsRaw = o.tls === 'tls' ? 'tls' : '';
        n.sec = o.scy && o.scy !== 'auto' ? o.scy : '';
        n.path = o.path || ''; n.sni = o.sni || o.host || '';
        // 2026-10-25：vmess 的 h2/http 传输参数以前完全没回读，导致
        // Clash → vmess URI → 再解析 后 host/path 丢失（节点连不上）。
        if (o.net === 'h2' || o.net === 'http') {
          const hosts = String(o.host || '').split(',').map((x) => x.trim()).filter(Boolean);
          if (hosts.length || o.path) {
            n['h2-opts'] = { host: hosts.length === 1 ? hosts[0] : hosts, path: o.path || '/' };
          }
        }
        if (!n.name && o.ps) n.name = cleanName(o.ps);
      } else {
        // 2026-11-14：同 vless 的畸形来源 —— 源站把 "auto:uuid@host:port"
        // 二次 base64 后塞进 vmess:// 壳里，解码结果不是 JSON，旧逻辑 catch 吞掉
        // → server 空 → 测速能判死但「删除不可用」认不出这个节点，永久残留。
        const dec = b64dec(head, false);
        if (dec && dec.includes('@') && !dec.trim().startsWith('{')) {
          const em = dec.match(/^([A-Za-z0-9._-]+):([^@]+@[\s\S]+)$/);
          const hp2 = em ? em[2] : dec;
          hostPort(hp2);
          const at2 = hp2.lastIndexOf('@');
          if (at2 > 0) { try { n.uuid = decodeURIComponent(hp2.slice(0, at2)); } catch { n.uuid = hp2.slice(0, at2); } }
          n.net = params.type || params.mode || '';
          n.tlsRaw = params.security || '';
          n.sec = params.encryption && params.encryption !== 'none' ? params.encryption : '';
          n.sni = params.sni || params.peer || '';
          n.path = params.path || '';
          if (em && em[1] && em[1] !== 'auto' && !n.sec) n.sec = em[1];
        }
      }
    } else if (scheme === 'ssr') {
      // 2026-10-25：SSR 以前完全没有分支，整段 base64 被当成 hostname、port 归零。
      // 格式：ssr://base64(host:port:protocol:method:obfs:base64url(password)/?params)
      try {
        const dec = b64dec(head, false) || Buffer.from(head, 'base64').toString('utf8');
        const slash = dec.indexOf('/?');
        const mainPart = slash >= 0 ? dec.slice(0, slash) : dec.split('?')[0];
        const qsPart = slash >= 0 ? dec.slice(slash + 2) : '';
        const seg = mainPart.split(':');
        if (seg.length >= 6) {
          n.server = seg[0];
          n.port = seg[1];
          n.protocol = seg[2] || 'origin';
          n.sec = seg[3] || 'aes-256-cfb';
          n.obfs = seg[4] || 'plain';
          // 密码里可能含冒号，从第 6 段起全部拼回
          const pwRaw = seg.slice(5).join(':');
          const pw = b64dec(pwRaw, false) || Buffer.from(pwRaw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
          n.password = pw || pwRaw;
          const b64url = (v) => {
            if (!v) return '';
            const t2 = String(v).replace(/-/g, '+').replace(/_/g, '/');
            const pad = t2 + '='.repeat((4 - (t2.length % 4)) % 4);
            try { return Buffer.from(pad, 'base64').toString('utf8'); } catch { return ''; }
          };
          for (const kv of (qsPart || '').split('&')) {
            const i = kv.indexOf('=');
            if (i <= 0) continue;
            const k = kv.slice(0, i), v = kv.slice(i + 1);
            if (k === 'obfsparam') n['obfs-param'] = b64url(v);
            else if (k === 'protoparam') n['protocol-param'] = b64url(v);
            else if (k === 'remarks') { const r = b64url(v); if (r) n.name = cleanName(r); }
            else if (k === 'group') n.group = b64url(v);
          }
        }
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
      // 2026-10-28: 同上，ss:// 也支持 [IPv6]:port
      const v6m = h.match(/^\[([0-9a-fA-F:.]+)\]:(\d+)/)
        || h.match(/^\[([0-9a-fA-F:.]+)\]/);
      const m = v6m ? null : h.match(/^([^:/?#]+):(\d+)/);
      if (v6m) { n.server = v6m[1]; n.port = v6m[2] || ''; }
      else if (m) { n.server = m[1]; n.port = m[2]; }
      let ud = ui;
      if (ui && !ui.includes(':')) { const d = b64dec(ui, false); if (d) ud = d; }
      const cm = ud.match(/^([a-zA-Z0-9._-]+):/);
      if (cm) n.sec = cm[1];
      if (cm) n.password = ud.slice(cm[1].length + 1);
      if (params.plugin) n.net = n.net || params.plugin.split(/[;?]/)[0].trim();
    } else {
      // 2026-11-14：vless 二次 base64 畸形链接
      // 源站把整段 "auto|none:uuid@host:port" 又 base64 了一遍：
      //   vless://<b64(auto:uuid@host:port)>?encryption=none&...#名字
      // 旧实现 head 里没有 '@' → server/port/uuid 全空。这类节点测速能判死，
      // 但 deleteDeadNodes 的 nodeEp() 因 !p.server 返回 null → filter 里
      // `if (!k) return true` 永久保留 → 「删除不可用」删不掉（现场 26 个）。
      // 这里只做兜底解码，不改其它协议的既有路径。
      let hp = head;
      if (scheme === 'vless' && !head.includes('@')) {
        const dec = b64dec(head, false);
        if (dec && dec.includes('@')) {
          const em = dec.match(/^([A-Za-z0-9._-]+):([^@]+@[\s\S]+)$/);
          if (em) {
            hp = em[2];
            // auto/none 是 vless 的 encryption 字段；喂回 params 让下面的
            // n.sec = params.encryption... 统一处理，避免被覆盖。
            if (!params.encryption) params.encryption = em[1];
          } else {
            hp = dec;
          }
        }
      }
      hostPort(hp);
      const at = hp.lastIndexOf('@');
      const userinfo = at > 0 ? hp.slice(0, at) : '';
      const uiDec = (() => { try { return decodeURIComponent(userinfo); } catch { return userinfo; } })();
      if (scheme === 'vless') {
        // 2026-12-26：旧版 v2rayN 二次 base64 的 vless 链接，userinfo 可能是「:uuid」
        // （冒号前是空的 encryption 位）→ 之前 uuid 带着冒号，节点永远连不上。
        n.uuid = uiDec.startsWith(':') ? uiDec.slice(1) : uiDec;
      }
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
    // 2026-12-26：旧版链接（v2rayN 二次 base64 的 vless 等）没有 #fragment，名字在
    // ?remarks= 里 → 之前 name 空 → unifyNodeNames 把空名当占位跳过 → 面板出现无名行、
    // 测速报告和面板名字对不上。这里回填。
    if (!n.name && params.remarks) n.name = cleanName(params.remarks);
    // 2026-11-15：占位/公告条目常在订阅里伪装成真节点（trojan://uuid@empty.node:443 之类），
    // 以前它们会污染合集、还会被当成可测速节点。这里按 host 黑名单剔除。
    const badHost = /^(empty\.node|localhost|example\.(?:com|net|org)|0\.0\.0\.0|127\.0\.0\.1|::1)$/i
      .test(String(n.server || '').trim());
    if (!badHost) out.push(normTls(n));
  }
  return dropUnreachable(out);
}

// 节点列表缓存(避免每次开页都抓正文)
const NODE_TTL = 5 * 60 * 1000;
const nodeCache = new Map();
async function fetchNodes(link, timeoutMs = 20000) {
  const hit = nodeCache.get(link);
  if (hit && Date.now() - hit.ts < NODE_TTL) return hit;
  let nodes = [], err = '';
  // 2026-10-30：与 fetchFlow 同一套 UA 兜底 —— 首选 UA 拿不到节点就换 curl UA 再抓一次
  for (const ua of [SUB_UA, FALLBACK_SUB_UA]) {
    try {
      // 2026-11-27 P1#7：同样走受控抓取（逐跳校验 + 字节上限）
      const _got = await guardedFetchText(link, {
        headers: { 'user-agent': ua },
        timeoutMs,
      });
      const r = _got.res;
      if (!r.ok) { err = `HTTP ${r.status}`; continue; }
      nodes = parseNodes(_got.text);
      if (nodes.length) { err = ''; break; }
      if (!err) err = '未解析到节点';
    } catch (e) { err = e.message || String(e); }
  }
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

// 按排除名单裁一份 Clash 正文：按 proxies: 段里的「条目」为单位裁剪，
// 兼容内联 `- {name: ...}` 与块状 `- name: "..."` 两种写法，其它段落原样保留。
function clashBlockName(block) {
  for (const line of block || []) {
    const m = line.match(/^\s*-?\s*\{?\s*name:\s*"([^"]*)"/)
      || line.match(/^\s*-?\s*\{?\s*name:\s*'([^']*)'/)
      || line.match(/^\s*-?\s*\{?\s*name:\s*([^,}]+)/);
    if (m) return m[1].trim();
  }
  return null;
}
function clashGroupRefs(name) {
  const q = String(name || '').trim();
  return [q, JSON.stringify(q), `'${q}'`];
}
function applyExcludesToClashText(subName, text) {
  const names = nodeExcludeNames(subName);
  if (!names.length || !text || !/proxies:/m.test(text)) return text;
  const want = new Set(names);
  const lines = text.split('\n');
  const out = [];
  const goneNames = new Set();
  let inProxies = false;
  let block = [];
  let blockName = null;
  const flushBlock = () => {
    if (!block.length) return;
    // 2026-10-29：首行是条目自带 name 时 blockName 还没填，这里兜底再读一次
    if (!blockName) blockName = clashBlockName(block);
    if (blockName && want.has(cleanName(blockName))) { goneNames.add(String(blockName).trim()); return; }
    out.push(...block);
  };
  for (const line of lines) {
    // 2026-10-29：原写法用 /^proxies:/m 判首行 —— 任意一行命中都会把下一行当成
    // proxies 段起点，导致 name 行自己触发 flush 且 blockName 被清空，一个都删不掉。
    if (/^proxies:/.test(line)) { inProxies = true; flushBlock(); block = []; blockName = null; out.push(line); continue; }
    if (inProxies && /^\S/.test(line) && !/^proxies:/.test(line)) {
      flushBlock(); block = []; blockName = null; inProxies = false; out.push(line); continue;
    }
    if (!inProxies) { out.push(line); continue; }
    const nameMatch = line.match(/^\s*-?\s*name:\s*"([^"]*)"/) || line.match(/^\s*-?\s*name:\s*'([^']*)'/) || line.match(/^\s*-?\s*name:\s*([^,}]+)/) || line.match(/[{,]\s*name:\s*"([^"]*)"/) || line.match(/[{,]\s*name:\s*'([^']*)'/) || line.match(/[{,]\s*name:\s*([^,}]+)/);
    if (/^\s*-\s/.test(line)) {
      // 2026-10-29：条目首行就是 name 时必须当场记录，下一行是缩进参数，
      // 旧写法等不到「下一行看起来像 name」就 flush，整个名单永远匹配不上。
      // 首行不是 name 时先 flush，再按 name 用新块接着装（流式中括号会自动换行）。
      flushBlock();
      blockName = nameMatch ? nameMatch[1].trim() : null;
      block = [line];
      continue;
    }
    if (nameMatch && block.length) { blockName = nameMatch[1].trim(); block.push(line); continue; }
    if (block.length) block.push(line);
    else out.push(line);   // 2026-10-29：proxies: 与首个条目之间的空行原样保留
  }
  flushBlock();
  if (!goneNames.size) return text;
  // 2026-10-29：条目里的 name 可能是转义过的 {"name":"🇭🇰 HK01"}，
  // 统一过一遍 JSON 与引号展开再比较，两种写法都能对上。
  const expand = (s) => {
    const raw = cleanName(s);
    const list = [raw];
    try { if (raw.startsWith('"')) list.push(JSON.parse(raw)); } catch {}
    const dq = raw.match(/^"((?:[^"\\]|\\.)*)"$/);
    if (dq) list.push(dq[1].replace(/\\(.)/g, '$1'));
    const sq = raw.match(/^'((?:[^'\\]|\\.)*)'$/);
    if (sq) list.push(sq[1].replace(/\\(.)/g, '$1'));
    return list.map((x) => cleanName(x));
  };
  const gone = new Set();
  for (const n of goneNames) for (const x of expand(n)) gone.add(x);
  // 整块删除只在 proxies 段内做：proxy-groups/rules 里的同名引用要保留给下面单独清扫，
  // 否则组里的同名单项会被当成节点块连缩进层级一起吞掉。
  const fixed = [];
  let seg = 'other';
  let item = [];
  const pushItem = () => {
    if (!item.length) return;
    if (seg !== 'proxies') { fixed.push(...item); item = []; return; }
    const nm = clashBlockName(item);
    if (nm && expand(nm).some((x) => gone.has(x))) { item = []; return; }
    fixed.push(...item);
    item = [];
  };
  for (const line of out) {
    if (/^proxies\s*:/.test(line)) { pushItem(); seg = 'proxies'; fixed.push(line); continue; }
    if (/^[A-Za-z_][\w-]*\s*:/.test(line)) { pushItem(); seg = /^proxies\s*:/.test(line) ? 'proxies' : line.trim().replace(/\s*:.*$/, ''); fixed.push(line); continue; }
    if (/^\S/.test(line)) { pushItem(); fixed.push(line); continue; }
    if (/^\s*-\s/.test(line)) { pushItem(); item = [line]; continue; }
    if (item.length) { item.push(line); continue; }
    fixed.push(line);
  }
  pushItem();
  const refs = new Set();
  for (const n of goneNames) for (const r of clashGroupRefs(n)) refs.add(r);
  const refHit = (line) => {
    const v = line.trim().replace(/^-\s*/, '').trim();
    if (refs.has(v)) return true;
    const m = v.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')$/);
    if (!m) return false;
    const inner = (m[1] ?? m[2]).replace(/\\(.)/g, '$1');
    return gone.has(cleanName(inner));
  };
  const cleaned = fixed.filter((line) => !refHit(line));
  const removedRefs = fixed.length - cleaned.length;
  console.log(`clash-exclude: ${subName} removed ${goneNames.size} node(s), ${removedRefs} group ref(s)`);
  return cleaned.join('\n');
}



// 统一节点来源：已保存正文 → 原订阅地址 → Sub-Store V2Ray 转换。
// 本地导入订阅没有 url，但 Sub-Store 的 V2Ray 转换仍可拿到节点。
async function collectEntryNodes(cid, entry) {
  const nodes = [];
  const errors = [];
  // [2026-11-26] 页面顶部的节点数不值得为慢源等几十秒：
  // 每条 sub 最多 5s（×2 UA），累计超过 6s 就收摊，用已拿到的部分。
  const _deadline = Date.now() + 4500;
  const _step = 2500;
  for (const s of entrySubs(cid, entry)) {
    if (Date.now() > _deadline) { errors.push('节点统计超时'); break; }
    // 2026-12-18：nameUnify 订阅先统一节点名，再走排除名单（名单里也是统一后的名字）
    const norm = (arr) => (s.nameUnify && Array.isArray(arr) && arr.length ? unifyNodeNames(arr).nodes : arr);
    let parsed = [];
    if (s.bundle && s.nodes?.length) parsed = parseNodes(s.nodes.join('\n'));
    else if (s.flow?.raw) parsed = parseNodes(s.flow.raw);
    if (parsed.length) parsed = norm(parsed);
    // 排除名单生效（删除不可用后清单里不该再出现）
    if (parsed.length) parsed = applyExcludes(s.name, parsed);
    if (parsed.length) {
      nodes.push(...parsed);
      continue;
    }
    if (s.url) {
      try {
        const r = await fetchNodes(s.url, _step);
        const got = applyExcludes(s.name, norm(r.nodes || []));
        if (got.length) { nodes.push(...got); continue; }
        if (r.err) errors.push(r.err);
      } catch (e) { errors.push(e.message); }
    }
    // 本地导入 / URL 已失效：Sub-Store 里仍存着正文，按 Clash 拉节点原文。
    // 2026-12-04 修复：这里原来是裸 fetch，SS 指向 127.0.0.1 时被 SSRF 守卫拦成
    // 「blocked internal target: 127.0.0.1」，本地导入 55 节点一条都出不来。
    // 改走受控抓取：本机 SS 自身放行，逐跳校验与字节上限照旧。
    // 2026-12-04 再修：SS 的 /download 要过一遍引擎转换，纯本地订阅（source=local）
    // 转换后返回 500「中不含有效节点」，所以直接读 /api/sub/<name> 的正文原文最稳。
    // 顺序：SS 记录原文 → /download 转换结果 → 都空才报错。
    if (s.name) {
      let body = '';
      let why = '';
      try {
        const rec = await ssJson('/api/sub/' + encodeURIComponent(s.name));
        body = String((rec && (rec.content || (rec.data && rec.data.content))) || '');
      } catch (e) { why = e.message; }
      if (!/^\s*proxies\s*:/m.test(body)) {
        try {
          const u = s.url ? dlLink({ kind: 'sub', name: s.name }, 'ClashMeta') : dlLink(entry, 'ClashMeta');
          const _got = await guardedFetchText(u, { headers: { 'user-agent': SUB_UA }, timeoutMs: 20000 });
          if (_got.res.ok && _got.text) body = _got.text;
          else why = why || `Sub-Store 无节点(${_got.res.status})`;
        } catch (e) { why = why || e.message; }
      }
      const _clash = /^\s*proxies\s*:/m.test(body);
      // Clash 段落必须整段交给 parseNodes：proxies 每条是多行 YAML，
      // splitProxyEntries 切出来是 48 个碎块，逐块 parseNodes 只会得到 0。
      const list = _clash ? [extractProxiesSection(body)] : [];
      const got = _clash ? applyExcludes(s.name, norm(parseNodes(body))) : [];
      if (got.length) { nodes.push(...got); continue; }
      if (!list.length) errors.push(why || 'Sub-Store 无节点');
    }
    if (s.name) {
      try {
        const r = await fetchNodes(linkOf(s, 'V2Ray'), _step);
        const got = applyExcludes(s.name, norm(r.nodes || []));
        if (got.length) { nodes.push(...got); continue; }
        if (r.err) errors.push(r.err);
      } catch (e) { errors.push(e.message); }
    }
  }
  // anytls 兼容开关：与 rawNodeFallback 同一口径，避免「网页显示 54 个、
  // 实际下发 5 个」的数量错位
  const shown = anytlsModeOf(entry.cid) === 'hide'
    ? nodes.filter((n) => !isAnytlsNode(n))
    : nodes;
  return { nodes: mapNodesByPath(entry.cid, shown), errors };
}

// 单个订阅/聚合的流量汇总(取已存 flow，页面不阻塞)
// 手动设定值优先：聚合时逐条用 effTotal/effUsed/effExpire
function entryFlow(entry) {
  if (entry.kind === 'agg') {
    const t = { upload: 0, download: 0, total: 0, expire: 0, nodes: 0, agg: true, count: 0, unlimited: false };
    for (const s of subsOf(entry.cid)) {
      const f = s.flow; if (!f) continue;
      t.count++;
      // 2026-10-25：哨兵 used 也拦 —— 源站假头（如 BBs7 upload=31PB）会把聚合
      // 已用顶成 5.7 万 TB。单个订阅 used 超 1PB 视为假头，剔除不计。
      const u = effUsed(s);
      const usedSane = u > 0 && u <= SANE_TOTAL_MAX ? u : 0;
      t.download += usedSane;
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
.dashTop{padding:20px 18px 16px;border:1px solid #1e4056;border-radius:24px;background:linear-gradient(135deg,#123148,#102636 60%,#0d1e2d);box-shadow:0 18px 42px rgba(0,0,0,.28);position:relative;overflow:hidden}
.dashTop:after{content:'';position:absolute;right:-55px;top:-72px;width:180px;height:180px;border-radius:50%;border:1px solid rgba(91,194,243,.22);box-shadow:0 0 0 22px rgba(91,194,243,.05),0 0 0 44px rgba(91,194,243,.025)}
.eyebrow{color:#6dbce5;font-size:10px;font-weight:700;letter-spacing:1.7px}.dashTop h1{font-size:27px;margin:9px 0 6px;letter-spacing:-.8px}.dashSub{color:#9eb7c8;font-size:12px;margin:0;max-width:390px}.sourceRow{display:flex;align-items:center;gap:8px;margin-top:17px;padding:11px 12px;border:1px solid #305068;border-radius:14px;background:rgba(7,24,37,.7);font-size:12px}.sourceRow b{margin-left:auto;color:#35d39a;font-size:10px;font-weight:600}.sourceDot{width:7px;height:7px;border-radius:50%;background:#35d39a;box-shadow:0 0 9px #35d39a}.dashStats{display:grid;grid-template-columns:repeat(3,1fr);gap:9px;margin:14px 0 21px}.dashStat{padding:13px 11px;border:1px solid #1e3c4f;border-radius:16px;background:#0f2131}.dashStat:nth-child(2){background:#10273a;border-color:#245675}.dashStat:nth-child(3){background:#17263a;border-color:#3d405c}.dashStat strong{display:block;font-size:17px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dashStat span{display:block;color:#8fa7b8;font-size:10px;margin-top:6px}.dashSection{font-size:16px;margin:0 2px 4px;letter-spacing:-.2px}.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px;margin-top:14px;box-shadow:0 6px 26px -18px rgba(0,0,0,.65)}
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
  const expTxt = flow.never ? '♾ 长期有效' : (flow.expire ? date(flow.expire) : '长期有效');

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
  const overview = entryFlow(entry);
  const liveNodes = overview?.nodes ?? 0;
  const overviewUsed = overview ? (overview.upload || 0) + (overview.download || 0) : 0;
  const overviewTotal = overview?.total || 0;
  const overviewLeft = overviewTotal ? Math.max(overviewTotal - overviewUsed, 0) : 0;
  const overviewExpire = overview?.never ? '长期有效' : (overview?.expire ? date(overview.expire) : '未设置');
  let body = `<div class="dashTop"><div class="eyebrow">SUBSCRIPTION CONTROL CENTER</div><h1>订阅管理</h1><p class="dashSub">集中查看链接、流量和到期状态，保持每条线路清晰可控。</p><div class="sourceRow"><span class="sourceDot"></span><span>${esc(t)}</span><b>运行中</b></div></div><div class="dashStats"><div class="dashStat"><strong>${liveNodes}</strong><span>节点数量</span></div><div class="dashStat"><strong>${overviewTotal ? hum(overviewLeft) : (overviewUsed ? hum(overviewUsed) : '—')}</strong><span>${overviewTotal ? '剩余流量' : '已用流量'}</span></div><div class="dashStat"><strong>${esc(overviewExpire)}</strong><span>到期状态</span></div></div><h2 class="dashSection">订阅详情</h2>`;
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
        : never ? '♾ 长期有效'
        : (effExpire(s) ? date(effExpire(s)) : '—');
      body += `<div class="subrow"><span class="sn">${esc(short(subTitle(s)))}</span>`
        + `<span class="sv2">${esc(`${f.nodes || 0} 节点`)}</span>`
        + `<span class="sv2">${esc(left)}</span></div>`;
    }
    body += `</div>`;
  } else {
    const flow = entryFlow(entry);
    // 本页已经渲染了 #nodesec 节点段，链接必须走页内锚点；原先指向 /g/{code}
    // 会整页重载回到选择格式页，用户点"查看全部节点"反而离开节点列表。
    body += flowCardHtml(flow, null, '#nodesec');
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
    speedBar = `<div class="drow speedbar">⚡ 延迟测试于 ${when} · 存活 <b>${okCnt}</b>${deadCnt ? ` · 不可用 <b>${deadCnt}</b>` : ''} <span class="sdim">（机器人 /speed 重测）</span></div>`;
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
// items 必须写 TARGETS 的规范 key。曾用中文 label 字面量（'小火箭'/'Quantumult X'/
// 'FlClash 桌面'/'Sing-box'/'URI 列表'/'JSON 通用'），而 normTarget 只按 key/aliases
// 匹配，导致 25 个格式里 3 个被静默跳过（网页选页只出 22 个）。
const FORMAT_GROUPS = [
  { name: '📱 手机端 · 安卓', items: [
    'CMFA', 'FlClash', 'Bettbox', 'NekoBox', 'Karing', 'Hiddify', 'V2Ray', 'Surfboard',
  ] },
  { name: '📱 手机端 · iOS', items: [
    'Shadowrocket', 'Surge', 'QX', 'Loon', 'Stash', 'Egern', 'Anywhere',
  ] },
  { name: '💻 电脑端', items: [
    'ClashVerge', 'MihomoParty', 'FlClashPC', 'SurgeMac', 'V2RayN',
  ] },
  { name: '🧩 通用格式', items: [
    'ClashMeta', 'Clash', 'sing-box', 'URI', 'JSON',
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
 color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif;padding:14px 10px calc(24px + env(safe-area-inset-bottom));line-height:1.55;-webkit-text-size-adjust:100%;min-height:100vh}
.wrap{width:100%;max-width:100%;margin:0;padding:0}
/* 手机端铺满：容器不再限宽，只有桌面才收成居中窄栏 */
@media(min-width:760px){.wrap{max-width:720px;margin:0 auto}}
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
  vless:     [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'QX', ...GENERIC_FAMILY],
  reality:   [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'QX', ...GENERIC_FAMILY],
  ssr:       [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', ...GENERIC_FAMILY],
  vmess:     [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', 'QX', ...GENERIC_FAMILY],
  trojan:    [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', 'QX', ...GENERIC_FAMILY],
  ss:        [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', 'Surge', 'SurgeMac', 'Loon', 'QX', ...GENERIC_FAMILY],
  hysteria2: [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', ...GENERIC_FAMILY],
  tuic:      [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'Surfboard', ...GENERIC_FAMILY],
  anytls:    [...CLASH_FAMILY, ...SINGBOX_FAMILY, 'Shadowrocket', 'Egern', 'QX', ...GENERIC_FAMILY],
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

const PICK_CSS = `<style>
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{background:#0a0a0f;color:#ececf4;font:15px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;padding:0 0 48px;min-height:100vh}
.hero{background:linear-gradient(160deg,#1c1330 0%,#141824 58%,#0a0a0f 100%);padding:26px 20px 22px;border-bottom:1px solid rgba(255,255,255,.06)}
.hero h1{font-size:21px;font-weight:650;letter-spacing:-.3px;word-break:break-all}
.badge{display:inline-block;margin-top:9px;padding:3px 11px;border-radius:999px;background:rgba(139,92,246,.16);border:1px solid rgba(139,92,246,.42);color:#c4b5fd;font-size:12px;font-weight:600}
.sub{margin-top:11px;color:#8b8ba7;font-size:13px;line-height:1.6}
.wrap{padding:0 14px}
.gtitle{display:flex;align-items:center;gap:9px;margin:24px 4px 11px;font-size:13px;font-weight:600;color:#a9a9c4;letter-spacing:.3px}
.gtitle::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,rgba(255,255,255,.11),transparent)}
.gcount{font-size:11px;color:#5f5f7a;background:rgba(255,255,255,.05);padding:1px 7px;border-radius:6px}
.card{display:flex;align-items:center;gap:12px;padding:14px;margin-bottom:10px;background:#15151f;border:1px solid rgba(255,255,255,.07);border-radius:16px;transition:.16s}
.card:active{transform:scale(.985);border-color:rgba(139,92,246,.5)}
.icon{flex:0 0 42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:700;color:#fff;background:linear-gradient(145deg,#7c3aed,#4c1d95)}
.info{flex:1;min-width:0}
.nm{font-size:15px;font-weight:600;letter-spacing:-.2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ds{font-size:12px;color:#7b7b96;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acts{display:flex;gap:6px;flex:0 0 auto}
.btn{appearance:none;border:1px solid rgba(255,255,255,.11);background:rgba(255,255,255,.045);color:#d4d4e6;font:inherit;font-size:12px;font-weight:600;padding:7px 11px;border-radius:10px;text-decoration:none;cursor:pointer;transition:.15s}
.btn:active{transform:scale(.94)}
.go{background:linear-gradient(135deg,#7c3aed,#6366f1);border-color:transparent;color:#fff;box-shadow:0 3px 12px rgba(124,58,237,.34)}
.foot{margin:26px 4px 0;display:flex;flex-direction:column;gap:9px}
.big{display:block;width:100%;text-align:center;padding:13px;border-radius:13px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);color:#d4d4e6;text-decoration:none;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
.big:active{transform:scale(.985)}
.cur{margin-top:10px;padding:12px 13px;background:#101018;border:1px solid rgba(255,255,255,.06);border-radius:12px;font-size:12px;color:#7b7b96;word-break:break-all;line-height:1.6}
.infobar{display:flex;gap:8px;margin:0 4px 16px}
.infobar .ic{flex:1;min-width:0;padding:10px 9px;border-radius:12px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
.infobar .ik{display:block;font-size:11px;color:#7b7b96;white-space:nowrap}
.infobar .iv{display:block;margin-top:4px;font-size:13px;font-weight:650;color:#e6e6f2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.modal{position:fixed;inset:0;background:rgba(6,6,12,.82);backdrop-filter:blur(7px);display:none;align-items:center;justify-content:center;padding:22px;z-index:99}
.modal.on{display:flex}
.mbox{width:100%;max-width:330px;background:#16161f;border:1px solid rgba(255,255,255,.1);border-radius:22px;padding:22px;text-align:center;box-shadow:0 22px 60px rgba(0,0,0,.62)}
.mtitle{font-size:15px;font-weight:650;margin-bottom:14px}
.mimg{width:100%;max-width:262px;aspect-ratio:1;border-radius:14px;background:#fff;padding:9px;display:block;margin:0 auto}
.mhint{font-size:12px;color:#7b7b96;margin-top:13px;line-height:1.6}
.mrow{display:flex;gap:9px;margin-top:16px}
.mrow .btn{flex:1;padding:11px;font-size:13px}
</style>`;

const PICK_JS = `<script>
(function(){
  var modal = document.getElementById('qrmodal');
  var img = document.getElementById('qrimg');
  var title = document.getElementById('qrmtitle');
  function close(){ modal.classList.remove('on'); }
  document.addEventListener('click', function(ev){
    var qr = ev.target.closest('[data-qr]');
    if (qr) { ev.preventDefault(); ev.stopPropagation();
      title.textContent = qr.getAttribute('data-name') || '';
      img.src = qr.getAttribute('data-qr');
      modal.classList.add('on'); return; }
    if (ev.target === modal || ev.target.id === 'qrclose') { close(); }
  });
  document.getElementById('qrdl').addEventListener('click', function(){
    var a = document.createElement('a'); a.href = img.src; a.download = 'qr.png'; a.target = '_blank'; a.click();
  });
  function copy(text, btn){
    var old = btn.textContent;
    function done(){ btn.textContent = '已复制'; setTimeout(function(){ btn.textContent = old; }, 1400); }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function(){ window.prompt('长按复制订阅链接', text); });
    } else {
      var t = document.createElement('textarea');
      t.value = text; t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); done(); } catch(e) { window.prompt('长按复制订阅链接', text); }
      document.body.removeChild(t);
    }
  }
  function copyBtn(btn, text){
    if (btn.getAttribute('data-short')) { text = location.origin + btn.getAttribute('data-short'); }
    copy(text, btn);
  }
  document.addEventListener('click', function(ev){
    var b = ev.target.closest('[data-copy]');
    if (b) { ev.preventDefault(); copyBtn(b, b.getAttribute('data-copy')); }
  });
})();
</script>`;

function safeDeepLink(entry, target, url) {
  try { const d = deepLink(entry, target, url); return typeof d === 'string' ? d : ''; } catch (e) { return ''; }
}

async function renderPickPage(entry) {
  const title = (entry && entry.title) || '订阅';
  const code = entry && entry.code;
  // 2026-11-06：原写法 liveNodeCount(entry) 传的是对象，签名为 (subName, nodes)，
  // 恒返回 0，页面顶部永远显示「共 0 个节点」。改为走 collectEntryNodes，
  // 同时把结果回填给卡片里的深链/复制/二维码。
  let nodes = 0;
  // [2026-11-26 第三轮] 页首那个「共 N 个节点」先走内存汇总，别为了一个数字抓上游。
  // 原因：collectEntryNodes 的 CPU 段（parseNodes + applyExcludes 逐节点跑排除正则）
  // 全在其第一个 await 之前，聚合订阅下会把 event loop 占满，连 setTimeout(4000)
  // 都被推迟到几十秒后才回调 —— Promise.race 在这里根本挡不住。
  // flow.nodes 是机器人刷新流量时顺手记下的，纯内存，取不到再回落到抓取。
  try {
    const _own = entry && entry.kind === 'sub'
      ? subsOf(entry.cid).filter((x) => x.name === entry.name)
      : subsOf(entry.cid);
    nodes = _own.reduce((a, x) => a + (Number(x && x.flow && x.flow.nodes) || 0), 0);
  } catch { nodes = 0; }
  if (!nodes) {
    try {
      const _col = await Promise.race([
        collectEntryNodes(entry && entry.cid, entry),
        new Promise((r) => setTimeout(() => r(null), 4000)),
      ]);
      nodes = (_col && Array.isArray(_col.nodes)) ? _col.nodes.length : 0;
    } catch { nodes = 0; }
  }
  const body = new URLSearchParams();
  body.set('code', code);
  const shortPath = `/${code}`;
  // 2026-11-10：11-06 美化改版重写选页时误删了「📊 查看流量 / 到期 / 节点信息」入口，
  // 取链接打开的网页只剩节点数徽标。这里恢复概览条 + 明细链接，样式只用 PICK_CSS 自有类。
  const _flow = entryFlow(entry);
  const _nodes = nodes || Number(_flow?.nodes || 0) || 0;
  const _used = _flow ? (_flow.upload || 0) + (_flow.download || 0) : 0;
  const _total = _flow?.total || 0;
  const _left = _total ? Math.max(_total - _used, 0) : 0;
  const _expTxt = _flow?.never ? '♾ 长期有效' : (_flow?.expire ? date(_flow.expire) : '长期有效');
  const _trafficTxt = _flow?.unlimited ? '♾ 不限量'
    : _total ? `剩余 ${hum(_left)} / ${hum(_total)}`
    : _used ? `已用 ${hum(_used)}` : '流量未提供';
  const infoBar = `<div class="infobar">`
    + `<div class="ic"><span class="ik">📦 节点</span><span class="iv">${_nodes}</span></div>`
    + `<div class="ic"><span class="ik">💧 流量</span><span class="iv">${esc(_trafficTxt)}</span></div>`
    + `<div class="ic"><span class="ik">⏰ 到期</span><span class="iv">${esc(_expTxt)}</span></div>`
    + `</div>`;
  const detailLink = `<a class="big" href="/g/${escAttr(code)}/info">📊 查看流量 / 到期 / 节点明细 →</a>`;
  const seen = new Set();
  let groups = '';
  for (const g of FORMAT_GROUPS) {
    const cards = [];
    for (const t of g.items) {
      const k = normTarget(t);
      if (!k || seen.has(k) || !TARGETS[k]) continue;
      seen.add(k);
      const label = TARGETS[k].label || k;
      const desc = TARGETS[k].desc || '';
      const url = `${PUBLIC_BASE}/d/${encodeURIComponent(code)}/${encodeURIComponent(k)}`;
      const dl = safeDeepLink(entry, k, url);
      const go = dl
        ? `<a class="btn go" href="${escAttr(dl)}">打开</a>`
        : `<a class="btn go" href="${escAttr(url)}">下载</a>`;
      cards.push(`<div class="card"><div class="icon">${esc(label.slice(0, 1).toUpperCase())}</div>`
        + `<div class="info"><div class="nm">${esc(label)}</div><div class="ds">${esc(desc || k)}</div></div>`
        + `<div class="acts">${go}`
        + `<button class="btn" data-copy="${escAttr(url)}">复制</button>`
        + `<button class="btn" data-qr="${escAttr(`${PUBLIC_BASE}/q/${encodeURIComponent(code)}/${encodeURIComponent(k)}.png`)}" data-name="${escAttr(label)}">二维码</button>`
        + `</div></div>`);
    }
    if (!cards.length) continue;
    groups += `<div class="gtitle">${esc(g.name)}<span class="gcount">${cards.length}</span></div>${cards.join('')}`;
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`
    + `<meta name="theme-color" content="#0a0a0f"><title>${esc(title)} · 选择格式</title>${PICK_CSS}</head><body>`
    + `<div class="hero"><h1>${esc(title)}</h1>`
    + `<div class="badge">共 ${nodes} 个节点</div>`
    + `<div class="sub">选择客户端后点「打开」唤起 App 导入，或点「复制」「二维码」带走订阅链接。</div></div>`
    + `<div class="wrap">${infoBar}${groups}`
    + `<div class="foot"><button class="big" data-short="${escAttr(shortPath)}" data-copy="">复制订阅链接</button>`
    + detailLink
    + `<a class="big" href="/">返回平台</a></div>`
    + `<div class="cur">当前链接<br>${PUBLIC_BASE}${esc(shortPath)}</div>`
    + `</div>`
    + `<div class="modal" id="qrmodal" role="dialog" aria-modal="true"><div class="mbox">`
    + `<div class="mtitle" id="qrmtitle">订阅二维码</div>`
    + `<img class="mimg" id="qrimg" alt="订阅二维码" src="">`
    + `<div class="mhint">用客户端扫一扫即可导入；手机上也可长按图片保存</div>`
    + `<div class="mrow"><button class="btn" id="qrdl">保存图片</button><button class="btn" id="qrclose">关闭</button></div>`
    + `</div></div>${PICK_JS}</body></html>`;
}

function renderMsgPage(title, msg) {
  return pageShell(title, `<h1>${esc(title)}</h1><div class="meta">${esc(msg)}</div>`);
}

// /ai 的用法提示（与 subs-bot 的 cmd_api_test 提示同一口径）
function aiUsagePayload() {
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: '🧪 <b>AI API 批量测试</b>\n请发送要测试的 API 地址和 Key，每行一组：\n<code>地址|Key</code>\n\n也支持直接粘贴 .env、JSON 或 curl 命令，会自动识别。',
  };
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
        + '📦 订阅列表 · 🟠 临期列表\n'
        + '🔗 聚合订阅 · 🔄 更新所有\n'
        + '♻️ 撤销删除 · 📦 单节点合集\n'
        + '🔑 重置令牌 · 🛡 去广告\n'
        + '🚦 分流规则 · 🧩 格式列表\n'
        + '📶 延迟测试 · 🔐 订阅安全\n'
        + '👥 授权管理 · ❓ 使用帮助</blockquote>',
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
      '⚡ <b>延迟测试</b>',
      '/speed &lt;编号&gt;  真实延迟测试（存活 / 不可用）',
      '· 延迟测试后可导出「仅存活节点」为独立订阅',
      '· 延迟测试结果会标注在网页节点列表上（保留 6 小时）',
      '',
      '🔍 <b>入口 / 出口</b>',
      '/probe &lt;编号&gt;  查每个节点连到哪、流量从哪出去',
      '· 判断直连 / 中转 / CDN 入口',
      '· 出口地区与节点名不符 → 标「!」并计「落地不符」（伪落地）',
      '· 结果是一张图片表格（6 列·表头底色·单元格自动换行），点开可放大',
      '· 也能在订阅详情页或延迟测试报告里点「🔍 入口/出口」· 图下可切「📄 文本版」（可左右滑动/长按复制）',
      '· 探测过之后，配置里的节点国旗会用**真实出口国家**校正',
      '',
      '🧪 <b>AI API 识别</b>',
      '/ai  识别 AI API 地址与 Key（也可直接粘贴，无需命令）',
      '· 支持 地址|Key、.env、JSON、curl 片段，自动探测并回报可用模型',
      '· 只发 AI 地址或只发 Key 也会提示怎么补',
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
    `🤖 <b>订阅管理机器人</b>`,
    `<i>订阅、节点、流量，一处管理</i>`,
    '',
  ];
  // 状态总览卡
  const ov = [`📦 <b>${subs.length}</b> 个订阅　·　🛰 <b>${stat.nodes}</b> 个节点`];
  if (stat.hasTotal) ov.push(`💧 剩余 <b>${hum(stat.left)}</b>`);
  ov.push(stat.warn ? `⚠️ <b>${stat.warn}</b> 个订阅需要关注` : '🟢 所有订阅状态正常');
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
      '⌁ <b>快捷操作</b> <i>（点击底部菜单即可使用）</i>',
      '📦 单节点合集　·　🔗 聚合链接',
      '⏰ 临期提醒　·　🔄 更新订阅',
      '📶 延迟测试　·　❓ 使用帮助',
      '👥 授权管理　·　♻️ 撤销删除',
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
// 2026-11-08：列表页「🔢 跳转页」后的等待输入状态。
// 与 pendingManual 分开存：跳转只关心下一条纯数字，不复用单条订阅的字段编辑。
// 60 秒内有效，超时按普通消息处理，避免一直吞掉用户输入。
const pendingListJump = {};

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
  if (effExpireNever(s)) return '长期有效';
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

// 缓存里的 flow.nodes 是原始数量，排除名单（删除不可用）不体现在其中。
// 所有对外展示的节点数都必须走这里，否则删完节点数字不变。
function liveNodeCount(subName, nodes) {
  const arr = Array.isArray(nodes) ? nodes : [];
  const names = nodeExcludeNames(subName);
  if (!names.length) return arr.length;
  return applyExcludes(subName, arr).length;
}

function subStats(subs) {
  let left = 0, hasTotal = false, nodes = 0, warn = 0;
  const counts = { ok: 0, warn: 0, urgent: 0, expired: 0, unknown: 0, dead: 0, failed: 0, temp: 0, drained: 0 };
  for (const s of subs) {
    const f = s.flow || {};
    const t = effTotal(s);
    if (t && !effUnlimited(s)) { hasTotal = true; left += Math.max(t - effUsed(s), 0); }
    nodes += liveNodeCount(s.name, s.nodes) || 0;
    const st = subStatus(s);
    const rank = st.rank;
    if (rank <= 2) warn++;
    if (st.dead) counts.dead++;
    else if (st.e === '❌') counts.failed++;
    else if (st.e === '⚠️') counts.temp++;
    else if (st.e === '🚫') counts.drained++;
    else if (rank === 0) counts.expired++;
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
  // 拉取失败 / 耗尽：与体检共用 subHealth，列表和体检对同一条订阅说法一致
  const badge = healthBadge(s);
  if (badge) return badge;
  if (!f) return { e: '⚪', rank: 4 };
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
  // 流量耗尽（>99%）单独一档：客户端里还能看到节点但全都用不了，别和「快用完」混一起
  if (pct >= 99.5 && (f.nodes || 0) > 0) return { e: '🚫', rank: 0, drained: true };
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
  const bits = [`${subs.length} 个订阅`];
  if (stat.nodes) bits.push(`${stat.nodes} 节点`);
  if (stat.hasTotal) bits.push(`共剩 ${hum(stat.left)}`);
  const head = `📦 <b>订阅列表</b>\n${bits.join(' · ')}`
    + (stat.warn ? `\n⚠️ <b>${stat.warn} 个需关注</b>` : '');
  const rows = subs.map((s, i) => {
    const f = s.flow || {};
    const link = cid ? subPageLink(cid, s) : '';
    const st = subStatus(s);
    const unlimited = effUnlimited(s);
    const used = effUsed(s);
    const exp = effExpire(s);
    const never = effExpireNever(s);
    const d = (!never && exp) ? daysLeft(exp) : null;
    const l1 = `${st.e} <b>${i + 1}. ${esc(short(titles[i], 16))}</b>`
      + (link ? ` · <a href="${esc(link)}">取链接</a>` : '');
    const meta = [];
    if (f.nodes) meta.push(`${f.nodes}节点`);
    if (never) meta.push('长期');
    else if (d != null) meta.push(d < 0 ? '已过期' : d <= 30 ? `剩${d}天` : date(exp));
    else if (f.expireHint) meta.push(`到期${f.expireHint}`);
    else meta.push('长期有效'); // 2026-12-27 列表同口径：日期不显示就是长期有效
    const total = effTotal(s);
    if (unlimited) meta.push(used ? `已用${hum(used)}` : '不限量');
    else if (total) meta.push(`剩${humPair(Math.max(total - used, 0), total)[0]}`);
    else if (f.remainHint) meta.push(`剩${f.remainHint}`);
    else if (f.totalHint) meta.push(`共${f.totalHint}`);
    else meta.push('不限量'); // 2026-12-27 列表同口径：流量不显示就是不限量
    if (!meta.length) meta.push('暂无信息');
    const l2 = `   ${meta.join(' · ')}`;
    let l3 = '';
    if (total) {
      const pct = Math.min(100, Math.round(used / total * 100));
      l3 = `   <code>${bar(pct)}</code> ${pct}%`;
    } else if (st.dead || st.e === '❌' || st.e === '⚠️') {
      l3 = `   <i>${st.dead ? '⛔ 订阅已失效' : f.err ? `⚠️ 抓取失败：${esc(short(f.err, 18))} · /r 重试` : '⚠️ 暂时无法访问 · /r 重试'}</i>`;
    } else if (s.bundle) {
      l3 = '   <i>零散节点合集</i>';
    } else if (f.remainHint || f.totalHint || f.expireHint) {
      l3 = `   <i>${used ? `已用 ${hum(used)} · ` : ''}数据取自订阅正文</i>`;
    } else {
      l3 = `   <i>${used ? `已用 ${hum(used)} · ` : ''}源站未提供流量与到期 · 按不限量 / 长期有效</i>`;
    }
    return [l1, l2, l3].join('\n');
  });
  return { head, rows };
}
const LIST_MAX = 3800;
// ────────── 列表分页（单条消息 + 翻页按钮）──────────
// 每页最多显示的订阅条数（同时受 LIST_MAX 字符上限约束）
// 8 条 = 编号按钮 2 行（每行 4 个），手机端一屏能看到完整订阅信息
const LIST_PAGE_SIZE = 8;
function listRichHtml(subs, indices, cid, page, total) {
  const rows = indices.map((idx) => {
    const s = subs[idx];
    const f = s.flow || {};
    const st = subStatus(s);
    const exp = effExpire(s);
    const d = (!effExpireNever(s) && exp) ? daysLeft(exp) : null;
    const until = effExpireNever(s) ? '长期' : d != null ? (d < 0 ? '已过期' : d <= 30 ? `${d}天` : date(exp)) : (f.expireHint || '长期有效');
    const used = effUsed(s);
    let remain = effUnlimited(s) ? (used ? `已用${hum(used)}` : '不限量') : '不限量'; // 2026-12-27 列表同口径
    const t = effTotal(s);
    if (!effUnlimited(s) && t) remain = humPair(Math.max(t - used, 0), t)[0];
    else if (!effUnlimited(s) && f.remainHint) remain = f.remainHint;
    const title = short(listTitles(subs)[idx], 22);
    return [String(idx + 1).padStart(2, '0'), title, st.e === '🟢' ? '正常' : (st.dead ? '失效' : '关注'), String(f.nodes || '—'), until, remain];
  });
  const h = (v) => `<${v}>`;
  const table = `<table bordered striped><tr>${['#','订阅','状态','节点','到期','剩余'].map((x) => `<th>${x}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</table>`;
  return `<p><b>📊 订阅列表</b> · 第 ${page}/${total} 页</p><p><i>${subs.length} 条订阅 · 原生表格可左右滑动</i></p>${table}`;
}
// 分页版本：只渲染一页，带翻页与快捷功能按钮
async function listPagePayload(subs, cid, page = 1) {
  if (cid) {
    subs = (await reconcileUserSubs(cid, subsOf(cid))).list;
    subs.forEach(s => bindCode('sub', cid, s));
    setSubs(cid, subs);
  }
  if (!subs.length) return { parse_mode: 'HTML', disable_web_page_preview: true, text: '📁 <b>订阅列表为空</b>\n\n直接发送订阅链接即可添加。' };
  const pageSize = 8;
  const total = Math.max(1, Math.ceil(subs.length / pageSize));
  const p = Math.max(1, Math.min(total, Math.round(Number(page)) || 1));
  const start = (p - 1) * pageSize;
  const chunk = subs.slice(start, start + pageSize);
  const nowSec = Date.now() / 1000;
  const soon = subs.filter((s) => {
    const exp = effExpire(s);
    return !effExpireNever(s) && exp > nowSec && exp <= nowSec + 14 * 86400;
  }).length;
  const kb = chunk.map((s, offset) => {
    const idx = start + offset + 1;
    const f = s.flow || {};
    const st = subStatus(s);
    const badge = manualBadge(s);
    const remain = effUnlimited(s) ? '不限量' : effTotal(s) ? humPair(Math.max(effTotal(s) - effUsed(s), 0), effTotal(s))[0] : (f.remainHint || f.totalHint || '不限量');
    const exp = effExpire(s);
    const never = effExpireNever(s);
    const d = !never && exp ? daysLeft(exp) : null;
    const days = never ? '长期有效' : d == null ? (f.expireHint || '长期有效') : d < 0 ? '已过期' : d <= 30 ? `${d}天` : date(exp);
    const name = short(subTitle(s), 22);
    const label = `${st.e}#${idx} ${badge}${name} [${remain}] ${days}`;
    return [{ text: label.slice(0, 64), callback_data: `detail:${s.code || bindCode('sub', cid, s)}` }];
  });
  const nav = [];
  if (p > 1) nav.push({ text: '⬅️', callback_data: `lp:list:${p - 1}` });
  nav.push({ text: `📄 ${p}/${total}`, callback_data: `np:list:${p}:${total}` });
  if (p < total) nav.push({ text: '➡️', callback_data: `lp:list:${p + 1}` });
  kb.push(nav);
  kb.push([
    { text: '🔢 跳转页', callback_data: 'lf:list:jump' },
    { text: '🏠 主菜单', callback_data: 'lf:list:home' },
  ]);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: `📁 <b>订阅列表 共${subs.length}个 | 🟠${soon}个临期 | 第${p}/${total}页</b>`, reply_markup: { inline_keyboard: kb } };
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
// 用户列表排序偏好：默认 / 流量 / 到期 / 名称（持久化在 DB.sorts[cid]）
const LIST_SORTS = ['默认', '流量', '到期', '名称'];
function sortModeOf(cid) {
  const m = DB.sorts && DB.sorts[String(cid)];
  return LIST_SORTS.includes(m) ? m : '默认';
}
function applyListSort(list, mode) {
  if (mode === '默认' || !mode) return list;
  const out = list.slice();
  if (mode === '流量') {
    out.sort((a, b) => {
      const la = (effTotal(a) && !effUnlimited(a)) ? effTotal(a) - (Number(effUsed(a)) || 0) : -1;
      const lb = (effTotal(b) && !effUnlimited(b)) ? effTotal(b) - (Number(effUsed(b)) || 0) : -1;
      return lb - la;
    });
  } else if (mode === '到期') {
    out.sort((a, b) => {
      const ea = effExpireNever(a) ? Number.MAX_SAFE_INTEGER : (effExpire(a) || Number.MAX_SAFE_INTEGER);
      const eb = effExpireNever(b) ? Number.MAX_SAFE_INTEGER : (effExpire(b) || Number.MAX_SAFE_INTEGER);
      return ea - eb;
    });
  } else if (mode === '名称') {
    out.sort((a, b) => subTitle(a).localeCompare(subTitle(b), 'zh-CN'));
  }
  return out;
}

async function listPayload(subs, cid) {
  if (cid) {
    subs = (await reconcileUserSubs(cid, subsOf(cid))).list;
    subs.forEach(s => bindCode('sub', cid, s));
    setSubs(cid, subs);
    subs = applyListSort(subs, sortModeOf(cid));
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
// 2026-10-25：提取**全部** HTTP(S) 链接。
// 之前只取第一个（match 无 g 标志），用户一次粘贴 13 条订阅链接时
// 只有第一条被添加，其余全丢。现在全局匹配，去掉尾随的英文/中文标点，去重保序。
function pickUrls(t) {
  const s = String(t || '');
  const out = [];
  const seen = new Set();
  // 允许 URL 内出现 :// 和 =&? 等，但遇到分隔符（空白/引号/尖括号/中文标点）就断开。
  // 关键：`https://` 本身也作为显式边界，否则 `a.com/1,https://b.com/2` 会被吸成一个。
  // 2026-11-15：`|` / `｜` 也是人肉分隔符（「链接1|链接2」），旧正则把它当 URL 正文，
  // 两条订阅会被吸成一条，请求必然失败 —— 用户视角就是「订阅链接拉取不到」。
  const rx = /https?:\/\/(?:[^\s<>"'|｜]|(?!https?:\/\/))*?(?=\s|$|<|>|"|'|）|】|」|。|，|；|、|！|？|,|;|\||｜)/gi;
  let m;
  while ((m = rx.exec(s)) !== null) {
    let u = m[0].trim();
    u = u.replace(/[)>,;!?.。，；、！？」』】|｜]+$/, '');
    if (!u || !/^https?:\/\/[^/\s]/i.test(u)) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}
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
// 2026-11-30：节点名里常带 emoji（国旗、📊、⏳ 等，UTF-16 代理对）。
// 按码元 .slice() 截断会把代理对切成两半，留下孤立代理项；JSON 序列化后
// 变成非法 UTF-8，Telegram 直接回 "Bad Request: text must be encoded in UTF-8"，
// 整条延迟测试报告发不出去（实测 cn_8wrfpn 135 节点报告就这样丢的）。
// 这里统一：截断时保护代理对，发送前再清一遍孤立代理项与 NUL。
function stripLoneSurrogates(s) {
  const str = String(s ?? '');
  if (!/[\uD800-\uDFFF\u0000]/.test(str)) return str;
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 0) continue;                                   // NUL 直接丢
    if (c >= 0xD800 && c <= 0xDBFF) {                        // 高位代理
      const n = str.charCodeAt(i + 1);
      if (n >= 0xDC00 && n <= 0xDFFF) { out += str[i] + str[i + 1]; i++; }
      continue;                                              // 孤立高位 → 丢
    }
    if (c >= 0xDC00 && c <= 0xDFFF) continue;                 // 孤立低位 → 丢
    out += str[i];
  }
  return out;
}
function short(s, max = 26) {
  let t = stripLoneSurrogates(s || '').replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  t = t.slice(0, max);
  const last = t.charCodeAt(t.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) t = t.slice(0, -1);   // 截在代理对中间，退一格
  return stripLoneSurrogates(t);
}
function esc(s) { return stripLoneSurrogates(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// 发送前兜底：递归清洗 payload 里的所有字符串（Blob/二进制原样放过）
function sanitizeTgValue(v, depth = 0) {
  if (depth > 6) return v;
  if (typeof v === 'string') return stripLoneSurrogates(v);
  if (Array.isArray(v)) return v.map((x) => sanitizeTgValue(x, depth + 1));
  if (v && typeof v === 'object') {
    if (typeof Blob !== 'undefined' && v instanceof Blob) return v;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(v)) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = sanitizeTgValue(x, depth + 1);
    return out;
  }
  return v;
}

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
// ────────── 命令表（唯一事实源，2026-11-26） ──────────
// 背景：命令面曾经散在四处——MAIN_KEYBOARD 的按钮文案、MENU_TEXT_RE 的 45 个别名、
// setMyCommands 的 36 条命令、compat_node.mjs 的 COMPAT.register。四处各改各的，
// 于是出现「按钮在、命令不在」「别名重复两遍」「命令没实现但菜单里能点」这类漂移。
// 现在：COMMANDS 一处定义 cmd/描述/别名，MENU_TEXT_RE 与 setMyCommands 都由它生成；
// 启动时再校验 MAIN_KEYBOARD 每个按钮都能被 MENU_TEXT_RE 命中，漂移会打到日志里。
const COMMANDS = [
  { cmd: 'start',    desc: '🏠 开始使用 / 显示主菜单',        alias: ['开始', '主菜单', '菜单'] },
  { cmd: 'list',     desc: '📋 订阅列表（流量/到期）',        alias: ['订阅列表', '列表'] },
  { cmd: 'soon',     desc: '⏰ 临期订阅提醒',                  alias: ['临期列表', '临期提醒', '临期', '到期'] },
  { cmd: 'agg',      desc: '🔗 聚合订阅链接',                  alias: ['聚合链接', '聚合订阅', '聚合'] },
  { cmd: 'r',        desc: '🔄 刷新流量',                      alias: ['更新订阅', '刷新流量', '刷新', '更新所有'] },
  { cmd: 'nodes',    desc: '📦 单节点合集',                    alias: ['自建合集', '合集', '单节点合集'] },
  { cmd: 'ad',       desc: '🛡 去广告（lite/full/off）',        alias: ['去广告', '广告过滤', 'adblock'] },
  { cmd: 'lock',     desc: '🔐 订阅防盗用',                    alias: ['订阅安全', '防盗用', '安全', 'lock'] },
  { cmd: 'auth',     desc: '👥 授权管理（谁能用这个 bot）',      alias: ['授权管理', '授权', '用户管理', '白名单'] },
  { cmd: 'undo',     desc: '♻️ 撤销删除（回收站）',             alias: ['撤销删除', '回收站', '恢复删除'] },
  { cmd: 'route',    desc: '🚦 分流规则开关',                  alias: ['分流规则', '分流', '规则分流', 'routing'] },
  { cmd: 'formats',  desc: '🧩 全部可用格式',                  alias: ['格式列表', '格式', '全部格式'] },
  { cmd: 'speed',    desc: '📶 延迟测试',                      alias: ['延迟测试', '节点延迟测试'] },
  { cmd: 'token',    desc: '🔑 重置访问令牌',                  alias: ['重置令牌'] },
  { cmd: 'rule',     desc: '⚙️ 订阅筛选与分流规则',            alias: ['订阅筛选'] },
  { cmd: 'ai',       desc: '🧪 识别 AI API 地址与 Key',         alias: ['ai测试', '识别ai', 'ai识别', 'ai接口测试', 'apikey识别', '人工智能'] },
  { cmd: 'help',     desc: '❓ 使用帮助',                      alias: ['帮助', '帮助菜单', '使用帮助'] },
];
const CMD_ALIASES = COMMANDS.flatMap((c) => c.alias || []);
const MENU_TEXT_RE = new RegExp(`^(${CMD_ALIASES.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`);
// 同一别名只能属于一个命令，否则 dispatch 顺序决定行为、改一处必踩另一处。
function checkCommandTable() {
  const seen = new Map();
  for (const c of COMMANDS) {
    if (seen.has(c.cmd)) console.error(`命令表: /${c.cmd} 重复定义`);
    seen.set(c.cmd, c);
    for (const a of c.alias || []) {
      const prev = seen.get(`#${a}`);
      if (prev) console.error(`命令表: 别名「${a}」同时属于 /${prev.cmd} 和 /${c.cmd}`);
      seen.set(`#${a}`, c);
    }
  }
  const labels = (MAIN_KEYBOARD.keyboard || []).flat().map((b) => menuTextNorm(b.text || ''));
  const dead = labels.filter((l) => l && !MENU_TEXT_RE.test(l));
  if (dead.length) console.error(`命令表: 键盘按钮没有对应命令 → ${dead.join(' / ')}`);
  return { commands: COMMANDS.length, aliases: CMD_ALIASES.length, deadButtons: dead };
}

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

  // ── 跳转页的等待输入状态（优先于其它解析，只认纯数字）──────────
  const jump = pendingListJump[cid];
  if (jump) {
    delete pendingListJump[cid];
    const alive = Date.now() - (jump.at || 0) <= 60000;
    const mnum = text.match(/^(\d{1,4})$/);
    const back = { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }]] };
    if (mnum) {
      const total = Math.max(1, Math.ceil(subsOf(cid).length / 8));
      const want = Number(mnum[1]);
      const page = Math.min(Math.max(want, 1), total);
      const payload = await listPagePayload(subsOf(cid), cid, page);
      const head = want > total
        ? `⚠️ 只有 ${total} 页，已跳到最后一页\n\n`
        : want < 1 ? `⚠️ 页码从 1 开始，已跳到第一页\n\n` : '';
      return send({ ...payload, text: head + payload.text });
    }
    if (alive && !/^\/(cancel|menu|start|list|help)/i.test(text) && !MENU_TEXT_RE.test(menuTextNorm(text))) {
      return send({ parse_mode: 'HTML', text: '❌ 请发送页码数字，例如 <code>3</code>。', reply_markup: back });
    }
  }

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
          errMsg = '格式不对。示例：<code>2027-01-01</code> / <code>30天</code> / <code>长期有效</code>';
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
      } else if (pend.field === 'editurl') {
        // 2026-11-09 原地换链：验证失败时纯函数不改 s，成功才持久化并回详情页。
        const r = await tryChangeSubUrl(cid, s, text);
        if (!r.ok) {
          delete pendingManual[cid];
          return send({ parse_mode: 'HTML', disable_web_page_preview: true,
            text: `❌ ${esc(r.reason)}\n<i>原链接和全部设定保持不变。</i>` });
        }
        ok = true;
      }
      if (ok) {
        if (pend.field !== 'editurl') {
          await setSubs(cid, subsOf(cid));
          const label = pend.field === 'flow' ? '流量' : pend.field === 'expire' ? '到期时间' : '名称';
          const payload = await listPagePayload(subsOf(cid), cid, 1);
          return send({ ...payload,
            text: `✅ <b>${label}已设定</b>\n\n${payload.text}` });
        }
        const saved = await renderInfoPage(entry);
        return send({ ...saved,
          text: `✅ <b>订阅链接已更换并刷新</b>\n<i>访问令牌与短链不变，客户端无需重新导入。</i>\n\n${saved.text}` });
      }
      if (errMsg) return send({ parse_mode: 'HTML', text: `❌ ${errMsg}` });
    } else {
      delete pendingManual[cid];
      return send({ text: '⚠️ 该订阅已不存在，操作已取消。' });
    }
  }
  if (pend && pendIsMenuMsg) delete pendingManual[cid];

  if (/^\/(start|menu)(\s|$)/i.test(text)) return send({ ...menuText(subsOf(cid), cid), reply_markup: MAIN_KEYBOARD });
  if (/^\/panel(\s|$)/i.test(text)) {
    const panelMsg = await send({ parse_mode: 'HTML', text: '🌿 <b>订阅面板</b>\n\n点击下方按钮打开 Mini App。', reply_markup: { inline_keyboard: [[{ text: '打开订阅面板', web_app: { url: `${PUBLIC_BASE}/mini/` } }]] } });
    return send({ text: '✅ 面板入口已准备好', reply_markup: MAIN_KEYBOARD });
  }
  if (/^\/(help|begin)/i.test(text)) return send({ ...helpText(), reply_markup: MAIN_KEYBOARD });

  // /ai —— AI API 地址 + Key 识别与测试（直接粘贴也会自动识别，见下方「AI 自动识别」）
  if (/^\/ai(\s|$)/i.test(text)) {
    const arg = text.replace(/^\/ai\s*/i, '').trim();
    if (arg) {
      const parsed = AI.parseAiInput(arg);
      if (AI.hasAiSignal(parsed)) {
        const results = parsed.pairs.length ? await AI.runAiProbe(parsed, guardedFetchText) : [];
        if (await sendAiRich(cid, null, parsed, results, MAIN_KEYBOARD)) return;
        const rep = AI.formatAiReport(parsed, results);
        if (rep) return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: rep.slice(0, 4000), reply_markup: MAIN_KEYBOARD });
      }
    }
    return send(aiUsagePayload());
  }

  if (/^\/(list|ls|my)(\s|$)/i.test(text)) {
    return send(await listPagePayload(subsOf(cid), cid, 1));
  }

  if (/^\/soon(\s|$)/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    return send(soonText(subs));
  }

  // /nf —— 订阅节点过滤（按关键词剔除节点）
  // /pshare <编号> [次数] —— 生成限次领取的私密分享（过期 60 分钟）
  if (/^\/pshare(\s|$)/i.test(text)) {
    const mm = text.match(/^\/pshare\s+(\d+)(?:\s+(\d+))?$/i);
    if (!mm) {
      return send({ parse_mode: 'HTML', disable_web_page_preview: true,
        text: '🔒 <b>私密分享</b>' + String.fromCharCode(10)
          + '用法：<code>/pshare 编号 [可领取次数]</code>（默认 1 次，最长 60 分钟）' + String.fromCharCode(10)
          + '<i>生成后发链接给对方，对方点开 /start 即可领取订阅地址，次数用尽自动失效。</i>' });
    }
    const subs = subsOf(cid);
    const sub = subs[Number(mm[1]) - 1];
    if (!sub) return send({ parse_mode: 'HTML', text: `没有编号 ${mm[1]}.` });
    setSubs(cid, subs);
    shareCleanup();
    if (!DB.shares) DB.shares = {};
    const code = shareCodeNew();
    const maxViews = Math.min(Math.max(Number(mm[2] || 1), 1), 50);
    const link = clientLink({ kind: 'sub', cid: String(cid), name: sub.name, code: sub.code }, 'ClashMeta');
    DB.shares[code] = {
      cid: String(cid), title: subTitle(sub), content: link,
      maxViews, claimed: [], ts: Date.now(), expireAt: Date.now() + 60 * 60e3,
    };
    persist();
    return send({ parse_mode: 'HTML', disable_web_page_preview: true,
      text: '🔒 <b>私密分享已生成</b>' + String.fromCharCode(10)
        + `<blockquote>${esc(subTitle(sub))} · 可领取 ${maxViews} 次 · 60 分钟内有效</blockquote>` + String.fromCharCode(10)
        + '领取链接：' + String.fromCharCode(10) + `<code>${esc(shareLinkOf(code))}</code>` + String.fromCharCode(10)
        + '<i>对方点开后会收到订阅地址；次数用尽/过期自动失效。</i>' });
  }

  // /start claim_xxx —— 领取私密分享
  {
    const cm = text.match(/^\/start\s+claim_(\w+)$/i);
    if (cm) {
      shareCleanup();
      const rec = DB.shares ? DB.shares[cm[1]] : null;
      if (!rec) return send({ parse_mode: 'HTML', text: '🔒 <b>分享已失效</b>' + String.fromCharCode(10) + '<i>可能已过期、已被领完，或链接输错了。</i>' });
      const claimed = Array.isArray(rec.claimed) ? rec.claimed : [];
      if (claimed.includes(String(cid))) {
        return send({ parse_mode: 'HTML', text: '你已经领取过了。' + String.fromCharCode(10) + `<code>${esc(rec.content)}</code>` });
      }
      if (claimed.length >= Number(rec.maxViews || 1)) {
        return send({ parse_mode: 'HTML', text: '🔒 <b>分享已被领完</b>' });
      }
      claimed.push(String(cid));
      rec.claimed = claimed;
      persist();
      return send({ parse_mode: 'HTML', disable_web_page_preview: true,
        text: '🎁 <b>你领到了一份私密分享</b>' + String.fromCharCode(10)
          + `<blockquote>${esc(rec.title || '订阅')}</blockquote>` + String.fromCharCode(10)
          + `<code>${esc(rec.content)}</code>` + String.fromCharCode(10)
          + `<i>剩余可领取：${Math.max(Number(rec.maxViews || 1) - claimed.length, 0)} 次</i>` });
    }
  }
  // /path —— 路径映射（按关键词批量改节点名，等价于 subs-bot 的同名功能）
  if (/^\/path(\s|$)/i.test(text)) {
    const arg = text.replace(/^\/path\s*/i, '').trim();
    if (!DB.pathMaps) DB.pathMaps = {};
    const key = String(cid);
    const list = Array.isArray(DB.pathMaps[key]) ? DB.pathMaps[key] : [];
    DB.pathMaps[key] = list;
    if (!arg) {
      const rows = list.map((m, i) => `${i + 1}. <code>${esc(m.kw)}</code> → <b>${esc(m.remark)}</b>`);
      return send({
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: `🧭 <b>路径映射</b> · ${list.length} 条`
          + (rows.length ? `<blockquote>${rows.join(String.fromCharCode(10))}</blockquote>` : '<i>还没有映射规则。</i>')
          + String.fromCharCode(10)
          + '<code>/path 香港 HK</code> 添加或覆盖' + String.fromCharCode(10)
          + '<code>/path del 香港</code> 删除一条' + String.fromCharCode(10)
          + '<code>/path clear</code> 清空',
      });
    }
    if (/^clear$/i.test(arg)) {
      DB.pathMaps[key] = [];
      persist();
      return send({ parse_mode: 'HTML', text: `✅ 已清空路径映射（原 ${list.length} 条）。` });
    }
    const delM = arg.match(/^(?:del|rm|-)\s+(.+)$/i);
    if (delM) {
      const kw = delM[1].trim();
      const before = list.length;
      DB.pathMaps[key] = list.filter((m) => String(m.kw) !== kw);
      persist();
      return send({ parse_mode: 'HTML', text: `✅ 已删除 <code>${esc(kw)}</code>（${before - DB.pathMaps[key].length} 条）` });
    }
    const sp = arg.search(/\s/);
    if (sp <= 0) {
      return send({ parse_mode: 'HTML', text: '⚠️ 用法：<code>/path 关键词 备注</code>，例如 <code>/path 香港 HK</code>' });
    }
    const kw = arg.slice(0, sp).trim();
    const remark = arg.slice(sp + 1).trim();
    if (!kw || !remark) {
      return send({ parse_mode: 'HTML', text: '⚠️ 关键词和备注都不能为空。' });
    }
    const idx = list.findIndex((m) => String(m.kw) === kw);
    if (idx >= 0) list[idx] = { kw, remark }; else list.push({ kw, remark });
    persist();
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: `✅ 已${idx >= 0 ? '更新' : '添加'}映射：<code>${esc(kw)}</code> → <b>${esc(remark)}</b>`
        + `<i>当前 ${list.length} 条 · 客户端刷新订阅后生效</i>`,
    });
  }
  if (/^\/nf(\s|$)/i.test(text)) {
    const arg = text.replace(/^\/nf\s*/i, '').trim();
    const subs = subsOf(cid);
    const nfLines = Object.entries(DB.nodeFilters || {})
      // 2026-10-28：只列本人订阅的条目。多用户授权后，这里原来会把别人的过滤关键词
      // 全部吐出来（显示成兜底标题「我的订阅」，用户还以为是自己的）。
      .filter(([sn, kws]) => Array.isArray(kws) && kws.length && subs.some((x) => x.name === sn))
      .map(([sn, kws]) => {
        const s = subs.find((x) => x.name === sn);
        return `· ${esc(subTitle(s) || sn)} — <code>${esc(kws.join('、'))}</code>`;
      });
    // 2026-10-25：测速「删除不可用」写入的精确排除名单也列出来，否则用户看不见
    const exLines = Object.entries(DB.nodeExclude || {})
      .filter(([sn, names]) => Array.isArray(names) && names.length && subs.some((x) => x.name === sn))
      .map(([sn, names]) => {
        const s = subs.find((x) => x.name === sn);
        return `· ${esc(subTitle(s) || sn)} — 精确排除 <b>${names.length}</b> 个`;
      });
    if (!arg) {
      return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: [
        '🧷 <b>节点过滤</b>',
        nfLines.length ? '<blockquote>' + nfLines.join('\n') + '</blockquote>' : '<i>（还没有任何过滤关键词）</i>',
        exLines.length ? '<blockquote>' + exLines.join('\n') + '</blockquote>' : '',
        '',
        '<b>用法</b>',
        '<code>/nf 自用 add 辣子鸡</code> — 给订阅加剔除关键词',
        '<code>/nf 自用 del 辣子鸡</code> — 删除关键词',
        '<code>/nf 自用 clear</code> — 清空该订阅全部过滤（含精确排除）',
    '<code>/path 香港 HK</code> — 按关键词批量改节点名（路径映射）',
    '<code>/pshare 1 3</code> — 生成可领取 3 次的私密分享链接',
        '<i>关键词模糊匹配节点名；精确排除由延迟测试页「删除不可用」写入。</i>',
      ].filter((x) => x !== '').join('\n') });
    }
    const parts = arg.split(/\s+/);
    const ref = parts[0];
    const op = (parts[1] || 'add').toLowerCase();
    const kws = parts.slice(2).map((k) => k.trim()).filter(Boolean);
    // 解析订阅：短码 → 标题 → 名称
    let sub = null, via = '';
    const entry = resolveCode(ref);
    if (entry && String(entry.cid) === String(cid)) {
      sub = subs.find((x) => x.name === entry.name);
      via = entry.code;
    }
    if (!sub) sub = subs.find((x) => (subTitle(x) || '').toLowerCase() === ref.toLowerCase());
    if (!sub) sub = subs.find((x) => x.name.toLowerCase() === ref.toLowerCase());
    if (!sub) {
      return send({ parse_mode: 'HTML', text: `⚠️ 找不到订阅「${esc(ref)}」。\n\n${listHead(subs, cid)}` });
    }
    DB.nodeFilters = DB.nodeFilters || {};
    const cur = DB.nodeFilters[sub.name] || [];
    if (op === 'del') {
      if (!kws.length) return send({ parse_mode: 'HTML', text: '⚠️ 用法：/nf ' + esc(ref) + ' del &lt;关键词&gt;' });
      const next = cur.filter((k) => !kws.some((x) => k.toLowerCase() === x.toLowerCase()));
      DB.nodeFilters[sub.name] = next;
      persist();
    } else if (op === 'clear') {
      DB.nodeFilters[sub.name] = [];
      // 2026-10-25：一并清空测速「删除不可用」写入的精确排除名单
      if (DB.nodeExclude && DB.nodeExclude[sub.name]) delete DB.nodeExclude[sub.name];
      persist();
    } else {
      if (!kws.length) return send({ parse_mode: 'HTML', text: '⚠️ 用法：/nf ' + esc(ref) + ' add &lt;关键词...&gt;' });
      const next = cur.slice();
      for (const k of kws) if (!next.some((x) => x.toLowerCase() === k.toLowerCase())) next.push(k);
      DB.nodeFilters[sub.name] = next;
      persist();
    }
    const now = DB.nodeFilters[sub.name] || [];
    const nowExact = nodeExcludeNames(sub.name).length;
    // 缓存失效 + 立即重建聚合（用户点更新立刻拿到过滤版，而不是等 202 预热）
    try {
      aggUrisCache.delete(String(cid));
      const aggEntry = Object.values(DB.codes || {}).find((c) => c && c.kind === 'agg' && String(c.cid) === String(cid));
      if (aggEntry) {
        for (const k of [...aggCache.keys()]) if (String(k).includes(String(aggEntry.code))) aggCache.delete(k);
        for (const t of ['FlClash', 'ClashMeta', 'NekoBox', 'sing-box', 'V2Ray']) {
          warmAggregate(aggEntry, t).catch(() => {});
        }
      }
      for (const k of [...rawNodeCache.keys()]) {
        if (k === sub.name || (sub.code && k === sub.code) || (via && k === via)) rawNodeCache.delete(k);
      }
    } catch { /* 缓存失效失败不影响规则保存 */ }
    const kb = { inline_keyboard: [[{ text: '📋 完整列表', callback_data: `detail:${sub.code || ''}` }]] };
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb, text: [
      `🧷 <b>节点过滤已更新</b> — ${esc(subTitle(sub) || sub.name)}`,
      now.length ? '<blockquote>当前关键词：<code>' + esc(now.join('、')) + '</code></blockquote>' : '<i>（该订阅已无过滤关键词）</i>',
      nowExact ? `<i>精确排除项：${nowExact} 个</i>` : '',
      '<i>聚合已触发重建，约 1-2 分钟后点「更新」即拿到过滤版。</i>',
    ].join('\n') });
  }

  if (/^\/r(\s|$)/i.test(text) || /^\/refresh/i.test(text)) {
    const subs = subsOf(cid);
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n把订阅链接发给我就能添加。' });
    const targets = subs.filter((s) => s.url && !s.local && !s.bundle);
    if (!targets.length) return send({ parse_mode: 'HTML', text: 'ℹ️ 没有可刷新的远程订阅（本地导入/合集无需刷新）。' });
    // 主菜单「🔄 更新所有」也走这里：先确认再更新，和列表页按钮保持同一套流程
    return send(refreshConfirmPayload(cid));
  }
  // 确认后真正执行更新（回调 lf:list:refreshdo 与文字「确认更新」都到这儿）
  if (/^确认更新$/.test(text)) {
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
    // 2026-12-25：拉取失败但存量节点还能连 → 不用管（不进待复核/暂时失败/一键删除）
    const _aiR = await applyAliveIgnore(healthGroups(list.filter((s) => s.url && !s.local && !s.bundle)));
    const g = _aiR.g;
    await sendUpdateReportFiles(cid, g, targets.length);
    const parts = [];
    parts.push(`🔄 <b>已刷新 ${targets.length} 个订阅</b>`);
    parts.push(healthStatsLine(g));
    if (failN) parts.push('<i>抓取失败已保留旧流量和到期数据（403 / 429 / 超时不会删除订阅或短码）。</i>');
    const detR = healthReviewText(cid, g);
    if (detR) parts.push('', detR);
    if (_aiR.ignored.size) parts.push('', aliveIgnoredNote(_aiR.ignored.size));
    parts.push('', HEALTH_RETAIN_NOTE);
    const _cleanR = healthCleanupGroups(cid, g).length;
    const _kbR = [];
    if (_cleanR) _kbR.push([{ text: '🗑 一键删除 ' + _cleanR + ' 条（失效/过期/耗尽）', callback_data: 'lf:list:healthdelask' }]);
    _kbR.push([{ text: '🩺 失效节点明细', callback_data: 'deadnodes:rescan' }]);
    _kbR.push([{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]);
    return send({
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: parts.join('\n'),
      reply_markup: { inline_keyboard: _kbR },
    });
  }

  // /del [n] —— 无编号时先列出来
  const del = text.match(/^\/del(?!node)(?:\s+(\d+))?/i);
  if (del) {
    const subs = subsOf(cid);
    if (!del[1]) return send({ parse_mode: 'HTML', text: `用法: /del &lt;编号&gt;\n\n${listHead(subs, cid)}` });
    const idx = Number(del[1]);
    const removed = subs[idx - 1];
    if (!removed) return send({ parse_mode: 'HTML', text: `⚠️ 没有编号 ${esc(del[1])}\n\n${listHead(subs, cid)}` });
    pushTrash(cid, removed, removed.code);
    subs.splice(idx - 1, 1);
    unbindCode(removed);
    setSubs(cid, subs);
    await ssJson(`/api/sub/${encodeURIComponent(removed.name)}`, { method: 'DELETE' });
    return send({
      parse_mode: 'HTML',
      text: `🗑 <b>已删除</b>\n<blockquote>${esc(subTitle(removed))}</blockquote>\n<i>剩余 ${subs.length} 个订阅 · 30 天内可恢复（♻️ 撤销删除）</i>`,
    });
  }

  // /undo —— 回收站（撤销删除）
  if (/^\/undo(\s|$)/i.test(text)) return send(trashPanelText(cid));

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
      return send({ parse_mode: 'HTML', text: `⚠️ <b>延迟测试内核未部署</b>\n\n把 mihomo 二进制放到 <code>${esc(MIHOMO_BIN)}</code> 即可启用 /speed。\n<i>下载: github.com/MetaCubeX/mihomo/releases (linux-amd64)</i>` });
    }
    if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' });
    if (!sp[1]) return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: `用法: /speed &lt;编号&gt;\n测出各节点真实延迟，标记存活/不可用。\n\n${listHead(subs, cid)}` });
    const sub = subs[Number(sp[1]) - 1];
    if (!sub) return send({ parse_mode: 'HTML', text: `没有编号 ${sp[1]}。\n\n${listHead(subs, cid)}` });
    setSubs(cid, subs); // 保存 bindCode 写入的 code
    const code = bindCode('sub', cid, sub);
    return send({
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: `⚡ <b>准备延迟测试</b> · ${esc(short(subTitle(sub)))}\n<blockquote>📦 ${sub.flow?.nodes || '?'} 个节点\n⏱ 预计 10-60 秒</blockquote>`,
      reply_markup: { inline_keyboard: [[{ text: '▶️ 开始延迟测试', callback_data: `speed:${code}` }], [{ text: '⬅️ 返回', callback_data: `back:${code}` }]] },
    });
  }

  // /deadnodes [编号|all] —— 失效节点清单（节点级体检）
  if (/^\/deadnodes(\s|$)/i.test(text)) return cmdDeadNodes(cid, text, send);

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
        `<code>${esc(page)}</code>`,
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
          `<code>${esc(page)}</code>`,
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
        `全部格式：<code>${esc(page)}</code>`,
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
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: `<b>短链已生成</b>\n<code>${esc(link)}</code>\n\n访问即跳转:\n<code>${esc(url)}</code>` });
  }
  // 兼容 /k /s 短命令
  if (/^\/(k|s)(\s|$)/i.test(text)) {
    const url = pickUrl(text);
    if (!url) return send({ parse_mode: 'HTML', text: `用法:\n<code>/short https://…</code>` });
    const code = await makeShort(url);
    return send({ parse_mode: 'HTML', text: `<b>短链已生成</b>\n<code>${esc(`${PUBLIC_BASE}/s/${code}`)}</code>` });
  }

  // ── Python 端独有功能补齐（/sort /find /share /rename /del /speed /panel /auto
  //    /renumber /temp /expire /export /token /rule /collect）──
  if (/^\/[a-zA-Z]+(\s|$)/.test(text)) {
    COMPAT.register({ DB, persist, subsOf, setSubs, bindCode, subPageLink, subTitle,
      listPages, subStatus, short, esc, effTotal, effUsed, effExpire, effExpireNever,
      effUnlimited, hum, soonText, bundlePanelText, PUBLIC_BASE });
    if (await COMPAT.route(cid, text, send)) return;
  }

  // 文字快捷入口(兼容旧版键盘点击/直接输入中文)
  // 底部键盘按钮的文字匹配（键盘发来的是纯文本消息）
  // ReplyKeyboard 文本会携带 emoji 的变体选择符（U+FE0E/U+FE0F）和 ZWJ，
  // 仅删除固定 emoji 容易留下不可见字符，导致中文快捷入口匹配失败。
  const tnorm = menuTextNorm(text);
  if (/^(重置令牌|订阅筛选)$/.test(tnorm)) return cbListAction({id: '', message: msg}, cid, msg.message_id, 'lf', [tnorm === '重置令牌' ? 'resettoken' : 'filters']);
  if (/^(订阅列表|列表)$/.test(tnorm)) return send(await listPagePayload(subsOf(cid), cid, 1));
  if (/^(开始|开始 \/ 主菜单|主菜单|菜单)$/.test(tnorm)) return send({ ...menuText(subsOf(cid), cid), reply_markup: MAIN_KEYBOARD });
  if (/^(临期列表|临期提醒|临期|到期)$/.test(tnorm)) return send(subsOf(cid).length ? soonText(subsOf(cid)) : { text: '还没有订阅。' });
  if (/^(聚合链接|聚合订阅|聚合)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/agg' });
  if (/^(更新订阅|刷新流量|刷新|更新所有)$/.test(tnorm)) return handleMessage({ chat: { id: cid }, text: '/r' });
  // 📦 单节点合集：管理本地合集（查看/整合/导出）
  if (/^(自建合集|合集|单节点合集)$/.test(tnorm)) return send(bundlePanelText(cid));
  // 🛡 去广告：打开面板（点一次看状态，用 /ad lite|full|off 切换）
  if (/^(去广告|广告过滤|adblock)$/.test(tnorm)) return send(adPanelText(cid));
  if (/^(订阅安全|防盗用|安全|lock)$/.test(tnorm)) return send(guardPanelText(cid));
  // ♻️ 撤销删除：回收站（30 天内可恢复）
  if (/^(撤销删除|回收站|恢复删除)$/.test(tnorm)) return send(trashPanelText(cid));
  // 👥 授权管理：谁能用这个 bot（管理员专用）
  if (/^(授权管理|授权|用户管理|白名单)$/.test(tnorm)) {
    if (!isAdmin(cid)) return send({ parse_mode: 'HTML', text: '🔒 <b>仅管理员可查看授权管理</b>' });
    return send(authPanelText());
  }
  // 🚦 分流规则：打开面板（带开关按钮）
  if (/^(分流规则|分流|规则分流|routing)$/.test(tnorm)) return send(routePanelText(cid));
  // 🧩 格式列表：按系统分类的全部格式
  if (/^(格式列表|格式|全部格式)$/.test(tnorm)) return send(formatsText());
  // 🔍 入口/出口探测：/probe 编号
  if (/^\/probe(\s|$)/i.test(text)) {
    const arg = text.replace(/^\/probe\s*/i, '').trim();
    const subs = subsOf(cid);
    if (!arg) {
      return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: [
        '🔍 <b>入口/出口探测</b>',
        '<i>看每个节点「客户端连到哪」和「流量从哪出去」</i>',
        '',
        '<b>用法</b>',
        '<code>/probe 3</code> 探测列表第 3 条订阅',
        '<code>/probe agg</code> 探测聚合订阅',
        '',
        '<i>也能在订阅详情页或「⚡ 延迟测试」报告里点「🔍 入口/出口」。</i>',
        '<i>最多探测 ' + PROBE_MAX_NODES + ' 个节点（可用 PROBE_MAX_NODES 调整）。</i>',
      ].join(String.fromCharCode(10)) });
    }
    let entry = null;
    if (/^agg$/i.test(arg)) {
      const aggCode = bindCode('agg', cid);
      entry = resolveCode(aggCode);
    } else {
      const idx = Number(arg);
      if (Number.isFinite(idx) && idx >= 1) {
        const s = subs[idx - 1];
        if (s) entry = resolveCode(bindCode('sub', cid, s));
      } else {
        const e = resolveCode(arg);
        if (e && String(e.cid) === String(cid)) entry = e;
      }
    }
    if (!entry) {
      return send({ parse_mode: 'HTML', text: `⚠️ 找不到「${esc(arg)}」。

${listHead(subs, cid)}` });
    }
    if (speedRunning) return send({ parse_mode: 'HTML', text: '⏳ 已有延迟测试/探测在进行，请稍后再试。' });
    speedRunning = true;
    let mid2 = null;
    try {
      const first = await tgCall('sendMessage', { chat_id: cid, parse_mode: 'HTML', text: '🔍 <b>探测入口/出口</b>' + String.fromCharCode(10) + '<i>准备中…</i>' });
      mid2 = mid2 || first?.result?.message_id || 1;
      const upd = (t) => editMsg(cid, mid2, { parse_mode: 'HTML', disable_web_page_preview: true, text: t }).catch(() => {});
      const data = await runExitProbe(cid, entry, upd);
      if (data.err) return editMsg(cid, mid2, { parse_mode: 'HTML', disable_web_page_preview: true, text: data.err });
      cacheExitProbe(entry.code, data);
      if (await presentExitProbe(cid, mid2, entry, data)) return;
      if (await sendProbeTables(cid, mid2, entry, data)) return;
      return editMsg(cid, mid2, { parse_mode: 'HTML', text: '⚠️ 生成表格失败，请重试或点「导出报告」。' });
    } finally { speedRunning = false; }
  }

  // ⚡ 节点测速：列出当前页订阅供选择（只针对选定订阅测速）
  if (/^(延迟测试|节点测速|延迟测试)$/.test(tnorm)) return send(speedPickerText(cid));
  if (/^(帮助|帮助菜单|使用帮助)$/.test(tnorm)) return send({ ...helpText(), reply_markup: MAIN_KEYBOARD });
  // 🧪 AI API 识别：中文快捷入口与 /ai 同一提示
  if (/^(ai测试|识别ai|ai识别|ai接口测试|apikey识别|人工智能)$/i.test(tnorm)) return send(aiUsagePayload());

  // ── AI API 地址 + Key 自动识别（2026-12-26）────────────────────────────
  // 必须放在节点/订阅解析之前：否则「https://api.deepseek.com/v1|sk-…」会被 pickUrls
  // 当成订阅链接去拉取。没有任何 AI 信号时返回 null，原逻辑继续。
  {
    const _aiParsed = AI.parseAiInput(text);
    if (AI.hasAiSignal(_aiParsed)) {
      let _aiMid = null;
      if (_aiParsed.pairs.length) {
        const _aiMsg = await send({ parse_mode: 'HTML', text: '🧪 识别到 AI API 凭据，正在测试…' });
        _aiMid = _aiMsg?.result?.message_id ?? null;
      }
      const _aiResults = _aiParsed.pairs.length ? await AI.runAiProbe(_aiParsed, guardedFetchText) : [];
      if (await sendAiRich(cid, _aiMid, _aiParsed, _aiResults, MAIN_KEYBOARD)) return;
      const _aiReport = AI.formatAiReport(_aiParsed, _aiResults);
      if (_aiReport) {
        return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: _aiReport.slice(0, 4000), reply_markup: MAIN_KEYBOARD });
      }
    }
  }

  // 粘贴节点链接 → 并入单节点合集；粘贴订阅正文(base64/YAML) → 独立本地订阅
  if (looksLikeNodes(text) || looksLikeB64Sub(text) || looksLikeConfigText(text)) {
    const uris = nodeUris(text);
    if (uris.length) {
      const { text: head, entry } = await addSingleNodes(cid, uris);
      // 2026-11-15 修复：之前只要解析出节点就直接 return，同一段文本里的 http 订阅链接
      // 被整段丢掉 —— 用户「链接+节点」一起贴时会以为订阅链接失效了。
      const mixed = pickUrls(text).filter((u) => u && !uris.includes(u));
      const parts = [head];
      if (mixed.length) {
        const MAX_MIX = Number(process.env.MAX_BATCH_LINKS || 30);
        const res = [];
        for (const u of mixed.slice(0, MAX_MIX)) {
          try {
            const r = await addSub(cid, u);
            const tag = r.invalid ? '❌' : (r.merged ? '📦' : '✅');
            res.push(`${tag} ${esc(short((r.entry && r.entry.title) || u, 30))}`);
          } catch (e) {
            res.push(`❌ <code>${esc(short(u, 36))}</code>\n  <i>${esc(short(e.message || String(e), 40))}</i>`);
          }
        }
        parts.push(`\n\n🔗 <b>同步处理 ${res.length} 条订阅链接</b>\n<blockquote>${res.join('\n')}</blockquote>`);
      }
      return send({
        parse_mode: 'HTML', disable_web_page_preview: true, text: parts.join(''),
        ...(entry ? { reply_markup: actionButtons(entry) } : {}),
      });
    }
    const { text: head, list } = await importLocal(cid, text);
    const payload = await listPagePayload(list, cid, 1);
    return send({ ...payload, text: `${head}\n\n${payload.text}` });
  }

  // 2026-10-25：支持一次粘贴多条订阅链接（之前只加第一条）
  const links = pickUrls(text);
  if (links.length === 1) {
    const r = await addSub(cid, links[0]);
    // 2026-12-18：添加成功 → 直接回「节点订阅库」样式详情卡片
    // （📦 名称（状态）/ 订阅链接可点即复制 / 引用块 7 行 / 📡 节点列表块），不再回列表页
    if (!r.invalid && !r.merged && r.entry) {
      return send(await detailPayload(cid, r.entry));
    }
    const payload = await listPagePayload(r.list, cid, 1);
    return send({ ...payload, text: `${r.text}\n\n${payload.text}` });
  }
  if (links.length > 1) {
    const MAX_BATCH = Number(process.env.MAX_BATCH_LINKS || 30);
    const batch = links.slice(0, MAX_BATCH);
    const skipped = links.length - batch.length;
    await tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: `📥 <b>批量添加 ${batch.length} 条订阅…</b>\n<i>逐条拉取中，请稍候</i>`,
    });
    const okList = [], mergeList = [], failList = [];
    for (const u of batch) {
      try {
        const r = await addSub(cid, u);
        if (r.invalid) {
          const why = String(r.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
          failList.push({ url: u, why });
        } else if (r.merged) {
          mergeList.push({ url: u, title: (r.entry && r.entry.title) || '' });
        } else {
          okList.push({ url: u, title: (r.entry && r.entry.title) || '' });
        }
      } catch (e) {
        failList.push({ url: u, why: (e.message || String(e)).slice(0, 80) });
      }
    }
    const lines = ['✅ <b>批量添加完成</b>'];
    lines.push(`<blockquote>成功 <b>${okList.length}</b> · 并入合集 <b>${mergeList.length}</b> · 失败 <b>${failList.length}</b>${skipped ? ` · 跳过 <b>${skipped}</b>（超过 ${MAX_BATCH} 上限）` : ''}</blockquote>`);
    if (okList.length) {
      lines.push('', '<b>已添加</b>');
      lines.push('<blockquote>' + okList.slice(0, 15).map((x) => `· ${esc(short(x.title || '订阅', 22))}`).join('\n')
        + (okList.length > 15 ? `\n<i>… 其余 ${okList.length - 15} 条</i>` : '') + '</blockquote>');
    }
    if (mergeList.length) {
      lines.push('', '<b>并入单节点合集</b>');
      lines.push('<blockquote>' + mergeList.slice(0, 10).map((x) => `· ${esc(short(x.title || '', 22))}`).join('\n') + '</blockquote>');
    }
    if (failList.length) {
      lines.push('', '<b>失败</b>');
      lines.push('<blockquote>' + failList.slice(0, 10).map((x) => `· <code>${esc(short(x.url, 40))}</code>\n  <i>${esc(x.why)}</i>`).join('\n')
        + (failList.length > 10 ? `\n<i>… 其余 ${failList.length - 10} 条</i>` : '') + '</blockquote>');
    }
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n') });
  }

  // 2026-11-15 修复：识别不到时不再静默回主菜单（用户会以为「点了没反应/链接拉不到」），
  // 明确告知支持哪些形态，并照常给主菜单。
  await send({
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: '⚠️ <b>没识别到订阅链接或节点</b>\n'
      + '<blockquote>支持：<b>http(s) 订阅链接</b>、<b>节点链接</b>（vless / vmess / ss / ssr / trojan / hysteria2 / tuic / anytls / socks）'
      + '、<b>base64 订阅正文</b>、<b>Clash / Sing-box 的 YAML·JSON 配置</b>。\n多条链接可用换行、空格、逗号、顿号、竖线分隔。</blockquote>',
    reply_markup: { inline_keyboard: [[{ text: '❓ 使用帮助', callback_data: 'help' }]] },
  });
  return send(menuText(subsOf(cid), cid));
}

// 下载 Telegram 文件并返回原始字节
async function downloadTgFile(fileId, timeoutMs = 20000) {
  const meta = await tgCall('getFile', { file_id: fileId });
  const fp = meta?.result?.file_path;
  if (!fp) throw new Error('文件下载失败，请重试。');
  const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${fp}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`文件下载失败（HTTP ${r.status}）`);
  return Buffer.from(await r.arrayBuffer());
}

// 处理图片消息：识别二维码里的订阅链接 / 节点链接（2026-11-05）
// 客户端导入订阅时给用户看的二维码图可以直接转发给 bot，省掉复制链接。
async function handlePhoto(msg) {
  const cid = msg.chat?.id;
  if (!cid) return;
  if (!allowed(cid)) {
    return tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: authGateText(cid), reply_markup: authGateMarkup(cid),
    });
  }
  const fid = largestPhoto(msg);
  if (!fid) return tgCall('sendMessage', { chat_id: cid, text: '无法读取该图片。' });

  let texts;
  try {
    const buf = await downloadTgFile(fid);
    const r = await decodeQrImage(buf);
    if (!r.ok) {
      if (/未安装/.test(r.error)) {
        return tgCall('sendMessage', {
          chat_id: cid, parse_mode: 'HTML',
          text: '⚠️ <b>二维码识别未启用</b>\n' + esc(r.error),
        });
      }
      return tgCall('sendMessage', { chat_id: cid, text: `图片识别失败：${r.error}` });
    }
    texts = r.texts;
  } catch (e) {
    return tgCall('sendMessage', { chat_id: cid, text: `图片下载失败：${e.message}` });
  }

  if (!texts.length) {
    return tgCall('sendMessage', {
      chat_id: cid, parse_mode: 'HTML',
      text: '🔍 <b>没在图片里找到二维码</b>\n<blockquote>请确认二维码完整入镜、没被裁切或反光遮挡。也可以直接把订阅链接或节点链接发给我。</blockquote>',
    });
  }

  // 多个码：逐个尝试导入，汇总结果
  const results = [];
  for (const t of texts.slice(0, 10)) {
    try {
      const { text: head, list } = await importLocal(cid, t, '二维码导入');
      results.push({ ok: true, head, count: list.length, src: t });
    } catch (e) {
      results.push({ ok: false, why: e.message || String(e), src: t });
    }
  }

  const okList = results.filter((x) => x.ok);
  const failList = results.filter((x) => !x.ok);
  const lines = [`📷 <b>识别到 ${texts.length} 个二维码</b>`];
  lines.push(`<blockquote>成功 <b>${okList.length}</b> · 失败 <b>${failList.length}</b></blockquote>`);
  if (okList.length) {
    for (const x of okList) {
      lines.push('', String(x.head || '已导入').slice(0, 300));
    }
  }
  if (failList.length) {
    lines.push('', '<b>失败</b>');
    lines.push('<blockquote>' + failList.map((x) => `· <code>${esc(short(x.src, 40))}</code>\n  <i>${esc(String(x.why).slice(0, 100))}</i>`).join('\n') + '</blockquote>');
  }
  const payload = okList.length === 1
    ? await listPagePayload((await importLocal(cid, okList[0].src, '二维码导入')).list, cid, 1)
    : null;
  return tgCall('sendMessage', {
    chat_id: cid, ...(payload || { parse_mode: 'HTML', disable_web_page_preview: true }),
    text: payload ? `${lines.join('\n')}\n\n${payload.text}` : lines.join('\n'),
  });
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
    // 上传的 .env / JSON / txt 里如果是 AI API 地址 + Key，先走 AI 识别与探测
    const _aiParsed = AI.parseAiInput(buf);
    if (AI.hasAiSignal(_aiParsed)) {
      const _aiResults = _aiParsed.pairs.length ? await AI.runAiProbe(_aiParsed, guardedFetchText) : [];
      if (await sendAiRich(cid, null, _aiParsed, _aiResults, MAIN_KEYBOARD)) return;
      const aiRep = AI.formatAiReport(_aiParsed, _aiResults);
      if (aiRep) {
        return tgCall('sendMessage', {
          chat_id: cid, parse_mode: 'HTML', disable_web_page_preview: true,
          text: aiRep.slice(0, 4000), reply_markup: MAIN_KEYBOARD,
        });
      }
    }
    const { text: head, list } = await importLocal(cid, buf, fname.replace(/\.[a-z0-9]+$/i, ''));
    const payload = await listPagePayload(list, cid, 1);
    return tgCall('sendMessage', {
      chat_id: cid, ...payload,
      text: `${head}\n\n${payload.text}`,
    });
  } catch (e) {
    return tgCall('sendMessage', { chat_id: cid, text: `解析失败: ${e.message}` });
  }
}

async function handleUpdate(u) {
  if (u.callback_query) return handleCallback(u.callback_query);
  if (u.message?.document) return handleDocument(u.message);
  // 图片消息：尝试识别二维码（订阅链接 / 节点链接）
  if (u.message?.photo) return handlePhoto(u.message);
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
  // Python 补齐层（compat_node.mjs）的 inline 回调：原先只接了 route()，callback()
  // 一次都没调用过，导致 /sort /auto 的按钮点下去毫无反应。必须放在 allowed() 之后。
  if (op === 'cpsort' || op === 'cpauto' || op === 'cptemp' || op === 'cpdel') {
    COMPAT.register({ DB, persist, subsOf, setSubs, bindCode, subPageLink, subTitle,
      listPages, subStatus, short, esc, effTotal, effUsed, effExpire, effExpireNever,
      effUnlimited, hum, soonText, bundlePanelText, PUBLIC_BASE });
    const sendCb = payload => tgCall('sendMessage', { chat_id: cid, ...payload });
    const ansCb = (t, alert) => tgCall('answerCallbackQuery', { callback_query_id: q.id, text: t || '', show_alert: !!alert });
    if (await COMPAT.callback(cid, data, sendCb, ansCb)) return;
  }
  // 列表分页/功能回调：不带 code，需在 resolveCode 之前拦截
  // 🩺 失效节点清单：翻页 / 导出 / 重新体检
  if (op === 'deadnodes') {
    const hit = DEADNODES_CACHE.get(String(cid));
    const fresh = hit && Date.now() - hit.ts <= DEADNODES_TTL;
    if (code === 'noop') return tgCall('answerCallbackQuery', { callback_query_id: q.id });
    if (code === 'page') {
      if (!fresh) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '清单已过期，请重新体检', show_alert: true });
      const v = deadNodesRender(hit.rec, Number(rest[0]) || 0);
      await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      return tgCall('editMessageText', {
        chat_id: cid, message_id: mid, parse_mode: 'HTML', disable_web_page_preview: true,
        text: v.text, reply_markup: deadNodesKb(v.page, v.pages, hit.rec.bad > 0),
      }).catch(() => {});
    }
    if (code === 'export') {
      if (!fresh) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '清单已过期，请重新体检', show_alert: true });
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '正在发送…' });
      const body = deadNodesExportText(hit.rec);
      return tgCall('sendDocument', {
        chat_id: cid,
        document: new Blob([body], { type: 'text/plain; charset=utf-8' }),
        file_name: 'dead_nodes.txt',
        caption: `📄 失效节点清单 · ${hit.rec.bad} 个`,
      });
    }
    if (code === 'cancel') {
      DEADNODES_CANCEL.add(String(cid));
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '正在取消…' });
      return;
    }
    if (code === 'rescan') {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '重新体检中…' });
      return cmdDeadNodes(cid, '/deadnodes all', (p) => tgCall('sendMessage', { chat_id: cid, ...p }));
    }
    return tgCall('answerCallbackQuery', { callback_query_id: q.id });
  }
  if (op === 'lp' || op === 'np' || op === 'lf') return await cbListAction(q, cid, mid, op, rest);
  // 分流开关：也是无 code 的回调（rt:<目标状态>，在 resolveCode 之前拦截）
  // 防盗用开关（lk:ip / lk:ua / lk:rate / lk:re）
  // ♻️ 撤销删除（回收站）：无 code 的回调，在 resolveCode 之前拦截
  if (op === 'undo') {
    if (!allowed(cid)) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '未授权', show_alert: true });
    const act = code;
    if (act === 'list') {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      return editMsg(cid, mid, trashPanelText(cid));
    }
    if (act === 'do') {
      const tid = rest[0] || '';
      const r = await restoreFromTrash(cid, tid);
      if (!r.ok) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: r.why || '恢复失败', show_alert: true });
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已恢复' });
      const panel = trashPanelText(cid);
      return editMsg(cid, mid, {
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: `♻️ <b>已恢复</b>：${esc(short(subTitle(r.sub), 24))}\n`
          + (r.regOk ? '<i>转换链接已重建</i>' : '<i>⚠️ Sub-Store 注册失败，稍后可在详情页重试</i>')
          + '\n\n' + panel.text,
        reply_markup: panel.reply_markup || { inline_keyboard: [[{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]] },
      });
    }
    return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '未知操作' });
  }
  if (op === 'lk') {
    const cur = ipLockOf(cid) || {};
    const act = code;
    if (act === 'ip') {
      if (cur.on) setIpLock(cid, { ...cur, on: false, ip: '' });
      else setIpLock(cid, { ...cur, on: true, ip: '', at: 0 });
    } else if (act === 'ua') {
      setIpLock(cid, { ...cur, uaCheck: !cur.uaCheck });
    } else if (act === 'rate') {
      setIpLock(cid, { ...cur, rateLimit: !rateLimitOf(cid) });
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
  // 2026-11-15：粘贴识别失败提示里的「使用帮助」按钮。此前没有任何 op==='help' 分支，
  // 点下去会走 resolveCode → null → 弹「该订阅已不存在」，属我自己引入的孤儿回调。
  if (op === 'help') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return editMsg(cid, mid, { ...helpText(), reply_markup: { inline_keyboard: [[{ text: '🏠 主菜单', callback_data: 'lp:list:1' }]] } });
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
  let entry0 = resolveCode(code);
  // 合集面板进来时集合可能还没绑短码（exitprobe: 后为空）→ 现绑一个，
  // 探测结果要在 10 分钟缓存里按 code 复用，不能每次重新算。
  if (!entry0 && op === 'exitprobe') {
    const b = bundleOf(cid);
    if (b && b.nodes?.length) {
      b.code = b.code || bindCode('sub', cid, b);
      setSubs(cid, subsOf(cid));
      entry0 = { kind: 'sub', cid: String(cid), name: b.name, code: b.code, title: BUNDLE_TITLE, bundle: true };
    }
  }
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
  if (op === 'editurl') {
    await tgCall('answerCallbackQuery', { callback_query_id: q.id });
    return await cbEditUrlAsk(q, cid, mid, entry0);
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
        // 二维码页默认是 ClashMeta 订阅原文，把地址亮出来方便对照
        ...(client === 'smart' ? [`🔳 二维码对应：<code>${esc(`${PUBLIC_BASE}/d/${encodeURIComponent(live.code)}/${DEFAULT_FMT}`)}</code>`] : []),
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
    // 2026-11-29：点下去先秒回，不把界面卡在「等 TG 响应」这一步
    if (op === 'speed') { tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '开始延迟测试…' }).catch(() => {}); const _p = await runSpeedFlow(cid, entry, mid); if (_p && typeof _p === 'object') return await editMsg(cid, mid, _p); return; }
    if (op === 'sexport') { await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '导出中…' }); const p = await exportAliveSub(cid, entry); return await editMsg(cid, mid, p); }
    if (op === 'sclean') { await tgCall('answerCallbackQuery', { callback_query_id: q.id }); const p = await cleanDeadBundle(cid, entry); return await editMsg(cid, mid, p); }
    if (op === 'sdeldead') { await tgCall('answerCallbackQuery', { callback_query_id: q.id }); return await editMsg(cid, mid, deleteDeadConfirm(cid, entry)); }
    if (op === 'exitprobe') {
      // 同一订阅 10 分钟内的探测结果直接复用（探测本身要跑内核 + 并发 curl，很贵）
      const force = String(rest[0] || '') === 'force';
      // 从图片消息点「重新探测」时不能 editMessageText，得新开一条进度消息
      const fromPhoto = !!q.message?.photo;
      const cached = force ? null : exitCache.get(entry.code);
      if (cached?.data && Date.now() - cached.at < 10 * 60 * 1000) {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: `使用 ${hhmm(cached.at)} 的探测结果` });
        if (await presentExitProbe(cid, fromPhoto ? null : mid, entry, cached.data, { cachedAt: cached.at })) return;
        const payload = exitProbeReport(cid, entry, cached.data, { cachedAt: cached.at });
        return fromPhoto ? tgCall('sendMessage', { chat_id: cid, ...payload }) : editMsg(cid, mid, payload);
      }
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: force ? '重新探测…' : '探测中…' });
      if (speedRunning) {
        const busy = { parse_mode: 'HTML', text: '⏳ 已有延迟测试/探测在进行，请稍后再试。' };
        return fromPhoto ? tgCall('sendMessage', { chat_id: cid, ...busy }) : editMsg(cid, mid, busy);
      }
      speedRunning = true;
      let progMid = mid;
      if (fromPhoto) {
        const r = await tgCall('sendMessage', { chat_id: cid, parse_mode: 'HTML', text: '🔍 <b>探测入口/出口</b>' + String.fromCharCode(10) + '<i>准备中…</i>' });
        progMid = r?.result?.message_id || mid;
      }
      try {
        const upd = (t) => editMsg(cid, progMid, { parse_mode: 'HTML', disable_web_page_preview: true, text: t }).catch(() => {});
        const data = await runExitProbe(cid, entry, upd);
        if (data.err) return editMsg(cid, progMid, { parse_mode: 'HTML', disable_web_page_preview: true, text: data.err });
        cacheExitProbe(entry.code, data);
        if (await presentExitProbe(cid, progMid, entry, data)) return;
        if (await sendProbeTables(cid, progMid, entry, data)) return;
        return editMsg(cid, progMid, { parse_mode: 'HTML', text: '⚠️ 生成表格失败，请重试或点「导出报告」。' });
      } finally { speedRunning = false; }
    }
    if (op === 'exittext' || op === 'exitimage') {
      const wantImage = op === 'exitimage';
      await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: wantImage ? '生成图片…' : '表格…' });
      const cached = exitCache.get(entry.code);
      if (!cached?.data) {
        return tgCall('sendMessage', { chat_id: cid, parse_mode: 'HTML', text: '⚠️ 探测结果已过期，请重新点「🔍 入口/出口」。' });
      }
      if (wantImage) {
        const ok = await sendProbeImages(cid, entry, cached.data, { cachedAt: cached.at });
        if (ok) return;
        // 图片渲染不可用时别只报错：直接回退到文本表格，用户至少拿得到结果
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '图片不可用，已发文本表' });
        return sendProbeTables(cid, null, entry, cached.data, { cachedAt: cached.at });
      }
      for (const msg of exitProbeMessages(entry, cached.data, { cachedAt: cached.at })) {
        await tgCall('sendMessage', { chat_id: cid, ...msg });
      }
      return;
    }
    if (op === 'exitback') {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      return tgCall('sendMessage', { chat_id: cid, ...(await detailPayload(cid, entry)) });
    }
    if (op === 'exitcsv') {
      await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      const content = exitProbeFile(cid, entry);
      if (!content) return editMsg(cid, mid, { parse_mode: 'HTML', text: '⚠️ 没有可导出的探测结果，请先点「🔍 查入口/出口」。' });
      return tgCall('sendDocument', {
        chat_id: cid,
        document: new Blob([content], { type: 'text/plain; charset=utf-8' }),
        file_name: `exit-probe-${entry.code}.txt`,
        caption: '📄 入口/出口探测报告',
      });
    }
    if (op === 'sdeldeadok') { await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '处理中…' }); return await editMsg(cid, mid, await deleteDeadNodes(cid, entry)); }
    // 2026-12-01：runSpeedFlow 在「手机执行器在线」分支直接 return cnSubmit 的 payload，
    // 自己不 editMsg（ack 帧除外），而这里又把返回值丢掉了 —— 结果「重新提交」点下去
    // 界面没有任何变化（任务号/刷新键只存在于返回值里）。与 op==='speed' 同一口径回写。
    if (op === 'cnretest') { tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '开始延迟测试…' }).catch(() => {}); const _p = await runSpeedFlow(cid, entry, mid); if (_p && typeof _p === 'object') return await editMsg(cid, mid, _p); return; }
    if (op === 'cnresult') { await tgCall('answerCallbackQuery', { callback_query_id: q.id }); const p = await cnShowResult(cid, entry, mid); return await editMsg(cid, mid, p); }
    if (op === 'cnexport') { await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '导出中…' }); const p = await cnExportAlive(cid, entry); return await editMsg(cid, mid, p); }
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
  if (process.env.__DBG_EDIT__) console.error('__DBG_EDIT__ start mid=' + mid);
  const sig = `${cid}:${mid}:${payload.text}:${JSON.stringify(payload.rich_message || {})}:${JSON.stringify(payload.reply_markup || {})}`;
  if (editCache.get(`${cid}:${mid}`) === sig) {
    return { ok: true, skipped: true };   // 与上次渲染完全相同，无需再发
  }
  const r = await tgCall('editMessageText', { chat_id: cid, message_id: mid, ...payload });
  if (r && r.ok) {
    editCache.set(`${cid}:${mid}`, sig);
    if (editCache.size > 500) editCache.clear();
  } else if (r && /message is not modified/i.test(String(r.description || ''))) {
    // 内容与当前一致也算成功：缓存写上，别再反复重试
    editCache.set(`${cid}:${mid}`, sig);
    if (editCache.size > 500) editCache.clear();
    return { ok: true, skipped: true };
  } else {
    // 以前这里静默失败，用户只看到「一直没结果」。把原因打出来。
    console.error('editMsg failed:', tgStatus(r));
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
        { text: '⚡ 延迟测试', callback_data: `speed:${entry.code}` },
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
      if (!q.id) return;
      return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: `第 ${rest[0]} 页 / 共 ${rest[1]} 页` });
    }
    if (op === 'lp') {
      const page = Number(rest[0]) || 1;
      const payload = await listPagePayload(subsOf(cid), cid, page);
      if (q.id) await tgCall('answerCallbackQuery', { callback_query_id: q.id });
      return editMsg(cid, mid, payload);
    }
    if (op === 'lf') {
      const action = rest[0];
      if (action === 'jump') {
        // 2026-11-08 修复：以前只换了提示文案，没记住「等我输入页码」。
        // 用户回一句 33 会掉到普通消息分发里被当成非法订阅链接，跳转永远不生效。
        pendingListJump[cid] = { at: Date.now() };
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '请输入页码' });
        return editMsg(cid, mid, { parse_mode: 'HTML', text: '<b>🔢 跳转页</b>\n\n请发送页码，例如 <code>3</code>。', reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }]] } });
      }
      if (action === 'home') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return tgCall('sendMessage', { chat_id: cid, ...menuText(subsOf(cid), cid), reply_markup: MAIN_KEYBOARD });
      }
      if (action === 'filters') {
        if (q.id) await tgCall('answerCallbackQuery', {callback_query_id:q.id});
        const payload=filterPanelPayload(cid,rest[1],rest[2]);
        return q.id ? editMsg(cid,mid,payload) : tgCall('sendMessage',{chat_id:cid,...payload});
      }
      // 🩺 体检：统计 + 列出疑似失效订阅具体条目（不发文件）
      if (action === 'health') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, await healthPanelPayload(cid));
      }
      // 已发送的旧键盘仍能回调 delfailed。执行入口本身只展示报告，不触及订阅或短链。
      if (action === 'delfailed') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '未证实存量节点全部失效，已保留订阅' });
        return editMsg(cid, mid, await healthPanelPayload(cid));
      }
      // 🗑 一键删除（2026-12-04）：确认页 → 执行。只吃「确认失效 + 已过期」
      if (action === 'healthdelask') {
        const remote = subsOf(cid).filter(s => s.url && !s.local && !s.bundle);
        // 2026-12-25：有活节点的不进删除清单
        const ask = cleanupAskPayload(cid, (await applyAliveIgnore(healthGroups(remote))).g);
        if (!ask) {
          await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '没有可删除的订阅' });
          return editMsg(cid, mid, await healthPanelPayload(cid));
        }
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, ask);
      }
      if (action === 'healthdelok') {
        return healthCleanupDo(q, cid, mid);
      }
      // 🔄 暂不删除：体检时用户选择保留疑似失效订阅，回到订阅列表
      if (action === 'keepfailed') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const payload = await listPagePayload(subsOf(cid), cid, 1);
        return editMsg(cid, mid, payload);
      }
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
            `<code>${esc(page)}</code>`,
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
      if (action === 'auth') {
        if (!isAdmin(cid)) {
          return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '🔒 仅管理员可用', show_alert: true });
        }
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(authPanelText()));
      }
      if (action === 'trash') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, withListBack(trashPanelText(cid)));
      }
      if (action === 'resettoken') {
        if (q.id) await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const subs = subsOf(cid).filter((x) => x.url);
        const payload = !subs.length ? {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: '🔑 <b>重置令牌</b>\n\n暂无远程订阅可重置。\n\n<i>本地导入和合集无令牌机制，无需重置。</i>',
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }]] },
        } : (() => {
          const kb = subs.slice(0, 20).map((s) => [{ text: `${s.title || '订阅'} [${s.code}]`, callback_data: `lf:list:tokenone:${s.code}` }]);
          kb.push([{ text: '⬅️ 返回列表', callback_data: 'lp:list:1' }]);
          return {
            parse_mode: 'HTML', disable_web_page_preview: true,
            text: '🔑 <b>重置令牌</b>\n\n点击订阅即可重新生成短码（旧链接立即失效）：',
            reply_markup: { inline_keyboard: kb },
          };
        })();
        return q.id ? editMsg(cid, mid, payload) : tgCall('sendMessage', { chat_id: cid, ...payload });
      }
      if (action === 'tokenone') {
        const sub = subsOf(cid).find(x => x.code === rest[1]);
        if (!sub) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        return editMsg(cid, mid, { parse_mode: 'HTML', text: '🔑 重置「' + esc(subTitle(sub)) + '」？\n旧链接将失效，客户端需更换新链接。', reply_markup: { inline_keyboard: [[{text: '✅ 确认重置', callback_data: 'lf:list:tokenconfirm:' + sub.code}], [{text: '❌ 取消', callback_data: 'lp:list:1'}]] } });
      }
      if (action === 'tokenconfirm') {
        const code = rest[1];
        const s = subsOf(cid).find((x) => x.code === code);
        if (!s) {
          return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
        }
        const old = s.code;
        unbindCode(s);
        delete s.code;
        bindCode('sub', cid, s);
        persist();
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '已重置' });
        const newPage = subPageLink(cid, s);
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: [
            `🔑 <b>令牌已重置</b>`,
            '',
            `📦 ${esc(s.title || '订阅')}`,
            `<blockquote>旧短码 <code>${old}</code> 已失效</blockquote>`,
            '',
            `🆕 新访问页`,
            `${esc(newPage)}`,
            '',
            `<i>旧链接已立即失效 · 请使用新链接</i>`,
          ].join('\n'),
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }]] },
        });
      }
      // 第一步：只弹确认页，不开始刷新；确认后走 refreshdo
      if (action === 'refresh') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const targets = subsOf(cid).filter((s) => s.url && !s.local && !s.bundle);
        if (!targets.length) {
          return editMsg(cid, mid, {
            parse_mode: 'HTML', disable_web_page_preview: true,
            text: 'ℹ️ 没有可刷新的远程订阅（本地导入/合集无需刷新）。',
            reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回列表', callback_data: `lp:list:1` }]] },
          });
        }
        return editMsg(cid, mid, refreshConfirmPayload(cid));
      }
      // 第二步：用户点了「✅ 确认更新」，真正开始并发刷新
      if (action === 'refreshdo') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '开始更新…' });
        const subs = subsOf(cid);
        const targets = subs.filter((s) => s.url && !s.local && !s.bundle);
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
          const success = await refreshFlowEntry(s).catch(() => false);
          done++;
          if (success) okN++; else failN++;
          if (done % 5 === 0 || done === targets.length) {
            await upd(`🔄 <b>刷新中…</b>\n<blockquote>${done} / ${targets.length}\n✅ ${okN}${failN ? ` · ⚠️ ${failN}` : ''}</blockquote>`);
          }
        });
        setSubs(cid, subsOf(cid));
        const list2 = subsOf(cid);
        // 2026-12-25：拉取失败但存量节点还能连 → 不用管
        const _ai2 = await applyAliveIgnore(healthGroups(list2.filter((s) => s.url && !s.local && !s.bundle)));
        const g2 = _ai2.g;
        await sendUpdateReportFiles(cid, g2, targets.length);
        const stats = healthStatsLine(g2);
        const head2 = [`✅ <b>已刷新 ${targets.length} 个订阅</b>`, stats];
        if (failN) head2.push('<i>抓取失败已保留旧流量和到期数据。</i>');
        const det2 = healthReviewText(cid, g2);
        if (det2) head2.push('', det2);
        if (_ai2.ignored.size) head2.push('', aliveIgnoredNote(_ai2.ignored.size));
        head2.push('', HEALTH_RETAIN_NOTE);
        const _clean2 = healthCleanupGroups(cid, g2).length;
        const _kb2 = [];
        if (_clean2) _kb2.push([{ text: '🗑 一键删除 ' + _clean2 + ' 条（失效/过期/耗尽）', callback_data: 'lf:list:healthdelask' }]);
        _kb2.push([{ text: '🩺 失效节点明细', callback_data: 'deadnodes:rescan' }]);
        _kb2.push([{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]);
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: head2.join(String.fromCharCode(10)),
          reply_markup: { inline_keyboard: _kb2 },
        });
      }
      // 📋 节点清单：显示合集内节点（分页）
      if (action === 'nodes') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const b = bundleOf(cid);
        if (!b || !b.nodes?.length) {
          return editMsg(cid, mid, { parse_mode: 'HTML', text: '📭 <b>合集为空</b>', reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] } });
        }
        const parsed = bundleNodesOf(b);
        const usable = bundleUsableCount(parsed);
        const badN = Math.max(0, b.nodes.length - usable);
        const rows = parsed.slice(0, 20).map(n => {
          const r = n.region || regionOf(n.name);
          const chips = [String(n.type || '?').toLowerCase(), n.tls, n.net].filter(Boolean).join(' · ');
          return `${r.flag || '🌐'} <b>${n.idx}.</b> ${esc(short(nodeLabel(n), 20))}\n     <code>${esc(n.server || '?')}${n.port ? ':' + n.port : ''}</code> · <i>${esc(chips)}</i>`;
        });
        const chipsN = bundleRegionChips(parsed);
        return editMsg(cid, mid, {
          parse_mode: 'HTML', disable_web_page_preview: true,
          text: [
            `📋 <b>${BUNDLE_TITLE}</b> · ${parsed.length} 个节点${badN ? `（可测 ${usable} · ${badN} 条坏链接/公告）` : ''}`,
            ...(chipsN ? [`🌏 ${chipsN}`] : []),
            '',
            `<blockquote>${rows.join('\n')}${parsed.length > 20 ? `\n<i>…另有 ${parsed.length - 20} 个</i>` : ''}</blockquote>`,
          ].join('\n'),
          reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] },
        });
      }
      // ⚡ 合集测速：直接对「单节点合集」跑测速（无需绕主菜单）
      if (action === 'bspeed') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id });
        const b = bundleOf(cid);
        if (!b || !b.nodes?.length) {
          return editMsg(cid, mid, { parse_mode: 'HTML', text: '📭 <b>合集为空</b>', reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] } });
        }
        const bcode = b.code || bindCode('sub', cid, b);
        const bentry = { kind: 'sub', cid: String(cid), name: b.name, code: bcode, title: BUNDLE_TITLE, bundle: true };
        return await runSpeedFlow(cid, bentry, mid);
      }
      // 🔄 合集更新：重新同步到 Sub-Store（结构漂移自愈）+ 刷新节点数
      if (action === 'bupdate') {
        await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '更新中…' });
        const b = bundleOf(cid);
        if (!b || !b.nodes?.length) {
          return editMsg(cid, mid, { parse_mode: 'HTML', text: '📭 <b>合集为空</b>', reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: 'lf:list:back' }]] } });
        }
        const before = b.nodes.length;
        const removed = dedupeBundleNow(cid, b);   // 🔄 刷新去重：先清存量重复
        const cleaned = sanitizeBundleNow(cid, b); // 🧹 2026-12-26：再清公告/坏链接（转不成代理的条目）
        const okSync = await bundleSync(cid, b).catch(() => false);
        b.flow = { ok: true, nodes: b.nodes.length };
        b.ts = Date.now();
        setSubs(cid, subsOf(cid));
        const panel = bundlePanelText(cid);
        const dedupLine = removed ? `\n<i>🔄 去重移除 ${removed} 条重复（${before} → ${b.nodes.length}）</i>` : '';
        const cleanLine = cleaned ? `\n<i>🧹 清理 ${cleaned} 条公告/坏链接（${before - removed} → ${b.nodes.length}）</i>` : '';
        panel.text = `${okSync ? '🔄 <b>合集已更新</b>' : '⚠️ <b>Sub-Store 同步失败</b>'}\n<i>${b.nodes.length} 个节点${okSync ? ' · 转换链接已刷新' : ' · 稍后重试'}</i>${dedupLine}${cleanLine}\n\n` + panel.text;
        return editMsg(cid, mid, panel);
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
      // 📦 单节点合集面板（列表底部按钮进入）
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
  lines.push('', `<blockquote>${flowCardText(f, entry.name)}</blockquote>`);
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
  const cur = mExpire(s) === MANUAL_NEVER ? '♾ 长期有效（手动）'
    : mExpire(s) !== null ? `${date(mExpire(s))}（手动）`
    : effExpire(s) ? `${date(effExpire(s))}（源站）`
    : '无（源站未提供）';
  const kb = [
    [{ text: '♾ 长期有效', callback_data: `mset:${entry.code}:expire:unlimited` }],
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

async function cbEditUrlAsk(q, cid, mid, entry) {
  const s = subsOf(cid).find(x => x.name === entry.name);
  if (!s) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅不存在', show_alert: true });
  pendingManual[cid] = { code: entry.code, field: 'editurl' };
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🔄 <b>换链接</b> · ${esc(subTitle(s))}`,
      '',
      '直接粘贴新的订阅地址即可。',
      '<i>访问令牌、短链、名称、手动流量/到期、规则与编号全部保留；</i>',
      '<i>新链接验证失败时原链接不动。发 /cancel 取消。</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `detail:${entry.code}` }]] },
  });
}

// 🗑 删除确认
async function cbDeleteAsk(q, cid, mid, entry) {
  if (!entry) return tgCall('answerCallbackQuery', { callback_query_id: q.id, text: '订阅已不存在', show_alert: true });
  const subs = entrySubs(cid, entry);
  const names = subs.map(s => esc(short(subTitle(s), 20))).join('、');
  return editMsg(cid, mid, {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🗑 <b>确认删除</b>`,
      '',
      `<blockquote>${names || '（无）'}</blockquote>`,
      '',
      '<i>删除后短链会移除；30 天内可在「♻️ 撤销删除」中恢复。</i>',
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
  for (const s of targets) pushTrash(cid, s, s.code);   // 先存回收站（30 天可恢复）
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
    text: `🗑 <b>已删除</b>\n<blockquote>${names}</blockquote>\n<i>剩余 ${list.length} 个订阅 · 30 天内可点「♻️ 撤销删除」恢复</i>`,
    reply_markup: { inline_keyboard: [[{ text: '📋 订阅列表', callback_data: 'lp:list:1' }]] },
  });
}

// 📊 详情：完整信息 + 全部操作按钮（对齐 Python bot 的详情页样式）
// 详情页内容（文本+键盘）。拆出来是为了「从图片消息返回列表/详情」时
// 能发一条新消息——editMessageText 改不了 photo 消息。
// 2026-10-30 详情页「直接读」：上次抓取失败时，打开面板就现场重读一次源站，
// 读到即自愈（状态转正常、节点表跟着换成新正文），不用等定时刷新或手动点按钮。
// 同一订阅 60 秒内只直读一次，避免连点把面板拖成 20 秒。
// ── 2026-12-18 详情卡片新样式（对齐「节点订阅库」卡片）──
// 流量数字统一 GB 两位小数：0.20 GB / 137416.80 GB
function gbFmt(bytes) { return `${((Number(bytes) || 0) / 1024 ** 3).toFixed(2)} GB`; }
// 毫秒时间戳 → 北京时间 YYYY-MM-DD HH:MM:SS（服务器是 UTC，这里固定 +8）
function dateTimeCST(ms) {
  const t = Number(ms) || 0;
  if (!t) return '';
  const d = new Date(t + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
// 协议分布：VLESS×36 / VLESS×30 · TROJAN×6
const PROTO_LABEL = { vless: 'VLESS', vmess: 'VMESS', trojan: 'TROJAN', ss: 'SS', ssr: 'SSR', hysteria: 'HYSTERIA', hysteria2: 'HYSTERIA2', hy2: 'HYSTERIA2', tuic: 'TUIC', anytls: 'ANYTLS', socks: 'SOCKS', socks5: 'SOCKS5', http: 'HTTP' };
function protoDistText(nodes) {
  const cnt = new Map();
  for (const n of nodes || []) {
    const k = String(n?.type || '').toLowerCase();
    if (!k) continue;
    cnt.set(k, (cnt.get(k) || 0) + 1);
  }
  if (!cnt.size) return '';
  return [...cnt.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${PROTO_LABEL[k] || k.toUpperCase()}×${v}`)
    .join(' · ');
}
// 国家/地区分布：🇩🇪54 🇯🇵38 …（数量降序，取前 8 个地区）—— 2026-12-27 详情卡「国家分布」行
// 口径与合集面板 bundleRegionChips 一致（regionOf：占位/公告名返回 key='' 不计入）
function regionDistText(nodes) {
  const cnt = new Map();
  for (const n of nodes || []) {
    const r = regionOf(n?.name || '');
    if (!r.key) continue;
    cnt.set(r.key, (cnt.get(r.key) || 0) + 1);
  }
  if (!cnt.size) return '';
  return [...cnt.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 8)
    .map(([k, v]) => `${REGION_FLAG[k] || '🌐'}${v}`).join(' ');
}
// 订阅正文里的「永久官网: https://…」占位节点 → 官网地址
const SITE_NODE_RX = /(?:永久官网|官网地址|官网|发布页|website)\s*[:：]?\s*(https?:\/\/[^\s,，;；)）\]】]+)/i;
function siteUrlOfNodes(nodes) {
  for (const n of nodes || []) {
    const m = SITE_NODE_RX.exec(cleanName(n?.name || ''));
    if (m) return m[1].replace(/[.,;。，；]+$/, '');
  }
  return '';
}
// 详情标题里的状态文案
function statusLabelOf(s) {
  if (!s) return '';
  const st = subStatus(s);
  if (st.text) return `${st.e} ${st.text}`;
  switch (st.e) {
    case '🟢': return '🟢 状态正常';
    case '🟡': return '🟡 需要注意';
    case '🔴': return '🔴 告急';
    case '❌': return '❌ 已过期';
    case '🚫': return '🚫 流量耗尽';
    case '⚪': return '⚪ 暂无信息';
    default: return `${st.e} 状态未知`;
  }
}
// 回执卡片里的状态圆点：用量 / 到期取最差的一档
function flowDotOf(f, pct) {
  if (f?.never) return '🟢';
  const exp = Number(f?.expire) || 0;
  const d = exp ? daysLeft(exp) : null;
  if (d != null && d < 0) return '❌';
  if ((d != null && d <= 7) || (pct != null && pct >= 90)) return '🔴';
  if ((d != null && d <= 30) || (pct != null && pct >= 70)) return '🟡';
  return '🟢';
}
const DETAIL_AUTOREAD_GAP_MS = 60e3;
const DETAIL_AUTOREAD_TIMEOUT = 8000;
const DETAIL_AUTOREAD_AT = new Map();

async function detailPayload(cid, entry) {
  // 手动设定值优先（聚合卡片取汇总，单订阅取该条）
  const subObj = entry.kind === 'sub' ? subsOf(cid).find(x => x.name === entry.name) : null;
  if (subObj && subObj.url && !subObj.local && !subObj.bundle) {
    const ff = subObj.flow || {};
    const failed = !!ff.err || ff.ok !== true;
    const key = subObj.code || subObj.name;
    const last = DETAIL_AUTOREAD_AT.get(key) || 0;
    if (failed && Date.now() - last > DETAIL_AUTOREAD_GAP_MS) {
      DETAIL_AUTOREAD_AT.set(key, Date.now());
      const okLive = await refreshFlowEntry(subObj, DETAIL_AUTOREAD_TIMEOUT).catch(() => false);
      setSubs(cid, subsOf(cid));
      persist();
      console.log(`detail-autoread: ${okLive ? 'OK 已直读' : 'FAIL 仍失败'}`);
    }
  }
  const f = entryFlowOf(cid, entry) || {};
  const manual = !!manualBadge(subObj);
  const unlimited = subObj ? effUnlimited(subObj) : false;
  const used = subObj ? effUsed(subObj) : ((f.upload || 0) + (f.download || 0));
  const total = subObj ? effTotal(subObj) : saneTotal(f);
  const never = subObj ? effExpireNever(subObj) : false;
  const exp = subObj ? effExpire(subObj) : (Number(f.expire) || 0);
  const nodes = entry.kind === 'agg'
    ? subsOf(cid).reduce((n, s) => n + (s.flow?.nodes || s.nodes?.length || 0), 0)
    : (f.nodes || 0);

  // 2026-12-18：节点清单先拿到 —— 协议分布 / 永久官网 都要从它算
  const { nodes: allNodes, errors: nodeErrors } = await collectEntryNodes(cid, entry);
  const nodeTotal = allNodes.length || nodes;
  if (subObj && allNodes.length && Number(subObj.flow?.nodes || 0) !== allNodes.length) {
    subObj.flow = { ...(subObj.flow || {}), nodes: allNodes.length };
    persist();
  }

  // ── 标题行：📦 名称（🟢 状态正常）──
  const stLabel = entry.kind === 'sub' && subObj ? statusLabelOf(subObj) : '';
  const lines = [`📦 <b>${esc(dispTitle(entry))}</b>${stLabel ? `（${stLabel}）` : ''}`];
  if (entry.kind === 'agg') lines.push(`<i>聚合 ${subsOf(cid).length} 个订阅</i>`);

  // ── 订阅链接 ──
  const sourceSubs = entrySubs(cid, entry);
  // 2026-12-27: 本地导入订阅没有原链接, 详情卡片只有 <i>本地导入</i>, TG 里不可复制。
  // 补一条本条入口短链 <code>...</code>, TG 里可长按复制/点击打开。
  const shortLinkLine = entry.code
    ? `短链: <code>${esc(`${PUBLIC_BASE}/s/${entry.code}`)}</code>`
    : "";
  if (entry.kind === 'agg') {
    lines.push(`订阅链接 (${sourceSubs.length} 个):`);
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
    lines.push(`订阅链接: ${subObj?.url ? `<code>${esc(subObj.url)}</code>` : '<i>本地导入</i>'}`);
  }
  if (shortLinkLine) lines.push(shortLinkLine);

  // ── 流量 / 到期 / 协议分布 / 更新时间：整块引用卡片 ──
  const fl = [];
  if (unlimited) {
    fl.push(`流量详情: ${used ? gbFmt(used) : '0.00 GB'} / 不限量`);
    fl.push(`使用进度: ♾ 不限量（${manual ? '手动设定' : '机场未设流量上限'}）`);
    fl.push('剩余可用: 不限量');
  } else if (total) {
    const left = Math.max(total - used, 0);
    const pct = Math.min(100, Math.round(used / total * 100));
    fl.push(`流量详情: ${gbFmt(used)} / ${gbFmt(total)}`);
    fl.push(`使用进度: [${bar(pct)}] ${pct}%`);
    fl.push(`剩余可用: ${gbFmt(left)}`);
  } else if (used) {
    // 2026-12-27 用户口径：流量不显示（源站没给总量）就是不限量
    fl.push(`流量详情: ${gbFmt(used)} / 不限量`);
    fl.push('使用进度: ♾ 不限量（机场未设流量上限）');
    fl.push('剩余可用: 不限量');
  } else {
    // 2026-12-27 用户口径：流量不显示就是不限量
    fl.push('流量详情: 0.00 GB / 不限量');
    fl.push('使用进度: ♾ 不限量（机场未设流量上限）');
    fl.push('剩余可用: 不限量');
  }

  if (never) {
    fl.push('过期时间: 长期有效');
    fl.push('剩余时间: 长期有效');
  } else if (exp) {
    const d = daysLeft(exp);
    fl.push(`过期时间: ${date(exp)}${manual ? ' ✍️' : ''}`);
    fl.push(`剩余时间: ${d < 0 ? `已过期 ${-d} 天` : d === 0 ? '今天到期' : `${d} 天`}`);
  } else if (f.expireHint) {
    fl.push(`过期时间: ${esc(f.expireHint)}`);
    fl.push(`剩余时间: ${esc(f.expireHint)}`);
  } else if (f.ok === true && (total || used || f.hasInfo)) {
    // 源站给了流量信息但 expire=0（标准含义=不限期）→ 按长期有效展示（对齐卡片样式）
    fl.push('过期时间: 长期有效');
    fl.push('剩余时间: 长期有效');
  } else {
    // 2026-12-27 用户口径：日期不显示就是长期有效
    fl.push('过期时间: 长期有效');
    fl.push('剩余时间: 长期有效');
  }

  const protoTxt = protoDistText(allNodes);
  if (protoTxt) fl.push(`协议分布: ${esc(protoTxt)}`);
  const regionTxt = regionDistText(allNodes);
  if (regionTxt) fl.push(`国家分布: 🌏 ${esc(regionTxt)}`);
  const updTs = Number(f.checkedAt || f.lastOkAt || subObj?.ts || 0);
  if (updTs) fl.push(`更新时间: ${dateTimeCST(updTs)}`);

  lines.push(`<blockquote>${fl.join('\n')}</blockquote>`);

  // ── 健康状态：只在拉取出问题时显示，正常订阅不占版面 ──
  const health = subObj && (f.err || f.ok !== true) ? subHealth(subObj) : null;
  if (health && health.cat !== 'ok' && health.why) {
    const mark = health.hard ? '⛔ <b>确认失效</b>'
      : health.cat === 'temporary' ? '⚠️ <b>暂时失败</b>'
      : health.cat === 'unknown' ? '⚪ <b>待检查</b>'
      : '❌ <b>异常</b>';
    lines.push(`🩺 状态: ${mark} · <i>${esc(health.why)}</i>`);
    if (subObj) lines.push(noticeLineOf(subObj).trim());
  }

  // ── 节点列表（可展开引用块；永久官网从正文占位节点里取）──
  const siteUrl = siteUrlOfNodes(allNodes);
  const listNodes = allNodes.filter((n) => !SITE_NODE_RX.test(cleanName(n?.name || '')));
  const displayLimit = 35;
  let nodeBlockIdx = -1;
  const buildNodeBlock = (count) => {
    const arr = [`📡 节点列表 (${nodeTotal} 个，支持下拉展开):`];
    if (siteUrl) arr.push(`永久官网: ${esc(siteUrl)}`);
    for (const n of listNodes.slice(0, count)) arr.push(`· ${esc(cleanName(n?.name || '') || '(未命名)')}`);
    if (listNodes.length > count) arr.push(`<i>…另有 ${listNodes.length - count} 个 · 点下方「📦 节点列表」看全部</i>`);
    return `<blockquote expandable>${arr.join('\n')}</blockquote>`;
  };
  if (allNodes.length) {
    nodeBlockIdx = lines.length;
    lines.push(buildNodeBlock(displayLimit));
  } else {
    // 2026-12-04：慢源/超时只是这一次没抓到，不能把缓存里已知的节点数说成 0。
    const cnt = nodes || 0;
    lines.push(`📡 节点列表 (${cnt} 个):`);
    if (nodeErrors.length && /超时/.test(nodeErrors.join(' ')) && cnt > 0) {
      lines.push(`<i>这次没来得及抓全（已缓存 ${cnt} 个），点下方「📡 浏览全部节点」重试</i>`);
    } else {
      lines.push('<i>未能解析节点详情，点下方「📡 浏览全部节点」重试</i>');
    }
    if (nodeErrors.length) lines.push(`<i>抓取提示: ${esc(short(nodeErrors[0], 60))}</i>`);
  }

  const probeLine = exitCacheSummary(entry.code);
  if (probeLine) lines.push('', probeLine);

  if (manual) lines.push('✍️ <i>含手动设定值（不会被刷新覆盖）</i>');
  // 2026-10-30 状态行已经写清楚错误时不再重复一条「刷新错误」，省得面板同一件事说两遍
  if (f.err && !(health && health.cat !== 'ok')) lines.push(`⚠️ 刷新错误: ${esc(short(f.err, 60))}`);

  // 原链接和节点名都可能很长：按实际渲染长度回缩节点预览，避免 4096 字符上限。
  let detailText = lines.join('\n');
  if (detailText.length > 3900 && nodeBlockIdx >= 0) {
    for (let count = displayLimit; count >= 1; count--) {
      lines[nodeBlockIdx] = buildNodeBlock(count);
      detailText = lines.join('\n');
      if (detailText.length <= 3900) break;
    }
    if (detailText.length > 4000) {
      lines[nodeBlockIdx] = `<blockquote expandable>📡 节点列表 (${nodeTotal} 个)\n<i>节点过多，点下方「📦 节点列表」浏览全部</i></blockquote>`;
      detailText = lines.join('\n');
    }
  }

  // ── 按钮区：只保留订阅管理与取链入口 ──
  // 2026-10-30 按需求：订阅详情 6 行 × 2 列（DETAIL_COLS=2，12 个入口刚好排满 6 行）。
  const DETAIL_COLS = 2;
  const kbFlat = [
    { text: '🔄 刷新订阅', callback_data: `refresh:${entry.code}` },
    { text: '✏️ 重命名', callback_data: `rename:${entry.code}` },
    { text: '✍️ 设置流量', callback_data: `mflow:${entry.code}` },
    { text: '📅 设置到期', callback_data: `mexp:${entry.code}` },
    { text: '🔗 短链', callback_data: `short:${entry.code}` },
    { text: '🔄 换链接', callback_data: `editurl:${entry.code}` },
    { text: '📶 延迟测试', callback_data: `speed:${entry.code}` },
    { text: '🔍 入口/出口', callback_data: `exitprobe:${entry.code}` },
  ];
  if (nodeTotal) {
    kbFlat.push({ text: `📦 节点列表 · ${nodeTotal}`, callback_data: `nodes:${entry.code}` });
  }
  kbFlat.push({ text: '🗑 删除订阅', callback_data: `delask:${entry.code}` });
  kbFlat.push({ text: '⬅️ 返回列表', callback_data: 'lp:list:1' });
  const kb = [];
  for (let i = 0; i < kbFlat.length; i += DETAIL_COLS) {
    kb.push(kbFlat.slice(i, i + DETAIL_COLS));
  }

  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: detailText,
    reply_markup: { inline_keyboard: kb },
  };
}

async function cbDetail(q, cid, mid, entry) {
  await tgCall('answerCallbackQuery', { callback_query_id: q.id });
  return editMsg(cid, mid, await detailPayload(cid, entry));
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
  // 二维码中转页 /q/{code}；智能适配时再并上「打开短链」
  const row = [];
  if (client === 'smart') row.push({ text: '🌐 打开短链', url: link });
  const qr = code ? `${PUBLIC_BASE}/q/${encodeURIComponent(code)}` : '';
  if (qr) row.push({ text: '📱 二维码', url: qr });
  return backKeyboard(code, row.length ? [row] : []);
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
  invalidateDlCache('refresh');
  const targets = entrySubs(cid, entry);
  let okN = 0, failN = 0;
  for (const s of targets) {
    if (await refreshFlowEntry(s).catch(() => false)) okN++; else failN++;
  }
  setSubs(cid, subsOf(cid));
  const valid = targets.filter((s) => !(s.flow && s.flow.err));
  const failed = targets.filter((s) => s.flow && s.flow.err);
  await sendUpdateReportFiles(cid, healthGroups(targets), targets.length);
  return cbDetail(q, cid, mid, resolveCode(entry.code) || entry);
}
// 📋 节点列表：概要 + 跳网页版(带搜索)
// 节点列表分页：每页节点数（同时受 TG 4096 字符上限约束）
const NODES_PAGE_SIZE = 10;   // 手机一屏 10 行刚好，多了要不停滑动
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

// 📄 更新回执文件：与 Python run_update_all 对齐，把有效/失效/报告作为文档发送
async function sendUpdateReportFiles(cid, g, total) {
  try {
    // g = healthGroups(...)：{ valid, drained, expired, failed, temporary, unknown }，元素为 { s, why, hard }
    const fmtRows = (groups) => (groups || []).map(({ s, why, hard }) => {
      const tail = why ? `  [${hard ? '⛔ 确认失效 · ' : ''}${why}]` : '';
      return `${subTitle(s)}  ${s.url || ''}${tail}`;
    }).join('\n') || '(无)';
    const files = [
      ['valid_subs.txt', `正常订阅 (${g.valid.length})\n${fmtRows(g.valid)}`],
      ['failed_subs.txt', `异常订阅（疑似失效/暂时失败/待检查）\n${fmtRows([...g.failed,...g.temporary,...g.unknown])}`],
      ['update_report.txt', `更新完成\n总数: ${total}\n${healthStatsLine(g)}`],
    ];
    // 2026-11-08：三个报告文件是串行的，其中任意一次上传超时都会让整轮
    // 「更新所有」卡住几十秒且没有任何反馈。改成单次失败重试一次，仍失败只记日志继续。
    for (const [name, content] of files) {
      const sendOnce = () => tgCall('sendDocument', {
        chat_id: cid,
        document: new Blob([content], { type: 'text/plain; charset=utf-8' }),
        file_name: name,
        caption: `📄 ${name}`,
      });
      let r = await sendOnce();
      if (!r || r.ok !== true) {
        console.error(`sendUpdateReportFiles: ${name} 首次失败，重试一次`, tgStatus(r));
        r = await sendOnce();
        if (!r || r.ok !== true) console.error(`sendUpdateReportFiles: ${name} 仍然失败，跳过`);
      }
    }
  } catch (e) {
    console.error('sendUpdateReportFiles:', e?.message || e);
  }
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
import { miniHandler } from './mini-api.mjs';
const handleMini = miniHandler({token:BOT_TOKEN,allowed,subsOf,effExpire,effExpireNever,daysLeft,effTotal,effUsed,bindCode,subStatus,subTitle,effUnlimited,date,base:SHORT_BASE});
import { gzip } from 'node:zlib';
const gzipAsync = (buf) => new Promise((resolve, reject) => gzip(buf, { level: 6 }, (e, out) => (e ? reject(e) : resolve(out))));

async function httpRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (await handleMini(req, res, p)) return;
  // /health：给运维/监控的自检快照。以前只有 {"ok":true}，真出问题时看不出
  // 是 DB 写不进去、缓存涨了，还是进程在重启循环里。
  if (p === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(healthPayload()));
  }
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

  // [SUB-UA-AWARE 20261024] 短链访问者识别（对齐 Python bot PY-12 判据）
const _SL_BROWSER_UA_TOKENS = ['mozilla','applewebkit','chrome/','safari/','firefox/','gecko/','edg/','opr/','opera/','vivaldi','micromessenger'];
const _SL_CLIENT_UA_TOKENS = ['clash','mihomo','flclash','stash','bettbox','karing','sing-box','singbox','sfa/','sfi/','sfm/','hiddify','shadowrocket','surge','loon','quantumult','surfboard','egern','nekobox','v2rayng','v2rayn','v2ray','sub-store','substore','sublink'];
function slWantsHtmlPicker(ua) {
  const s = String(ua || '').toLowerCase();
  if (!s) return false; // 未知/空 UA → 直出（客户端优先）
  if (_SL_CLIENT_UA_TOKENS.some(t => s.includes(t))) return false;
  return _SL_BROWSER_UA_TOKENS.some(t => s.includes(t));
}
// /s/{code} 是格式选择页；/s/{code}/{format} 才直接下载对应格式。
  // 旧 DB.shorts 短码继续兼容，避免已经发出去的历史短链失效。
  if (p.startsWith('/p/')) {
    const pcode = decodeURIComponent(p.slice(3)).split('/').filter(Boolean)[0] || '';
    // 2026-10-28：code 是探测页的编号，可被逐个枚举。这里和 Python 版
    // （probe_limiter.py）保持同一口径，单个 IP 每分钟 12 次，超了返回 429。
    // 不复用 rateLimited：那是订阅下载的全局阈值（30/分钟一键共用），
    // 且会与下载请求互相干扰。
    const probeIp = clientIp(req);
    if (probeRateHit(probeIp)) {
      res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60', 'cache-control': 'no-store' });
      res.end('too many requests');
      return;
    }
    const hit = (DB.probePages || {})[pcode];
    if (!hit || Date.now() - hit.at > PROBE_PAGE_TTL) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:16px/1.6 -apple-system,PingFang SC,sans-serif;padding:24px;color:#374151"><h3>页面已过期</h3><p>探测结果只保留 30 分钟，请回到机器人重新点「🔍 查入口/出口」。</p></body>');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'ALLOWALL',
    });
    res.end(hit.html);
    return;
  }
  if (p.startsWith('/s/')) {
    const sseg = decodeURIComponent(p.slice(3)).split('/').filter(Boolean);
    const scode = sseg[0] || '';
    const sfmt = sseg[1] || '';
    if (!sfmt) {
      const short = DB.shorts?.[scode];
      // [2026-11-26] 旧 shorts 也按 UA 分流：客户端才 302，浏览器给网页。
      // 原写法不看 UA，浏览器点开历史短链会被 302 到 /download/ 直链（nginx 已 444）。
      // 指向 /download/ 的旧短链：nginx 那边已经 return 444，客户端 302 过去只会拿到空响应。
      const _deadShort = !!short && /\/download\//.test(String(short.url || ''));
      if (short && !_deadShort && !slWantsHtmlPicker(req.headers?.['user-agent'] || '')) {
        res.writeHead(302, { location: short.url }); return res.end();
      }
      if (_deadShort && !slWantsHtmlPicker(req.headers?.['user-agent'] || '')) {
        res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('该短链已停用，请回到机器人，在订阅详情里点「换链接」重新生成一条。');
        return;
      }
      if (short) {
        // 浏览器：能归一化到新式选择页就跳过去（/d/{code}/ 或 /g/{code}/ 里的 code 还有效时），
        // 否则给提示——不再把人 302 到一个已经 444 的地址。
        let _toCode = '';
        try {
          const _u = new URL(String(short.url));
          const _segs = _u.pathname.split('/').filter(Boolean);
          if (_segs[0] === 'd' || _segs[0] === 'g') _toCode = _segs[1] || '';
        } catch { /* 非法 URL 走提示页 */ }
        if (_toCode && resolveCode(_toCode)) {
          res.writeHead(302, { location: '/s/' + encodeURIComponent(_toCode) });
          return res.end();
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(renderMsgPage(
          '短链已升级',
          '这条旧短链指向的地址已经停用。请回到机器人，在订阅详情里点「换链接」重新生成一条。',
        ));
      }
      // [SUB-UA-AWARE 20261024] 订阅客户端 UA 直出默认格式，浏览器才给选择页
      {
        const _ua = req.headers?.['user-agent'] || '';
        if (!slWantsHtmlPicker(_ua)) {
          let _se = resolveCode(scode);
          if (_se) {
            _se = await ensureEntryBacking(_se);
            if (_se && allowed(_se.cid)) {
              res.writeHead(302, { location: clientLink(_se, DEFAULT_FMT) });
              return res.end();
            }
          }
        }
      }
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
        // [2026-11-26 第四轮] 只用内存里已有的 bundle 节点做协议探测。
        // 原实现串行 await fetchNodes(每条订阅)，而且 parseNodes 的 CPU 段跑在
        // await 之前，聚合订阅下会把 event loop 占满 —— Promise.race 的 timer
        // 被推迟到十几秒后才回调（实测 /s/mfouhb 17s）。
        // 探测只影响格式按钮上的「不支持」灰标，纯装饰，不值得抓上游。
        const probes = [];
        for (const s of subsForProbe) {
          if (s.bundle && s.nodes?.length) probes.push(...parseNodes(s.nodes.join('\n')));
        }
        strict = detectStrictProtocols(probes);
      } catch { /* 探测失败就不标 */ }
      const meta = sentry.kind === 'agg' ? '聚合全部订阅' : (sentry.title || '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(await renderPickPage({ ...sentry, meta, strict, shortPage: true }));
    }
    const shortTarget = String(sfmt).toLowerCase().replace(/[\s_-]+/g, '');
    const target = shortTarget === 'v2rayn' ? 'V2Ray' : (normTarget(sfmt) || 'Clash');
    let sentry2 = resolveCode(scode);
    if (!sentry2) {
      // 2026-10-25：/s/{code}/{fmt} 原来只查 DB.codes（订阅码），不查 DB.shorts
      // （任意链接短链）。带格式后缀就 404，而不带后缀的 /s/{code} 两种都支持。
      // 这里补上 shorts 分支：
      //   ① 目标是本站 /d/<code>/<target> 或 /g/<code> → 换成新 target
      //   ② 其他（外部链接/旧 /download/ 直链）→ 原样 302，至少不报 404
      const sh = DB.shorts?.[scode];
      if (sh && sh.url) {
        let loc = String(sh.url);
        try {
          const u = new URL(loc);
          const segs = u.pathname.split('/').filter(Boolean);
          if (segs.length >= 2 && (segs[0] === 'd' || segs[0] === 'g')) {
            const inner = segs[1];
            const entryOf = resolveCode(inner);
            if (entryOf) loc = clientLink(entryOf, target);
            else if (segs[0] === 'd') loc = `${u.origin}/d/${inner}/${encodeURIComponent(target)}`;
          }
        } catch { /* 非法 URL 就原样跳 */ }
        res.writeHead(302, { location: loc }); return res.end();
      }
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderMsgPage('链接不存在', '该短链已失效，请在机器人里重新生成。'));
    }
    const loc = clientLink(sentry2, target);
    res.writeHead(302, { location: loc }); return res.end();
  }

  // /g/{code} 格式选择页 ; /d/{code}/{target} 直接跳转该格式内容
  // /q/{code}            二维码中转页（TG 里点「二维码」）
  // /q/{code}/{target}.png 该格式订阅链接的二维码图片
  if (p.startsWith('/q/')) {
    if (await serveQrRoute(req, res, p, url)) return;
  }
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
    if (entry.kind === 'agg' && isPage) {
      // [2026-11-26] Sub-Store 建/改 collection 会同步拉上游，慢源能挂几十秒。
      // 浏览页不需要等它完成——/d/ 下载走本地聚合，collection 只是给 SS 侧看的。
      await Promise.race([
        ensureCollection(entry.cid).catch(() => {}),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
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
              nodes = nodes.concat(applyExcludes(s.name, parseNodes(s.nodes.join('\n'))).map(n => ({ ...n, name: `${BUNDLE_TITLE} · ${n.name || ''}` })));
              continue;
            }
            if (!s.url) continue;
            // 2026-10-28：优先用已存正文，与 Telegram 详情同源（源站 502 也能出列表）
            const cached = parseNodes(String(s.flow?.raw || ''));
            const r = cached.length ? { nodes: cached, err: '' } : await fetchNodes(s.url);
            nodes = nodes.concat(applyExcludes(s.name, r.nodes || []).map(n => ({ ...n, name: `${short(subTitle(s))} · ${n.name || ''}` })));
            if (r.err && !nodes.length) err = r.err;
          }
        } else {
          const cur = subsOf(entry.cid).find(x => x.name === entry.name);
          if (!cur) err = '订阅不存在';
          else if (cur.bundle && cur.nodes?.length) {
            nodes = parseNodes(cur.nodes.join('\n'));
            if (!nodes.length) err = '合集内节点格式无法解析';
          } else if (cur.url) {
            // 2026-10-28：同上，缓存优先；解析不出才现拉
            nodes = parseNodes(String(cur.flow?.raw || ''));
            if (!nodes.length) { const r = await fetchNodes(cur.url); nodes = r.nodes; err = r.err; }
          } else {
            // 本地导入的正文存在 Sub-Store 里，转成 URI 列表再解析
            const r = await fetchNodes(linkOf(cur, 'V2Ray'));
            nodes = r.nodes; err = r.err;
          }
        }
        // 2026-10-29：单订阅的节点列表也要过排除名单（删除不可用后不该再显示）
        if (entry.kind !== 'agg') {
          const curN = subsOf(entry.cid).find(x => x.name === entry.name);
          if (curN) {
            if (curN.nameUnify && nodes.length) nodes = unifyNodeNames(nodes).nodes;
            nodes = applyExcludes(curN.name, nodes);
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
      return res.end(await renderPickPage({ ...entry, meta, strict }));
    }
    const targetRaw = normTarget(seg[1]) || 'Clash';
    // v2rayN 与 v2rayNG 共用 Sub-Store 的 V2Ray producer；Sub-Store 没有
    // 单独的 V2RayN target，直接传它会让上游返回 500。
    const target = targetRaw === 'V2RayN' ? 'V2Ray' : targetRaw;
    const tkey = String(target).toLowerCase();
    const aggKey = entry.kind === 'agg' ? aggCacheKey(entry, target) : '';
    const aggWarmRequest = req.headers?.['x-aggregate-warm'] === '1'
      && req.headers?.['x-internal-warm-token'] === INTERNAL_WARM_TOKEN
      && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
    // Check all downloads BEFORE both fresh/stale cache returns and rebuilding.
    // Only authenticated loopback warm-ups bypass IP/UA/rate checks.
    if (!aggWarmRequest) {
      const g = guardSubRequest(req, entry, target);
      if (g) {
        // UA 白名单拦截时给浏览器一页中文说明，而不是空白 unsupported client
        if (g.msg === 'browser view') {
          res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(SUB_HELP_HTML);
        }
        res.writeHead(g.code, { 'content-type': 'text/plain' });
        return res.end(g.msg);
      }
    }
    // ── 单订阅渲染缓存（agg 有自己的 aggCache，不走这里）──────────────
    if (entry.kind !== 'agg' && !aggWarmRequest && DL_CACHE_TTL_MS > 0) {
      const dlKey = `${entry.code}|${tkey}`;
      const dlHit = dlCache.get(dlKey);
      if (dlHit && Date.now() - dlHit.ts <= DL_CACHE_TTL_MS) {
        const inm = String(req.headers?.['if-none-match'] || '').trim();
        const outHeaders = { ...dlHit.headers, etag: dlHit.etag };
        if (inm && inm === dlHit.etag) {
          outHeaders['x-dl-cache'] = '304';
          res.writeHead(304, outHeaders);
          return res.end();
        }
        outHeaders['x-dl-cache'] = 'hit';
        res.writeHead(200, outHeaders);
        return res.end(dlHit.body);
      }
    }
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
    // 安卓客户端（Bettbox / FlClash / CMFA / NekoBox / Karing / Hiddify）都是 Mihomo 系，
    // 统一输出 ClashMeta 配置 —— 这也是它们唯一能直接吃的格式。
    // Clash 系客户端一律回源 ClashMeta：老版 Clash target 会过滤掉 hysteria2/vless 等新协议节点，导致导入后 0 节点
    const loc = dlLink(entry, (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey) ? 'ClashMeta'
      : SINGBOX_CLIENTS.includes(tkey) ? 'sing-box' : target));
    // 小火箭：Sub-Store 的 Shadowrocket 输出是 Clash YAML（无法导入），
    // 小火箭实际需要 base64 包装的 URI 列表。
    // 2026-10-25：改为**本地优先** —— 以前先 fetch Sub-Store 的 URI producer
    // （758 节点实测 6.8s，且每次刷新都重跑），现在先读源站自建（几十毫秒），
    // 只在本地拿不到时才回落到 Sub-Store。
    if (tkey === 'shadowrocket') {
      try {
        let uris = [];
        try {
          uris = (await rawNodeFallback(entry)).uris || [];
        } catch { /* 本地失败再走远端 */ }
        if (!uris.length) {
          const r = await fetch(dlLink(entry, 'URI'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
          if (r.ok) {
            // Sub-Store 的 URI producer 可能返回 Base64 正文；bodyToUris 同时覆盖
            // 明文、Base64 和混合正文。
            uris = bodyToUris(await r.text());
          }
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
        console.error(`local format fallback failed: format=${TARGET_KEYS.includes(target) ? target : "other"}`);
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
        // 2026-10-25：小火箭以前漏在本地构建名单外，每次都走 Sub-Store 转换，
        // 758 节点实测 7.7s 且不缓存（每次刷新都要等）。它本质就是 base64
        // URI 列表，本机生成只要几十毫秒。
        || tkey === 'shadowrocket' || tkey === 'sr' || tkey === 'rocket'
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
          console.error(`local source build failed: format=${TARGET_KEYS.includes(target) ? target : "other"}`);
          return null;
        });
        console.log(`local source build: format=${TARGET_KEYS.includes(target) ? target : "other"} ok=${!!sourceBuilt?.body} count=${sourceBuilt?.count || 0}`);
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
          const dlHeaders = {
            'content-type': ct,
            'cache-control': 'no-store',
            [CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey) ? 'x-clash-completed' : 'x-config-completed']: String(built.count || 0),
            // 2026-10-25：聚合超过 AGG_NODE_LIMIT 时告知客户端被截断了多少
            ...(built.truncated ? { 'x-node-truncated': `true; limit=${AGG_NODE_LIMIT}; dropped=${built.truncated}` } : {}),
            'profile-update-interval': '12',
            ...clientMetaHeaders(entry, ext),
          };
          // 单订阅构建结果入缓存（agg 走自己的 aggCache）
          if (entry.kind !== 'agg' && DL_CACHE_TTL_MS > 0) {
            const dlKey = `${entry.code}|${tkey}`;
            if (dlCache.size >= DL_CACHE_MAX) {
              const oldest = dlCache.keys().next().value;
              if (oldest !== undefined) dlCache.delete(oldest);
            }
            const dlEtag = dlEtagOf(built.body);
            dlCache.set(dlKey, { ts: Date.now(), body: built.body, ct, headers: dlHeaders, etag: dlEtag });
            dlHeaders['etag'] = dlEtag;
            dlHeaders['x-dl-cache'] = 'miss';
          }
          res.writeHead(200, dlHeaders);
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
          console.error(`producer failed: format=${TARGET_KEYS.includes(target) ? target : "other"} status=${r.status}`);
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
              // 2026-10-25：URI 明文，其余 base64
              c = {
                body: tkey === 'uri'
                  ? uris.join('\n')
                  : Buffer.from(uris.join('\n')).toString('base64'),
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
                // 先用排除名单裁一遍，避免直接补全原始正文时把删除过的节点带回客户端
                const rc = completeClashConfig(applyExcludesToClashText(entry.name, raw));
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
          // 2026-10-28：顺序必须是「先剔除重复/占位，再补全改名」。
          // 反过来的话重名计数会把马上要被删掉的那一份也计入，留下的唯一节点被改成「A #2」，
          // 策略组里就会出现指向「A #2」的悬空引用（Clash 报 proxy not found）。
          if (entry.kind === 'agg' && c.body) {
            if (CLASH_TARGETS.includes(tkey) || MIHOMO_CLIENTS.includes(tkey)) {
              const first = dedupeClashProxies(c.body);
              const bodyNow = completeClashConfig(first.body).body;
              const again = dedupeClashProxies(bodyNow);
              const removed = first.removed + again.removed;
              if (removed) c = { ...c, body: again.body, deduped: removed };
              else c = { ...c, body: again.body };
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
            // 2026-10-29：下载链路也要尊重排除名单（删除不可用）。Sub-Store 转换结果
            // 原样输出，之前这里直接 res.end，客户端拿到的仍是全量节点。
            let outBody = c.body;
            if (c.body && /\b(proxies|Proxy)\b/.test(c.body.slice(0, 400)) && (DB.nodeExclude?.[entry.name]?.length)) {
              outBody = applyExcludesToClashText(entry.name, c.body);
            }
            if (entry.kind === 'agg') {
              aggCache.set(aggKey, {
                ts: Date.now(),
                body: outBody,
                contentType: ct,
                headers: responseHeaders,
              });
            }
            res.writeHead(200, responseHeaders);
            return res.end(outBody);
          }
        }
      } catch (err) {
        // Keep the legacy redirect fallback, but expose enough context to
        // distinguish a producer outage from a local-builder regression.
        console.error(`download fallback failed: format=${TARGET_KEYS.includes(target) ? target : "other"}`);
      }
    }
    // SEC-02b: 其余格式改为本地代理转发——/download/ 公网已 444，
    // 302 直连会把客户端带进死链；bot 从本机 SS 拉到什么原样回给客户端。
    try {
      const prox = await fetch(loc, {
        headers: { "user-agent": SUB_UA },
        signal: AbortSignal.timeout(60000),
      });
      if (prox.ok) {
        const body = Buffer.from(await prox.arrayBuffer());
        const pheaders = {
          "content-type": prox.headers.get("content-type") || "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "profile-update-interval": "12",
          ...clientMetaHeaders(entry, String(target).toLowerCase().includes("clash") ? "yaml" : "txt"),
        };
        res.writeHead(200, pheaders);
        return res.end(body);
      }
      console.error(`proxy forward failed: format=${TARGET_KEYS.includes(target) ? target : "other"} status=${prox.status}`);
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Sub-Store upstream error, please retry later");
    } catch (proxErr) {
      console.error(`proxy forward error: format=${TARGET_KEYS.includes(target) ? target : "other"}`);
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Sub-Store upstream error, please retry later");
    }
  }
  // ── /tg webhook 入口（默认关闭）──
  // 当前是 polling 模式，这个端点没有实际调用方；不鉴权时公网可从主域
  // location / 直接 POST 伪造 update 进 handleUpdate。真要用 webhook 时
  // 设置 TG_WEBHOOK_SECRET 并在 BotFather setWebhook 时配 secret_token。
  if (p === '/tg' && req.method === 'POST') {
    const want = String(process.env.TG_WEBHOOK_SECRET || '');
    const got = String(req.headers?.['x-telegram-bot-api-secret-token'] || '');
    if (!want || got !== want) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('forbidden');
    }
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
      `pruneOrphanCodes: 恢复 ${restored} 个订阅, 清理 ${dropped} 个疑似失效订阅, ` +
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
const SPEED_MAX_NODES = 360;    // 单次延迟测试节点上限(防止全量大订阅把回合拖太久)
const SPEED_CFG_HEAD_LINES = 5; // 延迟测试配置里 proxies 段前的行数(mixed-port..proxies:)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let speedProc = null;       // 当前延迟测试内核进程
let speedRunning = false;   // 全局互斥：同时只跑一场延迟测试
const speedCache = new Map(); // code → 最近一次延迟测试结果(供导出/清理按钮复用)
const exitCache = new Map(); // code → { at, data } 最近一次入口/出口探测结果（报告/导出复用）
function cacheExitProbe(code, data) {
  exitCache.set(code, { at: Date.now(), data });
  // 探测结果里有 DNS/geo Map，别无限增长（保留最近 8 条）
  if (exitCache.size > 8) exitCache.delete(exitCache.keys().next().value);
}


// ────────── 国内延迟测试（手机侧实测）──────────
// 2026-10-29 定版：取消「中国侧复测」这个概念，唯一的延迟测试就是国内实测。
// 原理：VPS(LA) 自测对国内可用性无预测力（实测 59.5% vs 手机侧 20%，79/200 单向偏差），
// 所以延迟一律由手机侧执行器（国内移动出口）跑同款 mihomo 实测后回传。
// 节点原文投递到 /opt/cn-retest 队列；结果落 DB.cnres[code]（键名沿用旧前缀，兼容存量）。
const CN_CTL = process.env.CN_CTL || 'python3 /opt/cn-retest/ctl.py';
const CN_QUEUE_TTL_MS = 24 * 3600 * 1000;   // 任务/结果保留 24h
const cnRunning = new Set();                 // 正在复测的 code（防连点）
const cnLockAt = new Map();                  // 2026-11-29 锁时间戳，用于识别泄漏锁
const cnSeen = new Set();                    // 已推送过的结果 id（防重复编辑）

// 2026-10-25：部署检测。ctl.py 被删后（实测 /opt/cn-retest 整个目录消失），
// 用户点按钮只看到裸的 "python3: can't open file"。这里提前检测，
// 没部署就给明确提示，不再把 shell 错误抛给用户。
function cnCtlPath() {
  const m = String(CN_CTL).match(/(?:^|\s)(\/[^\s]+)/);
  return m ? m[1] : '';
}
function cnAvailable() {
  try {
    const p = cnCtlPath();
    if (!p) return true;            // 自定义命令（无绝对路径）就不猜，交给执行结果
    return fs.existsSync(p);
  } catch { return false; }
}

// 执行器（手机侧）是否在线：看 ctl.py stats 的 last_claim_at / last_complete_at。
// 结果缓存 30s，避免每次渲染报告都 fork 一个 python。
// 2026-12-02 修复：24h 窗口太宽 —— 手机执行器停摆 11.8 小时仍被当成「在线」，
// 任务投进队列无人领取，用户点延迟测试干等 4~6 分钟只拿到「延迟测试超时」。
// 执行器是 20s 级轮询，10 分钟无任何活动即判离线，走 VPS 兜底立刻出结果。
const CN_ONLINE_WINDOW_MS = 10 * 60 * 1000;
let cnStatsCache = { ts: 0, stats: null };
function cnStats() {
  if (!cnAvailable()) return null;
  if (Date.now() - cnStatsCache.ts < 30000) return cnStatsCache.stats;
  let stats = null;
  try {
    const out = execFileSync('/bin/sh', ['-c', `${CN_CTL} stats`], {
      timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const j = JSON.parse(String(out || '').trim());
    if (j && typeof j === 'object') stats = j;
  } catch { stats = null; }
  cnStatsCache = { ts: Date.now(), stats };
  return stats;
}
function cnConsumerOnline() {
  const st = cnStats();
  if (!st) return false;
  // 2026-11-29：必须算上心跳。队列空时 claim/complete 都不更新，只看这两个会误判离线
  const last = Math.max(Number(st.last_heartbeat_at) || 0, Number(st.last_claim_at) || 0, Number(st.last_complete_at) || 0);
  return last > 0 && Date.now() - last < CN_ONLINE_WINDOW_MS;
}
const CN_MISSING_TEXT = '📶 <b>延迟测试暂不可用</b>\n\n'
  + '服务端队列控制器未就绪：<code>' + esc(CN_CTL) + '</code>\n\n'
  + '<i>延迟测试需要服务端队列和手机网络执行器共同工作，缺任何一段都无法开始。</i>';

function cnSh(cmd, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', cmd], { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') + (err ? String(err.message || '') : '') });
    });
  });
}

// 把「当前测速结果里每个节点的原文」做成任务快照。
// c.ok/c.dead 的 orig 是节点 YAML 原文（speedTestEntry 里的 items），直接投递。
function cnBuildJob(cid, entry, c) {
  const all = [...(c.ok || []), ...(c.dead || [])];
  const proxies = all.map((r) => r.orig).filter(Boolean);
  return {
    bot: 'node', chat_id: cid, message_id: 0, title: dispTitle(entry),
    code: entry.code, proxies,
  };
}

// 兜底：speedCache 丢失（bot 重启）或结果来自 DB 精简数据（无 orig）时，
// 现拉 Clash 配置重建节点原文列表（与 speedTestEntry 相同的回退链）。
async function cnFetchProxyEntries(entry) {
  try {
    // 2026-12-26：单节点合集本地构建（Sub-Store 的 ClashMeta 转换会丢 anytls+reality 节点）
    const lb = localBundleClash(entry);
    if (lb) return splitProxyEntries(extractProxiesSection(lb));
    const r = await fetch(dlLink(entry, 'ClashMeta'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
    const body = r.ok ? await r.text() : '';
    if (!/^\s*proxies\s*:/m.test(body)) return [];
    return splitProxyEntries(extractProxiesSection(body));
  } catch { return []; }
}

async function cnEnqueue(cid, entry, c) {
  const job = cnBuildJob(cid, entry, c);
  // 2026-12-26：单节点合集以「当前正文」为准 —— c 是上一轮测速快照，删/加节点后条数已变，
  // 继续用快照会重测旧节点（删掉的还在测、新加的测不到）。
  if (entry.kind === 'sub' && subOfEntry(entry)?.bundle) job.proxies = [];
  if (!job.proxies.length) {
    job.proxies = await cnFetchProxyEntries(entry);
  }
  if (!job.proxies.length) return { ok: false, why: '没有可复测的节点原文' };
  const f = `/tmp/cnjob-${entry.code}.json`;
  fs.writeFileSync(f, JSON.stringify(job));
  const r = await cnSh(`${CN_CTL} enqueue --job-file ${f}`);
  try { fs.unlinkSync(f); } catch {}
  if (!r.ok) return { ok: false, why: short(r.err || r.out, 80) };
  try {
    const j = JSON.parse(r.out);
    if (j.id) return { ok: true, id: j.id, nodes: j.nodes, snapshot: job.proxies };
  } catch {}
  return { ok: false, why: '队列返回异常: ' + short(r.out, 80) };
}

// 读取结果；返回 null=还没好，{ok:false}=失败，{ok:true,...}=成功
async function cnResultOf(id) {
  const r = await cnSh(`${CN_CTL} result --id ${id}`);
  const out = r.out.trim();
  if (!out || out === 'NORESULT') return null;
  try { return JSON.parse(out); } catch { return null; }
}

function cnResultKey(entry) { return `cn_${entry.code}`; }

function cnSaveResult(entry, res, meta) {
  DB.cnres = DB.cnres || {};
  DB.cnres[cnResultKey(entry)] = {
    ts: Date.now(), id: meta.id, title: meta.title,
    ok: res.ok, alive: res.alive, dead: res.dead, error: res.error || '',
    results: res.ok ? res.results : [],
    nodes_count: meta.nodes_count,
  };
  const keys = Object.keys(DB.cnres);
  if (keys.length > 30) {
    keys.sort((a, b) => (DB.cnres[a].ts || 0) - (DB.cnres[b].ts || 0));
    for (const k of keys.slice(0, keys.length - 30)) delete DB.cnres[k];
  }
  persist();
}

function cnResultFor(entry) {
  const r = DB.cnres?.[cnResultKey(entry)];
  if (!r) return null;
  if (Date.now() - (r.ts || 0) > CN_QUEUE_TTL_MS) return null;
  return r;
}

// 从节点 YAML 原文提取 server/port（导出回退用）
function cnParseEntry(txt) {
  const m = String(txt || '').match(/(?:^|[,\s{])server\s*:\s*["']?([^,"'\s}]+)/m);
  const m2 = String(txt || '').match(/(?:^|[,\s{])port\s*:\s*["']?(\d+)/m);
  return { server: m ? m[1] : '', port: m2 ? Number(m2[1]) : 0 };
}

// 存活节点：优先用内存结果（含原文 orig）；bot 重启后用任务快照回退。
function cnAliveEntries(entry) {
  const cn = cnResultFor(entry);
  if (!cn || !cn.ok) return null;
  const alive = new Set((cn.results || []).filter((x) => x.delay).map((x) => `${x.server}:${x.port}`));
  const c = speedCache.get(entry.code);
  if (c) {
    const hit = [...(c.ok || []), ...(c.dead || [])].filter((r) => alive.has(`${r.server}:${r.port}`));
    if (hit.length) return hit;
  }
  const snap = DB.cnjobs?.[cnResultKey(entry)]?.snapshot || [];
  const out = [];
  for (const txt of snap) {
    const sp = cnParseEntry(txt);
    if (sp.server && alive.has(`${sp.server}:${sp.port}`)) {
      out.push({ server: sp.server, port: sp.port, orig: txt, rawname: proxyEntryName(txt) });
    }
  }
  return out;
}

// 结果报告文案（编辑回测速报告消息）
function cnReportText(entry, cn, phase) {
  if (phase === 'running') {
    return `📶 <b>延迟测试已提交</b>（任务 ${cn.id}）\n` +
      `<i>${cn.nodes_count} 个节点将由当前网络实测，约 1-2 分钟。</i>\n\n` +
      '<i>完成后本消息会自动更新。</i>';
  }
  if (!cn.ok) {
    return `❌ <b>延迟测试失败</b>（${cn.id}）\n<blockquote>${esc(cn.error || '未知错误')}</blockquote>`;
  }
  const total = (cn.results || []).length;
  const pct = total ? Math.round((cn.alive / total) * 100) : 0;
  const lines = [
    `📶 <b>延迟测试完成</b> · ${esc(cn.title || '')}`,
    `<i>任务 ${cn.id} · ${total} 个节点 · 当前网络实测</i>`,
    '',
    `<blockquote>✅ 存活 <b>${cn.alive}</b>/${total} <i>(${pct}%)</i> · ❌ 不可用 <b>${cn.dead}</b></blockquote>`,
  ];
  const aliveNodes = (cn.results || []).filter((x) => x.delay).sort((a, b) => a.delay - b.delay);
  if (aliveNodes.length) {
    const top = aliveNodes.slice(0, 8).map((x) => `🟢 ${x.delay}ms · ${esc(short(String(x.server), 28))}`);
    lines.push('', '🏆 <b>延迟最低</b>', `<blockquote>${top.join('\n')}</blockquote>`);
  }
  lines.push('', '<i>结果来自你当前网络实测，代表你实际使用时的连通情况。</i>');
  return lines.join('\n');
}

// 提交复测（从测速报告按钮触发）
async function cnSubmit(cid, entry, mid) {
  // 未部署就别让用户看到 shell 报错
  if (!cnAvailable()) return { parse_mode: 'HTML', disable_web_page_preview: true, text: CN_MISSING_TEXT };
  // 2026-10-29：延迟测试不再预跑 VPS 内核，这里允许没有本地结果，
  // cnEnqueue 会自动从订阅拉 Clash 配置取节点原文。
  const c = speedCache.get(entry.code) || speedResultOf(entry.code) || { ok: [], dead: [] };
  // 2026-11-29：锁加时间戳，超过 12 分钟视为泄漏，自动放行
  if (cnRunning.has(entry.code)) {
    const t0 = (cnLockAt.get(entry.code) || 0);
    if (Date.now() - t0 < 3 * 60 * 1000) {
      return { parse_mode: 'HTML', text: '⏳ 该订阅的延迟测试正在进行中…' };
    }
    cnRunning.delete(entry.code);
    cnLockAt.delete(entry.code);
  }
  cnRunning.add(entry.code);
  cnLockAt.set(entry.code, Date.now());
  try {
    const r = await cnEnqueue(cid, entry, c);
    if (!r.ok) {
      cnRunning.delete(entry.code);
      cnLockAt.delete(entry.code);
      // 队列控制器缺失/不可执行时，直接给部署提示而不是 shell 原文
      if (!cnAvailable() || /can't open file|No such file|not found/i.test(String(r.why || ''))) {
        return { parse_mode: 'HTML', disable_web_page_preview: true, text: CN_MISSING_TEXT };
      }
      return { parse_mode: 'HTML', disable_web_page_preview: true,
        text: '❌ <b>延迟测试提交失败</b>' + String.fromCharCode(10)
          + `<blockquote>${esc(r.why || '未知原因')}</blockquote>` + String.fromCharCode(10)
          + String.fromCharCode(10) + '<i>点下面重试，或先把订阅刷新一次再测。</i>',
        reply_markup: { inline_keyboard: [[{ text: '🔄 重试', callback_data: `speed:${entry.code}` }],
                                          [{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] } };
    }
    DB.cnjobs = DB.cnjobs || {};
    // 2026-11-29：新任务必须清掉上一次的结果，否则 cnres 里的旧报告会被当成
    // 本次结果（cnResultFor 命中旧值就不再查队列），用户永远看不到新数据。
    if (DB.cnres) delete DB.cnres[cnResultKey(entry)];
    DB.cnjobs[cnResultKey(entry)] = { id: r.id, ts: Date.now(), mid, cid, title: dispTitle(entry), nodes_count: r.nodes, snapshot: r.snapshot, pushed: 0, reported: 0 };
    console.log('[cn-submit] nodes=' + r.nodes + ' resCleared=' + !DB.cnres?.[cnResultKey(entry)]);
    // 防膨胀：只保留最近 30 条
    const jk = Object.keys(DB.cnjobs);
    if (jk.length > 30) {
      jk.sort((a, b) => (DB.cnjobs[a].ts || 0) - (DB.cnjobs[b].ts || 0));
      for (const k of jk.slice(0, jk.length - 30)) delete DB.cnjobs[k];
    }
    persist();
    // 不立刻释放锁：等结果回来/超时后由轮询释放
    const lockTimer = setTimeout(() => { cnRunning.delete(entry.code); cnLockAt.delete(entry.code); }, 3 * 60 * 1000);
    if (lockTimer.unref) lockTimer.unref();
    const kb = { inline_keyboard: [[{ text: '🔄 刷新结果', callback_data: `cnresult:${entry.code}` }],
                                   [{ text: '⬅️ 返回延迟测试报告', callback_data: `back:${entry.code}` }]] };
    // 2026-10-25：执行器不在线时别说「约 1-2 分钟」，否则用户白等
    const online = cnConsumerOnline();
    const text = online
      ? cnReportText(entry, { id: r.id, nodes_count: r.nodes }, 'running')
      : [
        `🇨🇳 <b>已入队</b>（任务 ${esc(r.id)}）`,
        `<i>${r.nodes} 个节点已进入队列，等手机上线即自动开测。</i>`,
        '',
        '<blockquote>⚠️ 手机侧执行器当前不在线（24 小时内无活动）。',
        '任务会一直排队，等它上线后自动跑完并回填本消息。</blockquote>',
      ].join('\n');
    // 后台边等边查：结果一到立刻填回这条消息（跟 Python bot 一致）
    const _jk = cnResultKey(entry), _job = DB.cnjobs[_jk];
    setTimeout(() => { cnWaitResult(cid, _jk, _job, mid).catch((e) => console.error('cnWaitResult:', e.message)); }, 500);
    cnKickPoll(cid);
    return { parse_mode: 'HTML', disable_web_page_preview: true, text, reply_markup: kb };
  } catch (e) {
    cnRunning.delete(entry.code);
    return { parse_mode: 'HTML', text: `❌ <b>提交失败</b>\n<blockquote>${esc(short(e.message, 100))}</blockquote>` };
  }
}

// 国内实测结果 → 报告数据（字段与旧 speedTestEntry 输出对齐，供 speedReportPayload 复用）
function cnResultToSpeed(res, entry, meta) {
  const list = (res && res.results) || [];
  const ok = [], dead = [];
  for (const x of list) {
    const row = { server: x.server, port: x.port, rawname: x.name || x.server, orig: x.orig || '' };
    if (x.delay) ok.push({ ...row, delay: x.delay });
    else dead.push({ ...row, delay: null });
  }
  ok.sort((a, b) => a.delay - b.delay);
  const snap = (meta && meta.snapshot) || [];
  // 队列回传的是 n1/n2… 序号，按序号把真实节点名和原文补回来
  if (snap.length && list.length) {
    for (const r of [...ok, ...dead]) {
      const m = /^n(\d+)$/.exec(String(r.rawname || ''));
      if (m) {
        const raw = snap[Number(m[1]) - 1];
        if (raw) {
          if (!r.orig) r.orig = raw;
          // 快照是 Clash 原文的 YAML flow 片段，直接抠 name 字段（parseNodes 不认单行片段）
          const q = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw) || /\bname\s*:\s*["']?([^,"'{}]+)/.exec(raw);
          if (q) r.rawname = q[1];
        }
      }
    }
  }
  // 快照里的原文按 server:port 回填，供删除/导出精确匹配
  if (snap.length) {
    const byEp = new Map();
    for (const u of snap) {
      const p = parseNodes(u)[0];
      if (p && p.server) byEp.set(`${p.server}:${p.port}`, u);
    }
    for (const r of [...ok, ...dead]) {
      if (!r.orig) r.orig = byEp.get(`${r.server}:${r.port}`) || '';
    }
  }
  return {
    ts: (res && res.ts ? res.ts * 1000 : Date.now()), total: list.length, count: list.length,
    dropped: 0, truncated: 0, elapsed: 0,
    ok, dead, cn: true, title: dispTitle(entry),
  };
}

// 查看/刷新结果（按钮触发）
async function cnShowResult(cid, entry, mid) {
  const job = DB.cnjobs?.[cnResultKey(entry)];
  const saved = cnResultFor(entry);
  let res = saved;
  if (job && !res) {
    const r = await cnResultOf(job.id);
    if (r) { cnSaveResult(entry, r, job); res = cnResultFor(entry); }
  }
  if (!res) {
    return { parse_mode: 'HTML', disable_web_page_preview: true,
             text: '⏳ <b>延迟测试还在进行中</b>\n<i>稍后再点「刷新结果」，或等自动推送。</i>',
             reply_markup: { inline_keyboard: [[{ text: '🔄 刷新结果', callback_data: `cnresult:${entry.code}` }],
                                                [{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] } };
  }
  const rows = [];
  const hit = cnAliveEntries(entry);
  if (res.ok && hit && hit.length) rows.push([{ text: `📤 导出存活 ${hit.length} 个`, callback_data: `cnexport:${entry.code}` }]);
  rows.push([{ text: '🔄 重新提交', callback_data: `cnretest:${entry.code}` }]);
  rows.push([{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]);
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: cnReportText(entry, res, 'done'), reply_markup: { inline_keyboard: rows } };
}

// 取到结果后统一收尾：存结果、放锁、编辑回原消息。轮询和「边等边查」共用这一份。
async function cnFinishJob(key, job, r) {
  const wasTimedOut = job.failed === 'timeout';
  job.done = true;
  job.failed = null;
  job.pushed = 1;      // 2026-11-29：标记已推送，轮询不会再重复补推
  job.reported = 1;
  persist();
  if (wasTimedOut) console.log('cn-retest late result: ' + job.id);
  const code = key.replace(/^cn_/, '');
  cnRunning.delete(code);
  cnLockAt.delete(code);
  const entry = { kind: 'sub', cid: job.cid, name: '', code, title: job.title };
  cnSaveResult(entry, r, job);
  if (job.cid && job.mid) {
    if ((r.results || []).length || (job.snapshot || []).length) {
      const payload = speedReportPayload(job.cid, entry, cnResultToSpeed(r, entry, job));
      // 2026-12-02：执行器所在设备可能挂着代理（出口在境外），报告必须写出真实
      // 出口，否则用户会把绕路延迟当成国内直连，直接判定「测试不对」。
      const _ex = (r && r.exit) || {};
      const _exDesc = [_ex.country, _ex.city, _ex.isp, _ex.ip].map((x) => String(x || '').trim()).filter(Boolean).join(' · ');
      if (_exDesc) {
        payload.text = '🌐 <i>出口：' + esc(_exDesc) + '（执行器所在设备实际出网）</i>'
          + String.fromCharCode(10) + String.fromCharCode(10) + payload.text;
      }
      const _ed = await editMsg(job.cid, job.mid, payload).catch((e) => ({ ok: false, error: e.message }));
      if (!_ed || !_ed.ok) {
        console.error('cn-retest report edit failed, fallback sendMessage: ' + tgStatus(_ed));
        await tgCall('sendMessage', { chat_id: job.cid, ...payload }).catch(() => {});
      }
    } else {
      await editMsg(job.cid, job.mid, {
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: '⚠️ <b>没有测到节点</b>' + String.fromCharCode(10) + '<blockquote>这条订阅没取到节点原文，可能已失效或正在刷新。</blockquote>' + String.fromCharCode(10) + '<i>先把订阅刷新一次，再点延迟测试。</i>',
      }).catch(() => {});
    }
  }
  console.log('cn-retest ' + job.id + ' done: alive=' + r.alive + '/' + (job.nodes_count || '?'));
  console.log('cn-retest filled back: results=' + (r.results||[]).length + ' snap=' + (job.snapshot||[]).length);
  return true;
}

// 2026-11-29：跟 Python bot 的 latency_probe 对齐 —— 提交后就在原地边等边查，
// 结果一到立刻填回消息，不再依赖 4 秒一轮的全局定时器（那个还要等超时预算）。
const _cnKickPollers = new Set();
function cnKickPoll(cid) {
  if (_cnKickPollers.has(cid)) return;
  _cnKickPollers.add(cid);
  setTimeout(() => {
    _cnKickPollers.delete(cid);
    cnPollResults(cid).catch((e) => console.error('cnKickPoll:', e.message));
  }, 0);
}

async function cnWaitResult(cid, key, job, mid) {
  // 45 节点实测 ≈100 秒（12 并发 × 3 次采样）；多给 1.5 倍余量
  const budgetMs = 90000 + Math.ceil((job.nodes_count || 0) / 12) * 25000;
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    await new Promise((r) => setTimeout(r, 3000));
    const cur = (DB.cnjobs || {})[key];
    if (cur && cur.done && !cur.failed) return;      // 定时器已经先收尾了
    let r = null;
    try { r = await cnResultOf(job.id); } catch (e) { r = null; }
    console.log('cnWaitResult tick: got=' + (r ? (r.results || []).length : 'null'));
    if (r) {
      const live = (DB.cnjobs || {})[key] || job;
      if (mid) live.mid = mid;
      await cnFinishJob(key, live, r);
      console.log('cnWaitResult filled res=' + (r.results || []).length);
      return;
    }
  }
  // 到点还没结果：交给定时器兜底（会按节点数判超时），这里只更新一次提示
  const cur = (DB.cnjobs || {})[key];
  if (cur && cur.mid) {
    await editMsg(cid, cur.mid, {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: '⏳ <b>还在跑</b>' + String.fromCharCode(10) + '<i>节点多的时候会慢一些，结果一到就自动填进来，不用再点。</i>',
      reply_markup: { inline_keyboard: [[{ text: '🔄 刷新结果', callback_data: 'cnresult:' + key.replace(/^cn_/, '') }]] },
    }).catch(() => {});
  }
}

// 后台轮询：有未完成任务的用户，结果好了就编辑回消息
async function cnPollResults() {
  const jobs = DB.cnjobs || {};
  for (const [key, job] of Object.entries(jobs)) {
    if (!job || !job.id) continue;
    // 已经收尾（done）的任务，只要结果晚到/漏推，都要补填回原消息，不能烂在队列里
    // 2026-11-29 修复：旧逻辑 failed !== 'timeout' 直接 continue，导致
    //   「任务 done=true 但从来没推送过报告」的结果永久滞留（reported 字段形同虚设）。
    if (job.done && job.reported) continue;
    if (job.done && job.failed === 'timeout' && Date.now() - (job.timedOutAt || 0) > 6 * 60 * 60 * 1000) {
      job.reported = 1;
      persist();
      continue;
    }
    try {
      const r = await cnResultOf(job.id);
      if (!r) {
        // 2026-11-29 修复锁泄漏：以前这里直接 continue，只要手机执行器没上线
        // 或 ssh 抖动，job 就永远跑不完，cnRunning 永久占着，用户点按钮只会
        // 看到「延迟测试正在进行中」。现在超过 12 分钟强制收尾释放锁。
        const age = Date.now() - (job.ts || 0);
        // 2026-11-30：与 cnWaitResult 同一口径（20 并发）。旧的 /12 公式
        // 会在结果回传前先判超时，报告没人填，用户只能看到「还在进行中」。
        const budget = 240000 + Math.ceil((job.nodes_count || 0) / 20) * 15000;
        if (age > budget) {
          if (job.timedOutAt) continue;   // 已经判过超时，别每轮重复刷
          job.failed = 'timeout';
          job.timedOutAt = Date.now();
          job.done = true;
          persist();
          cnRunning.delete(key.replace(/^cn_/, ''));
          console.error('cn-retest timeout: ' + job.id);
          if (job.cid && job.mid) {
            await editMsg(job.cid, job.mid, {
              parse_mode: 'HTML', disable_web_page_preview: true,
              text: '⚠️ <b>延迟测试超时</b>' + String.fromCharCode(10) +
                    '<i>执行器没有在预期时间内回传结果。点「刷新结果」再取一次，结果到了也会自动补上。</i>',
              reply_markup: { inline_keyboard: [[{ text: '🔄 刷新结果', callback_data: 'cnresult:' + key.replace(/^cn_/, '') }],
                                                [{ text: '⬅️ 返回', callback_data: 'back:' + key.replace(/^cn_/, '') }]] },
            }).catch(() => {});
          }
        }
        continue;
      }
      await cnFinishJob(key, job, r);
    } catch (e) { console.error('cnPollResults:', e.message); }
  }
}

// 读取某订阅的延迟结果（2026-10-29 起唯一口径＝国内实测）：
// 优先内存缓存，其次 DB 里的国内实测结果（含节点原文快照），最后才是旧版 VPS 自测结果。

// 按 server:port 索引订阅正文里的真实节点名（供旧延迟测试结果回填名字）
function speedRealNamesByEndpoint(code) {
  const map = new Map();
  try {
    const entry = resolveCode(code);
    if (!entry || entry.kind !== 'sub') return map;
    const sub = subsOf(entry.cid).find((x) => x.name === entry.name);
    if (!sub) return map;
    let nodes = [];
    if (sub.bundle && sub.nodes?.length) nodes = parseNodes(sub.nodes.join('\n'));
    else if (sub.flow?.raw) nodes = parseNodes(String(sub.flow.raw));
    for (const n of nodes) {
      const nm = String(n.name || '').trim();
      if (!nm) continue;
      const k = `${n.server}:${n.port}`;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(nm);
    }
  } catch (e) { console.error('speedRealNames:', e?.message || e); }
  return map;
}

function speedResultOf(code) {
  if (!code) return null;
  const mem = speedCache.get(code);
  if (mem) return mem;
  // cnSaveResult 落库的 ts 是毫秒（Date.now()），别按秒比对
  const cn = DB.cnres?.[`cn_${code}`];
  if (cn && cn.ok && (cn.ts || 0) && Date.now() - cn.ts < 6 * 3600 * 1000) {
    const job = DB.cnjobs?.[`cn_${code}`] || {};
    return cnResultToSpeed(cn, { kind: 'sub', code, title: cn.title || '' }, job);
  }
  const p = DB.speed?.[code];
  if (!p || !p.ts) return null;
  // 超过 6 小时视为过期
  if (Date.now() - p.ts > 6 * 3600 * 1000) return null;
  // 2026-10-29：旧数据只有截断后的展示名 x.n，拿它当 rawname 会和源站正文对不上。
  // 这里优先用 x.rn（完整原文名）；没有就按 server:port 去订阅正文里找回真实名字。
  const realNames = speedRealNamesByEndpoint(code);
  const nameOf = (x) => {
    const rn = String(x.rn || '').trim();
    if (rn) return rn;
    const hit = realNames.get(`${x.s}:${x.p}`);
    if (hit && hit.length === 1) return hit[0];
    return String(x.n || '');
  };
  const origOf = (x, nm) => String(x.o || '').trim() || nm;
  const ok = (p.nodes || []).filter((x) => x.d != null).map((x) => {
    const nm = nameOf(x);
    return { server: x.s, port: x.p, delay: x.d, rawname: nm, name: nm, orig: origOf(x, nm) };
  });
  const dead = (p.nodes || []).filter((x) => x.d == null).map((x) => {
    const nm = nameOf(x);
    return { server: x.s, port: x.p, rawname: nm, name: nm, orig: origOf(x, nm) };
  });
  return { ts: p.ts, ok, dead, total: p.total || ok.length + dead.length, count: p.count || ok.length + dead.length, dropped: p.dropped || 0, truncated: p.truncated || 0, elapsed: p.elapsed || 0 };
}
// 把测速结果精简后写入 DB(供网页展示)
function persistSpeedResult(code, c) {
  DB.speed = DB.speed || {};
  DB.speed[code] = {
    ts: c.ts,
    total: c.total, count: c.count, dropped: c.dropped, truncated: c.truncated, elapsed: c.elapsed,
    // 2026-10-29：原来只存 speedNodeName(rawname) 且截断 40 字 —— 名字被剥离国旗/速度标记后再也
    // 匹配不到源站正文，「删除不可用」写进排除名单的项永远打不中（删了还在）。
    // 现在存完整原文名 rn（匹配用）与展示名 n（给人看），并带上 orig 原文供合集精确删除。
    nodes: [...c.ok.map((r) => ({ s: r.server, p: r.port, d: r.delay,
                n: short(speedNodeName(r.rawname), 40),
                rn: String(r.rawname || '').trim() || undefined,
                o: r.orig ? short(String(r.orig).trim(), 600) : undefined })),
            ...c.dead.map((r) => ({ s: r.server, p: r.port, d: null,
                n: short(speedNodeName(r.rawname), 40),
                rn: String(r.rawname || '').trim() || undefined,
                o: r.orig ? short(String(r.orig).trim(), 600) : undefined }))],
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
  // 2026-10-28: 与 parseNodes 同源，必须取顶格 proxies:（嵌套键会把组名当成节点表）
  const at = proxiesSectionStart(src);
  if (at < 0) return '';
  const colon = src.indexOf(':', at);
  const after = src.slice(colon + 1);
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
  const s = String(entry);
  // 2026-12-26：兼容 YAML flow 无引号键（`- {name: "…", type: vless, …}` —— 本地
  // clashYamlFromNodes 的格式）。旧写法只认 `"name"` 带引号 → 本地生成的正文里
  // 名字全是空 → 测速报告变成「节点N」、统一名判断也失效。
  let m = s.match(/(?:^|[{,\s])["']?name["']?\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) { try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } }
  m = s.match(/(?:^|[{,\s])["']?name["']?\s*:\s*'([^']*)'/);
  if (m) return m[1];
  m = s.match(/^\s*-\s*name\s*:\s*(.+)$/m);
  if (m) return yval(m[1]);
  m = s.match(/(?:^|[{,\s])["']?name["']?\s*:\s*([^,}\n]+)/);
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

  // 1. 拿 Clash 配置(与 /d/ 相同的回退链: 自建合集本地构建 → Sub-Store → 源站原文)
  // 2026-12-26：单节点合集本地优先 —— Sub-Store 的 ClashMeta 转换会静默丢掉
  // 「anytls + reality(pbk/sid)」节点（109 条只出 108 个 proxies），测速少测一条。
  let body = localBundleClash(entry);
  if (!/^\s*proxies\s*:/m.test(body)) {
    try {
      const r = await fetch(dlLink(entry, 'ClashMeta'), { headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000) });
      body = r.ok ? await r.text() : '';
    } catch {}
  }
  if (!/^\s*proxies\s*:/m.test(body)) {
    const raw = await rawClashFallback(entry);
    if (raw) body = raw;
  }
  // 单节点合集：Sub-Store 结构漂移/重置时，直接用本地节点兜底
  if (!/^\s*proxies\s*:/m.test(body) && entry.kind === 'sub') {
    const sub0 = subsOf(entry.cid).find(x => x.name === entry.name);
    if (sub0?.bundle && sub0.nodes?.length) {
      const y = clashYamlFromNodes(parseNodes(sub0.nodes.join('\n')));
      if (/^\s*proxies\s*:/m.test(y)) body = y;
    }
  }
  if (!/^\s*proxies\s*:/m.test(body)) throw new Error('未能获取 Clash 节点列表(源站可能返回空)');

  const section = extractProxiesSection(body);
  let raws = splitProxyEntries(section);
  if (!raws.length) throw new Error('订阅里没有可测的节点');
  const originalTotal = raws.length;
  let truncated = 0;
  if (raws.length > SPEED_MAX_NODES) { truncated = raws.length - SPEED_MAX_NODES; raws = raws.slice(0, SPEED_MAX_NODES); }

  // 2026-12-18：nameUnify 订阅 —— 测速前先把节点名换成统一名（与卡片/导出同源）
  // 2026-12-25：DL 正文已由 buildFromSourceNodes 统一过名（带服务商/协议）。以前无条件
  // 再 unify 一次且只传 {name} → 「🇸🇬 新加坡 Oracle hysteria2 01」被压成「🇸🇬 新加坡 01」
  // （丢服务商/协议 + 重新编号），报告与卡片对不上，「删除不可用」按名字全落空。
  // 现在：已是统一名就跳过；回落正文（原名）才统一，且带 server/type 与卡片同源。
  if (entry.kind === 'sub') {
    const _su = subsOf(entry.cid).find((x) => x.name === entry.name);
    if (_su && _su.nameUnify && raws.length && raws.some((t) => !isUnifiedNodeName(proxyEntryName(t)))) {
      const _u = unifyNodeNames(raws.map((t) => {
        const _p = parseNodes('proxies:\n' + t)[0] || {};
        return { name: proxyEntryName(t), server: _p.server, type: _p.type };
      }));
      raws = raws.map((t, i) => renameProxyEntry(t, _u.nodes[i].name));
    }
  }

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
  // 2026-11-15：机场节点常用自签/过期证书。实测 PLS-52 的 60.248.219.76:443
  // 证书 notAfter=2025-01-24（早已过期）但服务端仍在跑，mihomo 严格校验 TLS 会让
  // 整条订阅 0/N 全红。测速目的是「节点通不通」，不是「证书是否有效」。
  // 节点条目有两种形态，都要兼容：
  //   ① flow/JSON 单行：  - {"type":"vless",...,"skip-cert-verify":false,...},
  //   ② block 多行：      - name: n1 / type: vless / ...
  // 键名可能带引号，行尾可能带逗号 —— 早期版本用 /skip-cert-verify\s*:/ 匹配不到
  // 带引号的键，退化成在 flow map 后面追加一行，导致 YAML 把下一行并进同一 mapping
  // （报 mapping key "skip-cert-verify" already defined）。
  for (const it of items) {
    let t = it.text;
    const m = t.match(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/i);
    if (m) {
      t = t.replace(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/gi, 'skip-cert-verify: true');
    } else {
      const cut = t.replace(/\s*$/, '');
      const brace = cut.lastIndexOf('}');
      if (brace > 0) t = cut.slice(0, brace) + ',skip-cert-verify: true' + cut.slice(brace);
      else t = cut + '\n    skip-cert-verify: true';
    }
    it.text = t;
  }

  // 2026-11-15：内核进程泄漏治理。killSpeedProc 的 SIGTERM 后 800ms 才补 SIGKILL，
  // 若期间 bot 被 systemctl restart（或 node 异常退出），定时器不再执行 → mihomo 成孤儿，
  // 继续占着 mixed-port/API 端口。实测线上累积 9 个孤儿（每个 28-42MB），
  // 会让后续测速的端口探活/延迟测试互相干扰。这里在每次测速前先清掉历史残留。
  // 注意匹配串必须锚在数据目录参数上：'-f /tmp/substore-speed-xxx/config.yaml' 的
  // 预检进程（mihomo -t -d /opt/mihomo-core -f ...）cmdline 里也含 substore-speed-，
  // 早期写成 'substore-speed-' 会把它一起杀掉，表现为「内核拒绝配置」的空错误。
  try { spawn('pkill', ['-9', '-f', 'mihomo -d /tmp/substore-speed-'], { stdio: 'ignore' }).unref(); } catch {}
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
    onProgress?.(`⚡ <b>延迟测试中</b> · ${items.length} 个节点\n<i>启动内核…</i>`);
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
        try { await onProgress(`⚡ <b>延迟测试中</b> · ${doneCount}/${items.length}\n<i>已用时 ${((Date.now() - started) / 1000).toFixed(0)}s</i>`); } catch {}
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

// ────────── 失效节点清单（节点级体检，2026-11-25）──────────
// 与「订阅体检」互补：那个看订阅级（上游能不能拉），这个看节点级（每个节点通不通）。
// 77 条订阅逐条 speedTestEntry 要起 77 次内核（约 20 分钟），这里把所有订阅的节点
// 合并后按 DEADNODES_BATCH 一批起一次内核，全库约 3-6 分钟。
const DEADNODES_PER_PAGE = 25;
const DEADNODES_BATCH = Number(process.env.DEADNODES_BATCH || 300);
const DEADNODES_CANCEL = new Set();  // 用户请求取消体检的 cid
const DEADNODES_TTL = 30 * 60 * 1000;
const DEADNODES_CACHE = new Map();

// 跨订阅合并后 dialer-proxy 的引用会指错（同名节点属于别的订阅），直接剥掉
// 机场常在订阅里塞公告节点（到期/流量/加入频道），它们天然测不通，不该算失效节点。
// 判定统一走 classifyNode（见前文），不再单独维护一套正则。
function isBannerForDead(name, server) {
  return classifyNode({ name, server }) !== 'real';
}

function stripDialerProxy(t) {
  const s = String(t);
  let out = s.replace(/,\s*["']?dialer-proxy["']?\s*:\s*["'][^"']*["']/, '');
  if (out === s) out = s.replace(/["']?dialer-proxy["']?\s*:\s*["'][^"']*["']\s*,?/, '');
  if (out === s) out = s.replace(/\n\s*dialer-proxy\s*:\s*\S+/, '');
  return out;
}

// 单条 Clash proxy 文本 → 改名为 alias + 去 dialer-proxy + 强制 skip-cert-verify
function speedItemFromRaw(raw, alias) {
  let t = renameProxyEntry(raw, alias);
  t = stripDialerProxy(t);
  const m = t.match(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/i);
  if (m) {
    t = t.replace(/["']?skip-cert-verify["']?\s*:\s*(?:true|false)/gi, 'skip-cert-verify: true');
  } else {
    const cut = t.replace(/\s*$/, '');
    const brace = cut.lastIndexOf('}');
    if (brace > 0) t = cut.slice(0, brace) + ',skip-cert-verify: true' + cut.slice(brace);
    else t = cut + '\n    skip-cert-verify: true';
  }
  return t;
}

// 一批节点起一次 mihomo 测延迟。items: [{alias, text, gidx, name, server, port}]
async function deadCoreBatch(items) {
  if (!items.length) return { ok: [], dead: [] };
  try { spawn('pkill', ['-9', '-f', 'mihomo -d /tmp/substore-dead-'], { stdio: 'ignore' }).unref(); } catch {}
  const apiPort = await pickSpeedPort();
  const mixPort = 17890 + Math.floor(Math.random() * 60);
  const dir = fs.mkdtempSync('/tmp/substore-dead-');
  const cfgPath = `${dir}/config.yaml`;
  try {
    let live = items.slice();
    let validated = false;
    for (let round = 0; round < 6 && !validated; round++) {
      fs.writeFileSync(cfgPath, buildSpeedConfig(mixPort, apiPort, live.map((x) => x.text).join('\n')));
      const v = await runMihomoTest(cfgPath);
      if (v.ok) { validated = true; break; }
      const badIdx = parseBadProxyIdx(v.out, live.map((x) => x.text));
      if (!badIdx.length) throw new Error('内核拒绝配置: ' + short(v.out.replace(/time="[^"]*"\s*/g, ''), 120));
      for (const i of [...badIdx].sort((a, b) => b - a)) live.splice(i, 1);
      if (!live.length) throw new Error('本批节点均无法被内核识别');
    }
    if (!validated) throw new Error('配置预检未通过');
    speedProc = spawn(MIHOMO_BIN, ['-d', dir, '-f', cfgPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let bootErr = '';
    speedProc.stderr.on('data', (d) => { bootErr += d; if (bootErr.length > 4000) bootErr = bootErr.slice(-4000); });
    const up = await waitMihomo(apiPort, 10000);
    if (!up) throw new Error('内核启动失败' + (bootErr ? '：' + short(bootErr, 100) : ''));
    const results = await mapPool(live, SPEED_CONC, async (it) => {
      const d = await probeDelayRetry(apiPort, it.alias, SPEED_TIMEOUT_MS);
      return { alias: it.alias, gidx: it.gidx, name: it.name, server: it.server, port: it.port, delay: d.delay };
    });
    return { ok: results.filter((r) => r.delay), dead: results.filter((r) => !r.delay) };
  } finally {
    killSpeedProc();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

// entries: [{name, code, title}]
async function deadNodesScan(cid, entries, onProgress) {
  const groups = [];
  let seq = 0;
  let skipped = 0;
  for (let gi = 0; gi < entries.length; gi++) {
    const e = entries[gi];
    if (onProgress && gi % 3 === 0) {
      try { await onProgress(`🩺 <b>读取节点</b> · ${gi + 1}/${entries.length}`); } catch {}
    }
    let body = '';
    try {
      const _de = { kind: 'sub', cid: String(cid), name: e.name, code: e.code };
      // 2026-12-26：与 /d/ 下发同源 —— 自建合集本地构建优先，Sub-Store 的 Clash
      // 转换会静默丢节点（anytls+Reality 被丢），体检数量也会跟着少。
      body = localBundleClash(_de);
      if (!/^\s*proxies\s*:/m.test(body)) {
        const r = await fetch(dlLink(_de, 'ClashMeta'), {
          headers: { 'user-agent': SUB_UA }, signal: AbortSignal.timeout(30000),
        });
        body = r.ok ? await r.text() : '';
      }
    } catch {}
    if (!/^\s*proxies\s*:/m.test(body)) continue;
    const raws = splitProxyEntries(extractProxiesSection(body));
    if (!raws.length) continue;
    const gidx = groups.length;
    const g = { title: e.title || e.name, code: e.code, n: 0, dead: [], flat: [] };
    for (const raw of raws) {
      const sp = proxyEntryServer(raw);
      const rn = proxyEntryName(raw) || `${sp.server}:${sp.port}`;
      if (isBannerForDead(rn, sp.server)) { skipped++; continue; }
      seq++;
      const alias = 'n' + seq;
      g.flat.push({ alias, text: speedItemFromRaw(raw, alias), gidx, name: rn, server: sp.server, port: sp.port });
    }
    if (!g.flat.length) continue;
    g.n = g.flat.length;
    groups.push(g);
  }
  const flat = [];
  for (const g of groups) flat.push(...g.flat);
  let bad = 0;
  for (let i = 0; i < flat.length; i += DEADNODES_BATCH) {
    const chunk = flat.slice(i, i + DEADNODES_BATCH);
    if (DEADNODES_CANCEL.has(String(cid))) {
      DEADNODES_CANCEL.delete(String(cid));
      try { await onProgress(`⏹ <b>体检已取消</b> · 已扫 ${Math.min(i, flat.length)}/${flat.length}`); } catch {}
      return null;
    }
    if (onProgress) {
      try {
        await onProgress(`🩺 <b>节点体检中</b> · ${Math.min(i + chunk.length, flat.length)}/${flat.length}\n<i>已发现 ${bad} 个失效</i>`, [[{ text: '⏹ 取消体检', callback_data: 'deadnodes:cancel' }]]);
      } catch {}
    }
    let r;
    try {
      r = await deadCoreBatch(chunk);
    } catch (err) {
      r = { ok: [], dead: chunk.map((c) => ({ ...c, delay: null })) };
      console.error('deadCoreBatch:', err.message);
    }
    for (const d of r.dead) {
      if (!groups[d.gidx]) continue;
      groups[d.gidx].dead.push({ name: d.name, server: d.server, port: d.port });
      bad++;
    }
  }
  const rec = {
    ts: Date.now(), subs: groups.length, totalNodes: flat.length,
    ok: flat.length - bad, bad, skipped,
    groups: groups.filter((g) => g.dead.length)
      .map((g) => ({ title: g.title, code: g.code, n: g.n, dead: g.dead })),
  };
  DEADNODES_CACHE.set(String(cid), { ts: rec.ts, rec });
  return rec;
}

function deadNodesRender(rec, page = 0) {
  const rows = [];
  const ordered = (rec.groups || []).slice().sort((a, b) => (b.dead?.length || 0) - (a.dead?.length || 0));
  for (const g of ordered) {
    rows.push(`▎<b>${esc(short(g.title, 24))}</b> · ${g.dead.length}/${g.n} 失效`);
    for (const d of g.dead) {
      rows.push(`🔴 ${esc(short(d.name, 28))} — <code>${esc(String(d.server))}:${d.port}</code>`);
    }
  }
  const pages = Math.max(1, Math.ceil(rows.length / DEADNODES_PER_PAGE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const slice = rows.slice(p * DEADNODES_PER_PAGE, (p + 1) * DEADNODES_PER_PAGE);
  const pct = rec.totalNodes ? ((rec.bad / rec.totalNodes) * 100).toFixed(1) : '0';
  const when = new Date(rec.ts).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  const skipLine = rec.skipped ? `\n另有 ${rec.skipped} 个占位/公告节点已跳过` : '';
  const top = ordered.filter((g) => g.dead && g.dead.length).slice(0, 5);
  const topLine = (rec.bad && ordered.length > 1 && p === 0 && top.length)
    ? `\n<i>失效最多：${top.map((g) => `${esc(short(g.title, 12))} ${g.dead.length}/${g.n}`).join(' · ')}</i>`
    : '';
  const head = [
    '🩺 <b>失效节点清单</b>',
    `<blockquote>扫 ${rec.subs} 条订阅 · ${rec.totalNodes} 个节点 · 失效 <b>${rec.bad}</b> 个（${pct}%）\n生成 ${when}${skipLine}</blockquote>`,
  ].join('\n') + topLine;
  const body = rec.bad
    ? `\n\n${slice.join('\n')}\n\n<i>第 ${p + 1}/${pages} 页 · 共 ${rec.bad} 个失效节点</i>`
    : (rec.totalNodes === 0 && rec.skipped
      ? `\n\n<i>扫到的 ${rec.skipped} 个节点全是占位/公告（到期、流量、加入频道这类），没有真实节点可测。</i>`
      : '\n\n✅ <b>全部节点都通</b>');
  return { text: head + body, page: p, pages };
}

function deadNodesKb(page, pages, hasData) {
  const rows = [];
  if (hasData && pages > 1) {
    const nav = [];
    if (page > 0) nav.push({ text: '⬅️ 上一页', callback_data: `deadnodes:page:${page - 1}` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: 'deadnodes:noop' });
    if (page < pages - 1) nav.push({ text: '下一页 ➡️', callback_data: `deadnodes:page:${page + 1}` });
    rows.push(nav);
  }
  if (hasData) {
    rows.push([
      { text: '📄 导出 TXT', callback_data: 'deadnodes:export' },
      { text: '🔄 重新体检', callback_data: 'deadnodes:rescan' },
    ]);
  }
  rows.push([{ text: '🏠 主菜单', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

function deadNodesExportText(rec) {
  const lines = [
    '失效节点清单',
    `扫描时间：${new Date(rec.ts).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}`,
    `订阅：${rec.subs} 条 · 节点：${rec.totalNodes} 个 · 可用 ${rec.ok} · 失效 ${rec.bad}`,
    '',
  ];
  for (const g of rec.groups || []) {
    lines.push(`== ${g.title} （${g.dead.length}/${g.n} 失效）`);
    for (const d of g.dead) lines.push(`  ${d.name} | ${d.server}:${d.port}`);
    lines.push('');
  }
  return lines.join('\n') || '(无失效节点)';
}

async function cmdDeadNodes(cid, text, send) {
  if (!mihomoAvailable()) {
    return send({ parse_mode: 'HTML', text: `⚠️ <b>延迟测试内核未部署</b>\n\n把 mihomo 放到 <code>${esc(MIHOMO_BIN)}</code> 即可启用。` });
  }
  const subs = subsOf(cid);
  if (!subs.length) return send({ parse_mode: 'HTML', text: '📭 <b>还没有订阅</b>\n先发个订阅链接给我吧。' });
  const arg = (text.match(/^\/deadnodes(?:\s+(\S+))?/i) || [])[1] || '';
  let targets = [];
  if (/^(all|全部)$/i.test(arg)) {
    targets = subs.map((s) => ({ name: s.name, code: s.code || bindCode('sub', cid, s), title: subTitle(s) }));
    setSubs(cid, subs);
  } else if (/^\d+$/.test(arg)) {
    const s = subs[Number(arg) - 1];
    if (!s) return send({ parse_mode: 'HTML', text: `没有编号 ${esc(arg)}\n\n${listHead(subs, cid)}` });
    targets = [{ name: s.name, code: s.code || bindCode('sub', cid, s), title: subTitle(s) }];
    setSubs(cid, subs);
  } else {
    const lines = ['🩺 <b>失效节点清单</b>', '<i>逐个节点做延迟测试，把测不通的单独列出来。</i>', '', '选一个订阅编号：', ''];
    subs.slice(0, 30).forEach((s, i) => {
      lines.push(`${i + 1}. ${esc(short(subTitle(s), 24))} · ${liveNodeCount(s.name, s.nodes) || '?'} 节点`);
    });
    lines.push('', `全部体检：<code>/deadnodes all</code>（${subs.length} 条，可能几分钟）`, '单条体检：<code>/deadnodes 3</code>');
    return send({ parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n') });
  }
  const many = targets.length >= 15;
  const sent = await send({ parse_mode: 'HTML', text: many
    ? `🩺 开始体检 ${targets.length} 条订阅的节点…\n<i>全库节点较多，预计 20-25 分钟；跑完直接把清单发这里，期间可以先去忙别的。</i>`
    : `🩺 开始体检 ${targets.length} 条订阅的节点…\n<i>真实出网检测，请稍候。</i>` });
  const mid = sent?.result?.message_id;
  const edit = (t, kb) => (mid
    ? tgCall('editMessageText', { chat_id: cid, message_id: mid, parse_mode: 'HTML', disable_web_page_preview: true, text: t, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) }).catch(() => {})
    : Promise.resolve());
  let rec;
  try {
    rec = await deadNodesScan(cid, targets, edit);
  } catch (e) {
    return edit(`体检失败：${esc(e.message)}`);
  }
  if (!rec) return;
  const v = deadNodesRender(rec, 0);
  const kb = deadNodesKb(v.page, v.pages, rec.bad > 0);
  if (mid) {
    await tgCall('editMessageText', {
      chat_id: cid, message_id: mid, parse_mode: 'HTML', disable_web_page_preview: true,
      text: v.text, reply_markup: kb,
    }).catch(() => {});
  } else {
    await send({ parse_mode: 'HTML', disable_web_page_preview: true, text: v.text, reply_markup: kb });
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

// ────────── 入口 / 出口探测（2026-10-25 新增）──────────
// 需求：发一条订阅，能看到每个节点的「入口」（客户端连到哪）和「出口」
// （流量最终从哪个 IP 出去），从而判断：
//   · 是直连还是中转（入口 IP == 出口 IP → 直连）
//   · 入口是否挂了 CDN（入口 ASN 是 Cloudflare/Fastly/CloudFront/Akamai）
//   · 落地是否与节点名声称的地区一致（「香港」节点出口在美国 → 伪落地）
//   · 出口是机房还是家宽/移动（ASN 组织名关键词）
//
// 实现要点：mihomo 的 listener 支持**按 listener 绑定 proxy**，所以可以给每个
// 节点开一个独立 socks 口（21000+i），并发 curl 各自的出口 IP，互不干扰。
// 这比「一次只起一个节点」快一个数量级。
const PROBE_LISTEN_BASE = Number(process.env.PROBE_LISTEN_BASE || 21000);
const PROBE_MAX_NODES = Number(process.env.PROBE_MAX_NODES || 60);
const PROBE_CONC = Number(process.env.PROBE_CONC || 12);
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 8000);
const PROBE_IP_API_BATCH = 'http://ip-api.com/batch?fields=status,country,countryCode,regionName,city,isp,org,as,query,mobile,proxy,hosting&lang=zh-CN';
// 出口 IP 查询：Cloudflare trace 最快最稳（63ms 实测），返回 ip= 与 loc=
const PROBE_ECHO = 'https://www.cloudflare.com/cdn-cgi/trace';
// CDN / 机房 ASN 特征（用于判断「入口是不是 CDN」「出口是不是机房」）
const CDN_ORG_RX = /cloudflare|fastly|cloudfront|akamai|jsdelivr|incapsula|imperva|stackpath|bunny|gcore|cdn77|keycdn|azure.*front|google.*front/i;
const RESIDENTIAL_RX = /broadband|telecom|telekom|mobile|cellular|unicom|chinanet|ctcc|cucc|cmcc|comcast|verizon|at&t|kddi|softbank|ntt|hkt|hkbn|pccw|chunghwa|hinet|seednet|sonet|sk ?broadband|kt |lg |skt|rakuten|biglobe|ocn|iij|sony|starhub|singtel|myrepublic|time |cable|fiber|fibre|dsl|dial|residential|家庭|家宽/i;

function probeCfgDir() {
  const base = process.env.PROBE_DIR || '/opt/mihomo-core/probe';
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* 已存在 */ }
  return base;
}

// 入口 IP 解析（node 域名 → A 记录）。失败返回空数组。
// 入口解析：DoH 优先（不依赖本机 resolv.conf，也不怕本机 DNS 被污染/超时），
// 全部 DoH 失败才回退系统 DNS。返回 { ips, via }。
// PROBE_DOH 可用逗号分隔覆盖，设为空串即只用系统 DNS。
const PROBE_DOH = (process.env.PROBE_DOH === '' ? [] : String(process.env.PROBE_DOH || 'https://1.1.1.1/dns-query,https://dns.google/resolve').split(','))
  .map((s) => s.trim()).filter(Boolean);

async function dohResolve(host, type) {
  for (const base of PROBE_DOH) {
    try {
      const u = `${base}${base.includes('?') ? '&' : '?'}name=${encodeURIComponent(host)}&type=${type}`;
      const r = await fetch(u, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const ips = (j.Answer || [])
        .filter((a) => a && (a.type === 1 || a.type === 28) && typeof a.data === 'string')
        .map((a) => a.data.trim())
        .filter(Boolean);
      if (ips.length) return { ips, via: `DoH ${new URL(base).host}` };
    } catch { /* 换下一个 DoH */ }
  }
  return null;
}

async function resolveEntryIps(host) {
  const h = String(host || '').trim();
  if (!h) return { ips: [], via: '' };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return { ips: [h], via: 'literal' };
  if (h.includes(':')) return { ips: [h], via: 'literal' };   // IPv6 字面量
  const doh = await dohResolve(h, 'A') || await dohResolve(h, 'AAAA');
  if (doh) return doh;
  try {
    const dns = await import('node:dns/promises');
    const v4 = await dns.resolve4(h).catch(() => []);
    if (v4.length) return { ips: v4, via: '系统 DNS' };
    const v6 = await dns.resolve6(h).catch(() => []);
    return { ips: v6, via: v6.length ? '系统 DNS' : '' };
  } catch { return { ips: [], via: '' }; }
}


// 等 socks listener 就绪（探测配置不开 external-controller，不能等 API）
async function waitProbePort(port, timeoutMs) {
  const net = await import('node:net');
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
      s.on('error', () => { s.destroy(); resolve(false); });
      s.setTimeout(800, () => { s.destroy(); resolve(false); });
    });
    if (ok) return true;
    await sleep(200);
  }
  return false;
}

// 通过某个 socks 口查出口 IP（返回 { ip, loc }）
function probeExitViaPort(port) {
  return new Promise((resolve) => {
    execFile('curl', [
      '-sS', '--max-time', String(Math.round(PROBE_TIMEOUT_MS / 1000)),
      '--socks5-hostname', `127.0.0.1:${port}`,
      PROBE_ECHO,
    ], { timeout: PROBE_TIMEOUT_MS + 2000 }, (err, stdout) => {
      if (err) return resolve({ err: String(err.message || err).slice(0, 60) });
      const out = String(stdout || '');
      const ip = (out.match(/^ip=(.+)$/m) || [])[1] || '';
      const loc = (out.match(/^loc=(.+)$/m) || [])[1] || '';
      if (!ip) return resolve({ err: 'no ip in trace' });
      resolve({ ip: ip.trim(), loc: loc.trim() });
    });
  });
}

// ip-api 批量富化（100 IP/次）
async function ipApiBatch(ips) {
  const out = new Map();
  const uniq = [...new Set(ips.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) {
    const chunk = uniq.slice(i, i + 100);
    try {
      const r = await fetch(PROBE_IP_API_BATCH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) continue;
      const arr = await r.json();
      for (const x of (Array.isArray(arr) ? arr : [])) {
        if (x && x.status === 'success' && x.query) out.set(x.query, x);
      }
    } catch { /* 富化失败不影响主流程 */ }
    // ip-api 免费档 45 次/分钟，批次间留间隔
    if (i + 100 < uniq.length) await new Promise((r) => setTimeout(r, 1200));
  }
  return out;
}

// 2026-11-12：探测配置里 proxy 名称必须全局唯一。
// 现场：订阅含 7 个「🇮🇹 意大利 | ITA」及多组 "#N" 重名，mihomo -t 报
// `proxy X is the duplicate name` 拒载整份配置 → 查询中断（日志停在该次回调，
// 界面只剩「探测中…」/内核拒绝提示）。Python 侧 probe_ext.py 用 dedup_names
// 已覆盖，这里补齐 Node 侧（KB §4「修一类先全局搜」：探测配置只有本函数产出）。
// 只改探测用的 items，不动 node 原始对象 —— 报告/表格仍显示订阅里的原名。
function renameProbeYaml(yaml, newName) {
  const s = String(yaml || '');
  const q = JSON.stringify(String(newName));
  // flow-style 单行：兼容 name / "name" / 'name' 与单双引号或裸值
  const re = /(^|[,{]\s*)(["']?name["']?\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^,}]*)/;
  // 名字本来就等于目标时 replace 结果与原串相同，不能用 out===s 当成「没匹配到」
  const matched = re.test(s);
  let out = matched ? s.replace(re, (_m, pre, key) => pre + key + q) : s;
  if (!matched) out = `{name: ${q}, ` + s.replace(/^\s*\{/, '');
  // 本配置无 proxy-groups，dialer-proxy 指向改名前的节点会 not found 再次拒载
  return out.replace(/,\s*["']?dialer-proxy["']?\s*:\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^,}]*)/g, '');
}

function uniqueProbeNames(items) {
  const clean = (v) => String(v || '').replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  // 预留全部原始名：给重复项加 "(2)/(3)" 时别撞上订阅里本来就有的同名后缀
  const reserved = new Set(items.map((it) => clean(it.name)).filter(Boolean));
  const used = new Set();
  items.forEach((it, i) => {
    const base = clean(it.name) || `probe-node-${i + 1}`;
    let name = base;
    if (used.has(base)) {
      let n = 2;
      while (reserved.has(`${base} (${n})`) || used.has(`${base} (${n})`)) n++;
      name = `${base} (${n})`;
    }
    used.add(name);
    it.name = name;
    it.yaml = renameProbeYaml(it.yaml, name);
  });
  return items;
}

// 生成探测配置：每个节点一个 socks listener，直接绑到该节点
function buildProbeConfig(items, dir) {
  uniqueProbeNames(items);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在 */ }
  const lines = ['mode: global', 'log-level: silent', 'allow-lan: false', ''];
  lines.push('proxies:');
  for (const it of items) lines.push('  - ' + it.yaml);
  lines.push('');
  lines.push('listeners:');
  items.forEach((it, i) => {
    const port = PROBE_LISTEN_BASE + i;
    it.port = port;
    lines.push(`  - {name: probe${i}, type: socks, listen: 127.0.0.1, port: ${port}, proxy: ${JSON.stringify(it.name)}}`);
  });
  lines.push('');
  lines.push('rules:');
  lines.push('  - MATCH,DIRECT');
  const cfg = lines.join('\n') + '\n';
  const p = path.join(dir, 'probe.yaml');
  fs.writeFileSync(p, cfg);
  return p;
}

// 从节点对象生成 Clash 单行 YAML（用于探测配置）
function probeNodeYaml(node) {
  const p = clashProxyFromNode(node);
  if (!p) return null;
  const fields = [];
  for (const [k, v] of Object.entries(p)) {
    if (v === '' || v == null) continue;
    if (typeof v === 'object') fields.push(`${k}: ${JSON.stringify(v)}`);
    else if (typeof v === 'boolean' || typeof v === 'number') fields.push(`${k}: ${v}`);
    else fields.push(`${k}: ${yamlScalar(v)}`);
  }
  return `{${fields.join(', ')}}`;
}

// 地区 key → 国家码（用于「落地一致性」判定）
const REGION_TO_CC = {
  HK: ['HK'], MO: ['MO'], TW: ['TW'], JP: ['JP'], SG: ['SG'], US: ['US'], KR: ['KR'],
  CN: ['CN'], MY: ['MY'], TH: ['TH'], VN: ['VN'], PH: ['PH'], ID: ['ID'], IN: ['IN'],
  AE: ['AE'], TR: ['TR'], DE: ['DE'], GB: ['GB', 'UK'], FR: ['FR'], NL: ['NL'],
  IT: ['IT'], ES: ['ES'], BR: ['BR'], AR: ['AR'], CA: ['CA'], AU: ['AU'], RU: ['RU'],
  UA: ['UA'], PL: ['PL'], SE: ['SE'], CH: ['CH'], AT: ['AT'], PT: ['PT'], DK: ['DK'],
  NO: ['NO'], FI: ['FI'], IE: ['IE'], BE: ['BE'], CZ: ['CZ'], RO: ['RO'], GR: ['GR'],
  IL: ['IL'], SA: ['SA'], ZA: ['ZA'], MX: ['MX'], CL: ['CL'], NZ: ['NZ'], EG: ['EG'],
  PK: ['PK'], BD: ['BD'], LK: ['LK'], KH: ['KH'], LA: ['LA'], MM: ['MM'], MN: ['MN'],
  KZ: ['KZ'], IR: ['IR'], IQ: ['IQ'], AM: ['AM'], GE: ['GE'], AZ: ['AZ'], BY: ['BY'],
  LT: ['LT'], LV: ['LV'], EE: ['EE'], BG: ['BG'], HR: ['HR'], SI: ['SI'], SK: ['SK'],
  HU: ['HU'], LU: ['LU'], IS: ['IS'], MT: ['MT'], CY: ['CY'], RS: ['RS'], MD: ['MD'],
};

// 探测主流程
async function runExitProbe(cid, entry, onProgress) {
  const c = speedCache.get(entry.code) || speedResultOf(entry.code);
  // 取节点：优先用测速结果（已过滤/已剔除死节点），否则现拉
  let nodes = [];
  if (c && (c.ok?.length || c.dead?.length)) {
    nodes = [...(c.ok || []), ...(c.dead || [])]
      .filter((r) => r.orig)
      .map((r) => parseNodes(r.orig)[0])
      .filter(Boolean);
  }
  if (!nodes.length) {
    // 2026-11-07：之前这里对本地导入(url 为空)的订阅直接 fetchNodes('') → 抛错 → 整条 500。
    // 统一走 collectEntryNodes（单订阅/聚合/合集/本地导入 都覆盖）。
    const col = await collectEntryNodes(cid, entry).catch(() => ({ nodes: [], errors: [] }));
    nodes = col.nodes || [];
  }
  if (!nodes.length) return { err: '⚠️ 拿不到节点，请先跑一次 ⚡ 延迟测试再试。' };

  // 公告/信息横幅节点（"到期:2027-04-26;剩余:xxx GB"、127.0.0.1）不参与探测：
  // 它们本来就是同一台服务器的 Banner，探出来也是重复行。
  const realNodes = nodes.filter((n) => !isBannerNode(n));
  if (!realNodes.length) return { err: '⚠️ 订阅里全是占位/公告节点，没有可探测的真实节点。' };
  nodes = realNodes;

  const totalCount = nodes.length;
  const truncated = totalCount > PROBE_MAX_NODES;
  if (truncated) nodes = nodes.slice(0, PROBE_MAX_NODES);

  // 生成探测配置
  const dir = probeCfgDir();
  const items = [];
  for (const n of nodes) {
    const y = probeNodeYaml(n);
    if (!y) continue;
    items.push({ name: String(n.name || n.server), yaml: y, node: n });
  }
  if (!items.length) return { err: '⚠️ 没有可探测的节点（都缺必填字段）。' };

  await onProgress?.(`🔍 <b>探测入口/出口</b> · ${items.length} 个节点\n<i>启动内核…</i>`);
  const cfgPath = buildProbeConfig(items, dir);
  const v = await runMihomoTest(cfgPath);
  if (!v.ok) {
    return { err: `❌ 探测配置被内核拒绝：\n<blockquote>${esc(short(v.out.replace(/time="[^"]*"\s*/g, ''), 200))}</blockquote>` };
  }
  speedProc = spawn(MIHOMO_BIN, ['-d', dir, '-f', cfgPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  let bootErr = '';
  speedProc.stderr.on('data', (d) => { bootErr += d; if (bootErr.length > 2000) bootErr = bootErr.slice(-2000); });
  const up = await waitProbePort(items[0].port, 10000);
  if (!up) {
    killSpeedProc();
    return { err: '❌ 探测内核启动失败' + (bootErr ? '：' + esc(short(bootErr, 120)) : '') };
  }

  try {
    // 并发查出口
    let done = 0;
    const results = await mapPool(items, PROBE_CONC, async (it) => {
      const r = await probeExitViaPort(it.port);
      done++;
      if (onProgress && done % 10 === 0 && done < items.length) {
        // onProgress 可能是同步函数，返回值没有 .catch
        try {
          const _p = onProgress(`🔍 <b>探测中</b> · ${done}/${items.length}` + String.fromCharCode(10) + `<i>查出口 IP…</i>`);
          if (_p && typeof _p.catch === "function") await _p.catch(() => {});
        } catch { /* 进度失败不影响探测 */ }
      }
      return { name: it.name, node: it.node, exit: r };
    });

    // 入口 DNS + 批量富化
    try { await onProgress?.(`🔍 <b>富化信息</b> · 查 ASN / 地区…`); } catch { /* 进度更新失败不影响探测 */ }
    const entryIps = new Map();
    const dohVia = new Set();
    let sysDns = 0, unresolved = 0;
    for (const r of results) {
      const res = await resolveEntryIps(r.node.server);
      entryIps.set(r.name, res);
      if (String(res.via).startsWith('DoH')) dohVia.add(res.via);
      else if (res.via === '系统 DNS') sysDns++;
      else if (!res.via) unresolved++;
    }
    const allIps = [];
    for (const r of results) {
      if (r.exit?.ip) allIps.push(r.exit.ip);
      for (const ip of ((entryIps.get(r.name)?.ips) || [])) allIps.push(ip);
    }
    const geo = await ipApiBatch(allIps);
    // 2026-10-25：把真实出口国家写回缓存，供后续渲染时校正国旗
    const saved = saveExitCC(results.map((r) => ({
      n: r.node, xIp: r.exit?.ip, xCC: (geo.get(r.exit?.ip)?.countryCode || r.exit?.loc || ''),
      xGeo: geo.get(r.exit?.ip),
    })));
    if (saved) console.log(`exitCC: 已缓存 ${saved} 个节点的真实出口国家`);
    return { ok: true, results, entryIps, geo, truncated, total: totalCount, dns: { doh: [...dohVia], system: sysDns, unresolved } };
  } finally {
    killSpeedProc();
    try { fs.rmSync(cfgPath, { force: true }); } catch { /* ignore */ }
  }
}

// ────────── 等宽表格（Telegram <pre>）──────────
// 手机端一行大约 50 个等宽字符，列宽总和压在 54 以内；
// CJK/emoji 按 2 列计算，否则中文节点名会把整张表顶歪。
function cellW(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    const wide = c >= 0x1100 && (
      c <= 0x115f || c === 0x2329 || c === 0x232a
      || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f)
      || (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0xf900 && c <= 0xfaff)
      || (c >= 0xfe30 && c <= 0xfe6f)
      || (c >= 0xff00 && c <= 0xff60)
      || (c >= 0xffe0 && c <= 0xffe6)
      || (c >= 0x1f000 && c <= 0x1faff)
      || (c >= 0x20000 && c <= 0x3fffd)
    );
    w += wide ? 2 : 1;
  }
  return w;
}
function fitCell(v, width) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (cellW(s) <= width) return s;
  let out = '', w = 0;
  for (const ch of s) {
    const cw = cellW(ch);
    if (w + cw > width - 1) break;
    out += ch; w += cw;
  }
  return out + '…';
}
function padCell(v, width) {
  const t = fitCell(v, width);
  return t + ' '.repeat(Math.max(0, width - cellW(t)));
}
function tableRow(cells, widths) {
  return cells.map((c, i) => padCell(c, widths[i])).join(' ');
}
function hhmm(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
// ip-api 的 as 字段形如 "AS13335 Cloudflare, Inc."，表格里只留 ASN
function asnShort(geo) {
  const m = String(geo?.as || '').match(/\bAS\d+\b/i);
  return m ? m[0].toUpperCase() : '?';
}
function verdictText(r) {
  if (!r.xIp) return '探测失败';
  const base = r.kind === 'direct' ? '直连' : r.kind === 'cdn' ? 'CDN 入口' : '中转';
  const type = r.residential ? '家宽' : r.hosting ? '机房' : '';
  return base + (type ? '·' + type : '') + (r.mismatch ? `·落地 ${r.xCC} 与名称不符` : '');
}

// 逐节点判定（报告/表格/导出共用同一份结果，避免三处逻辑漂移）
function exitProbeCalc(data) {
  const results = data?.results || [];
  const entryIps = data?.entryIps;
  const geo = data?.geo;
  const rows = [];
  const stat = { direct: 0, cdn: 0, relay: 0, mismatch: 0, residential: 0, hosting: 0, fail: 0 };
  for (const r of results) {
    const n = r.node;
    const claimed = regionOf(n?.name || '');
    const eRaw = entryIps ? entryIps.get(r.name) : null;
    const eList = Array.isArray(eRaw) ? eRaw : (eRaw?.ips || []);
    const eVia = Array.isArray(eRaw) ? '' : (eRaw?.via || '');
    const eIp = eList[0] || '';
    const eGeo = eIp && geo ? geo.get(eIp) : null;
    const xIp = r.exit?.ip || '';
    const xGeo = xIp && geo ? geo.get(xIp) : null;
    const xCC = (xGeo?.countryCode || r.exit?.loc || '').toUpperCase();

    let kind = 'fail';
    let mismatch = false;
    let residential = false;
    let hosting = false;
    if (xIp) {
      if (eIp && xIp === eIp) { kind = 'direct'; stat.direct++; }
      else if (eGeo && CDN_ORG_RX.test(`${eGeo.as || ''} ${eGeo.isp || ''}`)) { kind = 'cdn'; stat.cdn++; }
      else { kind = 'relay'; stat.relay++; }
      if (xGeo && RESIDENTIAL_RX.test(`${xGeo.isp || ''} ${xGeo.org || ''} ${xGeo.as || ''}`)) {
        residential = true; stat.residential++;
      } else if (xGeo && (xGeo.hosting || /datacenter|hosting|server|cloud|vps|llc|inc|ltd/i.test(String(xGeo.org || '')))) {
        hosting = true; stat.hosting++;
      }
      if (claimed.key) {
        const want = REGION_TO_CC[claimed.key] || [claimed.key];
        if (xCC && !want.includes(xCC)) mismatch = true;
      }
      if (mismatch) stat.mismatch++;
    } else {
      stat.fail++;
    }
    rows.push({ n, claimed, eIp, eGeo, xIp, xGeo, xCC, eVia, kind, mismatch, residential, hosting });
  }
  return { rows, stat };
}

// 渲染探测报告：入口表 + 出口表（对齐参考机器人那种逐列对照的排版）
const EXIT_TABLE_MAX = 18;
function exitProbeReport(cid, entry, data, opts = {}) {
  const { rows, stat } = exitProbeCalc(data);
  const okN = rows.filter((r) => r.xIp).length;
  const lines = [];
  lines.push(`🔍 <b>入口 / 出口探测</b> · ${esc(dispTitle(entry))}`);
  const meta = [`${rows.length} 个节点`, `成功 ${okN}`];
  if (data.truncated) meta.push(`原 ${data.total} 个·仅查前 ${rows.length}`);
  if (opts.cachedAt) meta.push(`缓存于 ${hhmm(opts.cachedAt)}`);
  lines.push(`<i>${meta.join(' · ')}</i>`);
  lines.push('');
  const summary = [
    `🔗 直连 <b>${stat.direct}</b> · ☁️ CDN <b>${stat.cdn}</b> · 🔀 中转 <b>${stat.relay}</b>`,
    `🏠 家宽落地 <b>${stat.residential}</b>` + (stat.hosting ? ` · 🏢 机房 <b>${stat.hosting}</b>` : '')
      + (stat.mismatch ? ` · ⚠️ 落地不符 <b>${stat.mismatch}</b>` : ''),
    stat.fail ? `❌ 探测失败 <b>${stat.fail}</b>` : '',
  ].filter(Boolean);
  lines.push(`<blockquote>${summary.join('\n')}</blockquote>`);

  const shown = rows.slice(0, EXIT_TABLE_MAX);
  const W = [13, 15, 11, 12];
  const divider = '─'.repeat(W.reduce((a, b) => a + b, 0) + W.length - 1);
  const entryLines = [
    tableRow(['节点', '入口 IP', '地区·ASN', '判定'], W),
    divider,
    ...shown.map((r) => tableRow([
      (r.mismatch ? '!' : '') + nodeLabel(r.n),
      r.eIp || '解析失败',
      r.eGeo ? `${r.eGeo.countryCode || '??'}·${asnShort(r.eGeo)}` : '-',
      r.kind === 'fail' ? '失败'
        : (r.kind === 'direct' ? '直连' : r.kind === 'cdn' ? 'CDN' : '中转')
          + (r.residential ? '·家宽' : ''),
    ], W)),
  ];
  const exitLines = [
    tableRow(['节点', '出口 IP', '地区·ASN', '企业'], W),
    divider,
    ...shown.map((r) => tableRow([
      (r.mismatch ? '!' : '') + nodeLabel(r.n),
      r.xIp || '无',
      r.xGeo ? `${r.xGeo.countryCode || '??'}·${asnShort(r.xGeo)}` : '-',
      r.xGeo ? (r.xGeo.org || r.xGeo.isp || '-') : '-',
    ], W)),
  ];
  lines.push('', '<b>📥 入口</b> <i>客户端连到的地址</i>', `<pre>${esc(entryLines.join('\n'))}</pre>`);
  lines.push('', '<b>📤 出口</b> <i>流量最终出去的 IP</i>', `<pre>${esc(exitLines.join('\n'))}</pre>`);
  if (rows.length > shown.length) lines.push(`<i>… 其余 ${rows.length - shown.length} 个见导出报告</i>`);
  lines.push('', '<i>入口 = 客户端连到的地址；出口 = 流量最终出去的 IP；两者相同即直连。</i>');
  lines.push('<i>! = 出口地区与节点名声称的不符（伪落地 / 中转落地）；判定里的「家宽」表示出口是住宅宽带。</i>');

  const kb = [[{ text: '🔄 重新探测', callback_data: `exitprobe:${entry.code}:force` }]];
  kb.push([{ text: '📤 导出报告', callback_data: `exitcsv:${entry.code}` }]);
  kb.push([{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: kb },
    _rows: rows,   // 供导出复用
    _stat: stat,
  };
}

// 详情页用的一行摘要（有缓存才显示，不触发探测）
function exitCacheSummary(code) {
  const c = exitCache.get(code);
  if (!c?.data) return '';
  const { stat } = exitProbeCalc(c.data);
  const bits = [];
  if (stat.direct) bits.push(`直连 ${stat.direct}`);
  if (stat.relay) bits.push(`中转 ${stat.relay}`);
  if (stat.cdn) bits.push(`CDN ${stat.cdn}`);
  if (stat.fail) bits.push(`失败 ${stat.fail}`);
  if (stat.mismatch) bits.push(`落地不符 ${stat.mismatch}`);
  if (!bits.length) return '';
  return `🔍 最近探测: ${bits.join(' · ')} <i>（${agoText(c.at)}）</i>`;
}

// 导出探测报告为 txt（全量，不受 18 行上限影响）
function exitProbeFile(cid, entry) {
  const cached = exitCache.get(entry.code);
  if (!cached?.data) return null;
  const { rows } = exitProbeCalc(cached.data);
  const lines = [
    `# 入口/出口探测 · ${dispTitle(entry)}`,
    `# 生成时间: ${new Date().toLocaleString('zh-CN')}`,
    '',
  ];
  for (const r of rows) {
    const fmt = (ip, g) => (ip ? `${ip}${g ? ` [${g.countryCode || '?'}] ${g.as || ''} ${g.org || g.isp || ''}` : ''}` : '(无)');
    lines.push(r.n.name);
    lines.push(`  入口: ${r.n.server}:${r.n.port} → ${fmt(r.eIp, r.eGeo)}`);
    lines.push(`  出口: ${fmt(r.xIp, r.xGeo)}`);
    lines.push(`  判定: ${verdictText(r)}`);
    lines.push('');
  }
  return lines.join('\n');
}

// ────────── 入口/出口表格图片（PNG，sendPhoto）──────────
// 文本 <pre> 表在手机上是等宽小字，对齐还依赖客户端字体；这里用 Python + Pillow
// 画真正的表格（边框/表头底色/行间底色），版式按「节点 | 入口IP/ASN·企业 |
// 入口地区 | 出口IP/ASN·企业 | 出口地区 | 判定」一屏对照。
// 渲染器：/opt/substore-bot/table_image.py（字体 Noto Sans CJK SC）
const PROBE_TABLE_PY = process.env.PROBE_TABLE_PY || '/opt/substore-bot/table_image.py';
const PROBE_IMG_ROWS = Math.max(4, Number(process.env.PROBE_IMG_ROWS || 12));
const PROBE_IMG_MAX_PAGES = Math.max(1, Number(process.env.PROBE_IMG_MAX_PAGES || 5));
const PROBE_IMG_DIR = process.env.PROBE_IMG_DIR || '/opt/substore-bot/data/probe-img';
// 6 列，对齐参考机器人那张表：节点 / 入口IP / 入口地区 / 入口运营商 / 企业 / 入口ASN
// （base px，总宽 840 ≤ 900 - 2*22）
const PROBE_IMG_WIDTHS = [164, 140, 120, 160, 162, 96];
const PROBE_IP_BLUE = '#1d4ed8';
const PROBE_VERDICT_COLORS = { '直连': '#15803d', '中转': '#b45309', 'CDN': '#1d4ed8', '失败': '#b91c1c' };

function probeImageAvailable() {
  return fs.existsSync(PROBE_TABLE_PY);
}
function probeImgDir() {
  try { fs.mkdirSync(PROBE_IMG_DIR, { recursive: true }); } catch { /* 已存在 */ }
  return PROBE_IMG_DIR;
}
// ip-api lang=zh-CN 的 country 是「美国 / 中国香港」，短名更适合窄列
function cnRegion(geo) {
  const s = String(geo?.country || '').trim();
  if (!s) return String(geo?.countryCode || '').toUpperCase() || '-';
  return s.replace(/^中国(香港|澳门|台湾)$/, '$1');
}
// 图片表格用：国家 + 州/都 + 城市（对齐参考图的「美国 加利福尼亚州 洛杉矶」）
const CITY_STATES = new Set(['HK', 'MO', 'SG']);
function cnRegionFull(geo) {
  const country = cnRegion(geo);
  const cc = String(geo?.countryCode || '').toUpperCase();
  const city = String(geo?.city || '').trim();
  const region = String(geo?.regionName || '').trim();
  // 城邦只写名字：ip-api 对香港会给「九龙城区/何文田」这类区名，撑爆格子也没意义
  if (CITY_STATES.has(cc) || (city && city === country)) return country;
  if (city && city !== country && !country.includes(city)) return `${country} ${city}`;
  if (region && /[一-鿿]/.test(region) && region !== country) return `${country} ${region}`;
  return country;
}
// IP + ASN/企业 两行（企业名太长会被渲染器按列宽换成 2 行）
function ipCell(ip, geo, empty = '解析失败') {
  if (!ip) return empty;
  const asn = asnShort(geo);
  const org = String(geo?.org || geo?.isp || '').replace(/,\s*/g, ' ').trim();
  // 第一行纯 IP，第二行 ASN + 企业/运营商（列宽 218 时多数能压成一行）
  const line2 = [asn === '?' ? '' : asn, org].filter(Boolean).join(' ');
  return line2 ? `${ip}\n${line2}` : ip;
}
function asnCell(geo) {
  const a = asnShort(geo);
  return a === '?' ? '-' : a;
}
function geoIsp(geo) {
  return String(geo?.isp || geo?.org || '').replace(/\s+/g, ' ').trim() || '-';
}
function geoOrg(geo) {
  return String(geo?.org || geo?.isp || '').replace(/\s+/g, ' ').trim() || '-';
}
// 单元格 = 字符串 | {p: [[text, color], ...]}，渲染器按列宽折行
function ipCellObj(ip, empty) {
  return { p: [[ip || empty, ip ? PROBE_IP_BLUE : PROBE_VERDICT_COLORS['失败']]] };
}
function regionCellObj(geo, verdict) {
  const p = [[cnRegionFull(geo), '#111827']];
  if (verdict) {
    const base = String(verdict).split('·')[0];
    p.push([verdict, PROBE_VERDICT_COLORS[base] || '#111827']);
  }
  return { p };
}
// 两段 6 列表格（入口 / 出口），版式对齐参考机器人那张图
function probeImagePayload(entry, data, rows, stat, page, pages, opts, okN) {
  const meta = [`${data.results.length} 个节点`, `成功 ${okN}`];
  if (data.truncated) meta.push(`原 ${data.total} 个·仅查前 ${data.results.length}`);
  if (opts.cachedAt) meta.push(`缓存 ${hhmm(opts.cachedAt)}`);
  const doh = data.dns?.doh?.[0];
  if (doh) meta.push(`入口解析 ${doh}`);
  if (data.dns?.system) meta.push(`系统 DNS ${data.dns.system} 个`);
  const shownMax = Math.min(data.results.length, PROBE_IMG_ROWS * PROBE_IMG_MAX_PAGES);
  const summary = [
    `直连 ${stat.direct} · CDN ${stat.cdn} · 中转 ${stat.relay} · 失败 ${stat.fail}`,
    stat.residential ? `家宽落地 ${stat.residential}` : '',
    stat.mismatch ? `落地不符 ${stat.mismatch}` : '',
    data.results.length > shownMax ? `图片仅含前 ${shownMax} 个` : '',
  ].filter(Boolean).join(' · ');
  const nodeCell = (r) => (r.mismatch ? '!' : '') + nodeLabel(r.n);
  const entryRows = rows.map((r) => [
    nodeCell(r),
    ipCellObj(r.eIp, '解析失败'),
    regionCellObj(r.eGeo),
    geoIsp(r.eGeo),
    geoOrg(r.eGeo),
    asnCell(r.eGeo),
  ]);
  const exitRows = rows.map((r) => [
    nodeCell(r),
    ipCellObj(r.xIp, '探测失败'),
    regionCellObj(r.xGeo, verdictPlain(r)),
    geoIsp(r.xGeo),
    geoOrg(r.xGeo),
    asnCell(r.xGeo),
  ]);
  return {
    title: `入口 / 出口探测 · ${dispTitle(entry)}`,
    meta: meta.join(' · '),
    summary,
    sections: [
      {
        label: '入口（客户端连到的地址）',
        headers: ['节点', '入口 IP', '入口地区', '入口运营商', '企业', '入口 ASN'],
        widths: PROBE_IMG_WIDTHS,
        maxLines: [3, 2, 3, 3, 3, 2],
        rows: entryRows,
      },
      {
        label: '出口（流量最终出去的 IP · 地区下方为判定）',
        headers: ['节点', '出口 IP', '出口地区', '出口运营商', '企业', '出口 ASN'],
        widths: PROBE_IMG_WIDTHS,
        maxLines: [3, 2, 4, 3, 3, 2],
        rows: exitRows,
      },
    ],
    footer: '入口 = 客户端连到的地址；出口 = 流量最终出去的 IP，两者相同即直连；! = 出口地区与节点名不符。',
    page: pages > 1 ? `${page} / ${pages}` : '',
  };
}
function probeKeyboard(entry, mode = 'text') {
  // 文本版里给「图片版」，图片版里给「文本版」——两种视图随时互换
  const swap = mode === 'image'
    ? { text: '📄 文本版', callback_data: `exittext:${entry.code}` }
    : mode === 'web' || mode === 'rich'
      ? { text: '📄 文本版', callback_data: `exittext:${entry.code}` }
      : { text: '🖼 图片版', callback_data: `exitimage:${entry.code}` };
  return {
    inline_keyboard: [
      [{ text: '🔄 重新探测', callback_data: `exitprobe:${entry.code}:force` }],
      [swap, { text: '📤 导出报告', callback_data: `exitcsv:${entry.code}` }],
      [{ text: '⬅️ 返回', callback_data: `exitback:${entry.code}` }],
    ],
  };
}
// ────────── 可滑动的文本表格（<pre>，手机端左右滑动看全部列）──────────
// 图片版虽然好看，但手机上要么缩得很小要么得分页；文本表可以横向滑动、
// 长按复制，行数多时按 4096 字符自动分段。图片版保留成按钮。
// ────────── 可左右滑动 / 长按复制的文本表格 ──────────
// 关键约束：这个客户端里 <pre> 一行超过约 30 个显示宽度就会自动折行，一折整张表就散架。
// 对策：入口、出口拆成两张独立的窄表，每张 3~4 列，总宽压在 32 以内。
const EXIT_ENTRY_W = [9, 13, 5];              // 节点 / 入口 IP / 地区
const EXIT_EXIT_W = [9, 13, 4, 4];            // 节点 / 出口 IP / 地区 / 判定
const EXIT_ENTRY_HEAD = ['节点', '入口 IP', '地区'];
const EXIT_EXIT_HEAD = ['节点', '出口 IP', '地区', '判定'];
const EXIT_TBL_BUDGET = 3600;

function tableRule(widths) {
  return widths.map((w) => '─'.repeat(w)).join('  ');
}
function tableLine(cells, widths) {
  return cells.map((c, i) => padCell(c, widths[i])).join('  ');
}
function asnOrgText(geo) {
  if (!geo) return '-';
  const asn = asnShort(geo);
  const org = String(geo.org || geo.isp || '').replace(/\s+/g, ' ').trim();
  return [asn === '?' ? '' : asn, org].filter(Boolean).join(' ') || '-';
}
function verdictPlain(r) {
  if (!r.xIp) return '失败';
  const base = r.kind === 'direct' ? '直连' : r.kind === 'cdn' ? 'CDN' : '中转';
  return base + (r.residential ? '·家宽' : '');
}
function entryTableCells(r) {
  return [
    (r.mismatch ? '!' : '') + nodeLabel(r.n),
    r.eIp || '解析失败',
    cnRegion(r.eGeo) || '-',
  ];
}
function exitTableCells(r) {
  return [
    (r.mismatch ? '!' : '') + nodeLabel(r.n),
    r.xIp || '探测失败',
    cnRegion(r.xGeo) || '-',
    verdictPlain(r),
  ];
}
// 生成网页版消息：正文给统计摘要，链接预览卡片指向 /p/{code} 的可滑动表格。
// <pre> 文字块在 Telegram 里没有横向滚动，只有网页容器能真正左右滑动。
function exitProbeWebMessage(entry, data, opts = {}) {
  const { rows, stat } = exitProbeCalc(data);
  const okN = rows.filter((r) => r.xIp).length;
  if (!rememberProbePage(entry.code, entry, data, opts)) return null;
  const base = (PUBLIC_BASE || '').replace(/\/+$/, '');
  if (!base) return null;
  const url = `${base}/p/${encodeURIComponent(entry.code)}`;
  const meta = [`${rows.length} 个节点`, `成功 ${okN}`];
  if (data.truncated) meta.push(`仅查前 ${rows.length}`);
  if (opts.cachedAt) meta.push(`缓存 ${hhmm(opts.cachedAt)}`);
  const lines = [
    `🔍 <b>入口 / 出口探测</b> · ${esc(dispTitle(entry))}`,
    `<i>${meta.join(' · ')}</i>`,
    `🔗 直连 <b>${stat.direct}</b> · ☁️ CDN <b>${stat.cdn}</b> · 🔀 中转 <b>${stat.relay}</b> · ❌ 失败 <b>${stat.fail}</b>`
      + (stat.residential ? ` · 🏠 家宽 <b>${stat.residential}</b>` : '')
      + (stat.mismatch ? ` · ⚠️ 落地不符 <b>${stat.mismatch}</b>` : ''),
    '',
    `📱 <a href="${esc(url)}">点开看可滑动的表格</a>`,
    '<i>表格较宽，卡片里看不全 —— 点上面链接在浏览器打开，可左右滑动、长按复制</i>',
  ];
  return {
    parse_mode: 'HTML',
    disable_web_page_preview: false,
    text: lines.join('\n'),
    reply_markup: probeKeyboard(entry, 'web'),
  };
}

// 生成 1..N 条消息（每条 < 4096 字符，宁可分段也不截断）
function exitProbeMessages(entry, data, opts = {}) {
  const { rows, stat } = exitProbeCalc(data);
  const okN = rows.filter((r) => r.xIp).length;
  const meta = [`${rows.length} 个节点`, `成功 ${okN}`];
  if (data.truncated) meta.push(`原 ${data.total} 个·仅查前 ${rows.length}`);
  if (opts.cachedAt) meta.push(`缓存 ${hhmm(opts.cachedAt)}`);
  if (data.dns?.doh?.[0]) meta.push(data.dns.doh[0]);
  if (data.dns?.system) meta.push(`系统 DNS ${data.dns.system} 个`);
  const head = [
    `🔍 <b>入口 / 出口探测</b> · ${esc(dispTitle(entry))}`,
    `<i>${meta.join(' · ')}</i>`,
    `🔗 直连 <b>${stat.direct}</b> · ☁️ CDN <b>${stat.cdn}</b> · 🔀 中转 <b>${stat.relay}</b> · ❌ 失败 <b>${stat.fail}</b>`
      + (stat.residential ? ` · 🏠 家宽 <b>${stat.residential}</b>` : '')
      + (stat.mismatch ? ` · ⚠️ 落地不符 <b>${stat.mismatch}</b>` : ''),
  ].join('\n');

  const entryBlock = [
    tableLine(EXIT_ENTRY_HEAD, EXIT_ENTRY_W),
    tableRule(EXIT_ENTRY_W),
    ...rows.map((r) => tableLine(entryTableCells(r), EXIT_ENTRY_W)),
  ].join('\n');
  const exitBlock = [
    tableLine(EXIT_EXIT_HEAD, EXIT_EXIT_W),
    tableRule(EXIT_EXIT_W),
    ...rows.map((r) => tableLine(exitTableCells(r), EXIT_EXIT_W)),
  ].join('\n');

  const headerLen = head.length + 260;
  const budget = EXIT_TBL_BUDGET - headerLen;
  const entryMsg = `<pre>${esc(entryBlock)}</pre>`;
  const exitMsg = `<pre>${esc(exitBlock)}</pre>`;

  // 两张表能塞进一条就一条，否则拆成两条（每条都可以横向滑动）
  const single = entryMsg.length + exitMsg.length + 120 <= budget;
  if (single) {
    return [{
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: [
        head,
        '<b>入口</b>（客户端连到的地址）',
        entryMsg,
        '<b>出口</b>（流量最终出去的 IP）',
        exitMsg,
        '<i>← 左右滑动看完整列 · 长按可复制</i>',
      ].join('\n'),
      reply_markup: probeKeyboard(entry, 'text'),
    }];
  }
  // 太长：入口一条、出口一条
  return [
    {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: [head, '<b>入口</b>（客户端连到的地址）', entryMsg].join('\n'),
    },
    {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: ['<b>出口</b>（流量最终出去的 IP）', exitMsg,
        '<i>← 左右滑动看完整列 · 长按可复制</i>'].join('\n'),
      reply_markup: probeKeyboard(entry, 'text'),
    },
  ];
}
// ────────── 查入口/出口：可左右滑动的网页表格（2026-10-28）──────────
// 为什么是网页：Telegram 消息里的 <pre> 文字块没有横向滚动，超宽只会折行，
// 列一多必然散架。真正能左右滑动的只有 HTML 容器（overflow-x:auto）。
// 这里把探测结果渲染成一张移动端友好的表，由 Telegram 链接预览卡片打开。

const PROBE_PAGE_TTL = 30 * 60 * 1000;   // 页面缓存 30 分钟

function probePageCss() {
  return `
:root{color-scheme:light dark}
*{box-sizing:border-box;-webkit-text-size-adjust:100%}
body{margin:0;padding:14px 12px 28px;background:#f7f8fa;color:#111827;
  font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif}
h1{margin:0 0 4px;font-size:19px;font-weight:700}
.meta{margin:0 0 3px;color:#6b7280;font-size:12.5px}
.sum{margin:0 0 12px;font-size:13.5px;color:#374151}
.stat{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 14px}
.chip{padding:3px 9px;border-radius:999px;background:#fff;border:1px solid #e5e7eb;
  font-size:12.5px;color:#374151}
.chip b{font-weight:700;color:#111827}
h2{margin:16px 0 7px;font-size:14px;font-weight:600;color:#374151}
.hint{margin:0 0 6px;color:#9ca3af;font-size:11.5px}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;background:#fff;
  border:1px solid #e5e7eb;border-radius:12px}
table{border-collapse:separate;border-spacing:0;width:max-content;min-width:100%;
  font-size:13.5px;white-space:nowrap}
th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #f0f1f3}
th{position:sticky;top:0;background:#fafbfc;color:#6b7280;font-weight:600;
  font-size:12.5px;border-bottom:1px solid #e5e7eb;z-index:1}
tbody tr:last-child td{border-bottom:none}
tbody tr:nth-child(even){background:#fcfcfd}
.n{font-weight:500;color:#111827}
.ip{color:#1d4ed8;font-variant-numeric:tabular-nums}
.ip.bad{color:#b91c1c;font-weight:500}
.ok{color:#059669;font-weight:600}
.mid{color:#d97706;font-weight:600}
.bad{color:#b91c1c;font-weight:600}
.dim{color:#9ca3af}
.note{margin:14px 0 0;color:#9ca3af;font-size:11.5px;line-height:1.6}
.page{display:inline-block;padding:1px 8px;border-radius:999px;background:#eef2f7;
  color:#4b5563;font-size:12px}
@media (prefers-color-scheme:dark){
  body{background:#0f1115;color:#e5e7eb}
  .scroll{background:#161a20;border-color:#252b33}
  th{background:#1b2027;color:#9ca3af;border-bottom-color:#252b33}
  th,td{border-bottom-color:#1f242b}
  tbody tr:nth-child(even){background:#141920}
  .chip{background:#161a20;border-color:#252b33;color:#cbd5e1}
  .chip b,.n{color:#e5e7eb}
  h2{color:#cbd5e1}
  .ip{color:#60a5fa}
  .page{background:#1f2937;color:#cbd5e1}
}`;
}

function probePageCell(cls, text) {
  return `<td class="${cls}">${esc(String(text == null ? '' : text))}</td>`;
}

function probePageHtml(entry, data, opts = {}) {
  const { rows, stat } = exitProbeCalc(data);
  const okN = rows.filter((r) => r.xIp).length;
  const meta = [`${rows.length} 个节点`, `成功 ${okN}`];
  if (data.truncated) meta.push(`原 ${data.total} 个·仅查前 ${rows.length}`);
  if (opts.cachedAt) meta.push(`缓存 ${hhmm(opts.cachedAt)}`);
  if (data.dns?.doh?.[0]) meta.push(`入口解析 ${data.dns.doh[0]}`);
  if (data.dns?.system) meta.push(`系统 DNS ${data.dns.system} 个`);

  const chips = [
    ['直连', stat.direct], ['CDN', stat.cdn], ['中转', stat.relay], ['失败', stat.fail],
  ].map(([k, v]) => `<span class="chip">${k} <b>${v}</b></span>`);
  if (stat.residential) chips.push(`<span class="chip">家宽 <b>${stat.residential}</b></span>`);
  if (stat.mismatch) chips.push(`<span class="chip">落地不符 <b>${stat.mismatch}</b></span>`);

  const verdictCls = (r) => {
    if (!r.xIp) return 'bad';
    if (r.kind === 'direct') return 'ok';
    return 'mid';
  };
  const entryRows = rows.map((r) => `<tr>
    ${probePageCell('n', (r.mismatch ? '! ' : '') + nodeLabel(r.n))}
    ${probePageCell(r.eIp ? 'ip' : 'ip bad', r.eIp || '解析失败')}
    ${probePageCell(r.eGeo ? '' : 'dim', cnRegion(r.eGeo) || '-')}
    ${probePageCell(r.eGeo ? '' : 'dim', geoOrg(r.eGeo) || '-')}
    ${probePageCell('', asnShort(r.eGeo) === '?' ? '-' : asnShort(r.eGeo))}
  </tr>`).join('');
  const exitRows = rows.map((r) => `<tr>
    ${probePageCell('n', (r.mismatch ? '! ' : '') + nodeLabel(r.n))}
    ${probePageCell(r.xIp ? 'ip' : 'ip bad', r.xIp || '探测失败')}
    ${probePageCell(r.xGeo ? '' : 'dim', cnRegion(r.xGeo) || '-')}
    ${probePageCell(r.xGeo ? '' : 'dim', geoOrg(r.xGeo) || '-')}
    ${probePageCell('', asnShort(r.xGeo) === '?' ? '-' : asnShort(r.xGeo))}
    ${probePageCell(verdictCls(r), verdictPlain(r))}
  </tr>`).join('');

  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>入口 / 出口探测 · ${esc(dispTitle(entry))}</title>
<meta name="description" content="直连 ${stat.direct} · 中转 ${stat.relay} · 失败 ${stat.fail}">
<meta property="og:title" content="入口 / 出口探测 · ${esc(dispTitle(entry))}">
<meta property="og:description" content="${rows.length} 个节点 · 直连 ${stat.direct} · 中转 ${stat.relay} · 失败 ${stat.fail}">
<meta property="og:type" content="website">
<meta name="format-detection" content="telephone=no">
<style>${probePageCss()}</style>
</head><body>
<h1>入口 / 出口探测</h1>
<p class="meta">${esc(dispTitle(entry))}${data.page ? ` · <span class="page">${esc(String(data.page))}</span>` : ''}</p>
<p class="meta">${esc(meta.join(' · '))}</p>
<div class="stat">${chips.join('')}</div>

<h2>入口（客户端连到的地址）</h2>
<p class="hint">← 左右滑动表格看全部列</p>
<div class="scroll"><table>
<thead><tr><th>节点</th><th>入口 IP</th><th>地区</th><th>运营商 / 企业</th><th>ASN</th></tr></thead>
<tbody>${entryRows}</tbody></table></div>

<h2>出口（流量最终出去的 IP）</h2>
<p class="hint">← 左右滑动表格看全部列</p>
<div class="scroll"><table>
<thead><tr><th>节点</th><th>出口 IP</th><th>地区</th><th>运营商 / 企业</th><th>ASN</th><th>判定</th></tr></thead>
<tbody>${exitRows}</tbody></table></div>

<p class="note">入口 = 客户端连到的地址；出口 = 流量最终出去的 IP，两者相同即直连。<br>
! = 出口地区与节点名不符（伪落地）。表格可左右滑动，长按可复制。</p>
</body></html>`;
}

function rememberProbePage(code, entry, data, opts = {}) {
  try {
    const html = probePageHtml(entry, data, opts);
    // 存进 DB 而不是内存：HTTP 请求和 Telegram 轮询在同一进程，但重启后缓存要还在，
    // 且便于排查；超过 30 条或超过 TTL 的旧页面逐出。
    DB.probePages = DB.probePages || {};
    DB.probePages[code] = { at: Date.now(), html };
    const keys = Object.keys(DB.probePages);
    if (keys.length > 30) {
      keys.sort((a, b) => (DB.probePages[a].at || 0) - (DB.probePages[b].at || 0));
      for (const k of keys.slice(0, keys.length - 30)) delete DB.probePages[k];
    }
    persist();
    return true;
  } catch (e) {
    console.error('probePage:', e?.message || e);
    return false;
  }
}

async function sendProbeTables(cid, mid, entry, data, opts = {}) {
  const msgs = exitProbeMessages(entry, data, opts);
  if (!msgs.length) return false;
  for (const m of msgs) {
    const r = await tgCall('sendMessage', { chat_id: cid, ...m });
    if (!r || r.ok === false) return false;
  }
  if (mid) await tgCall('deleteMessage', { chat_id: cid, message_id: mid }).catch(() => {});
  return true;
}

// 渲染并发送；任何一步失败返回 false，由调用方回退到文本表格
async function sendProbeImages(cid, entry, data, opts = {}) {
  if (!probeImageAvailable()) return false;
  const { rows, stat } = exitProbeCalc(data);
  if (!rows.length) return false;
  const okN = rows.filter((r) => r.xIp).length;
  const pages = Math.min(PROBE_IMG_MAX_PAGES, Math.ceil(rows.length / PROBE_IMG_ROWS));
  const files = [];
  try {
    for (let p = 0; p < pages; p++) {
      const slice = rows.slice(p * PROBE_IMG_ROWS, (p + 1) * PROBE_IMG_ROWS);
      const payload = probeImagePayload(entry, data, slice, stat, p + 1, pages, opts, okN);
      const out = path.join(probeImgDir(), `probe-${entry.code}-${p + 1}-${Date.now()}.png`);
      execFileSync('python3', [PROBE_TABLE_PY, out], {
        input: JSON.stringify(payload), timeout: 20000, maxBuffer: 4 << 20,
      });
      if (!fs.existsSync(out)) throw new Error('渲染器没有生成文件');
      files.push(out);
    }
  } catch (e) {
    for (const f of files) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
    console.error('probeImage:', e?.message || e);
    return false;
  }
  const hidden = Math.max(0, rows.length - pages * PROBE_IMG_ROWS);
  for (let i = 0; i < files.length; i++) {
    const last = i === files.length - 1;
    const head = [
      `🔍 <b>入口 / 出口探测</b> · ${esc(dispTitle(entry))}`,
      `<i>${pages > 1 ? `第 ${i + 1}/${pages} 页 · ` : ''}${hidden > 0 && last ? `另有 ${hidden} 个未出图，见「导出报告」` : '表格见上图，点开可放大'}</i>`,
      `🔗 直连 <b>${stat.direct}</b> · ☁️ CDN <b>${stat.cdn}</b> · 🔀 中转 <b>${stat.relay}</b> · ❌ 失败 <b>${stat.fail}</b>`
        + (stat.residential ? `\n🏠 家宽 <b>${stat.residential}</b>` : '')
        + (stat.mismatch ? ` · ⚠️ 落地不符 <b>${stat.mismatch}</b>` : ''),
      data.truncated ? `<i>共 ${data.total} 个节点，按前 ${data.results.length} 个探测</i>` : '',
    ].filter(Boolean).join('\n');
    let r = null;
    try {
      r = await tgCall('sendPhoto', {
        chat_id: cid,
        photo: new Blob([fs.readFileSync(files[i])], { type: 'image/png' }),
        file_name: `probe-${entry.code}-${i + 1}.png`,
        caption: head,
        parse_mode: 'HTML',
        ...(last ? { reply_markup: probeKeyboard(entry, 'image') } : {}),
      });
    } catch (e) {
      console.error('sendPhoto:', e?.message || e);
    } finally {
      try { fs.rmSync(files[i], { force: true }); } catch { /* ignore */ }
    }
    if (!r || r.ok === false) {
      console.error('sendPhoto failed:', tgStatus(r));
      return false;
    }
  }
  return true;
}
// 统一入口：默认发可左右滑动 / 长按复制的文本表格；
// 图片版是可选视图（按钮切换），因为它会被客户端缩放、无法滑动。
// ────────── Telegram Rich Message 原生表格（sendRichMessage，Bot API 新增）──────────
// 表格直接显示在对话框里：带边框、斑马纹，列宽超出时表格本身左右滑动；不是图片、不是网页。
// 限制：整条 32768 字符 / 500 个块（每行算一个块）/ 每表最多 20 列。
const RICH_MAX_ROWS = 60;
function richCell(v) {
  return `<td>${esc(v == null || v === '' ? '-' : String(v))}</td>`;
}
function richTable(head, rows) {
  const h = '<tr>' + head.map((x) => `<th>${esc(x)}</th>`).join('') + '</tr>';
  return `<table bordered striped>${h}${rows.map((r) => '<tr>' + r.map(richCell).join('') + '</tr>').join('')}</table>`;
}
function richNodeName(r) {
  // 保留节点原名里的国旗 emoji（参考样式就是带旗显示的）
  const raw = String(r.n?.name || r.n || '').replace(/\s+/g, ' ').trim();
  return (r.mismatch ? '! ' : '') + (raw.length > 40 ? raw.slice(0, 39) + '…' : raw || '-');
}
function richAsn(geo) {
  const a = asnShort(geo);
  return a === '?' ? '-' : a;
}
function exitProbeRichHtml(entry, data, opts = {}) {
  const { rows: all, stat } = exitProbeCalc(data);
  const rows = all.slice(0, RICH_MAX_ROWS);
  const okN = all.filter((r) => r.xIp).length;
  const uniqEntry = new Set(all.map((r) => r.eIp).filter(Boolean)).size;
  const meta = [`节点 ${all.length} 个`, `唯一入口 ${uniqEntry} 个`, `成功 ${okN}`];
  if (data.truncated) meta.push(`原 ${data.total} 个·仅查前 ${all.length}`);
  if (all.length > rows.length) meta.push(`表内只列前 ${rows.length}`);
  if (opts.cachedAt) meta.push(`缓存 ${hhmm(opts.cachedAt)}`);
  const dns = data.dns?.doh?.[0] ? `入口解析：${data.dns.doh[0]}` : (data.dns?.system ? '入口解析：系统 DNS' : '');
  const summary = [`直连 ${stat.direct}`, `CDN ${stat.cdn}`, `中转 ${stat.relay}`, `失败 ${stat.fail}`];
  if (stat.residential) summary.push(`家宽 ${stat.residential}`);
  if (stat.mismatch) summary.push(`落地不符 ${stat.mismatch}`);

  const entryRows = rows.map((r) => [
    richNodeName(r), r.eIp || '解析失败', cnRegion(r.eGeo) || '-', geoOrg(r.eGeo) || '-', richAsn(r.eGeo),
  ]);
  const exitRows = rows.map((r) => [
    richNodeName(r), r.xIp || '探测失败', cnRegion(r.xGeo) || '-', verdictPlain(r), geoOrg(r.xGeo) || '-', richAsn(r.xGeo),
  ]);
  return [
    `<p><b>🔍 入口 / 出口探测</b> · ${esc(dispTitle(entry))}</p>`,
    `<p>📋 ${esc(meta.join(' · '))}</p>`,
    dns ? `<p>🌐 ${esc(dns)}</p>` : '',
    `<p>📊 ${esc(summary.join(' · '))}</p>`,
    '<h3>入口（客户端连到的地址）</h3>',
    richTable(['节点', '入口 IP', '地区', '运营商 / 企业', 'ASN'], entryRows),
    '<h3>出口（流量最终出去的 IP）</h3>',
    richTable(['节点', '出口 IP', '地区', '判定', '运营商 / 企业', 'ASN'], exitRows),
    '<p><i>表格可左右滑动 · ! = 出口地区与节点名不符</i></p>',
  ].join('');
}
async function sendProbeRich(cid, mid, entry, data, opts = {}) {
  const { rows } = exitProbeCalc(data);
  if (!rows.length) return false;
  const rich_message = { html: exitProbeRichHtml(entry, data, opts), skip_entity_detection: true };
  const reply_markup = probeKeyboard(entry, 'rich');
  let r = null;
  if (mid) {
    r = await tgCall('editMessageText', { chat_id: cid, message_id: mid, rich_message, reply_markup }).catch(() => null);
  }
  if (!r || r.ok === false) {
    r = await tgCall('sendRichMessage', { chat_id: cid, rich_message, reply_markup }).catch(() => null);
    if (r && r.ok !== false && mid) await tgCall('deleteMessage', { chat_id: cid, message_id: mid }).catch(() => {});
  }
  if (!r || r.ok === false) {
    console.error('sendRichMessage failed:', tgStatus(r));
    return false;
  }
  return true;
}

// AI 探测结果 → Rich Message 原生表格；失败返回 false，调用方回退文字报告。
async function sendAiRich(cid, mid, parsed, results, reply_markup) {
  let html = '';
  try {
    html = AI.buildAiRichHtml(parsed, results);
  } catch (e) {
    console.error('ai rich table build failed:', e?.message || e);
  }
  if (!html) return false;
  const rich_message = { html, skip_entity_detection: true };
  let r = null;
  if (mid) r = await tgCall('editMessageText', { chat_id: cid, message_id: mid, rich_message, reply_markup }).catch(() => null);
  if (!r || r.ok === false) {
    r = await tgCall('sendRichMessage', { chat_id: cid, rich_message, reply_markup }).catch(() => null);
    if (r && r.ok !== false && mid) await tgCall('deleteMessage', { chat_id: cid, message_id: mid }).catch(() => {});
  }
  if (!r || r.ok === false) {
    console.error('ai sendRichMessage failed:', tgStatus(r));
    return false;
  }
  return true;
}

async function presentExitProbe(cid, mid, entry, data, opts = {}) {
  // 首选：Rich Message 原生表格，直接显示在对话框里，表格本身可左右滑动
  if (await sendProbeRich(cid, mid, entry, data, opts)) return true;
  // 兜底：网页版；PUBLIC_BASE 未配置时再退回文本表
  const web = exitProbeWebMessage(entry, data, opts);
  if (web) {
    const r = mid
      ? await editMsg(cid, mid, web).catch(() => null)
      : await tgCall('sendMessage', { chat_id: cid, ...web });
    if (r && r.ok !== false) return true;
  }
  return await sendProbeTables(cid, mid, entry, data, opts);
}

// 测速报告(含 重测 / 导出存活 / 清理死节点 按钮)
function speedReportPayload(cid, entry, c) {
  const lines = [];
  lines.push(`📶 <b>延迟测试完成</b> · ${esc(c.title)}`);
  const meta = [`${c.total} 节点`];
  if (c.elapsed) meta.push(`用时 ${(c.elapsed / 1000).toFixed(1)}s`);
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
    for (const r of c.ok.slice(0, TOP)) top.push(`${delayDot(r.delay)} ${esc(short(speedNodeName(r.rawname), 28))} <code>${esc(short(String(r.server || ''), 30))}:${r.port}</code> — <b>${r.delay}ms</b>`);
    if (okN > TOP) top.push(`<i>…另有 ${okN - TOP} 个存活节点</i>`);
    lines.push('', `🏆 <b>最快节点</b>`, `<blockquote>${top.join('\n')}</blockquote>`);
  }
  if (deadN) {
    const dead = [];
    for (const r of c.dead.slice(0, 10)) dead.push(`✕ ${esc(short(speedNodeName(r.rawname), 24))} <code>${esc(short(String(r.server || ''), 30))}:${r.port}</code>`);
    if (deadN > 10) dead.push(`<i>…另有 ${deadN - 10} 个</i>`);
    lines.push('', `❌ <b>不可用 ${deadN}</b>`, `<blockquote>${dead.join('\n')}</blockquote>`);
  }
  if (!okN) lines.push('', '⚠️ <i>全部节点不可用——可能是订阅已失效或本机网络异常</i>');

  const rows = [[{ text: '🔄 重新测试', callback_data: `speed:${entry.code}` }]];
  const sub = entry.kind === 'sub' ? subsOf(cid).find((s) => s.name === entry.name) : null;
  // 2026-10-29：延迟测试本身就是国内实测，不再另设第二套入口
  if (cnRunning.has(entry.code)) {
    rows.push([{ text: '⏳ 结果计算中…（点此刷新）', callback_data: `cnresult:${entry.code}` }]);
  }
  if (deadN && okN) rows.push([{ text: `📤 导出存活 ${okN} 个`, callback_data: `sexport:${entry.code}` }]);
  // 延迟测试结果页不再重复显示入口/出口测试；该按钮只保留在测试前的订阅详情页。
  // 2026-10-25：统一入口 —— 本地合集真删，远程订阅写精确排除名单
  // 2026-10-29：删除按钮不再限定本地合集 —— 远程订阅走 sdeldead（写精确排除名单），一律显示
  if (deadN) rows.push([{ text: `🗑 删除不可用 ${deadN}`, callback_data: `sdeldead:${entry.code}` }]);
  const backRow = entry.bundle
    ? { text: '⬅️ 返回合集', callback_data: 'lf:list:bundle' }
    : { text: '⬅️ 返回', callback_data: `back:${entry.code}` };
  return { parse_mode: 'HTML', disable_web_page_preview: true, text: lines.join('\n'), reply_markup: { inline_keyboard: [...rows, [backRow]] } };
}

// 延迟测试 UI 流程：直接投递到手机侧国内网络执行，结果回来自动回填同一条消息
// 2026-10-29：不再用 VPS 的 mihomo 自测 —— 手机能不能连才是关键，一律以国内实测为准。
async function runSpeedFlow(cid, entry, mid) {
  // 2026-11-29 爸爸要求：延迟测试必须是「本机真实网络」出发，不是 VPS 挂代理自测。
  // 所以默认走手机侧队列（cnSubmit → 手机 mihomo 用自己的网络实测 → 回填本消息）。
  // 只有手机执行器离线时才退回 VPS 本地内核，并在报告里明确标注，不冒充国内实测。
  const upd = (payload) => editMsg(cid, mid, { parse_mode: 'HTML', disable_web_page_preview: true, ...payload });
  // 2026-11-29：先给一帧「已收到」，后面不管排队/抓订阅/起内核多慢，用户都不会以为没反应
  const ackPayload = {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: '⏳ <b>延迟测试已开始</b>' + String.fromCharCode(10)
      + '<i>' + esc(dispTitle(entry)) + ' · 正在准备节点列表…</i>' + String.fromCharCode(10)
      + String.fromCharCode(10) + '<i>本消息会自动更新为结果。</i>',
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] },
  };
  try { await upd(ackPayload); } catch {}
  if (cnRunning.has(entry.code)) {
    // 2026-11-29：锁超时自愈。轮询异常/执行器失联时锁会残留，超过 12 分钟视为泄漏
    const t0 = cnLockAt.get(entry.code) || 0;
    if (Date.now() - t0 < 3 * 60 * 1000) {
      return upd({ text: '⏳ <b>该订阅的延迟测试正在进行中</b>' + String.fromCharCode(10) + '<i>等它跑完再点。</i>' });
    }
    cnRunning.delete(entry.code);
    cnLockAt.delete(entry.code);
  }
  const online = cnAvailable() && cnConsumerOnline();
  if (online) {
    return await cnSubmit(cid, entry, mid);
  }
  // 2026-12-02 修复「延迟测试一直有问题」：离线时不再入队干等。
  // 旧逻辑即使判定离线仍 cnSubmit，然后靠 cnPollResults 的预算判超时 ——
  // 用户点一下等 4~6 分钟，最后只看到「延迟测试超时」，任务还烂在队列里。
  // 新逻辑：离线直接落到下面的 VPS 兜底分支，立刻出结果并在报告顶部标注
  // 「VPS 出口 · 不代表手机网络」；执行器恢复心跳后 10 分钟内自动切回手机实测。
  // ── 回退：VPS 本地内核（非本机网络，报告里会标注）──
  if (speedProc) {
    return upd({ text: '⏳ <b>已有一次延迟测试在进行</b>' + String.fromCharCode(10) + '<i>等它跑完再点。</i>' });
  }
  if (!mihomoAvailable()) {
    return upd({ text: '⚠️ <b>延迟测试内核不可用</b>' + String.fromCharCode(10)
      + `<code>${esc(MIHOMO_BIN)}</code> 不存在，无法做真实延迟测试。` + String.fromCharCode(10)
      + '<i>手机侧执行器也未上线，两种测法都跑不了。</i>' });
  }
  try {
    const c = await speedTestEntry(entry, async (text) => {
      try { await upd({ text }); } catch {}
    });
    // 2026-12-03：兜底全零不冒充正常结果。
    // 旧逻辑把 0 存活也 persist + 渲染，用户看到「0/158 = 0%」，
    // 分不清是节点全死还是 VPS 兜底链路坏了（12-02 04:58 就这样连报三次）。
    if (!(c.ok && c.ok.length)) {
      const tot = (c.ok ? c.ok.length : 0) + (c.dead ? c.dead.length : 0);
      return upd({
        parse_mode: 'HTML', disable_web_page_preview: true,
        text: '⚠️ <b>这次没测出可用节点</b>' + String.fromCharCode(10)
          + `<i>VPS 兜底出口把 ${tot} 个节点全部判死，通常说明是兜底链路本身有问题，`
          + '不是你这些节点真的全挂。</i>' + String.fromCharCode(10)
          + String.fromCharCode(10)
          + '<i>手机执行器上线后会自动改用本机网络实测，点「🔄 重新测试」再试一次。</i>',
        reply_markup: { inline_keyboard: [[{ text: '🔄 重新测试', callback_data: 'speed:' + entry.code }]] },
      });
    }
    persistSpeedResult(entry.code, c);
    const payload = speedReportPayload(cid, entry, c);
    // 明确告诉用户：这份结果来自 VPS 出口，不是他手机的网络
    payload.text = '⚠️ <i>手机侧执行器离线，本次用 <b>VPS 出口</b> 测试，'
      + '不代表你手机网络的连通性。</i>' + String.fromCharCode(10)
      + String.fromCharCode(10) + payload.text;
    return upd(payload);
  } catch (e) {
    return upd({ parse_mode: 'HTML', text: '❌ <b>延迟测试没跑起来</b>' + String.fromCharCode(10)
      + '<i>手机侧执行器离线，VPS 兜底启动内核也失败了。</i>' + String.fromCharCode(10)
      + `<code>${esc(String((e && e.message) || e).slice(0, 160))}</code>` });
  }
}

// 导出「仅存活节点」为独立订阅
async function exportAliveSub(cid, entry) {
  // 2026-12-01：speedCache 只在内存里、且从未被 set 过（落库走 persistSpeedResult→DB.speed，
  // 国内实测落 DB.cnres）。只读 map 的话「导出存活」永远报「已过期」——点导出必失败。
  // 与 speedDeadList 统一口径：内存优先，其次 DB 里的国内实测 / 旧版自测结果。
  const c = speedCache.get(entry.code) || speedResultOf(entry.code);
  if (!c) return { parse_mode: 'HTML', text: '⚠️ 延迟测试结果已过期，请重新测一次。' };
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
      `<code>${esc(codeLink(code))}</code>`,
      `📎 Clash 直链`,
      `<code>${esc(CLIENT_BASE)}/d/${code}/Clash</code>`,
      '',
      '<i>已加入 /list，可随时改名/删除；后续源站更新不影响它</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] },
  };
}

// 清理「单节点合集」里的死节点(按 server:port 匹配 URI)
// 导出「存活节点」为独立订阅（与 exportAliveSub 同机制，数据源为国内实测）
async function cnExportAlive(cid, entry) {
  const hit = cnAliveEntries(entry);
  if (!hit) return { parse_mode: 'HTML', text: '⚠️ 还没有延迟测试结果，请先点「延迟测试」。' };
  if (!hit.length) return { parse_mode: 'HTML', text: '⚠️ 本次延迟测试没有存活节点。' };
  const name = `tg${cid}-cn-alive`;
  const old = subsOf(cid).find((s) => s.name === name);
  if (old) unbindCode(old);
  await ssJson(`/api/sub/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
  const aliveSet = new Set(hit.map((r) => r.rawname));
  const exported = hit.map((r) => {
    if (!/["']?dialer-proxy["']?\s*:/.test(r.orig)) return r.orig;
    const ref = (r.orig.match(/["']?dialer-proxy["']?\s*:\s*["']([^"']+)["']/) || [])[1];
    if (ref && aliveSet.has(ref)) return r.orig;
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
  const item = { name, url: '', title: `📶 延迟存活·${hit.length}个`, flow: { ok: true, nodes: hit.length }, ts: Date.now(), local: true };
  subs.unshift(item);
  const code = bindCode('sub', cid, item);
  setSubs(cid, subs);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `📤 <b>已导出存活节点</b>`,
      `<i>${hit.length} 个「手机网络实测能通」的节点已保存为独立订阅</i>`,
      '',
      `🎯 选格式页`,
      `<code>${esc(codeLink(code))}</code>`,
      `📎 Clash 直链`,
      `<code>${esc(CLIENT_BASE)}/d/${code}/Clash</code>`,
      '',
      '<i>已加入 /list，可随时改名/删除；后续源站更新不影响它</i>',
    ].join('\n'),
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }]] },
  };
}

async function cleanDeadBundle(cid, entry) {
  const c = speedCache.get(entry.code) || speedResultOf(entry.code);
  if (!c) return { parse_mode: 'HTML', text: '⚠️ 延迟测试结果已过期，请重新测一次。' };
  const b = bundleOf(cid);
  if (!b || !b.nodes?.length) return { parse_mode: 'HTML', text: '⚠️ 单节点合集不存在。' };
  const deadKeys = new Set(c.dead.filter((r) => r.server).map((r) => `${r.server}:${r.port}`));
  // 端口缺失（0/undefined）时上一行的 key 会变成 "host:0"，永远匹配不上；
  // 单独收一份 server 名单做兜底。
  const deadServers = new Set(c.dead.filter((r) => r.server && !r.port).map((r) => String(r.server)));
  if (!deadKeys.size && !deadServers.size) return { parse_mode: 'HTML', text: 'ℹ️ 没有可清理的死节点(未匹配到 server)。' };
  const before = b.nodes.length;
  b.nodes = b.nodes.filter((uri) => {
    const p = parseNodes(uri)[0];
    if (!p || !p.server) return true;
    if (deadKeys.has(`${p.server}:${p.port}`)) return false;
    return !deadServers.has(String(p.server));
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
    reply_markup: { inline_keyboard: [[{ text: '⬅️ 返回合集', callback_data: 'lf:list:bundle' }]] },
  };
}

// ────────── 测速报告「删除不可用」──────────
// 2026-10-25：不可用节点列表以前只能看，不能处理。现在两种订阅分别处理：
//   · 本地合集（bundle）：按节点原文精确删除，真删（同 cleanDeadBundle 语义）
//   · 远程订阅：源站改不了，改为写入**精确排除名单** DB.nodeExclude，
//     渲染时按完整节点名剔除；/nf 可查看与清空，随时可撤销
// 用原文/完整名而不是关键词，避免 HK-1 误伤 HK-10/HK-11。
function speedDeadList(cid, entry) {
  const c = speedCache.get(entry.code) || speedResultOf(entry.code);
  if (!c) return { err: '⚠️ 延迟测试结果已过期，请重新测一次。', c: null };
  const dead = (c.dead || []).filter((r) => r && (r.orig || r.rawname || r.name));
  if (!dead.length) return { err: 'ℹ️ 这次延迟测试没有不可用节点。', c };
  const sub = entry.kind === 'sub' ? subsOf(cid).find((s) => s.name === entry.name) : null;
  if (!sub) {
    return { err: '⚠️ 聚合延迟测试无法直接删除（节点来自多条订阅）。\n请对单条订阅延迟测试后再清理，或用「导出存活」把可用节点存成新订阅。', c };
  }
  // 2026-10-29：延迟测试期间节点被临时改名为 n1..nN，落库时若丢了原文名，
  // 排除名单里就只剩 n1 这种编号，和源站正文永远对不上。这里按 server:port
  // 把订阅正文里的真实名字换回来，保证名单写进去能打中。
  try {
    const raw = sub.bundle && sub.nodes?.length ? sub.nodes.join('\n') : String(sub.flow?.raw || '');
    const byEp = new Map();
    if (raw) {
      for (const n of parseNodes(raw)) {
        const nm = String(n.name || '').trim();
        if (!nm) continue;
        const k = `${n.server}:${n.port}`;
        if (!byEp.has(k)) byEp.set(k, []);
        byEp.get(k).push(nm);
      }
    }
    const isTemp = (nm) => /^n\d+$/.test(String(nm || '').trim());
    for (const r of dead) {
      const cur = String(r.rawname || r.name || '').trim();
      if (cur && !isTemp(cur)) continue;
      const hit = r.server ? byEp.get(`${r.server}:${r.port}`) : null;
      if (hit && hit.length) {
        r.rawname = hit[0];
        r.name = hit[0];
      }
    }
  } catch (e) { console.error('speedDeadList fix names:', e?.message || e); }
  return { err: '', c, dead, sub };
}

// 删除前确认页：明确说明作用域与撤销方式
function deleteDeadConfirm(cid, entry) {
  const { err, dead, sub } = speedDeadList(cid, entry);
  if (err) return { parse_mode: 'HTML', disable_web_page_preview: true, text: err };
  const n = dead.length;
  const isBundle = !!sub.bundle;
  const lines = [
    `🗑 <b>删除不可用节点</b>`,
    `订阅：${esc(dispTitle(entry))}`,
    `本次延迟测试不可用：<b>${n}</b> 个`,
    '',
  ];
  if (isBundle) {
    lines.push('<i>这是本地合集，节点将被<b>真正删除</b>（按节点原文精确匹配）。</i>');
  } else {
    lines.push('<i>远程订阅改不了源站，这些节点会加入<b>排除名单</b>，');
    lines.push('输出时按完整节点名剔除（不影响源站，随时可撤销）。</i>');
    const cur = nodeExcludeNames(sub.name).length;
    if (cur) lines.push('', `<i>当前已有 ${cur} 个排除项</i>`);
  }
  lines.push('', '<b>确定删除吗？</b>');
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: [
      [
        { text: `✅ 确认删除 ${n} 个`, callback_data: `sdeldeadok:${entry.code}` },
        { text: '❌ 取消', callback_data: `speed:${entry.code}` },
      ],
      [{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }],
    ] },
  };
}

async function deleteDeadNodes(cid, entry) {
  const { err, dead, sub } = speedDeadList(cid, entry);
  if (err) return { parse_mode: 'HTML', disable_web_page_preview: true, text: err };

  // ── 本地合集：按原文精确删除 ──
  if (sub.bundle) {
    const deadOrig = new Set(dead.map((r) => String(r.orig || '').trim()).filter(Boolean));
    // 2026-10-29：测速结果持久化只留 server:port（persistSpeedResult），
    // bot 重启后 speedResultOf 恢复的 dead 项没有 orig —— 而合集节点原文（Sub-Store
    // 返回体）与测速那次的文本不一定逐字相同。只认 orig 会稳定删 0 条。
    // 兜底分两级：① 同 server:port 且节点名一致；② 整组都不可用时才按 server:port 整组删。
    // 不能无条件按 server:port —— 同一 IP 上挂多个不同 uuid/密码的节点很常见，
    // 整组删会把存活的那几个一起干掉。
    const deadEpName = new Set(dead.filter((r) => r.server)
      .map((r) => `${r.server}:${r.port}|${String(r.rawname || r.name || '').trim()}`)
      .filter((k) => !k.endsWith('|')));
    const deadEp = new Set(dead.filter((r) => r.server).map((r) => `${r.server}:${r.port}`));
    // 2026-12-25：nameUnify 之后测速结果的 rawname 是「统一名」（🇭🇰 香港 DMIT vless 01），
    // 合集里存的还是原始 URI（名字=源站原名 NL_F佬_tls）。只按原名匹配 → 一个都对不上，
    // 线上实测 112 节点 / 14 个不可用 → 「没有匹配到可删除的节点」。新增三套兜底：
    //   ① server:port + 统一名（与卡片/导出同一套 unifyNodeNames）
    //   ② 宽松身份指纹 type|server|port|secret|sni（不受 path 归一化差异影响）
    //   ③ URL 型条目（https://host/path）按 host+path 对上 http 代理
    const deadEpNameL = new Set(dead.filter((r) => r.server)
      .map((r) => `${String(r.server).toLowerCase()}:${r.port}|${cleanName(String(r.rawname || r.name || ''))}`)
      .filter((k) => !k.endsWith('|')));
    const deadLoose = new Map();
    const deadUrl = new Set();
    for (const r of dead) {
      let dn = null;
      if (r.orig) { try { dn = parseNodes('proxies:\n' + String(r.orig)).find((x) => x && x.server) || null; } catch {} }
      if (!dn && r.server) dn = { type: r.type, server: r.server, port: r.port, sni: r.sni };
      const id = looseProxyId(dn);
      if (id) deadLoose.set(id, (deadLoose.get(id) || 0) + 1);
      const tp = String((dn && (dn.type || dn.protocol)) || '').toLowerCase();
      if (dn && dn.server && (tp === 'http' || String(dn.server).includes('/'))) {
        deadUrl.add(String(dn.server).toLowerCase().replace(/\/+$/, ''));
      }
    }
    const nodeEp = (u) => {
      const p = parseNodes(u)[0];
      if (!p || !p.server) return null;
      const nm = p.name || p.remark || '';
      return { ep: `${p.server}:${p.port}`, epL: `${String(p.server).toLowerCase()}:${p.port}`, nm, node: p };
    };
    // 统一名索引：server:port|原名 → 统一名（nameUnify 订阅才建）
    const uniNameByRaw = new Map();
    if (sub.nameUnify) {
      try {
        const parsedAll = parseNodes((sub.nodes || []).join('\n'));
        const _u = parsedAll.length ? unifyNodeNames(parsedAll) : null;
        if (_u) {
          for (let i = 0; i < parsedAll.length; i++) {
            const p = parsedAll[i];
            const nw = _u.nodes[i] && _u.nodes[i].name;
            if (!p || !p.server || !nw) continue;
            uniNameByRaw.set(`${String(p.server).toLowerCase()}:${p.port}|${cleanName(p.name || '')}`, cleanName(nw));
          }
        }
      } catch (e) { console.error('deleteDeadNodes unify:', e?.message || e); }
    }
    // 整组不可用的判定：该 server:port 下的所有节点都在本次不可用名单里
    const epTotal = new Map();
    const looseTotal = new Map();
    for (const u of sub.nodes || []) {
      const k = nodeEp(u);
      if (!k) continue;
      epTotal.set(k.ep, (epTotal.get(k.ep) || 0) + 1);
      const id = looseProxyId(k.node);
      if (id) looseTotal.set(id, (looseTotal.get(id) || 0) + 1);
    }
    const deadEpCount = new Map();
    for (const r of dead) {
      if (!r.server) continue;
      const ep = `${r.server}:${r.port}`;
      deadEpCount.set(ep, (deadEpCount.get(ep) || 0) + 1);
    }
    const before = (sub.nodes || []).length;
    sub.nodes = (sub.nodes || []).filter((u) => {
      if (deadOrig.has(String(u).trim())) return false;
      const k = nodeEp(u);
      if (!k) {
        // URL 型条目（https://host/path）：对上 http 代理 server 的 host+path
        const hp = urlHostPathOf(u);
        return !(hp && deadUrl.has(hp));
      }
      if (deadEp.has(k.ep)) {
        if (deadEpName.has(`${k.ep}|${String(k.nm).trim()}`)) return false;
        const rawKey = `${k.epL}|${cleanName(k.nm)}`;
        if (deadEpNameL.has(rawKey)) return false;
        const nw = uniNameByRaw.get(rawKey);
        if (nw && deadEpNameL.has(`${k.epL}|${nw}`)) return false;
        const wholeGroupDead = (deadEpCount.get(k.ep) || 0) >= (epTotal.get(k.ep) || 0);
        if (wholeGroupDead) return false;
      }
      // 宽松身份指纹：只有该指纹在合集里的节点全部在 dead 名单里才删（防误伤同 IP 存活节点）
      const id = looseProxyId(k.node);
      const tot = id ? (looseTotal.get(id) || 0) : 0;
      if (id && tot && deadLoose.size && (deadLoose.get(id) || 0) >= tot) return false;
      return true;
    });
    const removed = before - sub.nodes.length;
    if (!removed) {
      return { parse_mode: 'HTML', text: 'ℹ️ 没有匹配到可删除的节点（合集内容可能已更新，请重新测一次）。' };
    }
    if (!sub.nodes.length) {
      await ssJson(`/api/sub/${encodeURIComponent(sub.name)}`, { method: 'DELETE' }).catch(() => {});
      setSubs(cid, subsOf(cid).filter((s) => s !== sub));
      unbindCode(sub);
      invalidateSubCaches(cid, sub, entry.code);
      return { parse_mode: 'HTML', text: `🧹 <b>已删除 ${removed} 个不可用节点</b>\n合集已空，随之删除。` };
    }
    sub.flow = { ok: true, nodes: sub.nodes.length };
    sub.ts = Date.now();
    await bundleSync(cid, sub).catch(() => {});
    setSubs(cid, subsOf(cid));
    invalidateSubCaches(cid, sub, entry.code);
    return {
      parse_mode: 'HTML', disable_web_page_preview: true,
      text: [
        `🧹 <b>已删除 ${removed} 个不可用节点</b>`,
        `合集剩 <b>${sub.nodes.length}</b> 个节点，已同步到订阅。`,
        '',
        '<i>/nodes 查看清单</i>',
      ].join('\n'),
      reply_markup: { inline_keyboard: [
        [{ text: '⬅️ 返回合集', callback_data: 'lf:list:bundle' }],
        [{ text: '📋 订阅列表', callback_data: 'lp:list:1' }],
      ] },
    };
  }

  // ── 远程订阅：写精确排除名单 ──
  const names = dead.map((r) => cleanName(r.rawname || r.name || '')).filter(Boolean);
  if (!names.length) {
    return { parse_mode: 'HTML', text: 'ℹ️ 没取到节点名，无法建立排除名单（请重新测一次）。' };
  }
  const cur = new Set(nodeExcludeNames(sub.name));
  const before = cur.size;
  for (const n of names) cur.add(n);
  setNodeExcludeNames(sub.name, [...cur]);
  const added = cur.size - before;
  invalidateSubCaches(cid, sub, entry.code);
  return {
    parse_mode: 'HTML', disable_web_page_preview: true,
    text: [
      `🗑 <b>已排除 ${added} 个不可用节点</b>`,
      `订阅：${esc(dispTitle(entry))}`,
      '',
      `<i>排除名单共 ${cur.size} 项，按完整节点名匹配。源站数据未改动。</i>`,
      `<i>撤销：<code>/nf ${esc(sub.name)} clear</code></i>`,
    ].join('\n'),
    reply_markup: { inline_keyboard: [
      [{ text: '🔄 重测', callback_data: `speed:${entry.code}` }],
      [{ text: '⬅️ 返回', callback_data: `back:${entry.code}` }],
    ] },
  };
}

// 过滤名单变更后让缓存与聚合立即重建（与 /nf 保持一致）
// [2026-11-27 P0#4] 统一多层失效：dl/agg/rawNode 全清，设置类写路径调用。
function invalidateSubSettings(cid) {
  invalidateDlCache("settings:" + cid);
  try { for (const k of [...aggCache.keys()]) if (String(k).startsWith(String(cid) + ":")) aggCache.delete(k); } catch (e) { console.error("invalidateSettings: aggCache", e?.message || e); }
  try { rawNodeCache.clear(); } catch (e) { console.error("invalidateSettings: rawNodeCache", e?.message || e); }
}

function invalidateSubCaches(cid, sub, code) {
  // 2026-10-28：原来整个函数被 try 包住，前面任何一个缓存表没定义
  //（如 aggUrisCache / rawNodeCache 在导入顺序之外被引用）都会静默跳过
  // 后面所有清理与聚合重建——用户会看到过滤改了但链接内容没变。
  // 现在每步单独兜底，互不影响。
  try {
    aggUrisCache.delete(String(cid));
  } catch (e) { console.error('invalidate: aggUrisCache', e?.message || e); }
  try {
    const aggEntry = Object.values(DB.codes || {}).find((c) => c && c.kind === 'agg' && String(c.cid) === String(cid));
    if (aggEntry) {
      for (const k of [...aggCache.keys()]) if (String(k).includes(String(aggEntry.code))) aggCache.delete(k);
      // 2026-11-08：warmAggregate 有早退分支会返回 undefined，
      // 直接 .catch() 抛 "Cannot read properties of undefined (reading 'catch')"，
      // 整个聚合重建被跳过 -> 用户改完过滤规则看到的还是旧订阅。
      // 用 Promise.resolve() 包一层，未定义的返回值按已 resolve 处理。
      for (const t of ['FlClash', 'ClashMeta', 'NekoBox', 'sing-box', 'V2Ray']) {
        try {
          Promise.resolve(warmAggregate(aggEntry, t)).catch(() => {});
        } catch (e) {
          console.error('invalidate: agg rebuild warm', t, e?.message || e);
        }
      }
    }
  } catch (e) { console.error('invalidate: agg rebuild', e?.message || e); }
  try {
    for (const k of [...rawNodeCache.keys()]) {
      if (k === sub?.name || (sub?.code && k === sub.code) || (code && k === code)) rawNodeCache.delete(k);
    }
  } catch (e) { console.error('invalidate: rawNodeCache', e?.message || e); }
}

// ────────── 定时自动刷新流量 / 到期 ──────────
// 默认开启，低并发只刷新远程订阅的元数据。失败保留旧值，不清理、不解绑。
let autoFlowRunning = false;
// 2026-10-28: 缓存里的 flow.nodes 只在刷新时更新，源站当天拉不通就一直沿用旧值。
// 解析器升级后这些旧值会和详情页/网页版对不上，启动时按正文重算一次。
function normalizeCachedNodeCounts() {
  let fixed = 0;
  for (const cid of Object.keys(DB.users || {})) {
    for (const s of subsOf(cid)) {
      // 2026-11-15：bundle（单节点合集）没有 flow.raw，此前被整段跳过，
      // 导致 bot 侧显示 129 而实际导出只有 83。合集的数据源是 nodes 数组本身，
      // 这里按 parseNodes(nodes.join()) 重算，保证显示值与真实导出一致。
      if (s.bundle) {
        try {
          const bn = parseNodes((s.nodes || []).join('\n')).length;
          if (Number(s.flow?.nodes ?? -1) !== bn) {
            s.flow = { ...(s.flow || {}), ok: true, nodes: bn };
            fixed++;
          }
        } catch { /* 解析失败保持原值 */ }
        continue;
      }
      const raw = String(s.flow?.raw || '');
      if (!raw) continue;
      let n = 0;
      // 2026-10-29：重算时扣除排除名单里的节点，否则启动一次就把「删除不可用」删掉的又算回来
      try { n = applyExcludes(s.name, parseNodes(raw)).length; } catch { continue; }
      if (!n) continue;
      if (Number(s.flow.nodes || 0) !== n) { s.flow.nodes = n; fixed++; }
    }
  }
  if (fixed) { persist(); console.log(`normalizeCachedNodeCounts: fixed=${fixed}`); }
  return fixed;
}

async function autoFlowRefresh() {
  if (autoFlowRunning) return { checked: 0, ok: 0, failed: 0 };
  autoFlowRunning = true;
  let checked = 0, ok = 0, failed = 0;
  try {
    const jobs = [];
    const nowMs = Date.now();
    const touched = new Set();
    for (const cid of Object.keys(DB.users || {})) {
      if (!allowed(cid)) continue;
      // /auto 的开关与间隔（DB.autoRefresh）原先没有任何消费者，等于摆设；
      // 这里按用户判断：off 直接跳过，设了 minutes 就按 lastAt 做间隔节流。
      const acfg = (DB.autoRefresh && DB.autoRefresh[String(cid)]) || null;
      if (acfg && acfg.on === false) continue;
      if (acfg) {
        const gapMin = Number(acfg.minutes) > 0 ? Number(acfg.minutes) : AUTO_FLOW_REFRESH_MINUTES;
        const last = Number(acfg.lastAt || 0);
        if (last && nowMs - last < gapMin * 60000) continue;
      }
      let scheduled = 0;
      for (const s of subsOf(cid)) {
        if (!s?.url || s.local || s.bundle) continue;
        jobs.push({ cid, s });
        scheduled++;
      }
      if (scheduled && acfg) touched.add(String(cid));
    }
    await mapPool(jobs, AUTO_FLOW_REFRESH_CONC, async ({ cid, s }) => {
      const success = await refreshFlowEntry(s).catch(() => false);
      checked++;
      if (success) { ok++; return; }
      failed++;
      // 自动刷新只记录失败（failStreak 已由 refreshFlowEntry 累加），不删除、不解绑。
    });
    if (checked) persist();
    for (const id of touched) {
      const c = DB.autoRefresh && DB.autoRefresh[id];
      if (c) c.lastAt = nowMs;
    }
    if (touched.size) persist();
    console.log(`autoFlowRefresh: checked=${checked} ok=${ok} failed=${failed} users=${touched.size}`);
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
  return autoFlowRefresh(); // 不再执行自动删除或占位清理
}
// 自动清理默认关闭。历史上它会在源站短时 403/限流时误删订阅和短码，
// 与“旧链接必须继续可更新”的目标冲突；保留函数供 /r 手动体检复用。
if (!process.env.BOT_TEST && process.env.AUTO_HEALTH_CHECK === '1') {
  setTimeout(autoHealthCheck, 45000);
  setInterval(autoHealthCheck, 6 * 60 * 60 * 1000);
}
if (!process.env.BOT_TEST && !NO_START && AUTO_FLOW_REFRESH) {
  setTimeout(autoFlowRefresh, 30000);
  setInterval(autoFlowRefresh, AUTO_FLOW_REFRESH_MINUTES * 60 * 1000);
}
// 2026-12-18：后台补查节点服务商（ASN）——存量订阅补了 nameUnify 之后，
// 每分钟查 300 个还没服务商的 server（ip-api 批量 3 次/分钟，在限流内），
// 查到就 persist：名字从「🇭🇰 香港 01」补成「🇭🇰 香港 DMIT 01」。
let providerWarmBusy = false;
async function providerWarmTick() {
  if (providerWarmBusy) return 0;
  providerWarmBusy = true;
  try {
    const missing = new Set();
    for (const arr of Object.values(DB.users || {})) {
      for (const s of arr || []) {
        if (!s.nameUnify) continue;
        let raw = s.flow && s.flow.raw;
        // 2026-12-20：bundle（单节点合集）没有 flow.raw，节点在 s.nodes（URI 字符串数组）里
        if (!raw && Array.isArray(s.nodes) && s.nodes.length) raw = s.nodes.join('\n');
        if (!raw) continue;
        let nodes = [];
        try { nodes = parseNodes(raw); } catch { continue; }
        for (const n of nodes) {
          const h = String(n.server || '').trim().toLowerCase();
          if (h && !providerOfHost(h)) {
            const c = asnCacheOf()[h];
            // 2026-12-20：p 为空但有 cc 的缓存也算查过，别每轮重复请求 ip-api
            if (!(c && c.cc && Date.now() - Number(c.ts || 0) < ASN_TTL_MS)) missing.add(h);
          }
        }
      }
    }
    if (!missing.size) return 0;
    const batch = [...missing].slice(0, 600).map((h) => ({ server: h }));
    const n = await warmProviders(batch);
    if (n) console.log('provider-warm:', n, 'ok, remaining hosts', Math.max(0, missing.size - batch.length));
    return n;
  } catch { return 0; }
  finally { providerWarmBusy = false; }
}
if (!process.env.BOT_TEST && !NO_START) {
  setTimeout(providerWarmTick, 8000);
  setInterval(providerWarmTick, 60000);
}
// 国内延迟测试结果轮询（20s 一次；有任务才真查，无任务零开销）
if (!process.env.BOT_TEST && !NO_START) {
  // 2026-11-29：20 秒一轮 → 4 秒一轮。手机执行器跑完就立刻把结果填回消息
  // 只在有未收尾任务时才拉队列，省掉每 4 秒一次 fork python
  setInterval(() => {
    const jobs = DB.cnjobs || {};
    if (!Object.values(jobs).some((j) => j && j.id && (!j.done || j.failed === 'timeout'))) return;
    cnPollResults().catch(() => {});
  }, 4000);
  setTimeout(cnPollResults, 4000);
}

const server = http.createServer((req, res) => {
  // async request handlers are not awaited by node:http. Catch malformed URLs
  // and upstream failures here instead of crashing the entire Telegram bot.
  Promise.resolve().then(() => httpRequest(req, res)).catch((err) => {
    const badRequest = err instanceof URIError || err?.code === 'ERR_INVALID_URL';
    if (!badRequest) console.error('HTTP handler failed:', err?.message || err);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(badRequest ? 400 : 500, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    res.end(badRequest ? 'bad request' : 'internal server error');
  });
});
// BOT_HTTP=1 + BOT_TEST=1：仅起 HTTP 渲染服务（隔离实例测试用），不碰 Telegram
if (!NO_START && (!process.env.BOT_TEST || process.env.BOT_HTTP === '1')) {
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
// 2026-10-25：409 退避。历史上两个实例抢 getUpdates 时每 1s 重试，
// 14 天撞了 275 次 Conflict，日志被刷爆且实际谁都收不到消息。
// 现在遇到 409 指数退避到 60s，并明确提示「可能有第二个实例」。
let conflictStreak = 0;
async function poll() {
  while (!stopping) {
    try {
      const qs = new URLSearchParams({ offset: String(offset), timeout: '50', allowed_updates: '["message","callback_query"]' });
      const r = await fetch(`${TG}/getUpdates?${qs}`, {
        signal: AbortSignal.timeout(70000),
      });
      const j = await r.json();
      if (j.ok) {
        if (conflictStreak) {
          console.log(`getUpdates 恢复（之前连续冲突 ${conflictStreak} 次）`);
          conflictStreak = 0;
        }
        for (const u of j.result || []) {
          offset = u.update_id + 1;
          const kind = u.callback_query ? 'callback' : u.message ? 'message' : 'other';
          const id = Number.isSafeInteger(u.update_id) ? u.update_id : 'unknown';
          console.log(`update ${id} ${kind}`);
          try { await handleUpdate(u); } catch { console.error(`handle failed: update ${id} ${kind}`); }
        }
      } else {
        const is409 = j.error_code === 409;
        if (is409) {
          conflictStreak++;
          // 1s → 2s → 4s … 封顶 60s，避免和另一个实例死磕
          const waitMs = Math.min(60000, 1000 * 2 ** Math.min(conflictStreak - 1, 6));
          console.error(
            `getUpdates 409 冲突（第 ${conflictStreak} 次）：可能有另一个实例在跑同一 bot。`
            + ` ${waitMs}ms 后重试。检查：systemctl status substore-bot / pgrep -af bot.mjs`,
          );
          await new Promise(r => setTimeout(r, waitMs));
          continue;
        }
        console.error('getUpdates not ok:', tgStatus(j));
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch (e) {
      console.error('poll:', tgNetworkFailure(e));
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}
function shutdown() {
  stopping = true;
  killSpeedProc();
  releaseInstanceLock();
  process.exit(flushDb() ? 0 : 1);
}
// 兜底：Node 20 默认把 unhandledRejection 当致命错误直接退出。本文件里有大量
// setTimeout(async …) / 后台预热 / 定时刷新，只要一处漏 catch，整只 bot 就会
// 静默重启（systemd Restart=always，3s 后回来），用户侧看到的就是「点了没反应」。
// 这里记录完整栈并继续运行；uncaughtException 属于未知状态，落盘后退出交给 systemd。
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err?.stack || err?.message || String(err));
});
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err?.stack || err?.message || String(err));
  try { flushDb(); } catch {}
  process.exit(1);
});
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('exit', () => { releaseInstanceLock(); flushDb(); });

// ────────── 单实例锁 ──────────
// 2026-10-25：历史上两个实例抢同一个 bot token 的 getUpdates，14 天撞了 275 次
// 409 Conflict，两边都收不到消息。用 pidfile + 存活检测阻止第二实例启动。
// 锁文件默认放在 DB 同目录，可用 INSTANCE_LOCK 覆盖；BOT_TEST 模式下不启用
// （测试会并发 import 同一模块，锁会互相干扰）。
const LOCK_FILE = process.env.INSTANCE_LOCK
  || path.join(path.dirname(DB_FILE), '.substore-bot.lock');
let lockHeld = false;
function acquireInstanceLock() {
  if (process.env.BOT_TEST) return true;
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const raw = fs.readFileSync(LOCK_FILE, 'utf8').trim();
      const pid = Number(raw);
      if (pid && pid !== process.pid) {
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
        if (alive) {
          console.error(
            `❌ 另一个实例正在运行（pid=${pid}，锁文件 ${LOCK_FILE}）。\n`
            + '   同一 bot token 只能有一个 getUpdates 消费者，否则会无限 409 Conflict。\n'
            + '   如果确认旧进程已死，删掉锁文件再启动：rm -f ' + LOCK_FILE,
          );
          return false;
        }
        console.error(`发现陈旧锁文件（pid=${pid} 已不存在），接管。`);
      }
    }
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    fs.writeFileSync(LOCK_FILE, String(process.pid), { mode: 0o600 });
    lockHeld = true;
    return true;
  } catch (e) {
    // 锁机制本身出错不应该阻断启动，但要留下痕迹
    console.error('instance lock:', e.message);
    return true;
  }
}
function releaseInstanceLock() {
  if (!lockHeld) return;
  try {
    const raw = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (Number(raw) === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* 已经不在了 */ }
  lockHeld = false;
}

export { editMsg as editMsgEx, invalidateDlCache, dlCache, DL_CACHE_TTL_MS, dlEtagOf, COMMANDS, MENU_TEXT_RE, checkCommandTable, classifyNode, fetchTg as fetchTgEx, hydrateRaw as hydrateRawEx, forceFlushEx, netErrCode, isIdempotentTgMethod, healthPayload as healthPayloadEx, persistLazy as persistLazyEx, flushDb as flushDbEx, dbStats, parseNodes as parseNodesEx, uriFromNode as uriFromNodeEx, fetchUrisForSub as fetchUrisForSubEx, dropSub as dropSubEx, addSingleNodes as addSingleNodesEx, bundleOf as bundleOfEx, persist as persistEx, isFakeUri as isFakeUriEx, uriKey as uriKeyEx, flowRewriteName, dedupeClashProxies, clashItems, parseClashProxyList, yamlLineKV, yamlFlowMap, decodeYamlScalar, addSub, persist, setSubs, speedCache, subsOf, trashOf, applyExcludes, applyExcludesToClashText, collectEntryNodes, liveNodeCount, cnSubmit, cnShowResult, cnExportAlive, cnResultFor, cnSaveResult, cnAliveEntries, cnPollResults, cnBuildJob, cnResultToSpeed, cnAvailable, cnConsumerOnline, parseFlowInput, parseExpireInput, parseSizeToGb, parseJsonMeta, parseJsonConfig, importLocal, listParts, MANUAL_UNLIMITED, MANUAL_NEVER, effTotal, effUsed, effExpire, effUnlimited, effExpireNever, manualBadge, expireText, flowText, subStats as subStatsFn, detectStrictProtocols, PROTO_CLIENTS, isEmptyProxyConfig, sanitizePrivateTypes, CLASH_TARGETS, PROXY_SECTION_TARGETS, formatResponseMeta, bodyToUris, TARGETS, TARGET_KEYS, FORMAT_GROUPS, formatsText, upstreamText, adPanelText, adRuleUrl, injectAdRules, adModeOf, setAdMode, injectAntiAd, antiAdRuleUrl, antiAdSupported, ANTIAD_FILES, ghCdn, parseNodeLines, completeProxyConfig, isClashBody, clashProxyNames, completeClashConfig, INVIS, isBetterTitle, parseTitleFromDisposition, flowLine, normSubUrl, handleCallback, handleMessage, handleDocument, handleUpdate, DB, httpRequest, bindCode, resolveCode, dlLink, renderPickPage, parseNodes, fetchFlow, mergeFlowMetadata, refreshFlowEntry, autoFlowRefresh, rawNodeFallback, buildFromSourceNodes, legacyProxyLinesFromNodes, singboxOutboundFromNode, isInvalid, renderInfoPage, renderNodeFragment, pageShell, INFO_CSS, parseTitleHeader, subTitle, regionOf, nodeChips, normTls, REGION_FLAG, listHead, listPayload, listPages, soonText, subStatus, bar, daysLeft, consolidateSmall, SMALL_LIMIT, BUNDLE_TITLE, bundleOf, countNodes, subHealth, placeholderInfo, isFakeUri, pruneBundleFakeNodes, autoHealthCheck, helpText, menuText, speedTestEntry, runSpeedFlow, speedReportPayload, exportAliveSub, cleanDeadBundle, deleteDeadNodes, deleteDeadConfirm, speedDeadList, extractProxiesSection, splitProxyEntries, renameProxyEntry, mihomoAvailable, speedResultOf, persistSpeedResult, listPagePayload, refreshConfirmPayload, healthGroups, failedDetailText, healthStatsLine, healthPanelPayload, deletableGroups, presentExitProbe, exitProbeCalc, exitProbeMessages, exitProbeWebMessage, probePageHtml, rememberProbePage, exitProbeRichHtml, sendProbeRich, healthBadge, padCell, filterPanelPayload, mapPool, bundlePanelText, speedPickerText, MAIN_KEYBOARD, normTarget, deepLink, routePanelText, injectRouteRules, routeModeOf, setRouteMode, routeRuleUrl, routeUpstreamUrl, routeSupported, ROUTE_GROUPS, ROUTE_ORDER, ROUTE_PROXY, ROUTE_GROUP_NAMES, routeInjectClash, routeInjectSingbox, routeInjectLegacy, routeKindOf, completeSingboxConfig, groupByRegion, buildRegionGroups, REGION_CN, AI_BLOCKED_REGIONS, REGION_GROUP_MIN, guardPanelText, guardSubRequest, isKnownClientUa, ipLockOf, setIpLock, accessLogOf, logAccess, clientIp, rateLimited, CLIENT_UA_HINTS, RATE_MAX, anytlsModeOf, setAnytlsMode, filterAnytls, isAnytlsNode, clashYamlFromNodes, isAdmin, isApproved, authPanelText, authPanelMarkup, authGateText, authGateMarkup, authPendingList, authPendingOf, authApprovedList, handleAuthCallback, authStore, ADMIN_IDS, notifyAdmins, notifyUser, allowed, authNameOf, whoLine, liveSubNames, reconcileUserSubs, ensureEntryBacking, withListBack, nodeFilterKeywords, nameHitKw, uriHitKw, filterSubBundle, errorEvidenceKindOf, noticeSuffixOf, noticeLineOf,
validateSubscriptionUrl, changeSubUrlSync, tryChangeSubUrl, remoteRegPayload, restoreSubInStore };

if (!process.env.BOT_TEST && !NO_START) {
  (async () => {
    if (!acquireInstanceLock()) process.exit(1);
    try {
      const me = await (await fetch(`${TG}/getMe`)).json();
      if (!me.ok) { console.error('token invalid:', tgStatus(me)); process.exit(1); }
      if (me.result?.username) BOT_USERNAME = me.result.username;
      console.log(`bot @${me.result.username} started`);
      try { normalizeCachedNodeCounts(); } catch (e) { console.error('normalize:', e.message); }
    } catch (e) { console.error('getMe:', tgNetworkFailure(e)); process.exit(1); }
    // 注册 ☰ 命令菜单（Telegram 原生命令列表，输入 / 或点 ☰ 即可查看用法）
    checkCommandTable();
    await tgCall('setChatMenuButton', { menu_button: { type: 'commands' } });
    await tgCall('setMyCommands', {
      scope: { type: 'all_private_chats' },
      // 命令表是唯一事实源（见 COMMANDS）：这里不再手抄一遍，避免菜单与实现漂移。
      commands: COMMANDS.map((c) => ({ command: c.cmd, description: c.desc })),
    });
    poll();
  })();
}
export { subHealth as subHealthEx, healthBadge as healthBadgeEx, healthCleanupGroups as healthCleanupGroupsEx, healthCleanupNames as healthCleanupNamesEx, purgeSubs as purgeSubsEx, cleanupAskPayload as cleanupAskPayloadEx, healthCleanupDo as healthCleanupDoEx, healthPanelPayload as healthPanelPayloadEx, healthGroups as healthGroupsEx, applyAliveIgnore as applyAliveIgnoreEx, aliveIgnoreNames as aliveIgnoreNamesEx, probeNodesAlive as probeNodesAliveEx, subCachedNodes as subCachedNodesEx, setAliveProbe as setAliveProbeEx, collectEntryNodes as collectEntryNodesEx, bodyToUris as bodyToUrisEx, parseClashProxyList as parseClashProxyListEx, clashObjToNode as clashObjToNodeEx, dropUnreachable as dropUnreachableEx, guardedFetchText as guardedFetchTextEx, splitProxyEntries as splitProxyEntriesEx, extractProxiesSection as extractProxiesSectionEx, ssJson as ssJsonEx, applyExcludes as applyExcludesEx, assertFetchTarget as assertFetchTargetEx };

export { sanitizeBundleNow, bundleUsableCount, parseVmessJson };
export { localBundleClash, cnFetchProxyEntries };

export { restoreFromTrash as restoreFromTrashEx, providerShortOf as providerShortOfEx, warmProviders as warmProvidersEx, providerOfHost as providerOfHostEx, unifyNodeNames as unifyNodeNamesEx, renameUrisByPairs as renameUrisByPairsEx, unifyRegionKey as unifyRegionKeyEx, isUnifiedNodeName as isUnifiedNodeNameEx, looseProxyId as looseProxyIdEx, urlHostPathOf as urlHostPathOfEx, detailPayload as detailPayloadEx, flowCardText as flowCardTextEx, protoDistText as protoDistTextEx, siteUrlOfNodes as siteUrlOfNodesEx, statusLabelOf as statusLabelOfEx, gbFmt as gbFmtEx, dateTimeCST as dateTimeCSTEx, flowDotOf as flowDotOfEx, SITE_NODE_RX as SITE_NODE_RX_EX };
