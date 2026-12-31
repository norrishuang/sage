# SAGE · Semantic Agent Grounding Engine

SAGE 是在亚马逊云科技中国区运行的数据 Agent 上下文平台。它连接客户自己的 Glue Catalog 与 Athena，把表和业务文档整理成经人工审核的语义模型（Context），以 MCP Server 向数据 Agent 提供上下文和受控 SQL，并按用户组由 Lake Formation 强制行列权限。

![SAGE 架构图](docs/architecture/sage-architecture.png)

## 能力

- **Context**：每个 Context 对应一项业务（电商、财务、供应链……），汇集数据源、文档、语义模型、本体、质量检查、发布和授权。新建与接入都在工作台完成，无需重新部署。
- **自动生成，人工把关**：扫描 Glue 表结构并用 Athena 抽样画像，由 LLM 归纳概念、关系、指标、已验证查询和候选业务规则；所有输出逐项校验，人工确认的内容不会被再次扫描覆盖。
- **确定性指标**：指标有结构化定义（度量、允许的维度、必带过滤、时间粒度），由编译器按声明的多对一关系生成 SQL，拒绝歧义路径和重复计数。Agent 优先用 `query_metric`，无法绑定指标时才由模型写 SQL。
- **质量与发布门禁**：业务规则（SQL 断言）与标准问题（预期结果）在提交时自动运行，不通过不能批准；另有每日规则检查和告警。
- **本体编辑**：可视化编辑、撤销重做、AI 修改建议和能力问题覆盖检查。支持用 W3C Turtle 交换本体，以 OWL、RDFS 和 SKOS 表达概念与关系。 [标准支持范围与导入示例](docs/guide/ontology.md#导入本体) · [演示：补全关系后回答“谁在供货”](docs/guide/ontology.md#演示补全关系后回答谁在供货)

  [![演示视频：补全本体关系前后，Data Agent 对“谁在供货”的回答](docs/media/ontology-supplier-demo.jpg)](https://youtu.be/lP2tpBoEurA)
- **权限**：企业 OIDC 用户组映射为访问组；每次查询先经 `EXPLAIN` 校验，再以该组的 IAM 角色执行，由 Lake Formation 数据单元过滤器强制行列权限，审计可追溯到具体用户。
- **接入**：Playground 经 Bedrock AgentCore 问答；外部 Agent 通过 MCP 使用 `list_contexts`、`search_context`、`describe_table`、`query_metric`、`execute_sql`。

## 界面一览

以下截图来自验证环境（演示数据，账号 ID 已替换）。各模块的完整说明见[使用指南](docs/guide/README.md)。

**Playground**：业务用户用中文连续提问。能绑定到指标时由编译器生成 SQL（“确定性指标”），右侧“回答详情”显示查询结果、编译 SQL、引用的 SOP 条款和生效修订。 [说明](docs/guide/playground.md)

![Playground：连续对话与回答详情](docs/guide/images/playground.png)

**Context 概览**：一个 Context 对应一项业务。概览页显示治理流程（扫描、草稿、质量门禁、审核、生效）、表与概念的覆盖图和修订状态。 [说明](docs/guide/contexts.md#概览)

![Context 概览](docs/guide/images/context-overview.png)

| 语义模型：指标口径与允许维度 | 本体：关系图与检查器 |
| --- | --- |
| [![语义模型的指标](docs/guide/images/model-metrics.png)](docs/guide/model.md#指标) | [![本体关系图](docs/guide/images/ontology.png)](docs/guide/ontology.md#概念与关系) |
| **质量：标准问题作为发布回归** | **发布：修订对比与审核记录** |
| [![标准问题](docs/guide/images/quality-questions.png)](docs/guide/quality.md#标准问题) | [![修订对比](docs/guide/images/releases-diff.png)](docs/guide/releases.md#修订对比) |
| **数据源：挂载 Glue 数据库并检查 Lake Formation 权限** | **访问控制：行级权限维度与授权** |
| [![数据源](docs/guide/images/sources.png)](docs/guide/sources.md) | [![访问控制](docs/guide/images/access.png)](docs/guide/access.md) |

## 快速部署

部署到亚马逊云科技中国区（默认 `cn-northwest-1`，也可在配置中用 `region` 指定 `cn-north-1`），部署 `Data`、`Runtime`、`Rdf4j`、`Workbench` 四个栈。按[配置样例](config/production.example.json)填写配置，并确认账号已完成 CDK Bootstrap。

```bash
npm ci
mkdir -p .sage-local && cp config/production.example.json .sage-local/production.json
# 填写账号、网络、企业身份等配置，并选用目标账号的 AWS_PROFILE
npm run synth -- .sage-local/production.json
npm run deploy -- .sage-local/production.json
```

部署自带补货演示数据和已批准的演示模型，可直接在 Playground 和 MCP 中体验，再按[接入自有 Glue Catalog](docs/production.md#接入自有-glue-catalog)接入客户数据。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/guide/README.md) | 按角色和功能模块说明每个页面的作用与用法；工作台中各模块标题旁的 **?** 会打开对应章节（部署后位于 `/help`）。 |
| [安全设计与企业身份集成](docs/security.md) | 认证方式与令牌校验规则、授权与数据权限、网络与密钥保护、审计，以及对接企业 IdP 的步骤，含身份认证集成结构图。 |
| [架构](docs/architecture.md) | 组件与 AWS 服务、Context 发布流程、问答链路、数据权限和安全边界，含架构图。 |
| [生产部署手册](docs/production.md) | 部署前准备、配置项、接入自有数据、按用户组的权限、升级与回退、验收记录。 |
| [Context 与 MCP 指南](docs/context.md) | MCP 工具、确定性指标查询、SQL 执行规则与错误码、Playground 问答。 |
| [开发指南](docs/development.md) | 本地构建与测试、源码结构。 |
| [产品与设计](PRODUCT.md) · [DESIGN.md](DESIGN.md) | 产品定位与用户，以及工作台的设计系统。 |
| [开发归档](docs/archive/README.md) | 早期 `SageContext` 工作台和 T1–T10 的契约与验收证据。 |
