# @haohan_subbot 修复知识库（KB）

> **★★ 铁律：先查 KB，再修护。重复修 = 事故。**
> 任何修复/变更前：① 本文搜症状关键词 → ② 命中案例先对照复现 → ③ 修复后按 §5 清单执行 → ④ 回填 KB。
> 快速查询：`grep -n "关键词" /var/minis/shared/substore-bot/KB.md`
> 本项目 AI 操作规约：`AGENTS.md`（同目录）

---

## §1 症状速查表（用户描述 → 排查入口）

| 用户说…… | 大概率根因域 | 先跑什么 | 参考案例 |
|---|---|---|---|
| 「导入后获取不了 / 0 节点 / 客户端报错」 | 配置被内核拒绝（语法/schema） | `mihomo -t` / `sing-box check`（见 §5 工具） | C-01 C-02 C-12 |
| 「订阅没流量/到期信息（⚪ 无信息）」 | fetchFlow 抓取缺陷 | `curl 'http://127.0.0.1:8790/diag/flow?url=...'` | C-03 |
| 「手动设了流量还是 `[? GB]` / 详情『剩余 未知』」 | Python bot 只设总量未写 `manual_used` → `remain_traffic_gb=None` | 查生产库 `SELECT manual_total,manual_used,traffic_used FROM subscriptions WHERE name LIKE '%名%'`；见 PY-38 展示层兜底 | `knowledge/projects/vps-subs-bot.md` PY-38 |
| 「拿不到节点，请先跑一次 ⚡ 延迟测试」 | 本地导入/合集订阅（url 为空）节点源漏接 | `collectEntryNodes` 是否覆盖 local | C-30 |
| 「查入口/出口报错 / 探测配置被内核拒绝 / 点了没反应」 | 探测配置 proxy 重名（mihomo 拒载整份） | `mihomo -t -f /opt/mihomo-core/probe/probe.yaml` 看 `duplicate name`；`grep '^  - {name:' … \| sort \| uniq -c` | **C-35 / SB-56** |
| 「NekoBox / Clash 导入后 0 节点」 | Clash 系 YAML 结构/quotes/重名 | python yaml 解析 + 重名检查 + badBreak grep | C-02 C-12 |
| 「sings-box / SFA / Anywhere 用不了」 | sing-box schema（transport/tag/tls/geoip） | `sing-box check -c x.json` | C-12 |
| 「节点连不上 / 时好时坏」 | reality 公钥丢失 / hy2 混淆 / 参数丢失 | dump 节点出站字段对照 | C-12 |
| 「智能适配/短链导入失败，浏览器能开」 | `/s/{code}` UA 感知缺失（客户端拉到 HTML） | 客户端 UA curl `/s/{code}` 看是否 302 | C-20 |
| 「打开短链页面后节点信息看不到了 / 链接不存在」 | **先查短码是否已被 `delok` 删除**：用户主动删订阅会连同 `DB.codes` 一起移除，`/g/` 与 `/s/` 同时 404「链接不存在」，页面里自然没有节点信息；回收站 `DB.trash` 保留 30 天，bot 发 `/undo` 可还原订阅+原短码+Sub-Store 注册。排查顺序：① `journalctl -u substore-bot --since … | grep delok`；② `node -e "…require('bot-data.json').codes?.[code]"`；③ `DB.trash` 快照里 `sub.flow.raw` 通常还在（含节点正文）。**别一上来 diff 网页渲染代码**——换链/证据这类改动只碰回调与详情页按钮，`renderInfoPage` / `flowCardHtml` / `renderNodeFragment` / `/g/` 路由不受影响。另：主域 `haohannb.cc.cd` 的 `/s/` 落 Python 8787，Node 短码要用 `sub4.haohannb.cc.cd/s/` 或 `haohannb.cc.cd/g/`（SB-20 历史设计，非故障） | 2026-11-10 实例 |
| 「点更新订阅后流量/到期变空了」 | 按钮刷新绕过 `mergeFlowMetadata` 失败保留 | 比对 `/r` 与 `lf:list:refresh` 是否同走 `refreshFlowEntry` | C-21 |
| 「更新订阅只有文字，没有结果文件」 | Node 侧缺 `sendUpdateReportFiles`（Python 早有） | `grep -c sendUpdateReportFiles bot.mjs` 应为 4 | C-21 |
| 「bot 测速有延迟 / 导入后存活率极低」 | LA 测速 ≠ 国内可用（数据面阻断不可见） | 点「🇨🇳 中国侧复测」手机网络实测 | C-17 NW-08 |
| 「点按钮报错 / 订阅被改名」 | 等待输入状态机 | sandbox 复现（脚本模式见 C-04） | C-04 |
| 「聚合里有奇怪节点 / 数量不对」 | 去重/占位/临时节点管线 | `dedupeClashProxies` 对账 | C-06 C-09 |
| 「自建合集去重吗 / 合集会不会重复」 | 合集入库 uriKey + 聚合输出层语义指纹 | `tests/verify_bundle_dedupe.mjs`（20 用例） | C-13 |
| 「自建合集没有测速/更新按钮」 | 合集面板按钮缺失 | `tests/test_bundle_buttons.mjs`（16 用例） | C-14 |
| 「删错了 / 误删订阅想找回」 | 回收站（撤销删除） | `tests/e2e_undo.mjs` + 「♻️ 撤销删除」按钮 | C-15 |
| 「某客户端格式坏了（Shadowrocket/Egern/…）」 | 格式 renderer 路径错 | 按族校验（§2 步骤 3） | C-06 |
| 「订阅不更新 / 域名不通」 | 网络侧（Argo/SNI 封锁） | 看 memory 9-25 + VPS 网络档 | 网络档 |
| 「bot 不回消息」 | 服务/进程/409 抢 token | `systemctl is-active substore-bot` | C-10 |
| 「手机返回不能先收起键盘」 | Reply Keyboard 使用了强制常驻参数，或客户端仍缓存旧键盘 | 检查 `MAIN_KEYBOARD` 是否只保留 `resize_keyboard: true`；重新发送 `/start` 刷新键盘 | C-30 |
| **「这个 bot 不能拉订阅，另一个 bot 可以」/「订阅无可用的节点，已自动丢弃 / 内容全为占位通知」** | **Node 侧按 UA 分流的双缺口**：① `fetchWithUaRotation` 占位守卫只有注释/变量、首个 2xx 即 return（且 `flowRetriable` 让主 UA 占位直接 return）；② 注册 Sub-Store 不带 `ua`，默认 `clash.meta` 被 403 → `/d/` 502 | 双端各实跑 `fetchFlow`/`fetch_subscription` 对比 `uaFallback` 与节点数；五 UA 实测源站；`GET /api/sub/<name>` 看有无 `ua`；跑 `tests/test_ua_placeholder_guard.mjs` + `tests/test_remote_reg_ua.mjs` | **C-34 / SB-55** |


---

## §2 通用排障流程（固定六步，不许跳）

1. **收集现场**：`DB.access`（谁在什么时候拉过什么）、`journalctl -u substore-bot`、DB 状态
2. **复现**：能 canary 就 canary（`/opt/substore-bot/canary/bot.mjs` + `buildFromSourceNodes`）；不能就本地最小复现（3-5 行输入）
3. **内核级验证**（唯一真相）：mihomo / sing-box 官方二进制 check——**能 parse ≠ 能加载**
4. **定位**：二分/dump 中间值——别猜，打印实际字段（命名/编码/引号 90% 是元凶）
5. **修复 + 回归**：先写失败用例 → 修 → 全绿；新测试固化进 `tests/` 并注册 `run_all.sh`
6. **部署 + 存档 + 回填**：备份（bak-before-*）→ 部署 → 线上复测 → 快照/文档/MD5 → **KB 回填** → memory

---

## §3 修复案例库（新 → 旧）

### C-34 ★ SB-55：Node bot 拉不回按 UA 分流的订阅 + 丢弃的订阅拉回（2026-11-11）

- **现象**：Node bot 回执「订阅无可用的节点，已自动丢弃 / 内容全为占位通知」，同链接 Python bot 有 60 真节点。链接 `dasho.xn--cp3a08l.com/.../0fa9b19d…`（赔钱机场）。
- **根因 1**：`fetchWithUaRotation` 声明 `phCandidate` 但从未使用，首个 2xx 即 return；源站 `clash.meta` 403 CF、`ClashforWindows` 200 全占位、`clash-verge` 200 真节点 → 停在第二个。`flowRetriable` 又让主 UA 占位直接 return（第二落点）。
- **根因 2**（修完 1 才暴露）：注册 Sub-Store 不带 `ua`，其默认 `clash.meta/v1.19.31` 拉源站 403 → `/download` 500 → bot `/d/` 502。
- **修法**：`flowPlaceholderOnly()` + 轮询里全占位存候选继续换 UA + 循环末兜底；`flowRetriable` 认占位可重试；`remoteRegPayload()` 把 `flow.uaFallback || flow.ua` 写进注册，`addSub`/`restoreSubInStore` 两处 POST 都用它。
- **拉回**：两轮。① 单条：停服 → `BOT_TEST=1` 真实模块 `addSub()` 写生产库（不抢 token/不并发写）→ 启服。52→53 条，`tg8599860611-sdszbc`「赔钱机场」62 节点 4.9TB 2027-04-01，短码 `blkW_Ic4`。② 批量（用户「已删除的你重新拉取一下」）：回收站 50 条 + 3 条历史链接只读重抓诊断 → **13 条能拉到真节点**，逐条重新 `fetchFlow`（非旧快照）并保留原名/原标题/原短码、带 UA 幂等重注册 → **53→66 条、回收站 50→38、13/13 短链 200**；失效 38 条保留回收站。详见 `FIX-ua-placeholder-guard-20261111.md §7`。
- **回归**：新 `test_ua_placeholder_guard.mjs` 17/17、`test_remote_reg_ua.mjs` 9/9（均注册进 `run_all.sh`）；`test_add_validation.mjs` 26 项；全量存量失败项与基线逐行一致。`/d/blkW_Ic4/ClashMeta` 200 39799B / 73 proxies。
- **持久性**：`DELETE /api/sub/<name>` 后 `restoreSubInStore` 自动带 `ua` 重建；重启后 DB/短码/UA/短链全保持。
- 全文：`substore-bot/FIX-ua-placeholder-guard-20261111.md` · INDEX SB-55 / 警示 #29。

### C-31 ★ 列表「跳转页」输入无效 + 「更新所有」长时间无反馈（2026-11-08）

**症状**：点「🔢 跳转页」回 `33` 没反应；点「🔄 更新所有」几分钟没有任何提示。

**取证**：`journalctl -u substore-bot` 显示 `msg:🔄 更新所有` 之后两分多钟零日志，`msg:33` 也没有触发列表渲染。

**根因**：跳转分支只改文案未登记状态，回数字被当作非法订阅链接丢弃；`/r` 抓取完成后串行上传 3 个报告文件，单次 60s 上限且无重试。

**修法**：`pendingListJump[cid]` 等待状态（60 秒有效），`sendUpdateReportFiles` 失败重试一次，`cbListAction` 的 `np`/`lp` 对空 `q.id` 跳过 `answerCallbackQuery`。

**验证**：`tests/test_jump_fix.mjs` 15/15；线上 MD5 `182522227cce6e1b7565ed82f2d0ffdd`。

### C-32 核验 11-08 18:18/18:21 那轮「占位守卫 + 链接域名」修复是否生效（2026-11-08 20:00）

**关键坑**：`/opt/subs-bot/convert.py` 19:06 改完后**没有重启**，进程仍是 18:58:22 启动的旧实例，改动一直没加载。改完必须 `systemctl restart subs-bot` 并核对 `ps -o lstart` 的启动时间晚于文件 mtime。

**实测（python 侧 25 条，真实抓取路径）**：成功 21 / 空 0 / 失败 4，全占位订阅 0 条。
- 失败 4 条：#39 #52 良心云、#53 紅葉 八种 UA 全是 403（IP 级拒绝）；#51 赔钱机场 换 UA 后正文是 `token is error`，令牌真死。
- 403 轮询已生效：`clash.meta` 被 CF 挑战 → `ClashforWindows/0.19.23` 回 1 条占位 → `clash-verge/v2.5.8` 回真实 33/22 条，#40 一分机场、#41 吹雪云 能读到就是守卫+轮询的功劳。
- 先到先得策略下 #40 #41 的首个响应正好是全占位，守卫确实在拦。

**实测（node 侧 49 条）**：正常 45 / 疑似失效 3 / 待检查 1 / 可自动删除 **0 条**。`liangxin.xyz` 两条被判「被 CDN 人机验证拦截（不是订阅失效）」`hard=false`，不会进一键删除，这是正确行为。节点数为 0 的订阅 0 条。

### C-33 「更新订阅」两步确认 + 更新完固定出删除按钮（2026-11-08）

