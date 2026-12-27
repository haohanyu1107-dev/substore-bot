# substore-bot · Telegram 订阅管理机器人（Node.js）

> 基于 **Node.js ≥ 20** 的单文件 Telegram 订阅管理机器人：订阅收录 / 流量到期 / 多客户端格式转换 / 聚合 / 单节点合集 / 短链分发 / 去广告 / 分流规则 / 延迟测速 / 入口出口探测 / 授权审批 / 回收站 / 订阅筛选 / **AI API 地址与 Key 识别**。后端对接 **Sub-Store**（HTTP API）与 **mihomo** 内核。

<p>
  <img alt="node" src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=nodedotjs&logoColor=white" />
  <img alt="deps" src="https://img.shields.io/badge/dependencies-0%20(zero--dep)-brightgreen" />
  <img alt="storage" src="https://img.shields.io/badge/storage-JSON%20%2B%20raw%2F-555" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue" />
</p>

> 📌 文档里的域名、ID 均为占位符（`example.com` / `@your_bot`），部署时替换为你自己的。
> 运行时只使用 Node 内置模块，**没有 npm 依赖**（`package.json` 的 `dependencies` 为空）。

---

## ✨ 功能总览

| 模块 | 能力 |
|---|---|
| 📥 订阅管理 | 发送订阅链接 / 节点链接 / 配置文件即可收录；多链接批量导入；文档上传解析；URL 去重；**回收站（30 天可撤销）** |
| 📊 流量 / 到期 | 响应头 + 正文线索解析；**「不限量 / 长期有效」口径**：源站未提供流量或到期时显示 `不限量` / `长期有效` |
| 🔗 格式转换 | 多客户端目标（Clash / ClashMeta / Sing-box / V2Ray / Shadowrocket / Surge / Quantumult X / Loon / Egern …），按客户端 UA 智能适配；`/d/{code}/{target}` 统一下发 |
| 🌐 分发 | 订阅链接、短链 `/s/{code}`、格式选择页 `/g/{code}`、聚合订阅、单节点合集 `/collect/…`、令牌一键重置 |
| 🧩 单节点合集 | 零散节点自动汇集：**国家/地区分布** `🌏 🇭🇰3 🇯🇵2 …`、选格式页、节点清单、延迟测试/清理、更新、整小订阅、删除合集、入口/出口测试 |
| 📶 延迟测试 / 入口出口 | mihomo 实测延迟；`/probe` 查入口/出口（直连 / 中转 / CDN） |
| 🛡 去广告 | `/ad lite\|full\|off`，引用远程规则集（`/adrules/` 本机代理） |
| 🚦 分流规则 | `/route` 开关：AI 服务 / Telegram / 国产直连 / 国外媒体 / 私有网段 独立策略组 |
| 🔐 订阅安全 | `/lock` 订阅防盗用（UA / IP 绑定） |
| 👥 授权管理 | `/auth`：申请 → 管理员批准 / 拒绝 → 落库，无需改 env 重启 |
| ⚙️ 订阅规则 | `/rule`：include / exclude / rename / sort / dedup |
| 🧪 AI API 识别 | `/ai` 或**直接发送 API 地址 + Key**（支持 `.env`、JSON、curl 命令、多行），自动探测 `/models`，**Rich Message 原生表格**展示接口可用性与模型清单；Key 永不回显 |
| 🖼 Rich 消息 | 列表、详情卡、AI 测试结果使用 Rich Message 表格渲染，失败自动回退纯文本 |
| 🧭 其他 | `/start` `/list` `/soon` `/agg` `/r` `/nodes` `/speed` `/token` `/formats` `/undo` `/help`；HTTP `/health`；`/mini` 迷你 Web 面板 |

## 🏗 系统架构

```
Telegram ⇄ bot.mjs（Node ≥ 20，getUpdates 长轮询）──► bot-data.json（JSON 状态） + raw/（节点正文外置）
              │
              ├─ ai_probe.mjs      AI API 地址 / Key 识别 + 探测 + Rich 表格
              ├─ compat_node.mjs   兼容层（旧命令 / 旧数据格式适配）
              ├─ qr.mjs            二维码解析 / 生成
              ├─ mini-api.mjs      /mini 迷你 Web 面板 API
              ├─ mini.html         迷你 Web 面板页面
              └─ table_image.py    延迟测试结果表格图片（可选，python3 + Pillow）
              │
              ├──► Sub-Store HTTP API（SUBSTORE_URL，默认 http://127.0.0.1:8789）
              └──► mihomo 内核（延迟测试 / 入口出口探测）
```

