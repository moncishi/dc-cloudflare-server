# 文档索引（doc/README.md）

> 本索引面向人阅读，定位、权威范围与更新时机与根目录 [sort-out.config.txt](../sort-out.config.txt) 保持一对一同步。快速上手请见 [../README.md](../README.md)，Agent 工作约束请见 [../AGENTS.md](../AGENTS.md)。

| 文档 | 角色 | 位置 | 权威范围 / 作用 | 更新时机 |
| --- | --- | --- | --- | --- |
| [AGENTS.md](../AGENTS.md) | 必备 | 入库 | 当前运行状态、硬约束、常用命令与验证基线（不记历史） | 每次运行 |
| [README.md](../README.md) | 推荐 | 入库 | 项目对外总入口：简介、线上地址与快速命令 | 相关变更时 |
| [doc/README.md](./README.md) | 推荐 | 入库 | 本索引：每份文档的职责、权威范围与更新策略 | 相关变更时 |
| [doc/01-architecture.md](./01-architecture.md) | 必备 | 入库 | 架构基线：系统拓扑、目录结构、`wrangler.jsonc` 与 Free 套餐配额 | 相关变更时 |
| [doc/02-oauth21-security.md](./02-oauth21-security.md) | 自定义 | 入库 | OAuth 2.1 全链路、DCR/CIMD/静态客户端、PBKDF2+OTP 与存储键空间 | 相关变更时 |
| [doc/03-mcp-relay-protocol.md](./03-mcp-relay-protocol.md) | 自定义 | 入库 | Streamable HTTP (`/mcp`)、`DeviceRelayDO` 状态机、分片协议与错误码 | 相关变更时 |
| [doc/04-bridge-and-ops.md](./04-bridge-and-ops.md) | 推荐 | 入库 | 本机 Bridge 守护、工具策略/审计规范与生产运维部署手册 | 相关变更时 |
| [doc/06-testing.md](./06-testing.md) | 必备 | 入库 | 测试体系：类型检查、本地 E2E (12 项) 与线上实测 (9 项) | 相关变更时 |
| [doc/known-issues.md](./known-issues.md) | 推荐 | 入库 | 长期有效的踩坑沉淀与已知限制（现象 / 原因 / 解法 / 适用条件） | 相关变更时 |
| [doc/todo.md](./todo.md) | 自定义 | 入库 | 当前活跃待办与未决决策（仅收未完成项） | 每次运行 |
| [doc/archive/05-implementation-plan.md](./archive/05-implementation-plan.md) | 归档 | 入库 | 项目初期分阶段实施规划历史快照（仅作溯源参考） | 手动 |