**症状**：点「🔄 更新订阅」直接开刷，没有确认；更新完不出删除按钮。

**根因**：`refresh` 分支无确认环节；收尾只在 `deletableGroups` 非空时才给按钮。

**修法**：`refresh`→确认页（新增 `refreshConfirmPayload`），`refreshdo`→执行，收尾固定给「🗑 删除 N 条 / 🔄 暂不处理」；`/r` 与「更新所有」同步；`delfailed` 无可删项改为友好提示。

**坑**：`checkedAt` 存毫秒，`date()` 吃秒级，直接套用会算出公元 58824 年，确认页单独用 `new Date(ms)` 格式化。

**验证**：`tests/test_confirm.mjs` 10/10；端到端起 `tests/fake_tg.mjs` 假 Telegram 服务 + `TG_API_BASE` 覆盖，抓出站请求逐条核对确认页、进度、收尾按钮。

全文：`FIX-confirm-update-20261108.md`



**关键坑**：`/opt/subs-bot/convert.py` 19:06 改完后**没有重启**，进程仍是 18:58:22 启动的旧实例，改动一直没加载。改完必须 `systemctl restart subs-bot` 并核对 `ps -o lstart` 的启动时间晚于文件 mtime。

**实测（python 侧 25 条，真实抓取路径）**：成功 21 / 空 0 / 失败 4，全占位订阅 0 条。
- 失败 4 条：#39 #52 良心云、#53 紅葉 八种 UA 全是 403（IP 级拒绝）；#51 赔钱机场 换 UA 后正文是 `token is error`，令牌真死。
- 403 轮询已生效：`clash.meta` 被 CF 挑战 → `ClashforWindows/0.19.23` 回 1 条占位 → `clash-verge/v2.5.8` 回真实 33/22 条，#40 一分机场、#41 吹雪云 能读到就是守卫+轮询的功劳。
- 先到先得策略下 #40 #41 的首个响应正好是全占位，守卫确实在拦。

**实测（node 侧 49 条）**：正常 45 / 疑似失效 3 / 待检查 1 / 可自动删除 **0 条**。`liangxin.xyz` 两条被判「被 CDN 人机验证拦截（不是订阅失效）」`hard=false`，不会进一键删除，这是正确行为。节点数为 0 的订阅 0 条。

全文：`FIX-jump-update-20261108.md`

### C-35 ★ 查入口/出口被「duplicate name」拒载（2026-11-12）
- 症状：延迟测试正常（170 节点），点「🔍 查入口/出口」后日志戛然而止、查询报错查不了；用户说「还是有报错」（与 11-07 C-30 不同根因）。
- 复现：`journalctl` 停在 `callback:exitprobe:qhM9mPQm`；留下的 `/opt/mihomo-core/probe/probe.yaml` 用 `mihomo -t` 实跑报 `proxy 🇮🇹 意大利 | ITA #3 is the duplicate name`。60 节点里 10 处重名（`🇮🇹 意大利 | ITA` ×7、`#1/#3/#4/#5` 各 ×2）。
- 根因：Node `runExitProbe` 把原始 `node.name` 原样写进同一份 mihomo 配置，mihomo 要求 `proxies[].name` 全局唯一，一处重名拒载整份；`runMihomoTest` 返回 false 后直接回「探测配置被内核拒绝」。Python 侧 `probe_ext.py` 早有 `dedup_names()`（**双端实现漂移**，同 §4 警示 #23 / SB-55 同族）。
- 修法：`buildProbeConfig` 前置 `uniqueProbeNames(items)`（重复加 `(2)/(3)`、预留所有原始名防撞后缀、空名兜底）+ `renameProbeYaml()` 同步改单行 YAML 的 name + 剥掉改名后悬空的 `dialer-proxy`；listener 的 `proxy` 引用与 `items[i].name` 同步，报告仍显示原名（不改 `node` 对象）。
- 坑：`renameProbeYaml` 里**不能用 `out === s` 判断「没匹配到」**——名字本来就正确时替换结果和原串相同，会重复插入 `{name: …}` 变成 YAML 双键（自测实测 `did not find expected node content`）。
- 验证：新回归 `tests/test_probe_dedup.mjs` 15/15 并纳入 `run_all.sh`；全量通过（存量失败与基线一致）；线上真实坏配置重建后 60/60 唯一名 + `mihomo -t` rc=0；部署 active / health 200 / PID 变化 + 启动晚于 mtime；本地线上 md5 `ac24171e9482eab5ff57dcf811e60261`。
- 详见 `FIX-probe-duplicate-name-20261112.md`；备份 `bot.mjs.bak-before-probe-dedup-20261112-084448`。

### C-30 ★ 本地上传订阅「延迟测试 / 入口出口」报拿不到节点（2026-11-07）
- 症状：上传 TXT 后列表显示 110 节点，点入口/出口与延迟测试都只回「⚠️ 拿不到节点，请先跑一次 ⚡ 延迟测试」。
- 根因①：`runExitProbe` 对 `url:''` 的本地订阅直接 `fetchNodes('')`，未捕获异常 → 整条回调抛错。
- 根因②：`collectEntryNodes` 只认 `bundle.nodes` / `flow.raw` / `s.url` / V2Ray 转换，本地导入四个分支全落空 → 延迟测试 0 节点。
- 修法：`collectEntryNodes` 增加「本地导入按 Sub-Store `/download/<name>/ClashMeta` 取原文」回退；`runExitProbe` 删自维护逻辑，统一走 `collectEntryNodes`。
- 验证：生产直调「鹅佬提供」110 节点 / 274ms；`node --check` 通过，服务已重启。
- 详见 `FIX-localprobe-20261107.md`；备份 `bot.mjs.bak-before-localprobe-20261107`。

### C-29 ★ Node bot 完整通读修复 3 处（2026-10-28）
把 `src/bot.mjs`（12672 行）从 A 到 E 段全量读完（此前只覆盖 B 段 3170-6010），逐条核实后只修确实有问题的 3 处。
- **① `/nf` 跨用户泄露**：`DB.nodeFilters` 回显未按 `subsOf(cid)` 过滤，多用户场景会把别人的关键词吐出来
  → 加 `.filter(([sn]) => subs.some((x) => x.name === sn))`。写入路径本已校验归属，只有回显漏。
- **② `invalidateSubCaches` 静默中断**：整个函数被**一个** try 包住，前面任一缓存表清理抛错，后面全部跳过（缓存老化）。
  → 拆成多个独立 try，单项失败不影响后续。
- **③ `/p/{code}` 探测页无限速**：新增 `PROBE_RATE_MAX`（默认 12/分钟）、`PROBE_RATE_WINDOW`、全局 120/分钟，
  与订阅下载的 `rateLimited`（`RATE_MAX` 默认 30/分钟）**互相独立**，防止共用一个计数互相挤占。
- **核实为「不是 bug」**：`dropSub` 不走回收站是注释里写明的有意设计（与合集清空走回收站不同）；
  `ROUTE_PROXY` 一类默认地址线上 `.env` 均已覆盖。
- **测试**：`tests/test_nf_scope.mjs`（反向验证：旧代码 FAIL 并打印他人关键词）、
  `tests/test_probe_rate_cache.mjs` 5 passed（旧 `/tmp/bot_prev.mjs` 断言失败）；全套回归 13+22+21+17+28+18+34 全绿。
- **坑**：`loader.mjs` 抽取 `handleMessage` 缺桩（`allowed`、`pendingManual`）→ 只切 `/nf` 片段测试；
  缓存测试按第一个 `}` 切片会被截断 → 用 `indexOf('\n}\n')` 定位。
- **部署**：线上备份 `bot.mjs.bak-before-nfscope`，md5 `f637998641341ee0d50ad916aa9282cb`，服务 active；
  线上 `sub:200`，探测页第 13 次起 429。

### C-28 ★ 两个 bot 失效判定统一 + 过期/长期 403 进一键删除（2026-10-28）
- **起因**：梳理发现两边规则相反——Python 一次 404/401/全占位就进一键删除（老王专线 404 但还有 418 节点，点删除就没了）；
  Python 失败计数存在 `subscription_refresh`（24 条只有 1 行，其余 UPDATE 无效）；Node 网络失败时
  `mergeFlowMetadata` 不保存 `errKind/errCode`，DNS/拒绝连接的「连续 N 次」判定实际走不到；
  Node 列表 🚫 用源站原始流量、体检用手动值，两处说法不一；合集占位清空后直接 `dropSub` 不进回收站。
- **统一规则**（两边常量同名）：
  - 只提示：单次 404/410、401、403、DNS/拒绝连接偶发、TLS、全占位、刚过期 <7 天、耗尽无节点
  - 确认失效可删：404/410 ×3、DNS ×2、拒绝连接 ×3、**403 ×10 且 7 天内未成功**（`HEALTH_403_*`）、
    耗尽且有节点、**过期 ≥7 天**（`HEALTH_EXPIRED_DAYS`）
  - 暂时失败永不删：429 / 5xx / 超时 / 重置
  - 自动刷新仍然不删；只有用户点按钮才删，进回收站 30 天可恢复
- **Node**：`mergeFlowMetadata` 失败分支保留 `errKind/errCode/notice/bodyHint(1KB)`；`subHealth` 加 403/过期 hard；
  `deletableGroups` 加 `expired.hard`；新增 `healthBadge(s)` 由 `subHealth` 出列表灯（替代 `flowFailBadge`，已无调用）；
  合集清空先 `pushTrash`。`tests/test_health_rules.mjs` **34/34**。生产 md5 `8418fc2b`。
- **Python**：`subscriptions` 加 `fail_streak / last_ok_at / err_kind` 三列（init 迁移）；计数统一在 `refresh_sub`
  维护（手动/批量/自动都计，删掉 auto loop 里两处重复计数）；`convert._fetch_err_text` 给网络异常加
  `[dns]/[refused]/[tls]/[timeout]/[reset]` 前缀，`fetch_err_kind()` 归类；`subscription_health_full` 返回
  `(cat, why, hard)`，`subscription_deletable` 供一键删除用；面板只列确认失效，疑似失效单独一段提示。
  `tests/test_health_rules.py` **33/33**、`tests/test_health_db_flow.py` **13/13**（生产库拷贝：迁移→计数→删除→回收站→恢复）。
  **坑**：Python 库里流量单位是 GB（Node 是字节），测试夹具别混。
- **生产核对（只读）**：Node 43 条 = 正常 42 / 暂时失败 1（饭饭云超时）/ 可删 0；
  Python 24 条 = 正常 21 / 疑似 3（老王专线 404、赔钱机场 403 ×2，计数从 1 开始重新累计）/ 可删 0。
- **备份**：`/opt/backups/20261028-health/`（bot.mjs、bot-data.json、bot.py、db.py、convert.py、subs.db）

### C-27 ★ 入口/出口改用 Telegram Rich Message 原生表格（2026-10-28）
- **用户参考图（NS Bot）的真身**：Bot API 新增 `sendRichMessage`，`rich_message.html` 里写
  `<table bordered striped>`，客户端在对话框里直接画原生表格（竖线边框 + 斑马纹，表格本身横向滑动）。
  **不是图片、不是网页、也不是 `<pre>`**。前面 C-24~C-26 绕的弯都是因为不知道这个接口。
- **接口要点**（core.telegram.org/bots/api，`#rich-message-formatting-options`）：
  `InputRichMessage` 三选一 `html / markdown / blocks`；限 32768 字符 / 500 块（每行算一块）/ 每表 20 列；
  `skip_entity_detection: true` 防止 IP、域名被识别成链接；
  `editMessageText` 支持 `rich_message`，**普通文本进度消息能原地编辑成表格**（实测通过）。
  表格单元格只能放行内格式。命名实体只支持 `&lt; &gt; &amp; &quot; &apos; &nbsp;` 等少数几个。
- **Node bot**：新增 `exitProbeRichHtml` / `sendProbeRich`；`presentExitProbe` 顺序改为
  **原生表格 → 网页 → 文本**；按钮 `mode='rich'` 给「📄 文本版」。入口表 5 列、出口表 6 列（多「判定」），
  每表最多 60 行。节点名保留国旗 emoji。`tests/test_probe_rich.mjs` **22/22**。
  备份 `bot.mjs.bak-before-richtable-20261028`，生产 md5 `b7e8ee2a…`。
- **Python bot**：ptb 21.10 没有 `send_rich_message`，用 `bot.do_api_request("sendRichMessage", api_kwargs=…)`
  直接调（实测可用）。新增 `probe_rich.py`；`patch_probe_rich.py` 在网页版之前插入原生表格分支，
  `_edit_target_message_id(edit_fn)` 从绑定方法 `__self__` 取进度消息 id。
  `tests/test_probe_rich.py` **19/19**；真实订阅 10 节点实测发送成功（2883 字符）。
  备份 `bot.py.bak-before-richtable-20261028`。
