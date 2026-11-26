# FIX：坏节点拒载 + 订阅域名直连（双 bot · 2026-10-04）

> 用户报障：「聚合订阅无法导进代理，没有打开短链页面」+「自建合集也导入不了」
> 双 bot 同修：@haohan_subbot（Node）/ @haohan_chatBot（Python）

## 症状
- 聚合订阅（`mvnprb`）导入客户端后**整份配置不可用**
- 自建合集（`8wrfpn`）导入失败
- 短链页面首次打开极慢（60s+ 超时），像「打不开」

## 根因（三层，全部实测实锤）

### ① ★ 坏节点让 mihomo 拒载整份配置（主因）
聚合配置含 **2 个 ss 节点缺 `password`**（来自 `103.118.40.18` 机场）：
```
mihomo -t: level=error msg="proxy 3633: '' has unset fields: password"
           configuration file test failed
```
**一个坏节点 = 整份 3715 节点配置被内核拒绝加载。** 用户「聚合无法导入」的直接原因。

- 历史同族：9-22 修过 server/port 缺失 + 节点重名（Python `sanitize_nodes`）；
  **这次是新变种：必填字段缺失**，且 **Node 侧从无完整节点消毒器**。
- 实测 mihomo v1.19.31 必填字段：
  | 类型 | 必填 | 备注 |
  |---|---|---|
  | ss / shadowsocks | password | 缺失 → fatal |
  | trojan / trojan-go | password | 缺失 → fatal |
  | anytls | password | 缺失 → fatal |
  | vmess | uuid (+alterId+cipher) | 缺失 → fatal |
  | vless | uuid | 缺失 → fatal |
  | hy2 / tuic / socks | — | 宽容（不 fatal） |

### ② Python 侧 tuic 的 `uuid:password` 组合未拆分
14 个 tuic 节点把 password 用 `%3A`（:）组合进 uuid 字段，password 字段为空 →
节点认证失败（Node 侧有拆分逻辑，Python 侧缺失）。

### ③ 短链页面串行探测 43 条订阅（性能）
`/s/{code}` 页面要探测全部订阅协议（标「该格式用不了」），原**串行** fetch × 20s 超时
最坏 14 分钟 → 首次访问 60s+ 超时，用户体感「打不开」。

## 修复（双 bot）

### Node（/opt/substore-bot/bot.mjs）
1. **新增 `requiredFieldsOk(type, p)`**：必填字段校验，缺失即丢弃该节点。
   挂在 `clashProxyFromNode` / `singboxOutboundFromNode` 出口（覆盖全部渲染路径）。
2. **探针循环并发化**：两处「串行 for + await fetchNodes」→ `mapPool(subsForProbe, 8, ...)`。
3. 清理调试代码（7 处 DBG console.error）。

### Python（/opt/subs-bot/）
1. **convert.py 新增 `_required_fields_ok()`**，挂到 `sanitize_nodes`（唯一消毒入口）。
2. **convert.py 新增 `_fix_tuic_auth()`**：tuic 的 `uuid:password` 组合拆分（对齐 Node）。
3. **bot.py 新增 `ensure_self_direct()`**：配置类输出注入 `DOMAIN-SUFFIX,<订阅域>,DIRECT`，
   挂在 `render_nodes` 全部 return 路径（clash/singbox/surge/qx/egern）。
   防客户端 fake-ip/TUN 把订阅域名本身走代理（用户实测：短链打不开/导入失败）。

### 订阅域名直连说明
- Node 侧此前已有 `DOMAIN,<host>,DIRECT`（routeInjectClash 的规则集域名行），
  本次补充 `DOMAIN-SUFFIX`（覆盖全部子域）且独立于分流/去广告开关。
- Python 侧此前无此注入（routing_ext 的 `DOMAIN,{host}` 仅覆盖规则集域名且需分流开启）。

## 验证（全部线上实测）
| 项 | 修复前 | 修复后 |
|---|---|---|
| Node 聚合 clash mihomo 校验 | **FAIL**（unset password） | **SUCCESS** |
| Node 聚合坏节点数 | 2 | **0** |
| Python 聚合 tuic 缺 pwd | 14 | **0** |
| Python 聚合 mihomo 校验 | SUCCESS（侥幸） | **SUCCESS** |
| Node 聚合 singbox 坏节点 | 2 | **0** |
| 聚合配置 DOMAIN-SUFFIX 注入 | 无 | **有**（clash/singbox 双格式验证） |
| 短链页面首次响应 | 60s+ 超时 | ~20s（并发化）；二次 0.5s（缓存） |
| 五链路回归 | — | **5/5 通过** |

## 部署记录
| 侧 | 备份 | md5（部署后） |
|---|---|---|
| Node | `bot.mjs.bak-before-nodefix-20261004-200832` | `3ef68da02562373bb629ebf151e17c10` |
| Python bot.py | `bot.py.bak-before-fieldfix-20261004-201038` | `655424e1a8819215c91d236cfff94e5b` |
| Python convert.py | `convert.py.bak-before-fieldfix-20261004-201038` + `bak-before-tuicfix-*` | `61af11a4c4951770daad70c0a4ed8546` |

本地副本：`shared/substore-bot/bot.mjs.new-final`、`shared/vps-subs-bot/{bot,convert}.py.new-final`（md5 对齐）。

## 教训（必须记住）
1. **坏节点的杀伤半径 = 整份配置**：mihomo/sing-box 遇到必填字段缺失的节点会 fatal
   拒绝加载**整份**配置，不是跳过该节点。任何节点渲染链都必须有「必填字段校验」。
2. **同类修复要追全家族**：9-22 修了 server/port，10-04 是 password/uuid——
   节点消毒要按「协议 × 必填字段」矩阵完整覆盖（见上表）。
3. **双 bot 要同步修**：Node 有 uuid 拆分、Python 没有 → 同一批源站节点两个 bot 表现不同。
4. **串行探测 = 页面假死**：N 条订阅 × M 秒超时，必须并发化 + 收敛超时。
5. **旧的短码会死**：数据重建后旧短码（如 `b2i23c`→`2htfht`）失效，用户客户端
   里的老链接会永远 404。告知用户重新取链。

## 关联
- 前序修复：9-22 会话 `99f16546`（sanitize_nodes/dedup_names）、9-24 tuicfix、PY-12 短链直出
- 知识库：INDEX §3 SB-13 / PY-15；`projects/vps/bot-substore.md`、`projects/vps-subs-bot.md`
