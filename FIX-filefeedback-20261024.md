# FIX 更新订阅文件回执 + 按钮刷新护栏漏洞（2026-10-24）

> 对应 KB `C-21` / `C-21b`，INDEX `SB-21` / `SB-21b` / `PY-16`。

## 需求

两个订阅 bot 的「更新订阅」都要像 Python 侧那样回传结果文件。

- Python bot（`subs-bot`，8787）：`run_update_all` **早已实现** —— `send_document` 发
  `valid_subs.txt` / `failed_subs.txt` / `update_report.txt` 三件套。产品代码零改动。
- Node bot（`substore-bot`，8790）：只有文字回执 → 本役补齐。

## ★ 顺带挖出的真 bug（比需求本身严重）

按钮「🔄 更新订阅」（`lf:list:refresh`）的刷新循环写的是：

```js
const f = await fetchFlow(s.url);
s.flow = f;                      // 整体覆盖
```

**整体覆盖**，绕开了 `mergeFlowMetadata` 的失败保留逻辑。后果：

- 源站 403 / 429 / 超时时，客户端里的**流量与到期被清空**；
- 而命令 `/r` 走 `refreshFlowEntry`（内部调 `mergeFlowMetadata`）则正常保留。

同一功能两套实现、行为不一致 —— 用户点按钮和发命令得到不同结果。

## 修复

| # | 改动 | 位置 |
|---|---|---|
| ① | `lf:list:refresh` 的 `mapPool` 改调 `refreshFlowEntry(s)`，与 `/r` 并轨 | `cbListAction` 内 `action === 'refresh'` 分支 |
| ② | 新增 `sendUpdateReportFiles(cid, valid, failed, total)` | `cbSave` 之后、`cbExport` 之前 |
| ③ | `/r` 与 `lf:list:refresh` **两处**都调用 ② | 共 2 处调用点 |

文件名与字段刻意与 Python 侧对齐，方便用户两边对照。

### 关键细节

- **判定有效/失效要看 `s.flow.err`，不能看 `flow.ok`**
  —— 失败保留后 `ok` 仍是上一次的 `true`，`err` 才反映本次结果。
- `tgCall` 检测到 `payload.document` 是 `Blob` 时自动走 FormData multipart，
  无需新写上传逻辑；现成范例见 `cbSave`。

## 验证

- 新增 `tests/test_update_report_files.mjs` **23/23**：
  - 两处入口各发 3 个文档、文件名与内容统计正确；
  - 护栏断言「403 后 `total`/`expire` 未被清空 + `preserved: true`」；
  - 源码级断言「不得再直接覆盖 `s.flow`」+「两处入口都调用」。
- Node 全量 **24 套件全绿**；Python 全量 **11 套件全绿**。
- 线上 `md5 1c85ba38…`，生产 54 条订阅零测试污染，`substore-bot` / `subs-bot` 均 active。

## 回滚

```bash
cp /opt/substore-bot/bot.mjs.bak-before-filefeedback-20261024 /opt/substore-bot/bot.mjs
systemctl restart substore-bot
```

- 备份 md5：`acae15ae9832658363d99e97f2d6d33f`
- 快照：`versions/bot.mjs.v20261024-filefeedback`

---

## 附：测试套件腐化批量清理（同批）

跑全量才发现 7 个套件挂在**测试自身**而非产品代码上。
**判定方法**：把补丁前备份放回 `src/` 再跑一遍 —— 同样失败即与本次改动无关（本役 7 个全部如此）。
这个对照动作应成为固定习惯。

### Node 侧

| 套件 | 问题 | 修法 |
|---|---|---|
| `test_detail` / `json` / `manual` / `pagination` | import 写死已删除的 `/var/minis/workspace/nodebot-fix/bot.mjs` | 改指 `src/bot.mjs` |
| `test_paging` / `test_sane` | **`listPagePayload` 早已改 async**，测试仍同步调用拿到 Promise；且传 `cid` 时该函数以 DB 为事实源（走 `reconcileUserSubs` → 打 Sub-Store），**无 mock 则随网络抖动** | 补 `await`；重写 `test_paging`（24 项，mock 18990 + 适配「每行 4 个编号 + 3 行功能区」现布局） |
| `test_panel_auth_undo` | fixture 追加 `export { trashOf, subsOf }` 与 bot.mjs 自身导出撞 → `Duplicate export` | 只导出未导出的 `pushTrash` / `restoreFromTrash` |
| `test_singbox_schema` | SB-13 引入 `requiredFieldsOk` 后，旧夹具缺 password/uuid → `singboxOutboundFromNode` 返回 null | 补齐夹具密钥字段 |
| `test_cn_retest` | **mock 分支 `:18990` 宽匹配排在 `/download/` 之前**，把 `dlLink` 请求吃掉 → 快照只剩 1 个 mock 节点，存活对齐全落空（6 项失败） | 调换分支顺序 |

> ⚠️ **mock 分支必须「从具体到宽泛」排，按端口的宽匹配放最后。**

### Python 侧（PY-16）

- `test_layer3` / `e2e_collect_probe`：回退分支写死 `/opt/subs-bot`（仅部署机存在）→
  改 `HERE/ROOT` 推导仓库根 + `BOT_MODULE_PATH` 可覆盖（与已通过套件写法统一）。
- **★ `test_short_e2e` 偶发失败真因**：短码提取写的是
  `text.split("/s/")[1].split()[0].strip("</code>")`
  —— `str.strip(chars)` 是**字符集剥离**，会把短码首尾的 `<` `/` `c` `o` `d` `e` `>` 任一字符吃掉。
  短码随机，碰上以 `c`/`o`/`d`/`e` 结尾就取错 → `get_short()` 返回 None → 偶发 FAIL（实测 6 次挂 1~2 次）。
  改用 `re.search(r"/s/([A-Za-z0-9_-]+)", text).group(1)`，连跑 6 次 16/16 稳定。
  > ⚠️ **剥离固定后缀永远别用 `strip("字符串")`，要用 `removesuffix()` 或正则。**
- 另一处断言仍期望 `/agg/<TG数字ID>`，但 SEC-02 早已把聚合地址 token 化
  （`agg_url(token, kind)` → `/agg/<agg_token>/<kind>`）→ 改为比对 `get_or_create_agg_token(UID)`。

## 教训（已回填 KB §4 警示录）

1. **同功能双入口行为漂移**：任何「命令能做、按钮也能做」的功能，必须对账两条路径走同一实现。
2. **跨 bot 功能未对齐**：新需求先 grep 另一个 bot 是否已实现 —— 同一需求平均滞后 3 周，已是第三回
   （PY-12 短链直出 → SB-20；更新回执文件 → SB-21）。