- **教训**：用户给参考截图时，先查官方 API 有没有原生能力，再考虑自己画图或做网页。

### C-26 ★ 查入口/出口改「网页表格」——Telegram 里唯一能真横向滑动的方案（2026-10-28）
- **用户三次纠正的关键认知**：`<pre>` 文本块在 Telegram 里**没有横向滚动能力**，
  超宽只会折行（列一多必然散架，调列宽躲不过）；图片会被客户端适配缩放，也不能滑动。
  **只有 HTML 容器（`overflow-x:auto`）能真正左右滑动**——所以要做网页。
- **Node bot**：新增 `/p/{code}` 路由 + `probePageHtml()`（`scrollWidth 732 > clientWidth 386`
  实测可滑动）。页面 `DB.probePages` **持久化**（不是内存 Map——HTTP 和轮询虽同进程，
  但重启后缓存要还在），30 条上限 + 30 分钟 TTL。
  `presentExitProbe` 顺序改为 **网页 → 文本表**；消息正文给统计 + 链接，由 TG 预览卡片承载。
- **Python bot**：新增 `probe_page.py`（同款页面，**国旗用 emoji 转义字面量**，浏览器原生渲染彩色）
  + aiohttp `api.router.add_get("/p/{code}", http_probe_page)`；展示顺序 **网页 → 图片 → 文本**。
- **★ nginx 分流（最容易踩的坑）**：主域 `haohannb.cc.cd` 的 `location /` 走 **Python bot(8787)**，
  `sub4.haohannb.cc.cd` 走 **Node bot(8790)**。给主域加 `/p/ → 8790` 会让 Python 的页面 404。
  正确做法：主域不加 `/p/` 规则，交给 `location /` 落到 8787；`/p/` 只在 substore.conf（sub4）下走 8790。
- **验证**：`sub4/p/Ew6vwHxW` 200/4949B（Node）；主域 `/p/py1` 404（Python 未生成时正确）；
  `/health` 200；浏览器实测两表 `scrollWidth 521/572 > 386` 可滑动；Python 真实探测 8 节点出页面 6054B。
- **备份**：Node `bot.mjs.bak-before-webprobe-20261028`、Python `bot.py.bak-before-webprobe-20261028`、
  nginx `subs-bot.conf.bak-20261028`
- **入口/出口两表独立滑动（10-28 追加）**：两张表各自一个 `.scroll` 容器，实测只滑入口表时
  出口表 `scrollLeft` 保持 0。试过首列 `position:sticky`，滑到中间会把「地区」列切成「国」「港」残字，
  **已撤掉**（两 bot 同步）。ASN 缺失统一显示 `-`（原来是 `?`）。
- **★ 附带修正**：`table_image.py` 的 emoji——NotoColorEmoji 是**点阵字体只接受 109 号字**，
  传小字号直接 `OSError: invalid pixel size`。正确做法：固定 109 渲染成透明底 RGBA 小图，
  再等比 `resize` 到 17px 用 `paste(mask)` 贴上去。

### C-25 ★ 入口/出口改「图片表格优先」（双 bot）+ emoji/字体/venv 三坑（2026-10-28）
- **用户反馈**：「可左右滑动的文本表格很不好看，能不能做成 NS Bot 那样」。
  根因：`<pre>` 等宽表格在窄屏客户端必然折行断列，**排版不可控**；参考机器人的观感只能靠出图。
- **Node bot**：`presentExitProbe` 改回**图片优先**（`sendProbeImages` → 失败回退 `sendProbeTables`）；
  `exitimage` 分支图片不可用时不再只报错，直接发文本表兜底；帮助文案同步。
  `tests/test_probe_order.mjs` 重写为图片优先契约 **12/12**（含 30 节点 → 3 页分页断言）。
- **Python bot（全新）**：新增 `probe_image.py`——复用 `/opt/substore-bot/table_image.py`
  （6 列/表头底色/自动换行），`probeImagePayload` 同款结构：入口段 + 出口段两表，
  地区列用 `{p:[[text,color]]}` 叠判定（直连绿/中转橙/失败红），12 行/页最多 5 页。
  bot.py 打 `patch_probe_image.py`：`_exit_run_and_send` 加 `bot/chat_id` 形参 → 出图成功就
  `bot.send_photo` 并编辑原消息为「表格见上图」；失败回退文本；新增 `sub:exittext` 回调切文本版。
  `tests/test_probe_image.py` **20/20**（VPS 真渲染，含 30 行 → 3 页）。
- **★ 三坑（都踩了）**：
  1. **emoji 画成 ☒**：`table_image.py` 只用一个 CJK 字体，Noto Sans CJK **不含国旗字形**。
     真 payload 由 `nodeLabel()` 剥掉国旗所以线上没事；**自造测试数据带国旗才暴露**。
  2. **地区列必须是 `{p:[[text,color]]}`**：传裸数组会让渲染器把 Python 列表字面量直接打印进图
     （截图里出现 `[['香港', '#111827'], ['直连'...]]`）。已加断言护栏。
  3. **Python bot venv 没有 Pillow**：`/opt/subs-bot/.venv` 与系统 python3 是两套环境，
     系统有 PIL 不代表 venv 有 → 渲染静默失败退文本表。`pip install pillow` 后 **PIL 13.0.0** 通过。
     教训：**给 bot 加新依赖必须装进它自己的 venv**，测试也要用 `.venv/bin/python` 跑。
- **验证**：VPS 真实渲染出图（1800×1212）6 列表头底色、判定在地区下方、无乱码无溢出；
  双 bot active；Node 生产 md5 `f5e518aa…`。
- **备份**：Node `bot.mjs.bak-before-imgfirst-20261028`；Python `bot.py.bak-before-imgfirst-20261028`

### C-24 ★ 查入口/出口移植 Python bot + 一键删除口径补全（2026-10-28）
- **需求**：① 查入口/出口功能两个 bot 都要 ② 「失效删除未完全修复」+「不能解析的订阅」
- **SB-23b 表格默认**：Node `presentExitProbe` 顺序对调——默认发**可滑动文本表格**，
  表格发送失败才回退图片版（`sendProbeTables` → `sendProbeImages`）；帮助文案同步；
  `tests/test_probe_order.mjs` **11/11**（假渲染器 PROBE_TABLE_PY + failSends/failPhoto mock）。
- **Python bot 查入口/出口（全新）**：`probe_ext.py`（VPS `/opt/subs-bot/`）移植 Node exitprobe 同款链路：
  mihomo 每节点一个 socks listener（**端口 22000+，Node 用 21000+，互不干扰**；配置目录 probe-py）+
  curl `--socks5-hostname` 查 cloudflare trace 出口 + DoH 解析入口 IP（回退系统 DNS）+ ip-api 批量富化
  （45 次/分钟限速，1.2s 间隔）+ direct/cdn/relay/家宽/落地不符分类 + 可滑动等宽表格
  （EXIT_TBL_BUDGET 3700 分段，每条 <4096）。节点 YAML 用 `_node_yaml` 1:1 flow-style（dedup_names+
  sanitize_nodes 消毒后同名对齐），复用 mihomo `/opt/mihomo-core/mihomo`。**PROBE_LOCK 全局串行**。
- **接线**：`patch_exitprobe.py` 五处——import EP / cmd_ping 前插功能块（`_EXIT_CACHE` 15min、
  `cmd_exit`、`_cb_exit_probe`）/ collect 分发前插 `sub:exit:` / 详情页按钮「🔍 查入口/出口」
  （延迟测试旁）/ 合集面板按钮 + `/exit [编号]` 命令注册。bot.py 备份 `bak-before-exitprobe-20261028-043431`。
- **测试**：`tests/test_probe_ext.py` **40/40**（CJK 等宽对齐、地区识别含两字母短码词边界、
  banner 识别、flow YAML 引号、listener 端口回填、分类统计、分段预算、行宽恒等）。
  **端到端实跑**：K佬自建 48 节点 → 探 10 → 直连 8/中转 1/失败 1/家宽 1，表格列宽全对齐。
- **Python 一键删除口径补全（用户报「未完全修复」的真身）**：`upd:delfailed` 原来只删
  `suspect`，**`drained`（流量耗尽）不进一键删除** → `patch_delfailed_align.py` 对齐 Node 口径：
  doomed = suspect + (drained and 有节点)；按钮/回执文案改「失效/耗尽」；面板 failed or drained 都出按钮。
  回收站 30 天撤销已有，无需新建。备份 `bak-before-delfailed-align-20261028-043947`。
- **数据核实**：Python bot 24 条 = valid 21 / suspect 1（老王专线 404）/ temporary 2，无 drained；
  Node bot 51 条仅 KTM Cloud 403 连败 26。「不能解析的订阅」两边当前都为零（Node 曾查 0 节点/解析失败均空）。
- **坑**：① VPS 系统 python3 无 aiohttp，一切测试/脚本走 `.venv/bin/python`；② aiohttp 原生
  socks 代理要 extra 依赖，出口查询用 curl 子进程最稳；③ scp 大文件偶发 connection closed，重试即可。
- **回滚**：Node `bot.mjs.bak-before-sb23-delfailed-20261027`；Python 两个 bak-20261028。

### C-25 ★ Clash 补全与聚合去重逐行处理，块状节点被整体破坏（2026-10-28）
- **触发**：逐行审查 Node `completeClashConfig` / `dedupeClashProxies` 时发现，两者都只处理
  `- ` 开头的行，块状写法（`- name: X` 换行缩进 `type/server/…`）的续行全部丢失。
- **四类症状（tests/t5 全部复现）**：
  1. **占位节点剔除留残骸**：只删掉 `- name: 剩余流量…` 一行，后面的 `type/server/port` 变成
     孤立映射 → YAML `bad indentation of a mapping entry`，整份配置客户端拒载；
  2. **节点成空壳**：正常块状节点补全后只剩名字行，server/port 全没了；
  3. **去重函数不认块状节点**（`node === null` 直接保留）→ 聚合订阅里重复节点一个都不清；
  4. **去重顺序反了**：先补全改名再剔除，重名计数把马上被删的那份也算上，留下的唯一节点被改名
     `A #2`，策略组引用悬空 → Clash 报 `proxy not found`。
- **修复**：新增 `clashSectionBounds` / `clashItems` / `clashItemName` / `blockKey` / `decodeYamlScalar`，
  一律按**条目**（`- ` 到下一个同级 `- `）处理；`completeClashConfig` 只改命中的那一行 name（保留缩进）、
  占位节点整条剔除；`proxyFingerprint` 抽成独立函数并把 REALITY public-key / 加密套件 / flow
  纳入指纹（原来只有 5 个字段，mlkem 变体会被误当重复删掉）；聚合调用顺序固定为
  `dedupe → complete → dedupe`。
- **顺带修掉**：
  - 拼接用 `out[0]` 依赖巧合，改为保存 `prefix`；`proxies:` 与首个节点之间换行统一补一个；
  - `head` 行过滤后丢结尾换行 → 输出 `proxies:  - {…}` 粘连；
  - 源站自带 `mode:` / `dns:` / `rules:` 时重复写顶层键 → mihomo 报 `mapping key already defined`，
    改为缺省才补、已有 `rules:` 则把 GEOIP/MATCH 合并进去；
  - 重名后缀避开已存在的名字（订阅里本来就有 `A #2`）；
  - `dup` 统计漏掉「同名」分支。
- **验证**：`tests/test_clash_items.mjs` 13/13（新增并已同步线上）；回归 `test_namequote` 22/22（修好 dup 计数）、`test_new_features` 21/21
  （主键盘早已是 14 个按钮/「🔗 聚合订阅」「🔄 更新所有」，用例断言过时已对齐）、`test_singbox_*`
  45/45、`test_formats` 46/46、`test_delfailed_targets` 18/18、`test_health_rules` 34/34。
- **线上验证（2026-10-28 15:15）**：部署后拉真实聚合短链 `mvnprb`（1.2MB）：proxies 2885，
  空节点 0、重名 0、策略组 15 组无重名、悬空引用 0、残留占位节点 0、顶层键无重复、rules 11 条；
  单订阅 `mfouhb` 151 节点、空节点 0。MD5 `f635111f91fc569871d2a638b89b940e`，
  backup `bot.mjs.bak-before-c25-20261028-150921`。

