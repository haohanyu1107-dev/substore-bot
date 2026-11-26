# FEAT-authundo-20261001 · 面板增加「👥 授权管理」「♻️ 撤销删除」

> @haohan_subbot（/opt/substore-bot）· 2026-10-01
> 用户需求：「面板按钮增加授权管理，撤销删除按钮」

## 需求分析（先核实）

| 功能 | 核实结果 | 动作 |
|---|---|---|
| 👥 授权管理 | 功能**已有**（`authPanelText` + `/auth` 命令 + 文字触发），只缺面板按钮 | 直接加按钮 |
| ♻️ 撤销删除 | **功能不存在**——Node bot 原为硬删除（"此操作不可撤销"），无回收站 | **先实现回收站机制**，再加按钮 |

## 交付内容

### 1. 面板（MAIN_KEYBOARD）：12 键（+2）
```
📋 订阅列表 | 📦 自建合集
🔗 聚合链接 | 🔄 更新订阅
⚡ 节点测速 | 🧩 格式列表
🛡 去广告 | 🚦 分流规则
🔐 订阅安全 | ❓ 使用帮助
👥 授权管理 | ♻️ 撤销删除     ← 新增行
```

### 2. 回收站机制（新建）
| 组件 | 说明 |
|---|---|
| `DB.trash` | 快照数组（含 sub 深拷贝 + 原 code + 时间戳） |
| `pushTrash()` | 删除时存快照（保留 30 天 / 最多 50 条；同名去重） |
| `trashOf()` | 读取（自动过滤过期记录） |
| `trashPanelText()` | 回收站面板（列表 + 一键恢复按钮） |
| `restoreFromTrash()` | 恢复：加回列表 → 复用原短码（未占用时）→ 重新注册 Sub-Store → 出回收站 |

### 3. 触发入口
- **按钮**：♻️ 撤销删除（面板）
- **命令**：`/undo`（已注册 setMyCommands）
- **文字**：撤销删除 / 回收站 / 恢复删除
- **回调**：`undo:list` / `undo:do:<id>`

### 4. 删除路径改造（两处，均先入回收站）
- `cbDeleteDo`（详情页删除按钮）
- `/del <编号>` 命令
- 文案更新：「删除后短链会移除；30 天内可在『♻️ 撤销删除』中恢复」

### 5. 不进回收站（设计决策）
- `dropSub`（整合小订阅/自动体检的系统清理）**不入回收站**——只收录用户主动删除
- 理由：系统清理是可再生的（重新 merge 即可），避免回收站被噪音填充

## 验证

| 项 | 结果 |
|---|---|
| `tests/test_panel_auth_undo.mjs`（18 用例：按钮/触发/删除/恢复/边界/权限） | **18/18** |
| `tests/e2e_undo.mjs`（E2E：删除→回收站→恢复 全链路） | **通过** |
| 红对照（旧版跑新测试） | `SyntaxError: Export 'pushTrash' is not defined`（功能不存在） |
| 全量回归（run_all.sh） | **全绿**（test_new_features/test_auth 断言同步 12 键） |
| 部署前后生产快照（5 code × 3 格式） | 11/15 一致；4 差异 = 源站实时变化（`ajy8le` 时间戳 / `mvnprb` 聚合 2 节点被源站移除，实测确认） |
| VPS 真实 E2E | 删除→回收站→恢复→短码复用 全 OK |

## 部署记录
- 备份：`bot.mjs.bak-before-authundo-20261001`（md5 `9124833d…`）
- 新文件 sha256：`0d3f8cd6894bcd1f45b70e059c84a67f3fc11d7b48b3f0bcfc2d7c367c436ae4`
- 流程：`_incoming` → node --check → mv → `systemctl restart substore-bot` → active
- 回滚：`cp bot.mjs.bak-before-authundo-20261001 bot.mjs && systemctl restart substore-bot`

## 安全纪律（吸取 10-01 事故教训）
- 新测试 `test_panel_auth_undo.mjs` / `e2e_undo.mjs` 均 mock Sub-Store（18990）+ 唯一测试名（zzz- 前缀）
- 验证过 mock 生效：测试期间生产 Sub-Store 无写入

## 设计说明
- **为什么恢复要重建 Sub-Store 注册**：删除时已 `DELETE /api/sub/<name>`，恢复必须重新 POST，否则转换链接 404。
- **为什么原短码复用优先**：用户可能已把旧链接贴进客户端，复用 = 客户端无需换链接。
- **同名冲突保护**：恢复时若已有同名订阅（用户重新添加过），拒绝恢复并提示（防数据覆盖）。
