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
| [语义模型](../runtime/workbench/semantic/model.schema.json) | Context 的 Glue 来源、本体概念与关系、指标、已验证查询和 SOP。扫描和 LLM 生成的候选、审核后的发布都使用这一格式。[演示模型](../fixtures/demo/replenishment/semantic-model.json) |
| [MCP 工具](../runtime/workbench/mcp/context.mjs)与 [AgentCore 问答编排](../runtime/agent/context-agent.mjs) | 已发布问答、授权后的 Context 读取、只读 SQL 及答案依据。接入协议见 [Context 与 MCP 指南](context.md)。 |
| [Semantic Agent](../runtime/agent/semantic-agent.mjs) | Playground 问答在 AgentCore 中的编排：`search_context`、指标绑定与 `query_metric`、模型 SQL 与 `execute_sql`、答案组织。 |
| [工作台前端](../runtime/workbench/ui/) | 原生 ES 模块与单一样式表，无构建步骤。Context 列表与详情（概览、数据源、文档、语义模型、本体、质量、发布、访问控制、试问、设置）、Playground 与系统设置。设计系统见 [DESIGN.md](../DESIGN.md)，概览页的治理流程与覆盖图在 `context-sheet.mjs`。 |
| [使用指南](guide/) | 面向用户的产品使用文档。Workbench 镜像把它复制到 `help/`，由 `ui/help.mjs` 在 `/help/<页面>` 渲染；`ui/help-links.mjs` 把模块标题和页签对应到章节，`ui/help.test.mjs` 校验所有链接与章节都存在。新增页面或改动章节标题后同步更新这两处。 |
| [架构图](architecture/) | `make-architecture.py` 生成 draw.io 源文件，导出 PNG 用于[架构文档](architecture.md)。改动部署拓扑后同步更新。 |

## 模块对照

`runtime/workbench` 按职责分目录。早期文档中的阶段文件名与现行位置对应如下。环境变量仍保留 `SAGE_T4_*` 至 `SAGE_T9_*` 前缀，CloudFormation 逻辑 ID 和导出名不变，已部署环境可原地升级。

| 目录 | 职责 | 原文件 |
| --- | --- | --- |
| `authz/` | OIDC 验证、主体角色与行级权限维度 | `auth.mjs` |
| `sources/` | Glue 来源登记、探测、SOP 存储 | `t4.mjs`、`t4-aws.mjs` |
| `ontology/` | 本体与 R2RML 候选、VocBench 审批 | `t5*.mjs` |
| `validation/` | 资质抽样与 RDF4J SHACL 校验 | `t6*.mjs` |
| `metrics/` | Cube 指标查询 | `t7.mjs` |
| `release/` | 发布清单、候选准备、Ontop 与 Cube 对账 | `registry.mjs`、`t8*.mjs`、`t9-supply.mjs` |
| `ontop/` | Workbench 任务内的 Ontop 边车 | `t8-ontop-server.mjs`、`t8-ontop.Dockerfile` |
| `ask/` | Playground 问答范围、AgentCore 调用、模型中转（指标绑定、SQL 生成、答案组织）、会话存储 | `t9-turn.mjs`、`t9-agentcore.mjs`、`t9-deepseek.mjs`、`t9-result.mjs` |
| `mcp/` | Context MCP 工具（含 `query_metric`）、SQL 词法与 EXPLAIN 校验、按访问组执行的 Athena 查询 | `t9-context-mcp.mjs`、`t9-sql.mjs` |
| `scan/` | Glue 表结构扫描、Athena 抽样画像与列角色推断 | 新增 |
| `admin/` | 自管理 Context、数据源、授权的状态与路由，Glue 浏览与 Lake Formation 权限检查，按请求生效的目录与授权 | 新增 |
| `documents/` | Context 文档的修订存储与章节提取 | 新增 |
| `semantic/` | 语义模型 Schema 与引用校验、初稿生成与 LLM 本体推导、RDF 映射与 RDF4J 图存储、扫描到审批的状态机（`service.mjs`）、指标与查询试算（`trial.mjs`）、未批准修订的数据权限（`draft-guard.mjs`）；结构化指标规则与确定性编译（`metric-definition.mjs`、`metric-compiler.mjs`、`metric-query.mjs`）；本体编辑操作、AI 建议与能力问题覆盖（`ontology-ops.mjs`、`ontology-suggest.mjs`、`coverage.mjs`）；业务规则、规则推断、标准问题、发布门禁与定时检查（`rules.mjs`、`induce-rules.mjs`、`evaluations.mjs`、`quality-gate.mjs`、`quality-schedule.mjs`） | 新增 |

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
| `deploy/access.ts` | 访问组的数据角色与专属 Athena 工作组 | 新增 |
| `deploy/lightweight.ts`、`deploy/conversations.ts`、`deploy/alarms.ts` | 轻量模式的状态桶与任务角色、会话表、工作台告警 | 新增 |
| `deploy/quality-schedule.ts` | 定时质量检查的 CloudWatch 指标权限与告警 | 新增 |

## 仓库布局

| 位置 | 内容 |
| --- | --- |
| `bin/production.ts` | 唯一的 CDK 入口，按配置的 `mode` 部署轻量或完整拓扑。 |
| `deploy/` | 各栈与构造，见上表；`fresh-config.ts` 按 `namespace` 生成资源名、私网 DNS 名和扫描上限，`production-config.ts` 校验部署配置。 |
| `runtime/workbench/` | Workbench 服务、前端和 Ontop 边车（`ontop/`）。`test-support/` 只供单元测试使用，不进入镜像。 |
| `runtime/agent/` | AgentCore 中的 SAGE Agent（`semantic-agent.mjs`，以及无语义模型时的 `context-agent.mjs`）。 |
| `runtime/ontop/`、`extensions/` | 完整拓扑的 Ontop SPARQL 服务，以及 RDF4J、VocBench 和 Cube 镜像。 |
| `fixtures/demo/`、`fixtures/athena/fresh-core/`、`fixtures/identity/` | 演示语义模型与 SOP、Data 栈的演示表数据、Workbench 测试用的合成身份绑定。 |
| `scripts/deploy.sh`、`scripts/semantic-scan.mjs` | 部署命令（`npm run synth`、`diff`、`deploy`、`deploy:initialize`）和离线语义扫描。 |
| `test/` | 两种模式的离线合成检查（含告警、IAM 与模型中转监听路径）与镜像布局检查。 |
| `docs/architecture/` | 架构图源文件、导出图与生成脚本。 |

早期阶段的入口、脚本和文档见[开发归档索引](archive/README.md)。
