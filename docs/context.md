# SAGE Context 与 MCP 接入

SAGE 以 MCP Server 对外提供数据 Agent 所需的业务上下文和受控 SQL 执行。每个 Context 对应一项业务，内容来自审核者批准的语义模型修订，包括 Glue 表结构、业务概念与关系、指标口径、已验证查询和 SOP 条款。编辑者可以通过标准 Turtle 导入已有 OWL 本体，并在工作台补齐表和列的映射。 [本体如何进入 Context](guide/ontology.md#本体怎样进入-context) · [扫描与审批](production.md#接入自有-glue-catalog)

![SAGE 与企业 Agent 的 MCP 集成](architecture/mcp-integration.png)

## 接入方式

1. 从 `<namespace>-Workbench` 栈的 `ContextMcpUrl` 输出取得私网 HTTPS `/mcp` 地址。客户端需要能解析并访问该域名，并信任工作台的 TLS 证书。
2. 选择 **Streamable HTTP**。每次请求发送 `Authorization: Bearer <access token>`，token 由企业 IdP 签发，audience 使用工作台配置中的值。主体需要所查 Context 的 `ask` 权限，例如 `planner`。会话采用无状态处理。
3. 完成 `initialize` 后，通过 `tools/list` 发现工具。处理工具响应时检查 `isError`，成功结果和结构化错误都在 `structuredContent` 中。

## 工具

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `list_contexts` | 无 | `contexts`：当前身份可查询的 Context，每项含 `contextId`、名称、别名、生效的语义模型修订与批准时间、行级权限维度及其允许取值（未设置维度时 `scopes` 为空），以及表和指标数量。 |
| `search_context` | `contextId`、`question` | `context`（Context 的名称与描述），与问题相关的表和列（类型、角色、描述、同义词、非敏感样例值）、join 路径、指标表达式、已验证查询、SOP 条款、权限列、`allowedScopeValues`、SQL 方言与规则，以及 `revision`。 |
| `describe_table` | `contextId`、`table` | 一张表的全部列与关系。 |
| `execute_sql` | `contextId`、`sql`、可选 `revision` | 列定义、最多 1000 行结果、`truncated`、Athena `queryExecutionId`、扫描字节数，以及服务端核对的表和范围。 |
| `query_metric` | `contextId`、`metrics`，可选 `groupBy`、`filters`、`timeRange`、`limit`、`scopeValues`、`dry`、`revision` | 由确定性指标编译器生成的 `sql`、指标列（`metrics`）、`parameters`、`warnings`，以及与 `execute_sql` 相同的结果字段。`dry` 为 `true` 时只编译不执行。 |

`search_context`、`describe_table`、`execute_sql` 与 `query_metric` 的结果都带有 `contextId` 和 `revision`。它们默认使用已批准的修订。具有 `ontologies.write` 权限的编辑者可传入 `"target": "draft"` 查询当前草稿，规则见[试算与草稿试问](#试算与草稿试问)。

推荐流程：`search_context` → 问题能由返回的指标回答时调用 `query_metric`；否则 Agent 按返回的表、join 和指标写一条 Athena（Trino）SELECT → `execute_sql`。两者都传入 `revision`。若返回 `RELEASE_STALE`，重新调用 `search_context`。

## 确定性指标查询

`query_metric` 不经过大模型写 SQL：服务端用确定性指标编译器（`semantic/metric-compiler.mjs`）把指标、维度、过滤和时间范围编译成一条语句，只按语义模型中声明的关系、沿多对一方向关联，并在每张读取的表上按调用者的维度取值追加权限列过滤。编译出的语句与 `execute_sql` 一样经过 `EXPLAIN` 检查、以调用者的访问组角色执行，计入同一 SQL 频率限制并写入审计（`mcp.query_metric`，含指标 ID 与 Athena 执行 ID）。`dry` 预览不执行，也不计入频率限制。

请求字段：

- `metrics`：1 至 16 个指标 ID，须来自同一张基表。
- `groupBy`：维度引用（本表列名，或经关系到达的 `概念.列`），时间维度可写成 `{ "dimension": "snapshot_at_utc", "grain": "day" }`。
- `filters`：`{ dimension, op, value | values }`，`op` 为 `=`、`!=`、`<`、`<=`、`>`、`>=`、`in`、`not_in`、`between`、`is_null`、`is_not_null`。取值只能是字符串或数字，按列类型以字面量转义。
- `timeRange`：`{ from?, to? }`，作用于指标的时间维度，`from` 含、`to` 不含。
- `limit`：默认 100，最多 1000。
- `scopeValues`：把行级权限维度收窄到允许取值中的一部分，例如 `{ "plant": ["EAST"] }`，不能扩大。

`search_context` 返回的每个指标带有 `query`：可用维度列表（每项含引用、所在表、列、类型，经关系到达的标 `joined`，权限列标 `scope`）、时间维度与可用粒度。

维度取值超出调用者权限时（`scopeValues` 或对权限列的 `=`、`in` 过滤）返回 `SQL_SCOPE_REQUIRED` 与 `allowed`，不会静默返回空结果。`target: "draft"` 的权限与 `execute_sql` 相同；草稿中未确认行级权限而被排除的关联表返回 `SQL_TABLE_FORBIDDEN`。编译或执行被拒绝时返回以下代码，`detail` 指出出问题的指标、维度或过滤：

| 代码 | 含义 |
| --- | --- |
| `METRIC_NOT_FOUND` | 修订中没有该指标 |
| `METRIC_DEFINITION_INVALID` | 指标定义无法编译 |
| `METRIC_MIXED_BASE` | 多个指标不在同一基表，或必带过滤无法合并 |
| `METRIC_DIMENSION_NOT_ALLOWED` | 维度不在每个指标的允许维度中 |
| `METRIC_DIMENSION_UNREACHABLE` | 没有声明的关系能到达该维度 |
| `METRIC_AMBIGUOUS_JOIN` | 到达该维度的关系路径不止一条 |
| `METRIC_FAN_OUT` | 需要沿一对多方向关联，会重复计数 |
| `METRIC_FAN_OUT_DETECTED` | 执行后发现基表记录被重复关联，结果已拒绝 |
| `METRIC_GRAIN_NOT_ALLOWED` | 时间粒度不适用 |
| `METRIC_FILTER_INVALID` | 过滤或时间范围与列类型不符 |
| `BAD_REQUEST` | 请求结构不符合上述字段 |

## SQL 执行规则

`execute_sql` 先做词法检查，再用 Athena `EXPLAIN (TYPE IO)` 由引擎解析语句实际读取的表和下推的过滤条件，通过后才执行：

- 只接受一条只读 SELECT 或 WITH 语句，不接受注释、DDL、DML、`TABLE(...)` 表函数。
- 只能读取已批准语义模型中的表。CTE、视图展开后的基表与 `information_schema` 等系统表都在检查范围内。
- Context 未设置行级权限维度时不要求范围过滤。已设置时，带权限列的表必须按调用者允许的取值过滤，例如 `WHERE plant_id IN ('EAST')`。过滤可写在任一 join 表上，只要引擎能把条件传递到每张受控表。
- 查询在独立的 `<namespace>-sage-context-sql` Athena 工作组执行，受单次扫描上限和 30 秒执行时间限制。

错误以结构化形式返回，Agent 可据此自行修正后重试：

| 代码 | 含义 | 附加字段 |
| --- | --- | --- |
| `SQL_REJECTED` | 不是单条只读 SELECT | `reason` |
| `SQL_INVALID` | Athena 无法编译语句 | `detail`（已去除 ARN、账号和 S3 地址） |
| `SQL_TABLE_FORBIDDEN` | 读取了模型之外的表 | `tables` |
| `SQL_SCOPE_REQUIRED` | 受控表缺少范围过滤或超出允许取值 | `table`、`column`、`allowed` |
| `SQL_TIMEOUT`、`SQL_SCAN_LIMIT` | 超过时间或扫描上限 | — |
| `SQL_FAILED` | 执行失败 | `detail`（仅 Athena 错误类型） |
| `NO_SEMANTIC_MODEL`、`RELEASE_STALE`、`FORBIDDEN` | 尚无批准的模型、模型已更新或无权访问 | — |
| `ACCESS_AMBIGUOUS`、`ACCESS_UNAVAILABLE` | 用户属于多个访问组，或无法取得组角色凭据 | `groups` |

配置访问组后，`execute_sql` 以调用者所属组的 IAM 角色执行，会话带有用户的 `SourceIdentity`，Lake Formation 按该组的数据单元格过滤器强制行列权限，即使语句未加范围条件也只返回该组可见的行。`list_contexts` 与 `search_context` 显示的 `allowedScopeValues` 与执行时生效的范围一致。用户属于多个对该 Context 有权限的访问组时返回 `ACCESS_AMBIGUOUS`。权限配置见[生产部署手册](production.md#按用户组的数据权限)。

## Playground 问答

`Playground → AgentCore → search_context → 指标绑定 → query_metric → 回答`

`绑定失败或指标查询被拒绝时：→ 模型生成 SQL → execute_sql（失败时带错误修正）→ 回答`

配置模型且 `search_context` 返回了指标时，AgentCore 先请 Workbench 模型中转（`/internal/model/semantic-bind`）把问题绑定为一次 `query_metric` 请求：`{ metrics, groupBy, filters, timeRange }`，问题不能完全由指标回答时模型返回 `{ "none": true }`。Workbench 校验绑定中的每个指标与维度都存在于模型且被所有指标允许，字符串过滤值须为该列的样例值，权限列取值须在调用者（及所选范围）允许的取值中，并且请求能够编译；不满足时返回空绑定并在审计中记录原因（`none`、`no_metric`、`metric`、`dimension`、`value`、`shape` 或 `METRIC_*`）。绑定通过后 AgentCore 调用 `query_metric`，范围收窄到所选的维度取值。绑定为空、部分匹配、编译或执行返回 `METRIC_*` / `SQL_*` 错误、结果超出所选范围时，回到模型生成 SQL；访问错误与 `RATE_LIMITED` 直接结束本轮。一轮的查询次数（指标查询计为一次）仍最多三次，时间上限不变。

响应的 `context.sqlProvider` 为 `metric`（确定性指标）、`deepseek`（模型生成 SQL）或 `verified-query`（已审核查询）。指标回答的 `evidence.metricQuery` 为执行的绑定，`evidence.metrics` 为所查指标，`sql` 为编译出的语句。审计记录 `agent.sqlProvider`，回退时 `agent.metricFallback` 记录原因（`NO_BINDING`、`BINDING_REJECTED`、`BIND_UNAVAILABLE`、`METRIC_*` 或 `SQL_*`）。Playground 显示“确定性指标”或“模型生成 SQL”，并在右侧“回答详情”的“编译 SQL”中显示指标 ID 与语句。

配置模型后，SQL 由模型生成。未配置模型或问答请求传入 `"useModel": false` 时，AgentCore 选用与问题最匹配的已验证查询，同样经 `execute_sql` 执行。回答默认由结果行确定性生成；部署配置 `semantic.answerWithModel` 为 `true` 时，才把结果行（最多 100 行）发送给模型组织回答。发送给模型的内容为问题、表结构与描述、指标口径、SOP 摘要和非敏感列的样例值，用户 access token 不会发送给模型。启用前按组织的数据出境规则核对。

## 试算与草稿试问

审核前可用两种方式核对口径，两者都需要该 Context 的 `ontologies.write` 权限，都不改变生效修订：

- **试算**：`POST /v1/contexts/:id/semantic/trial`，请求体为 `{ revision, kind, id?, sql?, dimensions? }`。`kind` 为 `metric`、`verifiedQuery` 或 `sql`。前两种用 `id` 指定修订中的指标或查询，`dimensions` 可从指标已声明的维度中选取。指标试算由确定性指标编译器（`semantic/metric-compiler.mjs`）生成语句：只按已声明的关系、沿多对一方向关联，经关系到达的维度（`概念.列`）须显式选取，省略 `dimensions` 时只按指标自身表上的维度分组；歧义路径、一对多方向和关联后出现重复计数分别返回 `METRIC_AMBIGUOUS_JOIN`、`METRIC_FAN_OUT` 和 `METRIC_FAN_OUT_DETECTED`。语句经过与 `execute_sql` 相同的检查和身份执行，计入同一 SQL 频率限制，最多返回 50 行，并返回扫描量与 Athena 执行 ID。失败时返回 `SQL_*` 或 `METRIC_*` 错误，`details` 为 `{ field, message }` 列表。
- **草稿试问**：`POST /v1/ask` 同时传入 `contextId` 与 `"target": "draft"`。响应的 `view` 为 `draft`，`revision` 为回答所用的草稿修订，`restrictedTables` 列出未参与回答的表。

每个指标和已验证查询保留最近一次试算，由 `GET /v1/contexts/:id/semantic/trials`（`ontologies.read`）返回，并显示在发布页。保存内容最多 10 行，仅在查看者的授权覆盖该次试算读取的全部维度取值时显示数据行。临时 SQL 的结果不保存。

草稿由编辑者编写，因此不能自行决定数据权限。查询未批准的修订时：

- 只能读取已批准修订中的表，以及 Context 已挂载数据库中符合筛选条件的表。
- 已批准的表沿用已批准的行级权限列；新表使用数据源配置的权限列。草稿删除或改动这些绑定不会生效，直到新修订获批。
- 数据源未配置权限列且草稿也未绑定时，只有具备全部维度取值的编辑者可以读取该表。
- 访问组成员以组角色执行。新表在修订获批并同步 Lake Formation 之前，对组角色仍不可读。

尚无批准语义模型的 Context 不能问答：Playground 返回 `409 NO_ACTIVE_RELEASE`，先在工作台扫描并批准一个修订。早期发布清单问答的 `get_context` 与 `query_sql` 工具已随高级部署模式移除，历史记录见[开发归档](archive/context-workbench.md)。
