# SAGE · Semantic Agent Grounding Engine

SAGE 通过业务本体、可追溯的数据记录和 SOP 为 Agent 提供可核验的回答。工作台提供数据源登记、本体治理、RDF4J 质量校验、版本发布、正式问答与共享 BI。

## 生产部署

生产入口部署到 AWS 中国区宁夏。一个 CDK App 管理 VPC、工作台、AgentCore、数据目录、VocBench、RDF4J、Cube 和发布存储。企业入口通过内网 HTTPS 接入，用户权限由企业 OIDC 主体与工作台角色绑定决定。

填写[配置样例](config/production.example.json)并确认已完成账号的 CDK Bootstrap。下例假设本地配置位于 `.sage-local/production.json`，且已选定目标账号的 AWS CLI profile。

```bash
npm ci
npm run synth -- .sage-local/production.json
npm run deploy -- .sage-local/production.json
npm run deploy:initialize -- .sage-local/production.json
```

首装完成后，由数据负责人接入真实快照并在工作台发布首个版本。企业入口配置、数据格式、升级和回退见[生产部署手册](docs/production.md)。

## 文档

- 部署、首发、升级和复验记录见[生产部署手册](docs/production.md)。
- Playground 问答链路及外部 Agent 的接入协议见 [Context 与 MCP 指南](docs/context.md)。
- 本地构建、回归测试和源码入口见[开发指南](docs/development.md)。
- 旧 `SageContext` 工作台和 T1–T10 的部署、接口契约与验收证据见[开发归档](docs/archive/README.md)。