### C-23 ★ 耗尽订阅标记口径 + delfailed 按钮执行层漏改（2026-10-27）
- **用户问**：「入口现在是表格吗？失效清理怎么运作？流量耗光为何还显示未失效？」
- **排查结论**：① 入口/出口探测已改**默认图片版**（`presentExitProbe` 先 `sendProbeImages`，
  PIL 缺失/渲染失败才回退 `sendProbeTables` 可滑动文本表格，再有「🖼 图片版/📋 文本版」切换按钮）；
  ② 删除按钮**只删确认失效 + 真耗尽**（`deletableGroups`），软失败只提示不进一键删除，全走回收站可撤销；
  ③ 耗尽订阅**今天（2026-10-27 重写 subHealth）起才正确标记**——`cat:'exhausted'` + 列表 🚫 灯
  （`flowFailBadge`：ok 且 used≥total 且有节点 → 🚫 rank 0）。用户看到「耗光仍显示未失效」
  是旧版判定把耗尽混在 failed/valid 里 + 列表灯没有 🚫 档，属于已修的历史盲区，数据重刷即生效。
- **★ 顺带挖出真 bug（比问题本身严重）**：今天改动把体检/`/check` 显示层换成 `deletableGroups`
  （确认失效 hard + 真耗尽 drained.hard），但 `lf:list:delfailed` **执行层没跟上**：
  `if (!g.failed.length)` + `const delTargets = g.failed.map(...)` + **`failedDetailText(cid, targets, …)` 引用未定义的
  外层 `targets`** → 点按钮即 `ReferenceError: targets is not defined`（被 cbListAction catch 吞成
  「操作失败: targets is not defined」），**删除功能整体不可用**。
- **修复**：执行层并轨 `deletableGroups(g)`；`targets`→`delTargets`；空目标 alert 文案改「可删除」口径；
  回执改「失效/耗尽订阅」；`deletableGroups` 加入 export 供测试；新增 `tests/test_delfailed_targets.mjs`
  **18/18**（分类口径 / 只删 hard / 软失败与合集保留 / 回收站 / 空目标 alert 不崩 / 源码级护栏），注册进 run_all.sh。
- **A/B 腐化对照**：全量 6 套件失败（paging 4、update_report 3、autopurge 5、panel_auth 1、bundle_buttons 1、cn_retest 1）
  → 补丁前原版逐位复现同样失败 → **全部测试腐化，修复零回归**（腐化根因：10-25 slim 改 async 化/布局、
  10-27 重写 subHealth 未同步测试；health_detail 第一轮 10 挂为沙箱抖动，重跑自愈）。
- **验证**：`node --check` 过；生产 md5 `15e076ad…`；服务 active 无 error 日志；8790 HTTP 200；
  渲染出口 `/d/{code}/ClashMeta` 200/6467B；**生产 54 条订阅中 3 条耗尽**（无忧行 JegoVPN 300G、
  MAYING_Clash 1000G、CLOUD 2500G，均 `flow.nodes>0` → hard，刷新后正确亮 🚫）；1 条 403 连续 22 次。
- **渲染器实测**：VPS PIL 11.1.0 + `table_image.py`（9 函数）真实出图 3304B——线上走图片版而非表格回退。
- **备份**：`/opt/substore-bot/bot.mjs.bak-before-sb23-delfailed-20261027`；本地快照 `versions/bot.mjs.v20261027-sb23-delfailed`

### C-21 ★ 更新订阅文件回执 + 按钮刷新清空流量（2026-10-24）
- **需求**：两个 bot 的「更新订阅」都要回传结果文件。Python `run_update_all` 早已发
  `valid_subs.txt`/`failed_subs.txt`/`update_report.txt`；Node 侧只有文字 → 本役补齐 Node。
- **★ 顺带挖出真 bug（比需求本身严重）**：按钮 `lf:list:refresh` 的刷新循环写的是
  `const f = await fetchFlow(s.url); s.flow = f;` —— **整体覆盖**，绕开 `mergeFlowMetadata` 的失败保留。
  源站 403/429/超时 → 客户端里的**流量与到期被清空**；而命令 `/r` 走 `refreshFlowEntry` 则正常保留。
  同一功能两套实现、行为不一致，用户点按钮和发命令得到不同结果。
- **修复**：① `lf:list:refresh` 的 `mapPool` 改调 `refreshFlowEntry(s)`（与 `/r` 并轨）；
  ② 新增 `sendUpdateReportFiles(cid, valid, failed, total)`，`/r` 与 `lf:list:refresh` **两处**都调；
  ③ 文件名与 Python 对齐，便于用户两边对照。
- **关键细节**：判定有效/失效要看 **`s.flow.err`**，不能看 `flow.ok`
  —— 失败保留后 `ok` 仍是上一次的 `true`，`err` 才反映本次结果。
- **复用**：`tgCall` 检测到 `payload.document` 是 Blob 自动走 FormData multipart，无需新写上传；范例见 `cbSave`。
- **验证**：新增 `tests/test_update_report_files.mjs` **23/23**（含「403 后 total/expire 未清空 + `preserved:true`」护栏断言、
  「两处入口各发 3 个文档」、源码级「不得再直接覆盖 s.flow」）；Node 全量 **24 套件全绿**；
  线上 md5 `1c85ba38…`、生产 54 条订阅零测试污染。
- **备份**：`/opt/substore-bot/bot.mjs.bak-before-filefeedback-20261024`（md5 `acae15ae…`）

### C-21b 测试套件腐化批量清理（2026-10-24，同批）
> 跑全量才发现 7 个套件挂在**测试自身**。判定方法：把补丁前备份放回 `src/` 再跑一遍——
> 同样失败即与本次改动无关（本役 7 个全部如此）。**这个对照动作应成为固定习惯**。
- **import 写死已删除路径**：`test_detail/json/manual/pagination` 指向
  `/var/minis/workspace/nodebot-fix/bot.mjs`（早不存在）→ 改 `src/bot.mjs`
- **★ 被测函数改 async，测试没跟**：`listPagePayload` 现为 async，`test_paging`/`test_sane` 仍同步调用拿到 Promise。
  且传 `cid` 时它以 DB 为事实源（走 `reconcileUserSubs` → 打 Sub-Store），**无 mock 则结果随网络抖动**。
  已重写 `test_paging`（24 项，mock 18990 + 适配「每行 4 个编号 + 3 行功能区」现布局）
- **fixture 重复导出**：`test_panel_auth_undo` 追加 `export { trashOf, subsOf }` 与 bot.mjs 自身导出撞 → `Duplicate export`
- **护栏引入后夹具失效**：`test_singbox_schema` 夹具缺 password/uuid，SB-13 的 `requiredFieldsOk` 直接返回 null → 补齐密钥字段
- **★ mock 分支顺序**：`test_cn_retest` 里 `:18990` 宽匹配排在 `/download/` 之前，把 `dlLink` 请求吃掉
  → 快照只剩 1 个 mock 节点，存活对齐全落空（6 项失败）。**调换顺序即修复**。
  教训：**mock 分支必须「从具体到宽泛」排，按端口的宽匹配放最后**。
- **Python 侧同批**（详见 `knowledge/projects/vps-subs-bot.md` PY-16）：
  `str.strip("</code>")` 是**字符集剥离**，会吃掉短码首尾的 `c/o/d/e/</>/` 字符 → 随机短码偶发取错，
  6 次跑挂 1~2 次。**剥离固定后缀用 `removesuffix()` 或正则，永远别用 `strip("字符串")`**。

### C-21 ★ 双 bot 更新必须给文件反馈；单条刷新也不能漏（2026-10-24）
- **问题**：Python 批量 `upd:run` 已发 `valid_subs.txt/failed_subs.txt/update_report.txt`；Node 批量和列表刷新已有文件回执，但 Node 单条详情「刷新订阅」只回屏，不发文件。
- **修复**：Node `cbRefresh()` 补齐 3 个文件回执；保留旧流量/到期字段的失败护栏。
- **验证**：Node 15+16+46+12+15 全通过；Python 35+36+7+5+19+17+16 全通过；两服务 active；公网 Node `/s/` 浏览器 200、Clash UA 302，`/d/` 200；Python clash/singbox 200。
- **报告**：`dual-bot-button-audit-20261024.md`

### C-20 ★ /s/ 智能短链无 UA 感知 → 客户端导入拉到 HTML（2026-10-24）
- **症状**：用户报「链接用不了」——智能适配短链 `sub4…/s/8wrfpn` 浏览器能开，客户端导入失败
- **根因**：Node bot `/s/{code}`（无格式段）不看 UA 永远回 HTML 选择页；客户端粘这条短链拉到 24KB HTML → 解析炸。**Python bot PY-12（10-01）修过同款，Node 侧独立实现漏对齐——KB 警示 #21 跨 bot 复发第二回**
- **修复**：`/s/` 块前新增 `slWantsHtmlPicker()`（UA 判据逐词对齐 Python `_SUB_CLIENT_UA_TOKENS/_BROWSER_UA_TOKENS`，**未知/空 UA 一律直出**）；无格式段 + 非浏览器 UA → `ensureEntryBacking`+`allowed` 校验后 `302 clientLink(entry, DEFAULT_FMT)`；浏览器/Telegram 内置浏览器保持选择页；`/s/{code}/{fmt}` 与 DB.shorts 老短码不动
- **验证**：14 客户端 UA 全 302→`/d/8wrfpn/ClashMeta`，浏览器+TG 内置 200 HTML；客户端视角 `-L` 200 yaml 34523B `mihomo -t` successful；/g/ /d/ 老短码 / Python agg 回归不变
- **坑**：① **patch 脚本替换文本里复述了锚点后的活代码**（`if (p.startsWith('/s/')) {` 出现两次→大括号失衡）→ 报错在文件尾 `export {`（Unexpected token 'export'），**离真凶 1600 行**；排查=备份对照 `node --check` + 定位锚点区重复块。**patch 锚点必须唯一、替换文本绝不能复述锚点上下文的活代码**；② Node 20 对 470KB .mjs `node --check` 行号不可信
- **文档**：`FIX-slua-aware-20261024.md`（本目录）
- **影响面**：历史已发智能短链全部自动生效，无需重发

### C-19 ★ /nf 订阅节点过滤（2026-10-13，双 bot 对齐）
- **需求**：聚合残留 1 条死节点「手动节点 - 辣子鸡 hysteria2」，宿主 = 远程订阅「自用」（misub.lzjbaby.com，辣子鸡的 mSub 面板）——内容在别人面板，服务端删不了 → 做节点级过滤
- **实现**：`DB.nodeFilters[subName]=[关键词]`；聚合收集 `filterSubBundle` per-sub 剔除（bundle/flow.raw/url 三分支）+ `rawNodeFallback` 单订阅剔除（写 rawNodeCache 前）；URI 匹配三路兜底：明文 / percent-encoded / **vmess base64 解码体**（vmess 名字在 base64 里，字符串匹配必漏）；`/nf` 命令管理（订阅按 短码→标题→名称 解析），改完自动清 aggUrisCache/aggCache/rawNodeCache + warmAggregate 五格式即时重建
- **验证**：隔离实例种子规则 → 自用渲染辣子鸡 0 / 内核过；生产聚合三格式 200 + 辣子鸡 0 + mihomo -t 过 + 手机公网拉取 200
- **坑**：`persist()` 是 **500ms 防抖**——短生命周期脚本改完 DB 立即退出 = 丢写（本役 sweep3 实锤：清到 23 没落盘）。短脚本直接写文件或等 >500ms。另：vmess URI 名字在 base64 里，任何 URI 级名字匹配必须解 base64
- **文档**：`FIX-agg-inject-pinexit-20261011.md` 附录
- **Python bot 对齐（10-13）**：`cmd_nf` 注册 `/nf`，复用现有规则引擎（exclude 动作 → `subscription_rules` 表），聚合管线 `mapped_nodes_for_user → nodes_with_rules` 本来就吃规则——只补了入口 + `_AGG_CACHE` 失效。A/B/C 带轮询验证：基线 329 → 种规则 289 → 撤种 329。op 白名单防误解析；重启后首个 /agg 是 202 warming，验证必须轮询。回滚 `bot.py.bak-nf-<TS>`