| 组件 | 说明 |
|---|---|
| `bot.mjs` | 主程序：TG 交互 + HTTP 分发 + 业务逻辑（约 1.7 万行单文件） |
| `substore-bot.service` | systemd 常驻单元，`systemctl restart substore-bot` |
| `bot-data.json` | JSON 状态（users / shorts / codes / index / speed / adblock / routing / access / auth / trash / …） |
| `raw/` | 节点正文外置存储（避免 JSON 状态膨胀） |
| nginx | 反代到 `127.0.0.1:8790`；`/adrules/`、`/rules/` 走本机规则集代理 |

## 🗂 仓库结构

```
substore-bot/
├── bot.mjs                 # 主程序（TG 交互 + HTTP 分发 + 业务）
├── ai_probe.mjs            # AI API 地址/Key 识别、探测、Rich 表格
├── compat_node.mjs         # 兼容层
├── mini-api.mjs            # /mini 面板 API
├── mini.html               # /mini 面板页面
├── qr.mjs                  # 二维码解析 / 生成
├── table_image.py          # 延迟测试表格图片（可选，python3 + Pillow）
├── package.json            # 元信息 / scripts（零依赖）
├── .env.example            # 配置模板（不含密钥）
├── substore-bot.service    # systemd 单元
├── deploy/                 # systemd drop-in：加固 / 监听地址 / IPv4
├── docs/                   # 开发与维护记录（KB.md、MAINTENANCE.md、FEAT-*/FIX-*）
└── tests/                  # node:test 回归测试（run_all.mjs 自动发现）
```

## 🚀 快速开始

**依赖**：Node.js ≥ 20（生产 22.x）、可访问 Telegram 的网络；Sub-Store（格式转换，可选）与 mihomo（延迟测试 / 探针，可选）。

```bash
# 1) 拉代码
git clone https://github.com/haohanyu1107-dev/substore-bot.git /opt/substore-bot
cd /opt/substore-bot

# 2) 配置
cp .env.example .env
nano .env        # 至少填 BOT_TOKEN / ALLOWED_IDS / PUBLIC_BASE

# 3) 语法检查 + 前台试跑
node --check bot.mjs
node bot.mjs

# 4) systemd 常驻
sudo cp substore-bot.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/substore-bot.service.d
sudo cp deploy/*.conf /etc/systemd/system/substore-bot.service.d/
sudo systemctl daemon-reload
sudo systemctl enable --now substore-bot

# 5) 验证
curl http://127.0.0.1:8790/health
journalctl -u substore-bot -f
```

## ⚙️ 配置项（`.env`）

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `BOT_TOKEN` | ✅ | — | Telegram bot token（@BotFather） |
| `ALLOWED_IDS` | 〰️ | — | 允许使用的 chat id，逗号分隔（空 = 由授权模块管控） |
| `SUBSTORE_URL` | 〰️ | `http://127.0.0.1:8789` | Sub-Store HTTP API 地址 |
| `PUBLIC_BASE` | ✅ | — | 订阅链接公网前缀，如 `https://sub4.example.com` |
| `SHORT_BASE` | 〰️ | = `PUBLIC_BASE` | 短链 / 格式选择页公网前缀 |
| `PORT` | 〰️ | `8790` | 本机 HTTP 端口（`/health`、`/d/`、`/s/`、`/g/`、`/mini`） |
| `HOST` | 〰️ | `0.0.0.0` | 监听地址（生产 `127.0.0.1`，由 nginx 反代） |
| `DB_FILE` | 〰️ | `./bot-data.json` | 状态文件路径 |
| `RAW_DIR` | 〰️ | `./raw` | 节点正文外置目录 |
| `AUTO_FLOW_REFRESH_MINUTES` | 〰️ | `60` | 自动刷新流量 / 到期周期（分钟，`0` = 关） |
| `AGG_WARM_TOKEN` | 〰️ | — | 聚合预热接口令牌（可选） |
| `SUB_FETCH_PROXY` | 〰️ | — | 抓取订阅时使用的 HTTP 代理（可选） |
| `MIHOMO_BIN` / `MIHOMO_DIR` | 〰️ | `/opt/mihomo-core/mihomo` | 延迟测试 / 探针内核 |
| `TG_API_BASE` | 〰️ | `https://api.telegram.org` | 自建 Bot API 网关时覆盖 |

