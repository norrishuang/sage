# SAGE 开发指南

在仓库根目录使用 Node.js 22 或更新的受支持版本。

```bash
npm ci
npm ci --prefix runtime/agent
npm ci --prefix runtime/workbench
npm run check   # tsc、镜像布局检查、Agent 与 Workbench 单元测试
```

`test/images.test.mjs` 解析 Dockerfile 的 COPY 指令，从每个镜像入口沿相对 import 检查依赖都已复制进镜像。构建机没有 Docker 时也能发现镜像缺文件。

## 源码入口

| 位置 | 内容 |
| --- | --- |
| [生产 CDK 入口](../bin/production.ts) | 同一 CDK App 中的网络、运行时、工作台、数据和治理栈。配置见[生产部署手册](production.md)。 |
| [Workbench 服务](../runtime/workbench/server.mjs) | OIDC、发布与维护 API、Playground 后端，以及 Context MCP 工具的 HTTP 入口。 |
| [语义模型](../runtime/workbench/semantic/model.schema.json) | 业务域的 Glue 来源、本体概念与关系、指标、已验证查询和 SOP。扫描和 LLM 生成的候选、审核后的发布都使用这一格式。[演示模型](../fixtures/demo/replenishment/semantic-model.json) |
| [MCP 工具](../runtime/workbench/mcp/context.mjs)与 [AgentCore 问答编排](../runtime/agent/context-agent.mjs) | 已发布问答、授权后的 Context 读取、只读 SQL 及答案依据。接入协议见 [Context 与 MCP 指南](context.md)。 |
| [工作台前端](../runtime/workbench/ui/) | Playground、来源、本体、指标、质量校验和发布页面。 |

## 模块对照

`runtime/workbench` 按职责分目录。早期文档中的阶段文件名与现行位置对应如下。环境变量仍保留 `SAGE_T4_*` 至 `SAGE_T9_*` 前缀，CloudFormation 逻辑 ID 和导出名不变，已部署环境可原地升级。

| 目录 | 职责 | 原文件 |
| --- | --- | --- |
| `authz/` | OIDC 验证、主体角色与工厂范围 | `auth.mjs` |
| `sources/` | Glue 来源登记、探测、SOP 存储 | `t4.mjs`、`t4-aws.mjs` |
| `ontology/` | 本体与 R2RML 候选、VocBench 审批 | `t5*.mjs` |
| `validation/` | 资质抽样与 RDF4J SHACL 校验 | `t6*.mjs` |
| `metrics/` | Cube 指标查询 | `t7.mjs` |
| `release/` | 发布清单、候选准备、Ontop 与 Cube 对账 | `registry.mjs`、`t8*.mjs`、`t9-supply.mjs` |
| `ontop/` | Workbench 任务内的 Ontop 边车 | `t8-ontop-server.mjs`、`t8-ontop.Dockerfile` |
| `ask/` | Playground 问答范围、AgentCore 调用、模型 SQL 生成 | `t9-turn.mjs`、`t9-agentcore.mjs`、`t9-deepseek.mjs`、`t9-result.mjs` |
| `mcp/` | Context MCP 工具与受控 Athena 查询 | `t9-context-mcp.mjs`、`t9-sql.mjs` |
| `scan/` | Glue 表结构扫描、Athena 抽样画像与列角色推断 | 新增 |
| `semantic/` | 语义模型 Schema 与引用校验、初稿生成与 LLM 本体推导、RDF 映射与 RDF4J 图存储、扫描到审批的状态机（`service.mjs`） | 新增 |

| CDK 文件 | 栈或构造 | 原文件 |
| --- | --- | --- |
| `deploy/sources.ts` | `SourcesStack` | `t4-data.ts` |
| `deploy/vocbench.ts`、`deploy/vocbench-identities.ts`、`deploy/workbench-image.ts` | `VocBenchStack`、`VocBenchIdentitiesStack`、`VocBenchInitializationStack` 及 Workbench 镜像 | `t5-vocbench.ts`、`t5-config.ts`、`t5-runtime.ts` |
| `deploy/quality.ts` | `QualityStack` | `t6-data.ts` |
| `deploy/metrics.ts` | `MetricsStack` | `t7-data.ts` |
| `deploy/release.ts` | `ReleaseStack` | `t8-release.ts` |
| `deploy/supply.ts` | `SupplyStack` | `t9-data.ts` |
| `deploy/workbench.ts` | `WorkbenchService` | `domains.ts` |
| `deploy/semantic.ts` | 语义扫描的 Athena 工作组、Glue 与 Lake Formation 授权 | 新增 |

`bin/` 下除 `production.ts` 外的入口和 `scripts/` 下的阶段脚本用于复现早期验收，后续随新架构替换。复现早期架构、阶段部署和验收时，从[开发归档索引](archive/README.md)查找原始命令和记录。
