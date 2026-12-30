# SAGE 生产部署

一个 CDK App 在 AWS 中国区宁夏部署 SAGE。各组件、数据流和安全边界见[架构](architecture.md)。部署完成后，SAGE 以 MCP Server 为数据 Agent 提供业务上下文与受控 SQL，Playground 经 AgentCore 用同一组工具问答。首次安装创建独立命名空间，日常升级使用同一命名空间、配置和命令。部署自带一套补货演示数据与已批准的演示语义模型，安装后即可体验；接入客户自有 Glue Catalog 见[接入自有 Glue Catalog](#接入自有-glue-catalog)。

## 部署模式

| 模式 | 栈 | 适用 |
| --- | --- | --- |
| `lightweight`（新安装推荐） | `Data`、`Runtime`、`Rdf4j`、`Workbench` | 扫描 Glue 生成语义模型，在工作台审核发布，经 MCP 与 Playground 提供上下文与受控 SQL，按访问组由 Lake Formation 强制数据权限。 |
| `advanced` | 另含 `Sources`、`VocBench*`、`Quality`、`Supply`、`Metrics`、`Release` | 需要 VocBench 本体编辑审批、RDF4J SHACL 质量校验、Ontop SPARQL 与 Cube 指标对账的治理流程。 |

Context 的扫描、审核发布、确定性指标、质量门禁、本体编辑和 MCP 都在轻量模式中，不依赖高级模式的组件。配置不写 `mode` 时按 `advanced` 处理，以保持已有环境的拓扑。不要通过修改 `mode` 把已有的 `advanced` 环境改为 `lightweight`：工作台会切换到新的空状态桶和角色，原有栈会留下。需要轻量模式时新建命名空间。示例配置：[轻量模式](../config/production.example.json)、[高级模式](../config/production.advanced.example.json)。

## 部署前准备

- 使用目标 AWS 中国区账号的 AWS CLI v2 profile。账号管理员需预先完成宁夏 CDK Bootstrap，并按组织策略授权 CDK 部署角色、CloudFormation 执行角色及 Lake Formation 管理操作。部署者还需要启动初始化任务的 `ecs:RunTask`、目标任务角色的 `iam:PassRole` 和状态查询权限。 [CDK Bootstrap](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-env.html)
- 本地需要 Node.js 22+、npm、`jq`、Bash 和 Docker BuildKit。构建机应能构建 Linux AMD64 和 ARM64 镜像，并可访问各 Dockerfile 使用的镜像及制品源。镜像由 CDK 发布至目标账号的 Bootstrap ECR。
- 由网络团队分配独立 VPC CIDR，建立企业入口到工作台私有 ALB 的路由和 DNS。准备一张与工作台内网域名匹配、位于同账号和宁夏的 ACM 证书。ALB 的 443 入站面向配置中的入口 CIDR、运维 SSM 连接器和 AgentCore 安全组。工作台域名必须在企业网络及部署 VPC 内解析到该私有 ALB。
- 浏览器使用已有企业登录代理。代理应通过 TLS 连接工作台并校验证书，用服务端会话始终覆盖客户端的 `Authorization`，向后端转发企业 IdP 签发的当前用户 access token。API 支持直接发送相同 audience 的 bearer。工作台自行验证 RS256、issuer、audience、有效期和 subject，任务需要能通过 HTTPS 访问 JWKS。转发浏览器写请求时，代理应执行同源校验并保留 ALB 的会话 Cookie。

## 配置与部署

```bash
npm ci
mkdir -p .sage-local
cp config/production.example.json .sage-local/production.json
# 用实际账号、网络、企业身份和 Context 替换示例值，并选用目标账号的 AWS_PROFILE。
npm run synth -- .sage-local/production.json
npm run deploy -- .sage-local/production.json
```

| 配置项 | 填写要求 |
| --- | --- |
| `account`、`namespace` | AWS 账号和该环境的固定前缀，例如 `sage-prod`。更换前缀会创建另一套环境。 |
| `vpcCidr`、`ingress` | VPC CIDR 与可访问私有 ALB 的企业入口网段、ACM 证书 ARN。 |
| `contextMcp` | `url` 为工作台域名下的 HTTPS `/mcp`，例如 `https://workbench.example.com/mcp`。已有环境升级时补齐该字段。私有 CA 可用 `caPem` 配置 AgentCore 到工作台的单独信任证书。 |
| `deepSeek` | 可选。填写 `model` 和同账号、同区域的完整 `secretArn`。JSON 格式的凭据填写 `secretJsonKey`，已有纯文本 SecretString 可省略该字段。凭据若由客户管理 KMS 密钥加密，还需在密钥策略中授权 Workbench 任务角色对该凭据解密。 |
| `athenaScanLimitBytes` | 单次 Athena 查询的扫描字节上限。根据真实快照规模和预算设置。 |
| `mode` | `lightweight` 或 `advanced`，见上文。 |
| `ontologyBaseIri` | 轻量模式必填。语义模型与 RDF 图的 HTTPS 基础 IRI。 |
| `vocbenchBaseIri` | 仅高级模式。本环境 VocBench 项目的 HTTPS 基础 IRI，也用作语义模型的基础 IRI。 |
| `oidc` | 企业 JWT 的固定 issuer、audience、HTTPS JWKS URL 与主体角色表。内部 CA 签发的 JWKS 服务可通过 `jwksCaPem` 指定信任证书，其作用范围仅为 JWKS 请求。高级模式下 VocBench 每个环境绑定一名编辑者和一名审核者，必须使用不同 subject。还应为数据负责人、质量负责人、发布者及问答和 BI 验收账号配置角色。 |
| `inventorySnapshots`、`qualificationSnapshots` | 仅高级模式。已计划的业务快照 ID 和毫秒精度 UTC ISO 8601 时点。每组第一条为默认快照。发布库存与供应数据使用相同的库存快照 ID 和时点。 |
| `scopeValues`、`domains` | 可选。客户自有 Context 及其行级权限维度取值，例如区域 `NORTH`。`domains[].scopes` 只能引用 `scopeValues` 中的取值，`replenishment` 与 `EAST` 由演示数据保留。 |
| `oidc.roles` 授权对象 | 角色名字符串授予演示域 `replenishment / EAST`。授予自有 Context 时写成 `{ "role": "editor", "domainId": "sales", "scopes": ["NORTH"] }`。 |
| `demo` | `{ "enabled": true }` 为默认值：部署写入补货演示数据，工作台启动时把演示语义模型安装为首个已批准修订。设为 `false` 则不写入演示数据。 |
| `rateLimits` | 可选。每个用户每分钟的 Playground 提问数 `askPerMinute`（默认 20）与 MCP `execute_sql` 次数 `sqlPerMinute`（默认 60）。超出时返回 `429 RATE_LIMITED`。 |
| `alarmTopicArn` | 可选。同账号宁夏的 SNS 主题，接收工作台 5XX、响应时间、CPU 与内存、会话表限流、健康目标数、Context SQL 失败及每日质量检查失败告警。 |
| `qualityChecks` | 可选。每日质量检查：`enabled`（默认 `true`）与 `timeUtc`（`HH:MM`，UTC，默认 `"18:00"`，即北京时间 02:00）。工作台每天在该时间后以服务身份对每个 Context 的生效修订运行全部启用规则；多个任务通过状态桶 `semantic/_schedule/quality/<日期>.json` 的条件写租约保证每天只运行一次。结果出现在“质量”页与概览页；有 error 级规则未通过时写入结构化日志 `sage.semantic.quality.schedule`，并向 CloudWatch 命名空间 `SAGE` 发布 `QualityRuleFailures`（按 `ContextId` 维度和不带维度各一份），触发告警 `<namespace>-quality-rule-failures`。任务角色只获得限定在 `SAGE` 命名空间的 `cloudwatch:PutMetricData`。标准问题需要提问人的身份，不做定时运行。设为 `{ "enabled": false }` 关闭。 |
| `accessGroups`、`oidc.groupsClaim` | 可选，推荐。把企业 IdP 组映射为 SAGE 访问组，例如 `{ "id": "east-planners", "idpGroups": ["sage-east-planners"], "grants": [{ "role": "planner", "domainId": "replenishment", "scopes": ["EAST"] }] }`。`groupsClaim` 为 JWT 中组列表的声明名，默认 `groups`。每个访问组部署一个数据角色和一个专属 Athena 工作组，见下文“按用户组的数据权限”。 |
| `semantic` | 可选。`domains[]` 为每个 Context 列出要扫描的 Glue 数据库（`databases`）和行级权限列（`scopes`，例如 `{ "id": "region", "label": "区域", "column": "region_code" }`）。未在 Lake Formation 注册的表数据位置写入 `dataLocations`（S3 桶或前缀 ARN）。`model` 可指定兼容 OpenAI 接口的模型和 `baseUrl`，省略时沿用 `deepSeek`。`answerWithModel` 为 `true` 时允许 Playground 把查询结果行发送给模型组织回答，默认关闭。省略整个 `semantic` 时扫描演示数据库。 |

`npm run deploy` 核对 AWS 调用账号，生成一次 cloud assembly，从同一产物执行 diff 与部署。终端会打印产物目录，保留对应源版本、配置和镜像摘要用于追踪和回退。也可用 `npm run diff -- .sage-local/production.json` 单独审查变更。所有业务栈使用 CloudFormation 删除保护，初始化参数和主体映射是部署配置，VocBench 密码在 ECS 任务内解析。

高级模式首次安装后，在基础设施就绪时执行一次 VocBench 项目初始化，轻量模式无需此步骤。初始化同时检查服务就绪和任务退出码。已创建管理员或从备份恢复的项目用 `reconcile` 恢复初始化，常规代码更新运行部署命令即可。

```bash
npm run deploy:initialize -- .sage-local/production.json
# 管理员已存在时
npm run deploy:initialize -- .sage-local/production.json reconcile
```

在 `<namespace>-Workbench` 栈读取 `HttpsLoadBalancer` 输出，再把证书覆盖的私有域名指向该 ALB。企业代理的 TLS SNI 应使用该域名。提供给集成方的端点见同一栈的 `ContextMcpUrl` 输出。

## 体验 Demo

部署完成后，演示 Context `replenishment`（华东工厂 `EAST`）已有自动批准的语义模型，修订审批人显示为 `demo-bootstrap`。为验收账号配置 `planner` 角色（或对应的访问组）后：

1. 在 Playground 提问，例如“华东工厂下周缺多少件？”“缺料组件有哪些合格供应商和报价？”。回答附带 SQL、Athena 执行 ID、语义模型修订和 SOP 条款。
2. 用 MCP 客户端依次调用 `list_contexts`、`search_context` 与 `execute_sql`，见 [Context 与 MCP 指南](context.md)。
3. 在工作台“语义模型”页查看演示模型的表、概念、关系、指标和已验证查询，或发起一次扫描体验从 Glue 生成草稿、审核与批准的流程。

## 高级模式：补货示例的发布清单流程

本节只适用于 `advanced` 模式中早期补货示例的发布清单流程，新安装的轻量模式请跳过。生产存储启动时为空。按 CloudFormation 的 `InputLocation` 输出，由数据接入角色向 S3 写入逐快照文件。输入使用无表头的 UTF-8 CSV，按列顺序写入，值中避免逗号和换行。已发布快照通过新增对象和快照 ID 更新，保留已发布的文件版本。表名和数据库可通过对应栈输出与 Glue 控制台确认。

| 栈后缀 | 输入用途 | CSV 列顺序 |
| --- | --- | --- |
| `Metrics` | 发布和 BI 使用的库存 | `inventory_snapshot_id, snapshot_id, plant_id, component_id, snapshot_at_utc, stock_units, scheduled_receipt_units, demand_units` |
| `Quality` | RDF4J 校验的供应资质 | `qualification_id, plant_id, snapshot_id, valid_from, valid_to` |
| `Supply` | 成品、资质及报价 | `plant_id, snapshot_id, snapshot_at_utc, record_kind, record_id, component_id, product_id, product_name, supplier_id, supplier_name, valid_from, valid_to, quote_version, unit_price_cny` |
| `Sources` | 独立数据源探测 | `inventory_snapshot_id, plant_id, component_id, snapshot_at_utc, available_units, net_demand_7d_units` |

库存时间列使用 Athena `timestamp` 格式，例如 `2026-12-27 01:00:00`。供应表的时点是毫秒精度的 UTC ISO 字符串，记录类型为 `bom`、`qualification` 或 `quote`。日期用 `YYYY-MM-DD`。资质表用 `\N` 表示空值。现有发布引擎按工厂快照校验，库存明细和供应明细各限 250 条，资质校验限 100 条。上线前按真实快照规模核对这些限制。

1. 数据负责人在工作台登记库存指标、资质和供应三张表，分别使用来源 ID `inventory-east`、`supplier-qualification-east` 和 `supply-east`。登记获批的加急补货 SOP，ID 为 `expedited-replenishment`，包含供货核验条款 4.2。
2. 编辑者导入生产 OWL，配置 R2RML 与已登记的库存、资质来源，再送审。R2RML 使用应用的[补货与资质词汇](../extensions/rdf4j/qualification-shapes.ttl)。审核者批准后封存项目版本。质量负责人用已接入的资质快照运行 RDF4J 校验。
3. 编辑者准备首个候选，核对 Ontop 与 Cube 对账结果。由独立审核者批准具体候选，再由发布者切换生效指针。正式问答与 BI 从该时点起共享同一份发布清单。
4. 分别用企业授权身份检查 `GET /v1/me`、`POST /v1/ask` 与 `POST /v1/contexts/replenishment/metrics/query`。问答和 BI 应返回同一业务快照与生效版本，未授权身份应被拒绝。检查 Workbench 的两个 ALB 目标健康、AgentCore `WEB` 端点为 READY，并把工作台健康告警接入运维通知。

## 接入自有 Glue Catalog

Context 是工作台的一级对象：每个 Context 汇集一项业务的数据源、文档、语义模型、本体、发布和授权，供 Playground 与数据 Agent 使用。Context 及其内容都在工作台“Context”页完成，保存在状态桶的 `admin/`、`documents/` 与 `semantic/` 前缀下（开启版本控制），无需修改部署配置或重新部署。

角色分两级：平台管理员（部署配置中 `oidc.roles` 授予的 `admin`）可以新建 Context、浏览 Glue 并挂载数据源；Context 管理员（在某个 Context 的“访问控制”页被授予 `admin`）管理该 Context 的文档、授权和设置，数据源页对其只读。

1. **新建 Context**：填写 ID、名称、别名、说明，以及可选的行级权限维度（例如“区域”“店铺”“工厂”）和维度取值。不设置维度时，授权覆盖整个 Context，数据源不需要权限列。Context 不限场景，例如电商、财务或供应链。
2. **挂载数据源**（“数据源”页，平台管理员）：浏览工作台能看到的 Glue 数据库和表，或按名称挂载尚不可见的数据库，可设置表名包含/排除规则和权限列（例如 `region_code`，仅在设置了行级权限维度时）。缺少权限列的表对获得授权的人全部可见，页面会列出这些表。挂载时检查 Lake Formation 权限与表存储位置注册：
   - 工作台角色是 Lake Formation 数据湖管理员时，挂载会自动授予工作台读取权限，状态为“可读取”。
   - 否则状态为“需要授权”，页面给出需要 Lake Formation 管理员执行的 `aws lakeformation grant-permissions` 命令；执行后点“重新检查”。表存储位置未在 Lake Formation 注册时，页面给出 `register-resource` 命令。
3. **上传文档**（“文档”页）：上传 SOP、术语表或制度文本（UTF-8 文本或 Markdown，最大 256 KB）。系统按编号或 Markdown 标题拆分章节，扫描和问答时作为业务规则使用。
4. **授权**（“访问控制”页）：为访问组或 OIDC 主体分配 Context 角色（例如 `planner`、`editor`、`reviewer`、`admin`）和可见的维度取值。保存授权、调整维度取值或归档后，立即按当前生效的语义修订同步 Lake Formation；失败项标为“未生效”，可以重试，授权本身不回滚。新建的 Context 与授权在所有工作台任务上立即生效。
5. **扫描**（“语义模型”页）：编辑者发起扫描。服务读取 Glue 表结构，用 Athena 抽样统计非空数、近似去重数和低基数非敏感列的样例值；配置模型后，把表结构、统计值、允许的样例值和文档章节发送给模型，生成概念、关系、指标、已验证查询和业务描述，逐项校验，无效内容丢弃并记入扫描报告。模型单次等待 240 秒，超时自动重试一次；仍失败时保存不含 LLM 内容的扫描结果，扫描报告显示错误码，可以稍后重新扫描。人工确认和导入的内容不会被扫描覆盖。指标按结构化定义生成：度量（聚合与列）、允许的维度（本表的列，或经唯一多对一关系到达的其他概念的列，写作 `概念.列`）、必带过滤条件和时间列与粒度。扫描同时根据表结构和文档推断候选业务规则，状态为“待定”。
6. **指标**（“语义模型”页）：编辑者可以修改指标的度量、维度、必带过滤和时间粒度，浏览器内即时校验。指标试运行由确定性编译器生成 SQL：只沿声明的多对一关系 JOIN，路径有歧义、会导致重复计数或维度不在允许范围时直接拒绝（`METRIC_*` 错误码），结果另行检查重复计数。数据 Agent 和 Playground 问到已定义指标时，用 MCP 工具 `query_metric` 走同一编译器，口径固定；无法绑定到指标的问题（例如排名、明细）才由模型写 SQL。
7. **本体**（“本体”页）：编辑者在关系图中选择概念或关系，在检查器中修改名称、同义词、主键、属性映射、关系基数与关联列，也可以新增、合并、删除，每次修改写入草稿并可撤销、重做。“AI 建议”根据编辑者描述的意图让模型提出一组修改，逐项校验后由编辑者勾选应用；模型只收到概念层、表与列的名称和类型及相关文档章节，不含样例值。“能力问题覆盖”对没有预期结果的标准问题做确定性检索，列出缺少的概念、关系、维度或指标，缺口可以一键交给 AI 建议。可以导入 Turtle（OWL/RDFS 类、属性与关系），导入内容视为人工确认；无法映射到数据表的类列为“待映射”。当前草稿或已批准修订可以导出为 Turtle。
8. **质量**（“质量”页）：
   - **业务规则**：类型为非空、唯一、取值范围、允许取值、引用完整性或自定义 SQL（只能读该 Context 的表），严重程度为 error 或 warning。规则可由扫描或“规则推断”从文档推断（待定，需人工确认），也可以手工编写；以服务身份检查全量数据，违规样例只对维度取值覆盖全部取值的编辑者、审核者和管理员显示。可对单条规则做抽样试运行。
   - **标准问题**：问题、可选的维度取值与预期结果（单值、行集合或“应拒绝”），比较方式为精确、数值容差或无序行集合，不用模型判分。可从已验证查询生成预期结果后人工确认；必选问题不通过会阻止发布。
   - **定时检查**：每天在 `qualityChecks.timeUtc`（UTC，默认 `18:00`）对每个 Context 的生效修订运行启用的规则，多个任务只运行一次；有规则未通过时写入 CloudWatch 指标 `SAGE/QualityRuleFailures` 并触发告警。`qualityChecks.enabled: false` 关闭定时检查。
9. **试运行与发布**：在“语义模型”页对草稿试运行指标或已验证查询，查看 SQL、结果和证据；数据 Agent 也可以用 `execute_sql` 的 `target: "draft"` 试运行草稿（需要同时具备问答与本体编辑权限，例如 `editor`）；草稿可读的表和行级权限列以已批准修订和 Context 配置为准，草稿自身不能扩大权限。编辑者提交后由另一名审核者批准。提交时自动启动发布门禁：以服务身份对该修订运行全部启用规则，并以提交人的身份经 Playground 链路提问启用的标准问题。批准前须有该修订已完成的规则运行（无 error 级规则未通过）和标准问题运行（无必选问题未通过），否则返回 `422 QUALITY_GATE_FAILED` 及明细，检查仍在运行时返回 `409 QUALITY_GATE_PENDING`；warning 级规则与非必选问题只记录。审核者不能跳过或重新运行门禁，由编辑者在“发布”页重新运行或修改后重新提交。门禁通过后用 Athena `EXPLAIN` 编译每条已验证查询；配置访问组时同步 Lake Formation 权限。批准的修订写入 RDF4J 的 `sage-semantic` 仓库，并立即成为该 Context 的 MCP 工具与 Playground 使用的上下文。“发布”页列出全部修订，可以比较任意两个修订，回滚同样需要审核。

部署配置中的 `semantic.domains`、`domains` 与 `scopeValues` 仍然有效（配置键名保持不变），这些 Context 在工作台显示为只读。

工作台角色的 Lake Formation 权限有两种选择：

| 方式 | 设置 | 效果 |
| --- | --- | --- |
| 工作台为 Lake Formation 管理员 | 由数据湖管理员把 Workbench 任务角色加入 Lake Formation 管理员 | 管理员在界面挂载任意数据库并自动授权，按访问组的行列授权也自动同步 |
| 逐库授权 | 数据湖管理员按界面给出的命令，对每个挂载的数据库授予工作台 `DESCRIBE`，以及所有表上带授权选项的 `DESCRIBE`、`SELECT` | 只有授权过的数据库可用，权限边界由数据湖管理员逐库控制 |

## 按用户组的数据权限

配置 `accessGroups` 后，`execute_sql` 与 Playground 的查询以调用者所属访问组的 IAM 角色执行，会话的 `SourceIdentity` 为用户的 OIDC subject（不符合 STS 字符规则时为其摘要），CloudTrail 与 Athena 记录可追溯到具体用户。每个组的查询结果写入独立的工作组和 S3 前缀，组之间无法读取彼此的结果。

批准语义模型修订时，Workbench 在标记批准前同步 Lake Formation；授权、维度取值变更和归档后也会同步：为每个组和每张带权限列的表创建 `sage_<组>_<表>` 数据单元格过滤器，例如 `plant_id IN ('EAST')`，并排除标记为 `restricted` 的列；把过滤器或表的 `SELECT` 授予组角色，撤销不再需要的授权和过滤器。同步失败时修订不会被批准，响应列出失败项。Workbench 同时保留基于 `EXPLAIN` 的范围检查，便于 Agent 获得可修正的错误。

前提与约束：

- 表的 S3 数据位置必须已在 Lake Formation 注册，Athena 才会使用 Lake Formation 下发的凭据读取数据。未注册时组角色会因缺少 S3 权限而失败。
- 部署角色需要能把语义数据库的 `DESCRIBE` 与表的 `SELECT`、`DESCRIBE` 连同授权选项授予 Workbench 任务角色。
- 建议一个 Glue 数据库只属于一个 Context。同一访问组通过多个 Context 读取同一张表时，Lake Formation 过滤器取各 Context 行范围的并集，并排除任一模型标记为 `restricted` 的列。
- `IAMAllowedPrincipals`、LF-Tag 授权以及不以 `sage_` 开头的过滤器不受 SAGE 管理，可能放宽访问，应由数据湖管理员清理。
- 分区列不能做列级排除。权限列应为字符串列。
- 用户同时属于对同一 Context 有 `ask` 权限的多个访问组时，查询以 `ACCESS_AMBIGUOUS` 拒绝。按 subject 配置的 `oidc.roles` 用户仍使用 Workbench 任务角色，只受 Workbench 的行级权限检查约束，生产环境建议全部改为访问组。
- 从配置中删除访问组前，先把它的授权改为空并批准一次修订，以撤销其 Lake Formation 授权。

## Playground 与 MCP 接入

Context 的修订批准后，Playground 问答经 AgentCore 调用同一组 MCP 工具：问到已定义指标时走 `query_metric`（确定性编译），否则由模型生成 SQL 后走 `execute_sql`。外部 Agent 使用 `<namespace>-Workbench` 栈的 `ContextMcpUrl` 输出接入，令牌为企业身份的 Bearer。问答链路、模型设置的运行语义和客户端协议见 [Context 与 MCP 指南](context.md)。

## 更新、备份与回退

保持账号、命名空间和网络设置稳定，用相同配置执行 `npm run deploy`。审查变更集中的状态资源替换和 IAM 变更，更新后重复问答、BI、授权和目标健康检查。应用制品回退使用上一个经验证的 cloud assembly 或同一源版本重新部署。业务数据回退在工作台切回已批准的旧发布，并核对固定快照、证据和 SOP。保留旧镜像与制品，避免基础设施和业务指针回退后引用已清理的内容。

需要从已归档的程序集恢复应用版本时，在同一目标账号执行以下命令。若变更涉及数据或资源结构，先确认旧版本可读取当前的持久状态。

```bash
npx cdk diff --app "$previous_assembly" --all
npx cdk deploy --app "$previous_assembly" --all --require-approval broadening
```

S3 制品与源数据启用版本控制，EFS 启用自动备份。检查账号的 AWS Backup 保留策略，按组织要求配置独立恢复点并定期验证恢复。Workbench 两个任务跨可用区运行，ALB 为浏览器保持会话关联。当前对话状态留在任务进程中，任务替换后客户端从新对话开始。VocBench 使用单写服务，服务替换时安排治理维护窗口。

## 2026 年 12 月 27 日宁夏部署与验收

在 `cn-northwest-1` 的 `sage-prodval` 命名空间验证了生产 CDK 入口。使用合成业务快照、私网 HTTPS JWKS、临时测试 OIDC 签发者和短期 ACM 证书。验收结束后保留该环境运行。测试证书有效至 2027 年 1 月 3 日。

| 检查项 | 实测结果 |
| --- | --- |
| 镜像与部署 | 构建 7 个 Linux AMD64 镜像和 1 个 Linux ARM64 镜像，并核对最终程序集对应的 8 个 ECR 摘要。12 个业务栈均达到 `CREATE_COMPLETE` 或 `UPDATE_COMPLETE`。 |
| 运行状态 | Workbench 在 `cn-northwest-1a` 和 `cn-northwest-1b` 各运行一个健康任务，两个 ALB 目标均健康。AgentCore `WEB` 端点为 `READY`，VocBench 初始化任务以退出码 0 结束。 |
| 首个业务发布 | 验证了空发布状态的数据源登记、OWL 与 R2RML 导入、独立审核、VocBench 封存、RDF4J SHACL 校验，以及 Ontop 与 Cube 对账。独立审核者批准候选后，发布指针切换至修订 1。 |
| 正式查询 | AgentCore、Cube BI 和 Orca 浏览器对同一发布、同一快照得出华东缺料 **40 件、1 种组件**。组件 A 的供货明细包含供应商甲、报价 `QT-001`、350 元及 SOP 4.2。组件 B 有记录且缺口为零，组件 Z 无记录。 |
| 接入与权限 | 通过 SSM 验证私网 HTTPS、证书主机名和远程 JWKS 读取。匿名请求与错误 issuer 返回 401，跨工厂查询返回 403。 |

生效发布为 `release-2fc095e645aef4a13c5a2a731e3d421dd2f7211a28e24b31e028225be8daa924`，绑定库存快照 `replenishment-east-2026-06-15t0100z`。发布请求 ID 为 `f43bf4ef-4f95-47e4-8b18-f347c33c7b56`。

本次验收修复了首发前的数据源和质量校验入口。具备对应权限的用户可以准备数据和校验候选，正式问答与 BI 继续要求生效发布。私有 CA 通过 `oidc.jwksCaPem` 单独应用于远程 JWKS 请求，仍执行 TLS 主机名校验。

回收旧调试环境时，先解除旧 Cube 与 VocBench 对已退役工作台安全组的引用，再清理两个非空的旧 Athena 工作组。14 个旧 CloudFormation 栈均达到 `DELETE_COMPLETE`。原保留策略留下了 8 个 S3 桶、2 个 EFS 文件系统、1 个 Glue 数据库、12 个 CloudWatch 日志组、4 项 Secrets Manager 凭据和 2 个 KMS 密钥。旧环境下线后，新环境的问答、BI 和权限复测通过，问答请求 ID 为 `c4b63c0e-e45b-45e7-9f6a-4ac7409464a6`。

本次操作的 ECR 摘要、栈终态、验收日志和浏览器截图保存在执行机的 `.sage-local/ningxia-production-validation/`。

## 2026 年 12 月 27 日宁夏 DeepSeek 与 MCP 复验

在 `sage-prodval` 使用原合成快照 `replenishment-east-2026-06-15t0100z` 和已生效发布复验。宁夏私网 MCP 端点为 `https://workbench.sage-prodval.sage.invalid/mcp`。

| 检查项 | 实测结果 |
| --- | --- |
| 镜像与运行状态 | 构建并发布本次变更的四个 ECR 镜像。Runtime、Workbench 与 VocBenchInitialization 栈均达到 `UPDATE_COMPLETE`。AgentCore `WEB` 端点运行版本 3 并处于 `READY`。Workbench 在两个可用区各有一个健康 ALB 目标。 |
| Playground | `deepseek-v4-flash` 生成补货 SQL，Athena 返回华东缺料 **40 件、1 种组件**，与同发布的 Cube BI 一致。组件 A 返回成品甲、成品乙、供应商甲、报价 `QT-001` 及 SOP 4.2。组件 B 缺口为零，组件 Z 无记录。浏览器的答案依据显示 DeepSeek 模型和 Athena 执行 ID。 |
| 独立 MCP 客户端 | 完成 `initialize`、`tools/list`、`get_context` 与库存、供应两类 `query_sql`。核对了发布版本、缺口、报价和 SOP。 |
| 访问控制 | 匿名 MCP 请求返回 401，只有 BI 权限的身份及外部浏览器 Origin 返回 403。工具拒绝跨工厂、过期发布和清单之外的 SQL。标准 HTTPS 监听器访问模型转发路径返回 404。 |

补货汇总的请求 ID 为 `33c80784-40c8-4c6b-a4d7-bf4dc0f34e06`，Athena 执行 ID 为 `46b6a320-1de6-4f5e-a99a-768a3feec046`。独立 MCP 客户端的库存和供应执行 ID 分别为 `68343e7a-9f06-44f5-94ec-c6ed13976834` 和 `cd637969-1daf-4c7e-b360-ef02e0467ff6`。ECR 摘要、测试日志和截图保存在执行机的 `.sage-local/ningxia-production-validation/`。

## 2026 年 12 月 29 日宁夏 Context 全流程验收

在 `sage-prodval` 用两个非补货场景的 Context 验收自助接入。数据为合成电商表 `sage_tip_shop.orders`、`customers`、`products`，DeepSeek 模型为 `deepseek-v4-flash`，全部操作通过工作台 API 与 MCP 完成，没有修改部署配置。

| 检查项 | 实测结果 |
| --- | --- |
| 新建与挂载 | `ecommerce-test` 设行级权限维度“区域”（`NORTH`、`WEST`），权限列 `region_code`；`product-catalog` 不设维度。挂载 `sage_tip_shop` 先返回“需要授权”及 Lake Formation 命令，执行后重新检查为“可读取”。 |
| 文档与授权 | 上传电商术语表，拆分为 5 个章节。授权 `planner` 仅可见 `NORTH`。新建 Context 后立即上传文档成功。 |
| 扫描 | `ecommerce-test` 生成 2 个概念、1 个关系、2 个指标、3 条已验证查询；`product-catalog` 生成 1 个概念、2 个指标、2 条已验证查询。 |
| 本体导入与导出 | 导入 Turtle：2 个类、3 个属性、1 个关系映射到表，`Promotion` 列为待映射。批准后导出的 Turtle 包含导入的 `Customer`、`Order`、`placedBy` 等定义。 |
| 试运行与发布 | 草稿试运行 GMV 指标返回 `NORTH` 838、`WEST` 567.5。两个 Context 各自提交并由另一身份批准，批准前 `EXPLAIN` 通过。 |
| MCP | `list_contexts` 列出四个 Context 及维度（`product-catalog` 显示无维度）。`execute_sql` 查询 `NORTH` GMV 返回 838，查询 `WEST` 返回 `SQL_SCOPE_REQUIRED`；`product-catalog` 无需维度条件即可查询。 |
| Playground | “华北区本月 GMV 是多少？金卡会员贡献了多少？”在 13 秒内回答 838 元、金卡 649 元，并引用术语表第 3 节；询问华西区返回 403；`product-catalog` 回答数码类商品“无线耳机，99.5 元”。 |

首次验收时 LLM 归纳超过 120 秒，扫描整体失败。现在单次等待 240 秒，超时重试一次，模型仍失败时保留扫描结果并在报告中显示错误码。

## 2026 年 12 月 29 日宁夏确定性指标、质量门禁与本体编辑验收

在 `sage-prodval` 的 `ecommerce-test`（行级权限维度“区域”）上验收 #15 的能力，模型为 `deepseek-v4-flash`。

| 检查项 | 实测结果 |
| --- | --- |
| 扫描 | 生成 5 个指标（例如 `gmv` = `SUM(amount_cny)`，维度含经关系到达的 `Customers.member_level`）、4 条已验证查询和 5 条待定规则，无丢弃项。 |
| 本体编辑 | 新增同义词、撤销、重做均写入新的草稿修订，历史记录 1 步。AI 建议提出 2 项同义词修改，校验通过后应用。 |
| 业务规则 | “订单金额非负”通过；“只允许华北订单”（验收用）违规 3 行，样例主键 `O-1003`、`O-1005`、`O-1006`。 |
| 能力问题覆盖 | “退款率最高的区域是哪个？”判为部分覆盖，缺概念与缺指标。 |
| 发布门禁 | 规则或标准问题仍在运行时批准返回 `409 QUALITY_GATE_PENDING`；启用违规规则后批准返回 `422 QUALITY_GATE_FAILED`（`rule northOnly: violated 3 rows`）；停用该规则重新提交后门禁通过，批准成功，生效修订记录门禁结果。标准问题“华北区的 GMV 是多少？”（预期 838）通过。 |
| `query_metric` | 华北 GMV 返回 838；按 `Customers.member_level` 分组返回金卡 649、普通 189，SQL 带重复计数检查列；查询华西返回 `SQL_SCOPE_REQUIRED`。 |
| Playground | “华北区的 GMV”“华北区金卡会员 GMV”“华北区各会员等级的 GMV”走确定性指标（`sqlProvider: metric`），答案 838、649、金卡 649 / 普通 189；“GMV 最高的客户”需要排序，退回模型生成 SQL，答案正确。 |

验收中发现并修复三个问题：规则违规样例的结果格式与 Athena 实际返回不一致，导致有违规的规则报 `SQL_FAILED`；扫描时引用跨概念维度的指标使已验证查询被误判丢弃；模型转发监听器缺少指标绑定路径，Playground 始终退回模型 SQL（已增加 CDK 测试覆盖全部转发路径）。

已知限制：从不带行级权限过滤的已验证查询生成标准问题会返回 `SQL_SCOPE_REQUIRED`，需要手工填写预期结果；标准问题以提交人的令牌运行，令牌过期或 Agent 暂时不可用时该题记为错误，需要重新运行门禁；定时检查不运行标准问题。