### C-18 ★ 聚合裸渲染三合一：无注入 / 无固定出口 / 坏节点拒载（2026-10-11）
- **症状**：聚合（/d/mvnprb/FlClash 等）导入后 rules 只剩 `GEOIP,CN,DIRECT` + `MATCH`，0 条 REJECT；主控组默认落在 ♻️自动选择（url-test 自动切换）；聚合里 1 个 ss 缺 password → 内核拒载整份配置
- **根因**：① 聚合有专属路径（`/d/` 处理器 `kind==='agg'` 提前 return → `buildAggregateOnce → buildLocalAggregateBody`），**不经过单订阅路径的注入链**——10-04 的 requiredFieldsOk 也只挂了集合渲染，聚合 URI→YAML 本机构建是漏网点（警示 #23「修一处全路径排查」的反面教材第二回）；② `completeClashConfig` 主控组 auto-first（历史设计，违背固定出口需求）
- **修复**：`applyAggInjections`（顺序同单订阅：先分流后去广告）挂 isSingbox/isClash 两分支 · `pinnedExitNames`+`PINNED_NAME_HINTS` 固定出口排最前（select 默认选中第一项；hints=10-11 贵州移动实测存活的自建节点，与渲染 names 求交集防拒载，机场改名自动降级到名称启发式）· `requiredFieldsOk` 挂 `clashProxyFromNode`+`singboxOutboundFromNode` · `BOT_TEST=1 BOT_HTTP=1` 渲染测试逃生门。Python 侧 `convert.py to_clash` 同步固定出口
- **验证**：pinned_exits 7/7 · dedup 11/11 · repair 10/10 · 隔离实例（BOT_TEST+BOT_HTTP+独立 DB_FILE）真渲染 `mihomo -t` 成功 ×2 · 生产五格式预热全 200 · **验收矩阵**：出口 HK/Shatin 固定、baidu 200 DIRECT、google 204、umeng/cnzz `RuleSet(antiad) REJECT` 日志实锤、手机拉生产链接 200/2.2s
- **坑**：① **同文件并行 file_edit=丢失更新**（详见本库 §4 / INDEX 警示 28）；② `pkill -f` 自匹配 ssh 命令行自杀；③ 假 token 触发 getMe `process.exit(1)`、BOT_TEST 又关 listen → 必须 BOT_HTTP 逃生门才能做渲染测试；④ Python bot 聚合真路由是 `/agg/{user_id}/{kind}` 不是 /d/
- **文档**：`FIX-agg-inject-pinexit-20261011.md`（本目录）
- **实测节点存亡（10-11 贵州移动，99 候选）**：活 = HongKong-VMess 63ms · cf.haohan6.ccwu.cc-vless/trojan 229/241ms（NW-05 首次实锤）· US-HostPapa 240ms；死 = Lightsail-Tokyo 系 · Tokyo-VLESS · Vlink-Hysteria2 · 洛杉矶双主力 · OVH 系列；自建合集里的 haohannb.cc.cd 直连节点仍是死链（NW-03），待清理

### C-17 ★ 中国侧复测（cn-retest）——LA 测速不代表国内可用（2026-10-04）
- **需求**：用户报告 bot 测速「有延迟但导入客户端存活率极低」，要求做「中国侧复测」功能
- **根因**（专项实测 NW-08）：VPS(LA) 测速 59.5% vs 手机（贵州移动）20.0%；79/200 节点「bot 说活、手机实测死」，反向 0——TCP/TLS 都能过、**协议数据面在移动网络被掐**，LA 视角不可见
- **修复**：队列 + 手机侧执行器架构。bot 点「🇨🇳 中国侧复测」→ `ctl.py enqueue`（节点 YAML 原文快照）→ 手机 daemon 跑同款 mihomo 测速 → scp 回传 → 后台轮询（20s）编辑回原消息 + 导出「中国侧存活」
- **关键实现**：
  - `cnBuildJob` 用测速结果 `orig` 原文；speedCache 丢失时 `cnFetchProxyEntries` 现拉重建
  - 结果 `DB.cnres[cn_<code>]`（24h/30 条）；`DB.cnjobs.snapshot` 供重启后导出回退
  - `cnAliveEntries` 三层对齐：内存 speedCache → cnjobs.snapshot → 无
  - 轮询 `cnPollResults` 20s + `cnRunning` 防连点（10min 锁 unref）
- **验证**：单测 23/23（test_cn_retest.mjs，已注册 run_all.sh）+ 全量回归全绿 + **E2E v3 生产路径**（runSpeedFlow→cnSubmit→手机执行→回填→导出对齐）
- **坑**：E2E 必须走 `runSpeedFlow`（不是 `speedTestEntry`）才会填 speedCache；测试 mock 要覆盖 dlLink 兜底拉取
- **文档**：`shared/cn-retest/FEAT-cnretest-20261004.md`
- **修复（10-04 用户报）**：① 完成通知串台——executor 抓 token 抓错文件（Node 的 .env 排前），py 任务通知发到 @haohan_subbot。修复：executor 对 py 任务跳过、由 Python bot 自通知；② Python 侧「自动更新」未兑现——现存 message_id 原位更新。教训：**多服务共享的 helper 里「grep 取第一个」是最容易串台的模式，必须按来源显式路由**

### C-16 ★ 自建合集「🔄 更新」升级为语义去重（2026-10-03）
- **需求**：「自建合集增加刷新时自动去重功能」
- **核实**：bupdate 原先只做 Sub-Store 重同步（不去重）——入库去重是字符串级（uriKey），换名/乱序的存量重复清不掉
- **修复**：新增 `dedupeBundleNow(cid, b)`——`parseNodes` 语义解析 + `proxyIdentity` 指纹（换名/参数乱序均识别）；无法解析条目用 `raw|<url>` 判重不互伤；bupdate 流程改为**先去重 → 再同步**，报告含 `🔄 去重移除 N 条重复（X→Y）`
- **验证**：`tests/test_refresh_dedup_bundle.mjs` 15 用例 + `tests/e2e_refresh_dedup.mjs`（真实 handler 4→2）全绿；快照差异归因源站时间戳
- **文档**：`FEAT-refreshdedup-20261003.md`

### C-15 ★ 面板增加授权管理 + 撤销删除（回收站）（2026-10-01）
- **需求**：面板加「👥 授权管理」「♻️ 撤销删除」按钮
- **核实**：授权管理已有（authPanelText + /auth），只缺按钮；**撤销删除不存在**（原为硬删除）
- **修复**：
  1. MAIN_KEYBOARD 加一行（12 键）；回收站机制全套（pushTrash/trashOf/trashPanelText/restoreFromTrash，DB.trash，30 天/50 条）
  2. 删除路径改造：cbDeleteDo + /del 先入回收站；/undo 命令 + undo:list/do 回调 + 文字触发
  3. 恢复逻辑：加回列表 → 原短码复用（未占用时）→ 重建 Sub-Store 注册 → 出回收站
  4. dropSub（系统清理）不入回收站——只收录用户主动删除
- **验证**：18 用例 + E2E（删除→回收站→恢复→短码复用）全绿；快照对比差异均归因源站实时变化
- **文档**：`FEAT-authundo-20261001.md`

### C-14 ★ 自建合集「⚡ 测速 / 🔄 更新」按钮（2026-10-01）
- **问题**：用户反馈「自建合集没有单独的更新按钮与测速按钮」→ 核实属实（测速要绕主菜单，更新功能不存在）
- **修复**：`bundlePanelText` 按钮区加一行「⚡ 测速 / 🔄 更新」
  - `lf:list:bspeed` → 直接对合集跑 `runSpeedFlow`（构造 bundle entry）
  - `lf:list:bupdate` → `bundleSync()` 重同步 Sub-Store + 刷新节点数（结构漂移自愈）
  - `speedTestEntry` 合集兜底：Sub-Store 漂移时直接用本地 `b.nodes` 构造 Clash（clashYamlFromNodes）
  - `speedReportPayload` / `cleanDeadBundle` 返回键：合集 → 回合集面板（不再回主列表）
- **★ 事故记录**：测试 `test_bundle_buttons.mjs` 初次版本用生产同名 `tg8599860611-single` 跑 bupdate → **覆盖了生产 Sub-Store 合集（46 节点 → 2 测试节点）**。已恢复（本地 bot-data.json 46 节点重同步）；测试已加固（mock Sub-Store 18990 + 唯一测试名）。
- **验证**：`tests/test_bundle_buttons.mjs` 16 用例全绿；真实测速 46 节点 43 活 3 死
- **文档**：`FEAT-bundle-buttons-20261001.md`

### C-13 ★ 自建合集去重机制核实（2026-09-29）
- **问题**：用户问「自建合集有自动去重吗」→ 全面核实，建立回归防线
- **结论：有去重，三层机制**：
  1. **入库级（addSingleNodes）**：`uriKey` 去 `#fragment` + 小写归一 → 同链接重复、换备注名重复、大小写差异都能判重；`isFakeUri` 过滤占位节点（127.0.0.1/下载次数已用尽等 19 类关键词）
  2. **聚合输出级（语义指纹）**：`dedupeClashProxies` / `dedupeAggregateJson` / `dedupeAggregateUris`，`proxyIdentity` 7 元组（type/server/port/secret/network/path/tls）——参数顺序、格式差异也能兜底；sing-box 侧同时清理 selector/urltest 悬空引用
  3. **维护级**：`consolidateSmall` 小订阅并入走 addSingleNodes；`pruneBundleFakeNodes` 体检清洗占位；`cleanDeadBundle` 测速后清死节点
- **已知边界（字符串级限制，非 bug）**：① 同节点的 URI 参数顺序不同（`?a=1&b=2` vs `?b=2&a=1`）入库**不判重**，聚合输出层语义指纹可兜底；② vmess base64 换 `ps` 名入库不判重（整串比较），输出层兜底
- **验证**：`tests/verify_bundle_dedupe.mjs` 20 用例全绿（复制 bot.mjs + 追加导出 + 隔离 DB，不碰生产）；生产数据快照 47 节点 0 重复
- **顺手修复（历史遗留）**：`src/bot.mjs` 落后 route-geoip-cn 补丁 → 已同步；3 个测试未跟上 listPayload async 化 / 键盘 10 键改版 → 已修，run_all.sh 全绿
- **动过的文件**：`bot.mjs`（未改，仅核实）/ `src/bot.mjs`（同步）/ `tests/{verify_bundle_dedupe,test_new_features,verify_msgs,test_auth}.mjs` / `tests/run_all.sh`（注册新测试）

### C-12 ★ sing-box 家族 10 项全修（2026-09-28）
- **症状**：SFA/Anywhere/电脑 sing-box 导入全挂（内核 fatal 五种）；reality 节点连不上；hy2/tuic 参数丢失
- **根因**：本地渲染路径 10 个 schema 缺陷（tag 重名 / `transport:'tcp'` / xhttp / `ss` 类型名 / TLS 策略 / obfs / geoip 1.12 / reality 解析丢失+uTLS / tuic `%3A`）
- **修复**：`uniqueSingboxTags`、`SB_TRANSPORT_OK`、`SB_TYPE`、`TLS_PROTOS/TLS_REQUIRED`、uTLS 补全、`route-geoip-cn`、JSON 行嵌套展开、uuid 消毒（详见文档）
- **复现**：canary `buildFromSourceNodes(DB.codes['8wrfpn'],'sing-box')` → `sing-box check`
- **文档**：`FIX-singbox-batch-20260928.md`

### C-11 ★ Clash 重名改名 YAML 损坏（2026-09-28）
- **症状**：NekoBox 拉订阅「获取不了」（HTTP 200 拉到但解析失败；40 秒重试 5 次）
- **根因**：`completeClashConfig` 重名加 `#N` 时——提取带引号 + `\s*` 回溯让 `(?!["'])` 失效 → 写出 `name:"X" #2`（`#` 成 YAML 注释断行）
- **修复**：`flowEntryName`/`flowRewriteName`（安全提取+JSON.stringify 写回）；块式行老 bug（`- ` 前缀）；`$` 展开防护
- **复现**：3 行重名 `completeClashConfig` → mihomo -t
- **文档**：`FIX-namequote-20260928.md`

### C-10 fetchFlow 无信息 + 等待输入吞按钮（2026-09-27）
- **症状**：列表部分条目「⚪ 无信息」；点「📅 设置到期」后按键盘按钮报错/被改名
- **根因**：正文扫描窗口 6KB 太小 / `hasInfo` 误判 / 204 文案；pending 状态未排除菜单消息
- **修复**：窗口 200KB + 自定义头扩展 + `menuTextNorm`/`MENU_TEXT_RE`
- **复现**：`/diag/flow`；`scripts/repro_menu_pending_20260927.mjs`
- **文档**：`FIX-fetchflow-20260927.md`（含三批补丁 + 删除废订阅 SOP）

### C-09 全客户端转换校验（2026-09-26）
- **症状**：多客户端导入 0 节点/拒绝加载
- **根因**：① Clash 系去重删节点后 proxy-groups 悬空引用（mihomo fatal）② sing-box 重复 tag ③ sing-box 1.12 移除 `geoip`（**第一次修**）④ V2RayN 分支 302→500
- **修复**：`pruneClashGroupRefs`、tag 去重（agg 侧）、geoip→规则集（completeSingboxConfig 处）、V2RayN 归 V2Ray
- **⚠️ 遗留**：geoip 只修了补全函数一处，**routeInjectSingbox 处漏了** → 9-28 又修一次（见 §4）
- **文档**：memory 2026-09-26

### C-06 键盘/回调/转换全量审计（2026-09-24）
- **4 个真 bug**：Shadowrocket 掉进 Clash 兜底（应 base64 URI）/ Egern `proxy_groups`→`policy_groups` 段名 / 聚合不含临时节点 / 空合集 0 字节
- **教训**：`versions/` 改完必须同步工作副本；Store.add_temp 参数顺序；CF WAF 按 UA 拦测试请求
- **文档**：memory 2026-09-24

