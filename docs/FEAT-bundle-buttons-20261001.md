# FEAT-bundle-buttons-20261001 · 自建合集「⚡ 测速 / 🔄 更新」按钮

> @haohan_subbot（/opt/substore-bot）· 2026-10-01
> 用户需求：「自建合集怎么没有单独的更新按钮与测速按钮」→ 加上

## 功能说明

### 新增入口（📦 自建合集面板）
```
📦 自建合集面板
  [📋 节点清单] [🔗 取链接]
  [⚡ 测速]     [🔄 更新]     ← 新增
  [🧩 整合小订阅] [🗑 删除合集]
  [⬅️ 返回列表]
```

- **⚡ 测速**：直接对合集跑测速（无需绕主菜单 → 节点测速 → 从列表选）。
  结果报告：存活/不可用统计、最快节点、质量分布；
  按钮：🔄 重测 | 📤 导出存活 N 个 | 🧹 清理合集死节点 | ⬅️ 返回合集
- **🔄 更新**：重新同步合集到 Sub-Store（`bundleSync`）+ 刷新节点数。
  用途：Sub-Store 侧结构漂移/重置时一键自愈（本地节点是事实源）。

### 实现细节
| 组件 | 说明 |
|---|---|
| `lf:list:bspeed` | 构造 bundle entry（`{kind:'sub', bundle:true, ...}`）→ `runSpeedFlow` |
| `lf:list:bupdate` | `bundleSync()` + `b.ts` 刷新 + 面板重绘（含成功/失败提示） |
| `speedTestEntry` 兜底 | Sub-Store 拉不到 proxies 时，合集直接用本地 `b.nodes` 构造 Clash（`clashYamlFromNodes`） |
| `speedReportPayload` 返回键 | `entry.bundle` → 「⬅️ 返回合集」→ `lf:list:bundle`（不再回主列表） |
| `cleanDeadBundle` 返回键 | 同上 |

## ★ 事故与修复（必须记录）

### 事故：测试覆盖生产合集（历史事故复发）
- **经过**：`test_bundle_buttons.mjs` 初次版本在 VPS 上跑时，`bupdate` 测试执行真实 `bundleSync()`
  （DELETE + POST Sub-Store），而测试合集名 `tg8599860611-single` 与生产**同名** →
  **生产 Sub-Store 合集被覆盖**（46 节点 → 2 个测试节点 `node-1/node-2`）。
- **发现**：真实测速验证时发现「本地 46 节点，但测速只测 2 个」→ 顺藤摸瓜定位。
- **恢复**：本地 `bot-data.json` 的 46 节点完好 → 重同步脚本恢复（DELETE + POST）→
  `/d/8wrfpn` 输出恢复 46 节点（重启服务清 `rawNodeCache` 后）。
- **加固**（双保险）：
  1. 测试 `SUBSTORE_URL` 指向 mock `127.0.0.1:18990`（fetch 拦截，写操作绝不到生产）
  2. 测试合集名改 `zzz-test-single-<ts>`（唯一，绝不撞名）
- **同源教训**：`e2e_bundle_safe.mjs` 开头就写着「上次事故教训：测试名 tgXXX-single 与生产同名，DELETE 时删了生产合集」
  —— 本次是**同一坑的第二次复发**。已写进 KB §4 警示录。

### 加固范围
- `test_bundle_buttons.mjs`：mock + 唯一名
- `verify_bundle_dedupe.mjs`：补 mock（其 `addSingleNodes` 会调 `bundleSync`，原未隔离）

## 验证
| 项 | 结果 |
|---|---|
| `tests/test_bundle_buttons.mjs`（16 用例） | **16/16** |
| `tests/verify_bundle_dedupe.mjs`（20 用例，加固后回归） | **20/20** |
| 全量回归（run_all.sh） | **全绿** |
| 真实测速（生产数据副本） | 46 节点 · 43 活 / 3 死 · 报告按钮齐全 |
| 部署前后生产快照（6 code × 3 格式） | 15/18 逐字节一致；3 个差异 = 源站动态节点名（`TCP会话｜23→25` 时间戳，与补丁无关） |
| 生产合集恢复验证 | `/d/8wrfpn` 输出 46 节点 ✅ |

## 部署记录
- 备份：`bot.mjs.bak-before-bundlebtn-20261001`（md5 `cf462e69…`）
- 新文件 sha256：`a01faa24e8d820843c4dbbb4fc38e01a8fbcbedf05ac8f4153ec55aaa7605f81`
- 流程：`_incoming` → node --check → mv → `systemctl restart substore-bot` → active
- 回滚：`cp bot.mjs.bak-before-bundlebtn-20261001 bot.mjs && systemctl restart substore-bot`

## 设计说明
- **合集更新 = 本地→Sub-Store 单向同步**：本地 `bot-data.json` 是事实源，Sub-Store 是转换后端；
  漂移时以本地为准重建（与 `reconcileUserSubs` 的"以 Sub-Store 为事实源"策略互补——
  合集没有外部源站，本地才是权威）。
- **测速兜底同理**：合集节点在本地，Sub-Store 拉不到就直出本地，保证测速永远可用。
