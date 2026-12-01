# AGENTS.md — Agent 工作说明

> 本文件仅记录**当前状态、硬约束、常用命令与文档指针**；不记录项目历史或已完成里程碑。

## 当前运行状态快照

- **公网端点**：`https://dc.monci.top/mcp`（健康检查：`https://dc.monci.top/health`）
- **Cloudflare Worker**：`dc-cloudflare-server`，绑定 `DeviceRelayDO`（WS 中继）与 `OAuthStoreDO`（SQLite OAuth 存储适配层）
- **本机 Bridge**：`systemd --user` 服务 `dc-bridge.service` 守护 `bridge/dist/index.js`，连接 `wss://dc.monci.top/device/connect` 并拉起 `../DesktopCommanderMCP/dist/index.js`
- **认证模式**：`AUTH_OTP_MODE=totp`（管理密码 + TOTP 6 位动态验证码，支持 DCR / CIMD / 预置 `gemini-web` 静态客户端）

## 硬约束（Must Not Violate）

1. **禁止修改上游仓库**：绝不修改 `../DesktopCommanderMCP/` 下的任何源码或构建配置。
2. **凭据绝不入库**：`bridge/.env`、`~/.dc-cloudflare-bridge/credentials.json` 以及任何 Cloudflare / GitHub Token、密码、TOTP 密钥绝不写入文档、代码或配置文件；文档中仅引用路径与变量名。
3. **远程安全边界**：Bridge 默认禁用 `set_config_value`（`DC_DISABLED_TOOLS=set_config_value`），所有工具调用写入脱敏审计日志 `~/.dc-cloudflare-bridge/audit.jsonl`。
4. **文档规范**：遵循单源 + 指针原则，现状文档不写历史流水；增删或变更文档职责时同步更新 [sort-out.config.txt](./sort-out.config.txt) 与 [doc/README.md](./doc/README.md)。

## 常用命令

```bash
# 类型检查（worker + bridge）
npm run typecheck --prefix /home/gryphon/tools/dc-cloudflare-server

# 构建 Bridge 产物 (bridge/dist/)
npm run build --prefix /home/gryphon/tools/dc-cloudflare-server

# 本地全量 E2E 测试（12 项，隔离 HOME）
npm run test:e2e --prefix /home/gryphon/tools/dc-cloudflare-server

# 线上生产实测（9 项，针对 https://dc.monci.top）
npm run test:live --prefix /home/gryphon/tools/dc-cloudflare-server

# 生成新部署凭据（交互式，输出 secret 与 .env 模板）
npm run gen-secrets --prefix /home/gryphon/tools/dc-cloudflare-server

# 部署 Worker（需配置 CLOUDFLARE_API_TOKEN 环境变量）
cd /home/gryphon/tools/dc-cloudflare-server/worker && HOME=/tmp ./node_modules/.bin/wrangler deploy

# 本机 Bridge 服务管理
systemctl --user status dc-bridge.service --no-pager
systemctl --user restart dc-bridge.service
journalctl --user -u dc-bridge.service -f
```

## 当前验证基线

- `npm run typecheck`：0 errors（`worker` 与 `bridge` 全通过）
- `npm run test:e2e`：12/12 通过（`T01`–`T12`）
- `npm run test:live`：9/9 通过（`L01`–`L09`）

## 权威文档指针

| 主题 | 权威文档 |
| --- | --- |
| 文档总索引 | [doc/README.md](./doc/README.md) |
| 系统架构与配置拓扑 | [doc/01-architecture.md](./doc/01-architecture.md) |
| OAuth 2.1 与安全门禁 | [doc/02-oauth21-security.md](./doc/02-oauth21-security.md) |
| Streamable HTTP 与 DO 协议 | [doc/03-mcp-relay-protocol.md](./doc/03-mcp-relay-protocol.md) |
| 本机 Bridge 与运维手册 | [doc/04-bridge-and-ops.md](./doc/04-bridge-and-ops.md) |
| 测试体系与用例矩阵 | [doc/06-testing.md](./doc/06-testing.md) |
| 已知问题与踩坑沉淀 | [doc/known-issues.md](./doc/known-issues.md) |
| 当前活跃待办 | [doc/todo.md](./doc/todo.md) |