### C-05 授权认证 申请-审批（2026-09-23）
- 双 bot 白名单写入 DB（不再环境变量）；auth_ext.py / AUTH.md / checkpoint `bot-auth-gate`
- **checkpoint**：`checkpoints/bot-auth-gate/checkpoint.md`

### C-04 安卓深链 + 结构补全（2026-09-22）
- 6 客户端 deeplink 实证（源码 AndroidManifest）；Clash DNS 段；sing-box inbounds/dns/route.final；CMFA 分组漏出（键名/标签混用）
- **文档**：`vps-subs-bot/CLIENTS_AND_GAPS.md`

### C-03 私有 type 回退（x365 实为 VLESS+Reality）（2026-09-19/21）
- Sub-Store 解析阶段丢私有 type → 所有 target 失败；抓源站原文消毒重喂
- Clash 系走 `rawClashFallback`，非 Clash 系走 `convertViaSource`

### C-02 网络侧：Argo/Reality/CDN（2026-09-25）
- 移动网络 Reality 丢包 44%、域名 SNI 被封锁 → 保留 Argo 隧道方案
- **教训**：mihomo YAML 简写成 `{MATCH, x}` 报致命错（必须块格式）；注意 QoS 不是服务问题
- **文档**：memory 2026-09-25

### C-01 功能建设期（9-19 系列 + 9-21）
- 分页/键盘/合集面板/测速/自动体检/私有 type 回退/格式分组/去广告/路由注入
- **坑集合**：substore Clash target 过滤新协议（回源 ClashMeta）/ Surfboard 需 `#!MANAGED-CONFIG` / 段落头正则必须严格 / dialer-proxy 悬空引用

---

### C-30 ★ Reply Keyboard 强制常驻导致手机返回无法先收起（2026-10-30）

- **症状**：主 Bot 的底部 Reply Keyboard 能显示，但手机第一次边缘滑动不能先收起键盘，返回行为与参考 Bot 不一致；用户要求第一次滑动收起键盘，第二次才退出 Bot 页面。
- **对照**：参考 `@haohan_chatBot` 的 `ReplyKeyboardMarkup` 只设置 `resize_keyboard=True`。Node Bot 的 `MAIN_KEYBOARD` 额外设置了 `is_persistent: true` 与 `one_time_keyboard: false`。
- **根因**：`is_persistent: true` 强制键盘常驻，破坏了客户端正常收起行为；`one_time_keyboard: false` 也没有必要。Bot 不能监听或模拟 Android 系统返回手势，客户端决定手势细节。
- **修复**：`MAIN_KEYBOARD` 删除 `is_persistent`、`one_time_keyboard`，保留 `resize_keyboard: true` 和原按钮；列表、分页继续使用内联键盘，不调用 `remove_keyboard`。
- **验证**：本地 `node --check` 通过；线上备份 `/opt/substore-bot/bot.mjs.bak-before-remove-persistent`；服务 `substore-bot` 为 `active`；`curl http://127.0.0.1:8790/health` 返回 `{"ok":true,"bot":"node-substore-bot"}`；线上 `MAIN_KEYBOARD` 仅保留 `resize_keyboard: true`。用户实机确认“这就对了嘛”。
- **回滚**：恢复线上备份 `bot.mjs.bak-before-remove-persistent`，再重启 `substore-bot`。

## §4 ★ 重复修警示录（修一类问题时，必须先做全局搜索）

> 这些坑**曾经修过一次、又在新路径复发**。修任何一条前，先全局搜，一次修净：

| 坑 | 全部落点（grep 用） | 复发记录 |
|---|---|---|
| **★ 双 bot 同机制「注释在、实现没写」/ 注册 UA 丢失** | `grep -n 'phCandidate\|flowPlaceholderOnly\|remoteRegPayload\|uaFallback' bot.mjs convert.py`；注册 POST 落点 `addSub` + `restoreSubInStore`（还有换链/合集重建路径） | **11-08 C-32 只核验 Python 侧** → 11-11 SB-55 发现 Node 侧 `phCandidate` 从未赋值、首个 2xx 即 return；补完守卫又发现注册不带 `ua` 使 `/d/` 502。教训：跨 bot 对齐必须**双端实跑同一函数**；修抓取还要验下游 Sub-Store 能否自己拉到 |
| **#N 重名去重** | `grep -n ' #\\${' bot.mjs` → clashProxyNames / completeClashConfig / egernYamlFromNodes / legacyProxyLinesFromNodes / parseNodeLines / uniqueSingboxTags / dedupeAggregateJson | 9-26 修 sing-box 侧 → 9-28 发现 Clash 侧 + local sing-box 侧 |
| **geoip / 规则集引用** | `grep -n 'geoip' bot.mjs` → completeSingboxConfig（DNS）、routeInjectSingbox（route）、legacy 行（Surge/QX 合法保留） | 9-26 修一处 → 9-28 又一处 |
| **★ 测试碰生产（撞名写 Sub-Store）** | 测试里的 `SUBSTORE_URL` 必须指向 mock（18990）；测试名必须带 `zzz-test` 前缀；涉及 `bundleSync`/`consolidateSmall`/`addSingleNodes` 的测试必须 mock fetch | **9-19 首次事故**（tgXXX-single 撞名 DELETE 生产合集）→ **10-01 复发**（test_bundle_buttons 的 bupdate 用 `tg8599860611-single` 撞名，覆盖生产 46 节点为 2 测试节点）。**修法**：mock fetch + 唯一测试名 + 显式 cleanup。教训：写操作测试必须双保险（名字隔离 + 网络隔离） |
| **引号/转义写回** | `grep -n 'JSON.stringify\|replace(.*"name"' bot.mjs` → flow 系 / renameProxyEntry / dedupe 系 | 9-28 两处 |
| **transport / 类型名透传** | `grep -n 'transport\|SB_TYPE'` → singboxOutboundFromNode 是唯一出口 | 9-28 一次性排查 |
| **Sub-Store 直出 vs 本机生成**（两个数据源！） | 判断依据：输出特征（`insecure:false` 等）；补全层（complete*Config）是**唯一能兜两边**的位置 | C-12 reality/uTLS |
| **测试掩盖**：改完 versions/ 或副本没同步 | 规则：改被测文件必须同步 `src/`；跑测试先确认加载哪份代码（head -2 看 import） | 9-28 差点误判 |
| **部署对象混淆**（scp 错文件/改 versions 没 cp 回） | 部署三步验证：node --check + md5 对齐 + is-active | 9-27 曾传错文件 |
| **★ 同功能双入口行为漂移**（命令 vs 按钮） | `grep -n 'fetchFlow\|refreshFlowEntry' bot.mjs` → 刷新必须只走 `refreshFlowEntry`；任何「命令能做、按钮也能做」的功能都要对账两条路径 | **10-24 C-21**：`/r` 有失败保留护栏，按钮 `lf:list:refresh` 直接覆盖 `s.flow` → 403 清空用户流量/到期 |
| **★ 探测/测速临时配置 proxy 重名** | `grep -n 'buildProbeConfig\|dedup_names\|name:' bot.mjs probe_ext.py` → Node `runExitProbe→buildProbeConfig`、Python `probe_ext.run_exit_probe→dedup_names`、以及 `completeClashConfig` 等所有「多节点合并成一份内核配置」的落点 | **11-12 C-35**：Python 早有 `dedup_names()`，Node 探测配置漏做 → 订阅 60 节点 10 处重名，`mihomo -t` 报 `duplicate name` 拒载整份，入口/出口查询中断。教训：**同一份功能双端都有时，先看另一端有没有护栏**；改名前同步所有引用（listener `proxy`、结果 map key、dialer-proxy），且改名函数不能用 `out===s` 判未匹配 |
| **跨 bot 功能未对齐**（Python 有、Node 没有） | 新需求先 `grep` 另一个 bot 是否已实现，直接对齐文件名/字段/语义 | 10-01 PY-12 短链直出 → 10-24 C-20 Node 才补；更新回执文件 Python 早有 → 10-24 C-21 Node 才补。**同一需求平均滞后 3 周，已是第三回** |
| **Reply Keyboard 常驻参数误用** | 对照 Bot 的键盘参数时，只允许参考实现明确存在的字段；`is_persistent: true` 会阻止用户期待的自然收起行为。先搜 `is_persistent\|one_time_keyboard\|remove_keyboard`，再做实机验证 | C-30（10-30）：反复把客户端返回手势误判成 Bot 回调，最终按参考 Bot 只保留 `resize_keyboard: true` 后实机恢复正常 |

**修一类问题的标准动作**：① 上表对号 **grep 全部落点** → ② 每个落点逐一评估 → ③ 测试覆盖所有落点（参数化用例）→ ④ KB 本表补行。

---

## §5 修复后清单（每次必做，不许跳）

- [ ] **内核级校验**：Clash 系 `mihomo -t`；sing-box 系 `sing-box check`（工具位置见下）
- [ ] **回归全绿**：`sh tests/run_all.sh`（本地，注意 src/ 同步）＋ 新用例覆盖本次全部落点
- [ ] **线上复测**：部署后 curl 实测（用户真实 code / 手机网络抽样）
- [ ] **备份 + 快照**：`bot.mjs.bak-before-<topic>-<date>` + `versions/bot.mjs.v<date>-<topic>`
- [ ] **MD5 对齐**：本地 = 线上
- [ ] **文档**：`FIX-<topic>-<date>.md`（症状/根因/复现/修复/验证/回滚）
- [ ] **KB 回填**：§1 症状表 + §3 案例 + §4 警示录（如有复发坑）
- [ ] **memory 记录**：`/var/minis/memory/YYYY-MM-DD.md`

**工具位置（VPS）**：
- mihomo：`/opt/mihomo-core/mihomo -t -d /tmp -f <file>`
- sing-box：`/tmp/sing-box-1.12.9-linux-amd64/sing-box check -c <file>`（没了就重新下 GitHub release）
- canary：`/opt/substore-bot/canary/bot.mjs`（与线上同步维护）
- 全家桶校验：`/tmp/verify_all.py` + `fetch_all.sh`（25 格式拉取+分族校验）

---

## §6 文档与资产索引

| 资产 | 位置 | 说明 |
|---|---|---|
| 修复文档 | `FIX-*.md`（本目录） | namequote / singbox-batch / fetchflow / **slua-aware（C-20）** / **filefeedback（C-21）** |
| 回归测试 | `tests/`（run_all.sh 注册） | 全量 **24 套件全绿**（10-24 核对）：namequote 22 · singbox_dedupe 17 · singbox_schema 28 · bundle_dedupe 20 · **update_report_files 23** · **paging 24（已重写）** · auth 53 · routing_node 135 … |
| 版本快照 | `versions/bot.mjs.v*` | 按主题日期 |
| 本机工作副本 | `bot.mjs`（本目录） | 与线上对齐（md5） |
| Python bot（@haohan_chatBot） | `/var/minis/shared/vps-subs-bot/` | CLIENTS_AND_GAPS.md、功能清单.md、`FIX-namededup-20260929.md`；修复史见 `knowledge/INDEX.md` PY 系列 |
| 跨 bot 通用坑 | 本文 §4 | 两边都出现过同类（Shadowrocket/引号/去重） |
| 网络侧档案 | `/var/minis/memory/2026-09-25.md` | Argo/Reality/CDN |
| 本 KB 本尊 | `/var/minis/shared/substore-bot/KB.md` | **主库在本地**；VPS 保留单份运维副本 `/opt/substore-bot/KB.md`（改后同步、MD5 对齐——唯一获准上 VPS 的知识库文件） |

---

*KB 维护：每次修复后回填（§1/§3/§4）；每季度可整理一次"已归档案例"压缩。创建于 2026-09-28。*

### 2026-10-30：导入成功回执统一使用分页按钮列表

- 症状：普通列表已经使用单列内联按钮，但添加单条链接、粘贴本地配置、上传文档成功后仍拼接 `listHead`，出现长篇正文与“取链接”。
- 修复：三处入口统一调用 `listPagePayload(list, cid, 1)`，成功提示接在 `payload.text` 前面，保留生成器的 `reply_markup`。每页 8 条，含分页、跳转页与主菜单；订阅数据和键盘收起配置不变。
- 验证：`node --check`、静态回归 `workspace/test-import-list-ui.mjs` 通过；服务 active、health 正常。本地与线上 MD5：`b306b6c5a9be6734adb80b4851f5c4dd`。未进行真实新增订阅测试，避免写入生产数据。
- 线上备份：`/opt/substore-bot/bot.mjs.bak-before-import-list-20261030`。

### 2026-10-30：补正名称/流量/到期设定成功回执的旧列表

