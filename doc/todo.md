# 待办事项与未决决策（TODO）

> 本文件仅跟踪**当前尚未完成的事项与待用户拍板的决策**；已完成工作不保留在此。

## 待确认 / 待执行

- [ ] **真实 Web AI 客户端人工联调**：在 Gemini Connected Apps / Claude Web / MCP Inspector 中配置 `https://dc.monci.top/mcp`，使用 `~/.dc-cloudflare-bridge/credentials.json` 中的凭据完成一次真实对话工具调用验证。
- [ ] **轮换临时展示过的外部凭证**：按安全最佳实践，轮换此前对话中提供过的 Cloudflare API Token 与 GitHub PAT。
- [ ] **收紧上游工具安全边界**：检查并按需收紧 `~/.claude-server-commander/config.json` 中的 `allowedDirectories` 与 `blockedCommands`。
- [ ] **决定是否开启 `systemd` linger**：若希望退出所有本机登录会话后 Bridge 仍持续在线，执行 `loginctl enable-linger gryphon`。
- [ ] **RFC 9728 受保护资源元数据按路径动态返回**：当前 `worker/src/oauth.ts` 中 `handleProtectedResourceMetadata` 固定返回 `"resource": "https://<origin>/mcp"`，且 `worker/src/index.ts` 仅匹配精确路径 `/.well-known/oauth-protected-resource`。后续如接入严格校验 `resource` 一致性的 MCP 客户端（如新版 MCP SDK / Claude Code / MCP Inspector）访问 `/d/<deviceId>/mcp`，需让 `401` 的 `WWW-Authenticate` `resource_metadata` 指向 `/.well-known/oauth-protected-resource<pathname>`，并按请求后缀路径动态返回对应的 `resource` URL。

## 远期可选扩展

- [ ] **多设备接入支持**：在文档与运维工具中补充 `/d/:deviceId/mcp` 多设备路由与独立 `DEVICE_ID` 配置示例。
