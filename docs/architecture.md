# SAGE 架构

SAGE 部署在客户自己的亚马逊云科技中国区账号中。它把客户 Glue Catalog 里的表和业务文档整理成经审核的语义模型（Context），以 MCP Server 向数据 Agent 提供上下文和受控 SQL，并由 Lake Formation 按用户组强制行列权限。数据始终留在客户的 Glue / S3 中，SAGE 只保存模型、文档、审核记录和会话。

![SAGE 架构图](architecture/sage-architecture.png)

图为 SAGE 的部署拓扑（`Data`、`Runtime`、`Rdf4j`、`Workbench` 四个栈）。源文件 [sage-architecture.drawio](architecture/sage-architecture.drawio) 可用 draw.io 打开编辑，也可以修改生成脚本 [make-architecture.py](architecture/make-architecture.py) 后重新导出（命令见脚本开头）。

## 组件与 AWS 服务

| 组件 | AWS 服务 | 作用 | CDK 栈 |
| --- | --- | --- | --- |
| 私有入口 | Application Load Balancer（内网） | 443 端口提供工作台 UI、REST API 和 `/mcp`，只接受企业入口网段、SSM 连接器和 AgentCore 的连接。8443 端口只开放给 AgentCore，用于模型中转；`/internal/*` 在 443 上一律返回 404。 | Workbench |
| Workbench | ECS Fargate（2 个任务，跨两个可用区） | 校验 OIDC 令牌；提供工作台 UI、API 和 MCP Server；扫描与 LLM 归纳；审核发布；EXPLAIN 校验与确定性指标编译；业务规则、发布门禁与每日质量检查；Lake Formation 同步；模型中转。 | Workbench |
| SAGE Agent | Amazon Bedrock AgentCore Runtime（VPC 模式） | 编排 Playground 问答：先尝试把问题绑定到已定义指标并调用 `query_metric`，否则请模型生成 SQL 并调用 `execute_sql`，最后组织答案和依据。Agent 只是 MCP 客户端，带着提问人的令牌回调 Workbench。 | Runtime |
| 语义图 | ECS Fargate 上的 RDF4J + Amazon EFS，Cloud Map 内网 DNS | 保存每个已批准修订的 RDF 图（`sage-semantic` 仓库），供导出与图查询使用。 | Rdf4j |
| 状态存储 | Amazon S3（版本控制） | `admin/`：Context 目录、数据源与授权；`documents/`：文档修订；`semantic/`：语义模型修订、审核状态、扫描、规则与评测运行记录、每日检查租约。 | Workbench |
| 会话 | Amazon DynamoDB | Playground 多轮会话。 | Workbench |
| 客户数据 | AWS Glue Data Catalog、Amazon S3 数据湖 | 客户自己的数据库与表；Data 栈另带一套补货演示数据。 | 客户 / Data |
| 查询 | Amazon Athena | 扫描画像、EXPLAIN 校验、规则检查用服务工作组；每个访问组有专属工作组和结果前缀，并设置扫描字节上限。 | Workbench / Data |
| 数据权限 | AWS Lake Formation、IAM / STS | 每个访问组一个数据角色；按语义模型的行级权限维度创建 `sage_<组>_<表>` 数据单元过滤器并授权。查询会话以 `SourceIdentity` 记录提问人。 | Workbench |
| 模型 | DeepSeek API（经 NAT 出站），AWS Secrets Manager | 扫描归纳、规则推断、AI 本体建议、SQL 生成和可选的答案组织。API Key 只在 Workbench 任务内运行时解析。 | 配置 |
| 可观测性 | Amazon CloudWatch、Amazon SNS | 日志、5XX / 时延 / CPU / 内存 / 健康目标数 / Context SQL 失败告警、每日质量检查指标 `SAGE/QualityRuleFailures`，告警发送到可选的 SNS 主题。 | Workbench / Runtime |
| 运维通道 | EC2（SSM 会话连接器）、AWS Systems Manager | 运维人员通过 SSM 端口转发访问私有 ALB，不开放公网入口。 | Runtime |
| 镜像与密钥 | Amazon ECR、AWS KMS | CDK 构建并发布 Workbench、Agent、RDF4J 镜像；KMS 加密 AgentCore 日志。 | 各栈 |

网络：一个 VPC，两个可用区的私有子网，两个 NAT 网关作为出站，S3 网关终端节点。所有服务都在私有子网中，没有公网入口。

## 关键流程

### Context 从接入到发布