- 用户新截图顶部为“名称已设定”，证明来自 `pendingManual` 成功分支，上次仅修导入入口，未覆盖此分支。
- 将该共用分支的 `listHead` 和单个“查看详情”按钮替换为 `listPagePayload`，保留设定成功提示；名称、流量、到期三种操作均使用分页按钮列表。
- 回归 `workspace/test-manual-list-ui.mjs` 修前失败、修后通过；导入列表静态回归继续通过。语法检查通过、服务 active、health 正常，代码 MD5 本地/线上一致：`031d6434d5a29b48aab0867ef8379d64`。
- 备份：`/opt/substore-bot/bot.mjs.bak-before-manual-list-20261030`。未执行生产重命名操作，手机效果待用户验证。其他命令错误提示仍可能使用旧文字列表，不能声称已全局替换。

### 2026-10-30：双 Bot 非订阅链接拒绝入库

Node fetchFlow原把>=20字符响应当成功；现拒绝HTML并要求parseNodes解析出具有协议、服务器、合法端口的节点。addSub验证前不注册Sub-Store，失败不写DB/短码也不删除既有注册。普通/批量链接共用此路径。26项真实HTTP测试与列表静态回归通过，双服务健康。Python侧对应PY-37已修复，不能只修其中一个。
详见FIX-validate-before-add-20261030.md。Node线上SHA256 b93802c4508237be67129cd661e82e99c3cf81cd5ea955040444e902f518cc02；备份bot.mjs.bak-before-addcheck-20261030。历史误添加记录未自动删除，结构有效不等于连通验证通过。
# C-28 ★ AnyTLS 节点拖垮整份订阅（客户端报「不支持 AnyTLS」导不进去）

**日期**：2026-11-05
**症状**：客户端导入某 bot 的订阅，提示「当前客户端不支持 AnyTLS，请更新客户端或使用备用订阅」，
整份配置无法加载；另一个 bot 的同源订阅可以正常导入。
**线上**：`/opt/substore-bot/bot.mjs`（Node，@haohan_subbot）
**备份**：`bot.mjs.bak-before-anytls-20261105-170604`、`bak-before-anytls-tlsfix-*`、
`bak-before-ss2022-*`、`bak-before-aggfix-*`

## 根因（两个独立缺陷叠加）

### ① AnyTLS 输出 `tls: false` —— 协议层错误
源订阅（qianlink 等机场）的 anytls 节点只写 `sni`，不写 `tls` 字段：

```yaml
- {name: X, type: anytls, server: edge-xxx.qianlink.link, port: 39157,
   password: ..., sni: vpn.qianlink.link}
```

`clashProxyFromNode` 里 TLS 判定是：
```js
const tls = String(node.tlsRaw || node.tls || '').toLowerCase();
base.tls = tls === 'reality' ? true : (tls === 'tls' || tls === 'true');
```
`tls` / `tlsRaw` 都是空串 → 算出 `tls: false`。**anytls 协议强制 TLS**，
客户端按明文握手必然失败。旧版 mihomo 连语法校验都不报错（照样 `test is successful`），
所以这个 bug 隐蔽性极高——内核不报错，节点全灭。

**修法**：`TLS_REQUIRED.has(type)`（anytls / tuic / hysteria / hysteria2）时强制 `tls: true`，
不被源数据空字段覆盖。sing-box 出口本来就有 `tls.enabled: true`，只有 Clash 出口漏了。

### ② Node bot 缺 anytls 隐藏开关 —— 兼容层缺失
anytls 需要 sing-box 1.12+ / 较新 mihomo。**旧内核见到 `type: anytls` 直接报
`unknown outbound type: anytls`，拒载整份配置**（SB-13 同款：一个协议不认识，整条订阅废掉）。

Python bot（@haohan_chatBot）早在 `bot.py` 实现了 `/anytls keep|hide`，
所以「另一个 bot 能导入」——那边要么设过 hide，要么内核新。
Node bot 无条件输出 anytls，这就是差异来源。

## 修复清单（Node bot）

| 位置 | 改动 |
|---|---|
| 新增 `anytlsModeOf` / `setAnytlsMode` / `isAnytlsNode` / `filterAnytls` | 按 cid 存 `DB.anytls[cid] = 'keep'\|'hide'`，仿 `adModeOf` |
| `rawNodeFallback` | 写缓存前过滤（与 `/nf` 关键词过滤并列），单条订阅路径 |
| `buildLocalAggregateBody` | 截断前过滤，**聚合走 `collectAggregateUris` 独立路径，不经过 `rawNodeFallback`** |
| `collectEntryNodes` | 展示与下发同口径，避免「网页显示 54 个、实际下发 5 个」 |
| `filterAnytls` | 同时过滤 `nodes` 与 `uris`（uris 供 base64 / V2Ray 输出），按 `server:port\|name` 对应 |

### ③ 顺带修掉：SS2022 密钥 URL 编码未解码（同属「坏节点拒载整份」）
源订阅里 `password: "k7cTPInCCWjDI9kdwLxXvA%3D%3D"`，mihomo 报
`decode key: illegal base64 data at input byte 22` 拒载整份配置。
密钥解码后是合法 16 字节，**节点本身没问题，只是没 URL 解码**。
新增 `ss2022KeyOk()` + SS 分支解码写回；解码后不是合法 base64（字符非法 / 长度非 16/32/43）的才丢弃。

## 验证

- 单测 `tests/test_anytls.mjs` **35/35**（开关默认/非法值回落、uris 同步过滤、
  Clash 出口 `tls: true` 且无 `tls: false`、vless 不被污染、SS2022 四类密钥）
- 生产实测（`curl` + 真 mihomo 内核 `-t`）：
  - 聚合 2894 节点，anytls 243 个**全部 `tls: true`**，`tls: false` 归零
  - `mihomo -t` → `configuration file test is successful`（修复前因 SS2022 报错 rc=1）
  - `DB.anytls[cid]='hide'` 后 anytls 归零、保留 2872 节点、内核校验通过；验证后已恢复 keep

## 踩坑记录

1. **测试导入 bot.mjs 必须设 `BOT_TEST=1`**：跳过单实例锁（不用停服务），
   且 `persist` 不落盘（SB-37 教训），测试库用 `/tmp/xxx.json` 并预写
   `{"users":{},"shorts":{}}` 否则 `invalid database shape` 直接抛错。
2. **`node.port` 解析出来是字符串**（`"1"`），`Number()` 后正常，别用 `===` 比数字。
3. **`_raw` 透传有 SKIP 集合**（含 `tls` / `servername`），不会覆盖显式字段；
   覆盖发生在更早的 `if (node.tls || node.tlsRaw || node.sni)` 块——改这里才有效。
4. **聚合和单条是两条独立路径**：只改 `rawNodeFallback`，聚合订阅不生效。
5. **SS2022 密钥合法但写成 URL 编码**：别急着丢节点，先解码再判。
   hysteria2 的密码里出现 `%3D` 是密码原文（不做 base64 解码），不能动。
6. **shell 里嵌套引号计数会静默失效**：`grep -c "\"type\": \"anytls\""` 经 SSH 两层转义后
   恒为 0，误判成「节点全丢」。校验计数用外层单引号 + 内层双引号，或写脚本文件。

## 用户侧操作

客户端内核旧的话，在 bot 里关掉 anytls（Node 侧 `DB.anytls[cid]='hide'`，Python 侧 `/anytls hide`），
或者升级客户端到 sing-box 1.12+ / mihomo v1.19+。
# FIX-二维码导入导出-20261105（SB-40）

## 症状
用户问两个 bot 能否识别所有订阅格式、能否识别二维码、能否导出二维码扫码导入。

排查结论：两端原本**只认文本和文档**，图片消息（photo）完全没接，`/photo` 落到普通消息分支；
导出侧也没有任何二维码能力。VPS 上 `qrencode` 早就装了，但没有被任何代码调用（zbar 解码器当时也没装）。

## 根因
不是 bug，是功能缺失，共四处：
1. Node `handleUpdate` 只接 `document`，没有 `photo` 分支。
2. Python 只注册了 `filters.Document.ALL`，没有 photo handler。
3. 导出选页只有「复制」和「打开」两个按钮。
4. `QR_TARGETS` 硬编码 6 个格式，跟 `TARGETS` 的 24 个规范名对不上，`CMFA` / `NekoBox` 这类直接 400。

## 改动

### 新增 /opt/substore-bot/qr.mjs
- `decodeQrImage(buffer)`：调 `zbarimg` 解码，支持任意消息里嵌的图片。
- `qrPngBuffer(text)`：调 `qrencode` 生成 1-bit 单色 PNG（296×296，约 460 字节）。
- `largestPhoto(photo[])`：从 TG 的 photo 尺寸数组取最大。

两个踩坑点，写在这里省下次：
- **qrencode 不支持从 stdin 读**（`-r -` 会报 `Cannot read input file -`），必须先落临时文件再 `-r <file>`。
- 用 `execFile` 拿不到 ChildProcess 引用来关 stdin，改用 `spawn` 显式控制。

### Node bot 接入
- `handlePhoto(msg)`：下载最大尺寸图 → `decodeQrImage` → 解出的文本走 `importLocal`，标题取 caption。
- `serveQrRoute(req,res,p,url)`：
  - `GET /q/{code}` → 扫码页（直接展示默认格式二维码）
  - `GET /q/{code}/{fmt}.png` → 该格式的二维码 PNG
- `QR_ALIAS` 改为从 `TARGETS` **动态生成**，别名经 `resolveTarget` 归一化后回写规范名到链接里
  （否则 `CMFA` 小写后会拼出 `/d/x/cmfa`，虽然 `/d/` 大小写不敏感能跑，但语义不对）。

### Python bot 接入（/opt/subs-bot/bot.py）
- `qr_page_html(...)` + `serve_qr(...)`，路由 `GET /q/{code}` 和 `GET /q/{code}/{kind}.png`。
- 复用 `get_short` 取短链，格式走 `normalize_format`。
- 注意：Python 的 `short_links` 表**没有 `kind` 字段**（只有 code/user_id/target_url/created_at），
  格式只能从 URL 尾巴推，别写成 `row["kind"]`。

### 导出侧
- Node 选页每张格式卡加「二维码」按钮 → `/q/{code}/{规范名}.png`。
- Python 选页同理，样式用独立的 `.qrmodal`（选页里原本没有 `.modal` 这套样式，别照抄 Node）。

## 验证
- `node /tmp/test_anytls.mjs` 35 项、`test_qr.mjs` 12 项、`test_qrgen.mjs` 8 项、`test_qr_e2e.mjs` 9 项，全过。
- 24 个格式二维码全返回 200，zbar 回读内容与预期一致。
- 闭环验证：生成 → zbarimg 回读 → 内容逐字比对，中文内容也能还原。

## 坑：SSH 限流
短时间内高频 ssh 到 192.236.222.232 会被断（`kex_exchange_identification: read: Connection aborted`）。
等 60~120 秒自动恢复，不要连续重试，越试锁得越久。

## 能力边界（回答用户问题用）
导入通道：文本 / 文档（Clash YAML 块式+流式、sing-box JSON、Clash JSON、base64、各类 URI、
Surge 行格式、远程链接）+ **图片二维码**（本次新增）。
不是「所有格式」：二进制节点库、加密订阅、非二维码图片里的文字都识别不了。

## 备份
- `/opt/substore-bot/bot.mjs.bak-before-qr*`、`qr.mjs.bak-*`
- `/opt/subs-bot/bot.py.bak-before-qr-*`

### SB-41 — Python 侧 `/q/{code}` 仅有纯二维码，无格式切换；选页二维码弹层 JS 被当文本渲染

**日期**：2026-11-05
**文件**：`/opt/subs-bot/bot.py`
**备份**：`bot.py.bak-before-pickfix-*`
**补丁**：`/var/minis/workspace/patch_pypick.py`、`patch_pyqrpage1.py`、`patch_pyqrpage2.py`

#### 症状 1（真 bug，影响线上）
`/s/{code}` 格式选择页里，「复制」和「二维码」按钮全部点击无反应。页面源码中 `<script>` 内渲染出的是 HTML 文本。

**根因**：`_short_pick_html` 的返回串把两块脚本写进去了，但第一块以 `<script>` 开始后，第二块的 `<script>` / `</script>` 标签重复出现，形成「`<script>` → HTML → `<script>` → JS → `</script>` → JS → `</script>`」。浏览器把第一个 `<script>` 到第一个 `</script>` 之前的全部内容当脚本解析，内联 HTML 直接抛语法错误，两段 JS 一起失效。

**修复**：删掉第一块里的 `<script>`，两段 JS 合并进同一个 `<script>`；`.fqr` 点击处补 `event.stopPropagation()`，避免与 `.fcopy` 委托监听互相干扰。

#### 症状 2（功能缺失）
`/q/{code}` 只有 852 字节，一张大图 + 一句提示，不能切格式，格式只能在 URL 里手写。

