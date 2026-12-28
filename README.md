# SAGE · Semantic Agent Grounding Engine

SAGE 是在 AWS 中国区运行的数据 Agent 上下文平台。它扫描客户的 Glue Catalog 与 Athena 数据，自动生成并经人工审核发布以本体为核心的语义模型（业务概念、关系、指标口径、已验证查询和 SOP），以 MCP Server 向数据 Agent 提供上下文和受控 SQL 执行，并按用户组由 Lake Formation 强制行列权限。部署自带补货演示数据和已批准的演示模型。

## 生产部署

部署到 AWS 中国区宁夏。新安装推荐轻量模式：一个 CDK App 管理 VPC、工作台、AgentCore、RDF4J 语义图和演示数据。需要 VocBench、SHACL、Ontop 与 Cube 治理流程时选用高级模式。企业入口通过内网 HTTPS 接入，用户权限来自企业 OIDC 的用户组。

按[轻量模式配置样例](config/production.example.json)填写配置，并确认已完成账号的 CDK Bootstrap。下例假设本地配置位于 `.sage-local/production.json`，且已选定目标账号的 AWS CLI profile。

```bash
npm ci
npm run synth -- .sage-local/production.json
npm run deploy -- .sage-local/production.json
```

部署完成后即可用演示数据在 Playground 和 MCP 中体验问数，再按[接入自有 Glue Catalog](docs/production.md#接入自有-glue-catalog)扫描客户数据。部署模式、企业入口、权限、升级和回退见[生产部署手册](docs/production.md)。

## 文档

- 部署、首发、升级和复验记录见[生产部署手册](docs/production.md)。
- Playground 问答链路及外部 Agent 的接入协议见 [Context 与 MCP 指南](docs/context.md)。
- 本地构建、回归测试和源码入口见[开发指南](docs/development.md)。
- 旧 `SageContext` 工作台和 T1–T10 的部署、接口契约与验收证据见[开发归档](docs/archive/README.md)。
