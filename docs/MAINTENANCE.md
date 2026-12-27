# haohan_subbot：源码与发布入口

systemd 单元为 `substore-bot`，运行入口为 `/opt/substore-bot/bot.mjs`。远端 `src/bot.mjs` 是指向 `../bot.mjs` 的符号链接。本地 `code_js_fresh` 等历史副本不代表当前部署。每次维护先以 `systemctl show` 核对 `MainPID` 和 `WorkingDirectory`，核对 `/proc/<pid>/cmdline`，再比较 SHA-256。

这批修改基于 `c9589dd90f60be863848b56cd592743bfe44aa8f22f13eba3b409a8e45d5fbfa`。回归验证在生产目录以外的独立源码树中运行，使用临时 `DB_FILE`、`DATA_DIR`、`RAW_DIR`、测试 Token 与隔离网络。

## 维护入口

- Telegram：`poll → handleUpdate → handleMessage / handleCallback / handleDocument / handlePhoto`。更新日志只应使用固定事件类型和更新编号。
- 服务启动：校验 `getMe`、注册菜单、开始轮询；禁止按硬编码 ID 或字符串删除用户数据，键盘应通过用户交互显示。
- 订阅体检：源站错误、过期、耗尽是诊断信息，不是本地节点全部不可用的证明。历史内联按钮也必须服从当前的数据保留规则。
- 下载与存储：`httpRequest` 处理 HTTP；`persist` / `flushDb` 写状态，正文由独立 `raw/` 存储。读取测试数据时始终显式指定临时路径。
- 外部辅助模块：`qr.mjs`、`compat_node.mjs`、`mini-api.mjs`。改动主文件时应核对同目录辅助模块版本；暂不做整文件搬迁式重构，以减少上线差异。