<details>
<summary>进阶 / 调优变量（均有内置默认值）</summary>

| 变量 | 说明 |
|---|---|
| `TG_NET_RETRY` | TG 网络失败重试次数（默认 2） |
| `TG_API_TIMEOUT` / `TG_FILE_TIMEOUT` | TG API / 文件下载超时（毫秒） |
| `SUB_RATE_MAX` / `MAX_BATCH_LINKS` | 订阅抓取限速 / 单次批量链接上限 |
| `PROBE_CONC` / `PROBE_TIMEOUT_MS` / `PROBE_MAX_NODES` / `PROBE_RATE_MAX` / `PROBE_RATE_TOTAL` | 延迟探测并发 / 超时 / 节点上限 / 限速 |
| `PROBE_IMG_ROWS` / `PROBE_IMG_MAX_PAGES` / `PROBE_IMG_DIR` / `PROBE_TABLE_PY` | 延迟测试图片表格 |
| `PROBE_DOH` / `DNS_ORDER` | DNS 解析方式 |
| `RAW_IN_DB` / `RAW_GC` / `RAW_NODE_CACHE_TTL_MS` / `RAW_NODE_CACHE_MAX` | 节点正文存储 / 回收 |
| `PRUNE_ORPHAN_CODES` / `DL_CACHE_TTL_MS` / `SPEED_TEST_PORT` | 孤立短码清理 / 下载缓存 / 测速端口 |
| `INSTANCE_LOCK` | 单实例锁文件路径（默认 `DB_FILE` 同目录 `.substore-bot.lock`） |
| `FETCH_HOST_ALLOW` | 额外放行的抓取主机（SSRF 白名单） |
| `TG_WEBHOOK_SECRET` | Webhook 模式密钥（如启用） |

</details>

## 🤖 命令一览（☰ 菜单）

| 命令 | 功能 | 别名 |
|---|---|---|
| `/start` | 开始使用 / 显示主菜单 | 开始、主菜单、菜单 |
| `/list` | 订阅列表（流量 / 到期） | 订阅列表、列表 |
| `/soon` | 临期订阅提醒 | 临期列表、临期提醒、临期、到期 |
| `/agg` | 聚合订阅链接 | 聚合链接、聚合订阅、聚合 |
| `/r` | 刷新流量 | 更新订阅、刷新流量、刷新、更新所有 |
| `/nodes` | 单节点合集 | 自建合集、合集、单节点合集 |
| `/ad` | 去广告（lite / full / off） | 去广告、广告过滤、adblock |
| `/lock` | 订阅防盗用（UA / IP 绑定） | 订阅安全、防盗用、安全 |
| `/auth` | 授权管理（谁能用这个 bot） | 授权管理、授权、用户管理、白名单 |
| `/undo` | 撤销删除（回收站） | 撤销删除、回收站、恢复删除 |
| `/route` | 分流规则开关 | 分流规则、分流、规则分流、routing |
| `/formats` | 全部可用格式 | 格式列表、格式、全部格式 |
| `/speed` | 延迟测试 | 延迟测试、节点延迟测试 |
| `/token` | 重置访问令牌 | 重置令牌 |
| `/rule` | 订阅筛选与分流规则 | 订阅筛选 |
| `/ai` | 识别 AI API 地址与 Key | ai测试、识别ai、ai识别、ai接口测试、apikey识别、人工智能 |
| `/help` | 使用帮助 | 帮助、帮助菜单、使用帮助 |

**常驻键盘**（`resize_keyboard`，每行两列）：

```
[📦 订阅列表] [🟠 临期列表]
[📦 聚合订阅] [🔄 更新所有]
[♻️ 撤销删除] [🧩 单节点合集]
[🔑 重置令牌] [🛡 去广告]
[🚦 分流规则] [🧩 格式列表]
[📶 延迟测试] [🔐 订阅安全]
[👥 授权管理] [❓ 帮助菜单]
```

## 🧪 AI API 识别（`/ai`）