1. 平台管理员在工作台新建 Context，挂载 Glue 数据库。工作台检查 Lake Formation 权限与存储位置注册，缺权限时给出需要数据湖管理员执行的命令。
2. 编辑者上传 SOP、术语表等文档，然后发起扫描：Workbench 读取 Glue 表结构，用 Athena 抽样画像，再把表结构、统计值、允许的样例值和文档章节发给模型，生成概念、关系、结构化指标、已验证查询和候选业务规则。所有模型输出逐项校验，无效项丢弃并记入报告；人工确认和导入的内容不会被扫描覆盖。
3. 编辑者在“语义模型”“本体”“质量”页修改草稿：编辑指标定义、本体编辑（可撤销）、AI 修改建议、业务规则和标准问题，并试运行。
4. 提交审核时启动**发布门禁**：以服务身份对该修订运行全部启用的业务规则，并以提交人的身份经 Playground 同一链路提问标准问题，按结构化结果比对预期值。
5. 另一名审核者批准。批准要求门禁通过；随后用 Athena `EXPLAIN` 编译每条已验证查询，同步 Lake Formation 过滤器与授权，写入 RDF4J 图。批准的修订立即成为该 Context 的 MCP 工具与 Playground 使用的上下文。回滚同样需要审核。

### Playground 问答

1. 浏览器经企业登录代理把问题发到 `POST /v1/ask`。Workbench 校验身份、Context 授权和维度取值，把问题和提问人的令牌交给 AgentCore（图中 ⑤）。
2. Agent 回调 Workbench 的 `/mcp`（图中 ⑥）：先调用 `search_context` 检索相关概念、指标、已验证查询和文档章节。
3. Agent 请 Workbench 的模型中转把问题绑定到已定义指标。Workbench 校验绑定中的指标、维度、取值都存在且可编译，Agent 再调用 `query_metric`，由确定性编译器生成 SQL，口径固定。
4. 绑定失败（例如排名、明细类问题）时，模型参照已验证查询生成 SQL，Agent 调用 `execute_sql`，出错时带着错误重试，最多三次。
5. 默认由 Agent 按指标标签、单位和列说明确定性地写出答案，结果行不发给模型；部署开启 `semantic.answerWithModel` 后，才把结果行交给模型组织措辞。答案附带 SQL、Athena 执行 ID、修订、指标和文档章节，并标注来源是“确定性指标”还是“模型生成 SQL”。

### 外部数据 Agent

外部 Agent 用企业身份的 Bearer 令牌连接 `ContextMcpUrl`（图中 ③），使用同一组 MCP 工具：`list_contexts`、`search_context`、`describe_table`、`query_metric`、`execute_sql`。协议与错误码见 [Context 与 MCP 指南](context.md)。

### 数据权限

每条查询都经过两层控制：

1. **Workbench 预检**：词法检查只读 SQL，再用 Athena `EXPLAIN (TYPE IO)` 取得实际读取的表和过滤条件，确认只读该 Context 的表，并按提问人的维度取值过滤了权限列。校验以服务身份执行，因为数据单元过滤器会对受限角色隐藏输入表。
2. **Lake Formation 强制**：执行时以提问人所属访问组的 IAM 角色调用 Athena（图中 ⑦–⑨），Lake Formation 按该组的数据单元过滤器下发行列权限。即使绕过预检，也读不到授权以外的行和列。

业务规则检查以服务身份读取全量数据，违规样例只对维度取值覆盖全部取值的编辑者、审核者和管理员显示。

## 安全边界

认证、授权与企业身份系统对接的完整说明见[安全设计与企业身份集成](security.md)。

- **身份**：Workbench 自行验证企业 IdP 签发的 RS256 令牌（issuer、audience、有效期、subject），用户组映射为访问组。登录代理负责浏览器会话，并始终覆盖客户端的 `Authorization`。
- **网络**：ALB 位于私有子网。安全组只允许企业入口网段、SSM 连接器和 AgentCore 访问 443；8443 只开放给 AgentCore。浏览器响应带严格 CSP（仅同源脚本、样式和请求）。
- **模型数据**：扫描只发送表结构、统计值和低基数非敏感列的样例值（可关闭）；AI 本体建议只发送概念层和文档章节；问答生成 SQL 时发送问题、检索到的模型片段和文档章节，默认不发送结果行。
- **密钥**：DeepSeek API Key 存在 Secrets Manager，只在任务内运行时解析，不写入配置、日志或前端。
- **审计**：查询会话的 `SourceIdentity` 是提问人，CloudTrail 与 Athena 记录可追溯到具体用户；工作台记录审核、发布、门禁和授权变更历史。

## 部署拓扑

每个命名空间部署四个 CDK 栈：

| 栈 | 内容 |
| --- | --- |
| `Data` | 补货演示数据（Glue 数据库与 S3 数据）、种子与查询 Athena 工作组。 |
| `Runtime` | VPC、ECS 集群、AgentCore 中的 SAGE Agent 及其日志与密钥、SSM 会话连接器。 |
| `Rdf4j` | RDF4J 语义图存储（ECS Fargate + EFS）。 |
| `Workbench` | Workbench 服务、私有 ALB、状态桶、会话表、语义扫描与访问组的 Athena 工作组和授权、告警。 |

早期版本的 `advanced` 模式（VocBench、SHACL、Cube、Ontop 的补货发布清单流水线）已移除，Context 流程从未依赖这些组件。

部署步骤和配置见[生产部署手册](production.md)，源码结构见[开发指南](development.md)。
