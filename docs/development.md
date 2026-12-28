# SAGE 开发指南

在仓库根目录使用 Node.js 22 或更新的受支持版本。

```bash
npm ci
npm ci --prefix runtime/agent
npm ci --prefix runtime/domains
npm run build
npm test
npm test --prefix runtime/domains
```

| 位置 | 内容 |
| --- | --- |
| [生产 CDK 入口](../bin/production.ts) | 同一 CDK App 中的网络、运行时、工作台、数据和治理栈。配置见[生产部署手册](production.md)。 |
| [Workbench 服务](../runtime/domains/server.mjs) | OIDC、发布与维护 API、Playground 后端，以及 Context MCP 工具的 HTTP 入口。 |
| [MCP 工具](../runtime/domains/t9-context-mcp.mjs)与 [AgentCore 问答编排](../runtime/agent/context-agent.mjs) | 已发布问答、授权后的 Context 读取、只读 SQL 及答案依据。接入协议见 [Context 与 MCP 指南](context.md)。 |
| [工作台前端](../runtime/domains/ui/) | Playground、来源、本体、指标、质量校验和发布页面。 |

复现早期架构、阶段部署和验收时，从[开发归档索引](archive/README.md)查找原始命令和记录。
