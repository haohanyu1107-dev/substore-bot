# FEAT-refreshdedup-20261003 · 合集刷新时自动去重（双 bot）

> 2026-10-03 · @haohan_subbot（Node）+ @haohan_chatBot（Python）
> 用户需求：「自建合集或者单节点合集增加刷新时自动去重功能」

## 需求映射

| 用户说的 | 对应 bot | 入口 |
|---|---|---|
| 自建合集 | @haohan_subbot（Node） | 「🔄 更新」按钮升级为去重更新 |
| 单节点合集 | @haohan_chatBot（Python） | 新增「🔄 刷新去重」按钮 |

## Node 端（@haohan_subbot）

### 改动
`lf:list:bupdate`（🔄 更新）升级：
1. 新增 `dedupeBundleNow(cid, b)`：按连接指纹清理**存量重复**（保留首见）
   - 用 `parseNodes` 语义解析 + `proxyIdentity` 指纹 → 换名/参数乱序也能识别
   - 无法解析条目用 `raw|<url>` 判重，不与正常节点互伤
2. bupdate 流程：**先去重 → 再 bundleSync** → 报告含去重信息：
   `🔄 去重移除 N 条重复（X → Y）`

### 与入库去重的互补
- 入库去重（`addSingleNodes`/`uriKey`）：字符串级，防新增
- 刷新去重（`dedupeBundleNow`）：**语义级**，清存量（旧版本入库的、换名的、乱序的）

## Python 端（@haohan_chatBot）

### 改动
1. 新增 `dedupe_collect(user_id)`：按连接身份清理存量重复
   - `parse_share_link` + `node_identity` 语义判定
   - 无 server 条目 → `("raw", url)` 判重（防空身份互判）
2. 合集面板新增「🔄 刷新去重」按钮（`collect:dedup`）
   - 无重复 → 「✅ 没有发现重复节点」
   - 有重复 → 「🔄 已刷新去重：移除 N 条 · 现共 M 个」
3. 面板布局：格式选择 / 节点清单+刷新去重 / 测速清理+清空 / 主菜单

## 验证

| 项 | 结果 |
|---|---|
| Node `test_refresh_dedup_bundle.mjs`（15 用例） | **15/15** |
| Node `e2e_refresh_dedup.mjs`（真实 handler 链路：4→2） | **通过** |
| Python `test_collect_dedup_refresh.py`（17 用例） | **17/17** |
| Python 真实链路（3 变体 → 1，removed=2） | **通过** |
| 两边全量回归（Node 全绿 / Python 10 套件全绿） | **通过** |
| Python 部署前后快照（3 订阅 × 3 格式） | **9/9 逐字节一致** |
| Node 部署前后快照（5 code × 2 格式） | 8/10 一致；2 差异 = 源站分钟级时间戳（`检查｜18:15→18:16`，实测确认） |

## 部署记录
### Python（@haohan_chatBot）
- 备份：`bot.py.bak-before-refreshdedup-20261003`（e965f54b）
- 新文件：sha256 `b7e7014000bbaca708652e7fca4a3797312fe5aaca9758da129db04952a12811` → 部署后 md5 `1f2ac3a9929ad8372bc91a3555c016ed`
### Node（@haohan_subbot）
- 备份：`bot.mjs.bak-before-refreshdedup-20261003`（34abf439）
- 新文件：sha256 `76696781bf4db75ce441c9c2ec580c19d0ef4285fc7c2e7c2ea30df1f46a9ff9` → 部署后 md5 `80a41be3022a1c676b01286d30eed8b0`

回滚（两边）：
```bash
# Python
cp /opt/subs-bot/bot.py.bak-before-refreshdedup-20261003 /opt/subs-bot/bot.py && systemctl restart subs-bot
# Node
cp /opt/substore-bot/bot.mjs.bak-before-refreshdedup-20261003 /opt/substore-bot/bot.mjs && systemctl restart substore-bot
```

## 设计说明
- **保留首见**：去重后保留最早入库的条目（含其原名），用户看到的顺序不乱。
- **不误伤**：解析失败的条目按原串判重，绝不与正常节点合并。
- **幂等**：连续点击「刷新去重/更新」不会误删（第二次 0 移除）。
- **链接不变**：去重后合集短链不变，客户端无需重新导入。