- 直接发送「API 地址 + Key」，或粘贴 `.env` 片段 / JSON / `curl` 命令 / 多行文本，机器人会自动识别并探测 OpenAI 兼容接口的 `/models`。
- 支持的 Key 前缀会自动推断服务地址（`sk-` → OpenAI、`sk-ant-` → Anthropic、`AIza` → Gemini、`sk-or-v1-` → OpenRouter、`gsk_` → Groq、`pplx-` → Perplexity 等）。
- 结果用 **Rich Message 表格** 展示：接口可用性（接口地址 / 可用性 / HTTP / 耗时 / 说明）+ 模型清单（模型 / 可用性 / 来源接口）；发送失败时自动回退为纯文本。
- Key 永不回显；跨行「Key 一行 + 裸域名一行」也能配对。

## 🌐 HTTP 端点

| 路径 | 说明 |
|---|---|
| `/health` | 健康检查 + 运行快照（只读，不做业务动作） |
| `/d/{code}/{target}` | 订阅下发：按 `target` 客户端格式转换并补齐配置结构 / 响应头 |
| `/s/{code}` | 短链跳转 / 格式选择 |
| `/g/{code}` | 格式选择页（浏览器打开是页面，客户端直接下载） |
| `/collect/…` | 单节点合集下发 |
| `/mini`、`/mini/api/subscriptions` | 迷你 Web 面板（Telegram WebApp `initData` 校验） |
| `/adrules/…` | 去广告规则集本机代理 |
| `/diag/flow` | 本机诊断（仅回环地址） |

## 🗄 数据存储

- `bot-data.json`：`users`（cid → 订阅数组）、`shorts`、`codes`、`index`、`speed`、`adblock`、`routing`、`access`、`auth`、`cnjobs` / `cnres`、`trash`、`nodeFilters`、`nodeExclude`、`exitCC` 等。
- `raw/`：订阅节点正文外置（`RAW_DIR`），JSON 内只留索引与元数据。
- `.substore-bot.lock`：单实例锁（`INSTANCE_LOCK` 可覆盖；`BOT_TEST=1` 时跳过）。

## 🧠 设计要点

1. **零依赖**：仅用 Node 内置模块（`node:http` / `node:fs` / `node:crypto` / `node:child_process` …），部署只拷贝文件即可。
2. **SSRF 防护**：所有外发抓取走 `guardedFetchText` —— 逐跳 DNS 解析 + 私有网段拦截 + 手动跟随重定向（≤6 跳）+ 响应体上限；`BOT_TEST=1` 时放行回环供本地测试。
3. **单实例锁**：启动时写入 pid，避免两个进程轮询同一 Bot Token 导致 `getUpdates 409`。
4. **节点正文外置**：`raw/` + 内存缓存（TTL / 上限），控制 JSON 体积。
5. **Rich 消息降级**：`sendRichMessage` / `editMessageText(rich_message)` 失败自动回退普通 HTML 文本。
6. **AI Key 脱敏**：任何输出与日志都不回显完整 Key。
7. **失败保留**：刷新在 403 / 429 / 超时场景保留旧流量与到期数据。

## 🧪 测试

测试位于 `tests/`（`node:test`，每个文件独立进程；`run_all.mjs` 自动发现 `tests/*.mjs`）：

```bash
node tests/run_all.mjs                 # 全量（单个 180s 超时）
node tests/test_detail_card.mjs        # 单个
node tests/test_ai_probe.mjs           # AI 识别 / Rich 表格 / 端到端（本地 http 桩）
```

- 测试默认使用临时目录与桩数据，不触碰生产 `bot-data.json`；`BOT_TEST=1` 跳过单实例锁并放行 `127.0.0.1` 抓取。
- 少数测试直接 `import('../bot.mjs')` 且不设 `BOT_TEST`，生产服务运行时会被单实例锁拦下（报「另一个实例正在运行」）—— 停服务或在隔离副本里跑。

## 🛠 运维

```bash
systemctl restart substore-bot      # 重启
systemctl status substore-bot
journalctl -u substore-bot -f       # 日志
# 备份：bot-data.json + raw/ 整目录
# 回滚：git checkout <commit> -- bot.mjs && systemctl restart substore-bot
```

## 📄 License

[MIT](LICENSE) © 2026 haohan