**修复**：
- 新增 `QR_PAGE_CSS` 常量与重写 `_qr_page_html(title, detail, code, cur, tabs, link)`：深色主题、大图、格式 tab 胶囊、保存二维码、直接打开链接。
- tab 列表来源 `_short_format_rows()`（与 `/s/` 选页同源，共 25 项），`?t=` 切换，默认 `clash`。
- `/q/{code}/{kind}.png` 未知格式改为返回 **400 `不支持的格式：xxx`**，不再用 `normalize_format` 静默回退 clash。

#### 验证（生产，域名 haohannb.cc.cd，code 8mnXs69W）
- `/q/{code}` 852B → 3438B，25 个 tab，`?t=surge` 切换正确
- 24 种格式 PNG 全 200，zbar 识读：cmfa→`/clash`、shadowrocket→`/shadowrocket`、singbox→`/singbox`、uri→`/uri`，均正确
- 非法格式 `/q/{code}/nosuch.png` → 400
- 扫码所得链接实测可出订阅：clash 21208B / shadowrocket 12068B / singbox 30134B
- `/s/{code}` 脚本块 1 个、无泄漏文本、`.fqr` 点击 `qrmodal.show` 生效、弹层居中 340×417、二维码 296×296 已加载、`elementFromPoint` 命中 IMG
- 既有回归 35 + 12 + 8 + 9 = 64 项全过

#### 经验
- 用 f-string 拼 HTML 时，一个 `<script>` 只能有一对，出现第二对就是结构错误，别靠肉眼判断——`grep -c "<script>"` 与 `</script>` 数量对不上立刻查。
- `/s/{code}` 对非浏览器 UA 直接 302 到订阅文件，验证网页必须带手机 UA，否则拿到的是 YAML。
- Python 侧格式键名与 Node 侧不同（Python 无 CMFA/ClashMeta 独立键，统一折叠到 clash/clash），不要照搬 Node 的 `QR_ALIAS`。

### SB-42 — subs-bot 取链结果没有「打开短链」入口

**日期**：2026-11-05
**文件**：`/opt/subs-bot/bot.py`
**备份**：`bot.py.bak-before-urlbtn-*`
**补丁**：`/var/minis/workspace/patch_pyurlbtn.py`

#### 症状
`@Michael-subbot` 生成订阅链接后，结果卡片只有「📋 复制订阅链接」一个按钮。链接文本本身是短链 `https://haohannb.cc.cd/s/<code>`，但显示为 `<code>` 标签，用户看不到也点不开，更没法扫码。

#### 根因
`short_result_markup()` 只拼了 copy_text 按钮，四个取链入口（本条订阅 / 聚合订阅 / 合集 / 短链菜单）共用这一个函数，全部缺失。

#### 修复
`short_result_markup` 新增可选参数 `short_code`，有值时追加一行 URL 按钮：`🔗 打开短链`（url=short）、`📱 二维码`（url=`{PUBLIC_BASE_URL}/q/{code}`）。四个调用点补传 `short_code=code`。

#### 验证
- 键盘实测：复制 / 打开短链 / 二维码 / 返回，四个按钮 url、copy_text、callback_data 各就各位
- `https://haohannb.cc.cd/s/8mnXs69W` → 200 19739B
- `https://haohannb.cc.cd/q/8mnXs69W` → 200 3438B，25 个格式 tab

#### 经验
- `PUBLIC_BASE_URL` 不是 http(s) 开头时跳过二维码按钮，避免拼出死链。
- Telegram 内联键盘 URL 按钮必须是绝对地址，`/q/{code}` 由本 bot aiohttp 直接提供，不用走外链中转。
- Node bot 本来就有「订阅短链」入口，两端能力不对齐时先看哪边缺，别两头一起改。

### SB-43 — 订阅只导入 2 个节点：机场按 UA 版本号判定「不支持 AnyTLS」

**日期**：2026-11-05
**文件**：`/opt/subs-bot/convert.py`
**备份**：`convert.py.bak-before-ua-*`
**补丁**：`/var/minis/workspace/patch_ua.py`

#### 症状
`@Michael-subbot` 添加 `qianlink.ACE` 后显示「2 节点」，实际机场有 58 个。

#### 排查
1. 直接 `curl` 源站：
   - `clash-meta/1.18.0` → **866B**，只有一个 http 类型节点「当前客户端不支持 AnyTLS，请更新客户端或使用备用订阅」
   - `mihomo/1.18`、`FlClash/0.8.0` → 同样 866B
   - `clash.meta`、`Clash/v1.18`、`ClashMetaForAndroid/2.11`、`Mozilla/5.0` → **254439B，58 个节点**
2. `convert.py:1126` `_ua_for_url` 默认返回 `clash-meta/1.18.0` → 正好命中机场的「老客户端」判定。
3. `fetch_subscription` 的兜底只在 `_retriable_fetch_err` 命中时才换 UA，而「拿到 1 个提示节点」不算错误（`nodes` 非空直接返回），兜底永远不触发。

#### 修复
`CLASH_SUB_UA = "clash.meta"`，`_ua_for_url` 与 `fetch_subscription` 的 alt_ua 都改用它。不带版本号，机场不会判定为旧内核。`ff888.ygpy.cc.cd` 的 `curl` 例外保持不变。

#### 验证
- 直接拉取：2 → **56 节点**，traffic 0.90/137 GB、expire 1796402830 均正确
- 刷新订阅 id=66：2 → 56，`last_error=None`
- 下载 `/sub/{token}/clash`：70 个 proxy（49 anytls + 2 真实 + 5 探测 + 其余），mihomo `-t` 校验 successful
- 其余 7 条订阅新旧 UA 对比：无一条变差，`不赚钱交个朋友` 23 → 29；`饭饭云` 走 curl 例外不受影响（对 `clash.meta` 会超时，本就该避开）
- 全量 23 个测试：改动前后失败项完全相同（6 个历史遗留：test_adblock / test_autopurge / test_collect_probe / test_json_meta / test_panel_cleanup / test_routing_py），无新增失败

#### 经验
- **机场按 UA 字符串判客户端能力，版本号越小越容易被降级**。`clash-meta/1.18.0` 这种带版本号的写法风险最高，用 `clash.meta` 更稳。
- 「拿到 1 个提示节点」不算抓取失败，现有 UA 兜底不会触发。判断订阅质量时，节点数异常少（如 <3）应触发换 UA 重试。
- 机场塞的 `http` 类型探测节点（`qianlink-probe-N`，server 指向 edge 域名）会计入节点数，属正常，客户端里是信息展示。
- 改 convert.py 后要跑 `sh tests/run_all.sh`，并与旧版对照，避免把历史失败误判成新问题。

### SB-44 — substore-bot（Node）订阅只读出 2 个节点

**日期**：2026-11-05
**文件**：`/opt/substore-bot/bot.mjs`（第 28 行）
**备份**：`bot.mjs.bak-before-ua-*`
**补丁**：`/var/minis/workspace/patch_nodeua.py`

#### 症状
Node bot 导入 qianlink 订阅后只显示 2 个节点，导出订阅也没有 anytls 节点。

#### 根因
与 SB-43（Python 侧）同源。`SUB_UA = 'clash-verge/v1.7.2'` 被机场判定为旧客户端，只回 411B 的提示 YAML：
`当前客户端不支持 AnyTLS，请更新客户端或使用备用订阅`。
兜底 UA 只在「请求报错」或「超过 4 秒」时触发，拿到 1 个提示节点不算失败，所以永远不换。

#### 修复
`SUB_UA` 改为 `'clash.meta'`（不带版本号）。全文 20 处抓取点都引用这个常量，一处改全局生效。`FALLBACK_SUB_UA = 'curl/8.14.1'` 保留不动。

#### 验证
- UA 对照：`clash-verge/v1.7.2` → 315B；`clash.meta` → 251467B / 59 节点 / 51 anytls
- 导出 `/d/{code}/ClashMeta`：52 个真实节点，51 anytls，信号节点 0 残留
- 其余 8 条订阅新旧 UA 字节数完全一致；`ff888.ygpy.cc.cd` 从超时变成正常 597140B
- Node 回归 35+12+8+9 = 64 项全过

#### 注意
- 统计 anytls 数量别用 `grep "type: anytls"`，Node 导出是流式写法 `{name: "x", type: "anytls", ...}`，要匹配带引号的 `type: "anytls"`。
- bot-data.json 的结构是 `users[chatId]` 直接是订阅数组，节点数在 `s.flow.nodes`，`s.nodes` 恒为 0，别拿后者判断。
- 想直接 import bot.mjs 跑函数会撞 `bot-data.json` 锁（同一 token 只能有一个 getUpdates 消费者），改走 HTTP 路由实测。

### SB-45 — 格式选择页美化 + Python 依赖与 PTB 升级

**日期**：2026-11-06
**文件**：`/opt/subs-bot/bot.py`、`/opt/subs-bot/.venv`
**备份**：`bot.py.bak-before-pickui-*`、`requirements.lock.bak-*`

#### 一、格式选择页 `/s/{code}` 美化
重写 `_short_pick_html`，按 `_short_format_rows()` 的四个分组（安卓 / iOS / 电脑 / 通用）分组渲染：
- 每组带图标标题与计数徽标
- 卡片：首字母图标块 + 名称 + 描述，底部三按钮「打开 / 复制 / 二维码」
- 深色主题，渐变头部，胶囊标签
- 二维码走弹层（`data-qr` 属性 + `#qrmodal`），不再跳新页
- 复制按钮：HTTPS 用 `navigator.clipboard`，否则 `prompt` 兜底

**验证**：20823B，24 卡片，1 个 script 块，二维码 296×296 加载正常，深链 `clashmeta://install-config?url=...` 正确。

#### 二、Python 依赖升级
`pip-audit` 发现 certifi 已知漏洞，已升级：
certifi 2026.10.23 / multidict 7.2.1 / PyYAML 6.0.3 / aiosqlite 0.22.1 / anyio 4.16.0 / idna 3.20 / propcache 0.5.4
复查 `pip-audit`：**No known vulnerabilities found**

#### 三、python-telegram-bot 21.10 → 22.8
两步升级：21.10 → 21.11.1（验证）→ 22.8（验证）。
22.8 兼容性实测：`Bot`、`Application`、`InlineKeyboardButton.copy_text`、`LinkPreviewOptions` 均在；服务 active，日志无报错；23 个测试失败项与升级前完全一致（历史遗留 6 个）。

#### 经验
- 用 python 脚本替换函数体时，若新内容是含三引号的源码，**不要**再包一层 `'''`，直接写裸文件按行号替换。
- scp 目标目录不存在会静默失败，传 `/tmp/` 最稳妥。
- `pip install --upgrade` 时 SSH 断开会误以为失败，重连后先 `pip list` 查实际版本再决定是否重跑。

---

### FEAT 两端订阅凭据维护收尾（2026-11-09 22:xx）

- **回答「两个 bot 都做完上线了吗」**：Python 端上一轮已上线（PY-39），Node 端本轮补齐上线，两端现都 active。
- **Node 部署**：`/opt/substore-bot/bot.mjs` `a925a4a4…` → `a7bcdc15…`；备份 `.bak/bot.mjs.20261109-credentials`；`node --check` 通过；`GET 127.0.0.1:8790/health` → `{"ok":true,"bot":"node-substore-bot"}`；重启后 0 条 traceback。
- **Node 实现**：C-28 的 `s.flow.bodyHint`（1000 字符）→ `errorEvidenceKindOf()` 四类标签 → `noticeSuffixOf()` 拼进 `subHealth().why`、`noticeLineOf()` 详情页 `🔎` 行、`failedDetailText()` 报告带结论；只动展示，六态与 hard 判定不变。新增 `errorEvidenceKindOf` 与 C-28 原 `noticeKindOf()` 区分，别覆盖。
- **Node 换链**：详情页「🔄 换链接」→ `cbEditUrlAsk()` 复用 `pendingManual[cid]`（按 `entry.name` 回查，与 rename 同路径）→ `tryChangeSubUrl()`；`changeSubUrlSync()` 纯函数验节点/保留设定/清证据/重置计数，网络层 `fetchSubscription()` + `fetchFlow(force)` 失败整体回滚；`code`、短链、名称、手动值、规则、编号全保留。
- **验证**：新测试 `tests/test_credential_maintenance.mjs` RED 0/26 → GREEN 29/29（本地 v24 + 线上 v20 各一遍）；线上 health_rules 34/0 等全过；`test_keyboard_refresh` 5 失败等用备份基线同批对照逐项一致（存量）。
- **镜像同步**：shared 的 `substore-bot/bot.mjs`、`vps-subs-bot/bot.py`、`convert.py`、两端测试脚本全部对齐线上 md5（C-32 要求的「本地副本落后」坑已填）。
- 全文：`substore-bot/FEAT-editurl-evidence-20261109.md`
