# SAGE Context 与 MCP 接入

SAGE 以 MCP Server 对外提供数据 Agent 所需的业务上下文和受控 SQL 执行。每个 Context 对应一个业务域，内容来自审核者批准的语义模型修订，包括 Glue 表结构、业务概念与关系、指标口径、已验证查询和 SOP 条款。语义模型的扫描与审批见[生产部署手册](production.md#接入自有-glue-catalog)。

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

`search_context`、`describe_table` 与 `execute_sql` 的结果都带有 `contextId` 和 `revision`。

推荐流程：`search_context` → Agent 按返回的表、join 和指标写一条 Athena（Trino）SELECT → `execute_sql`，并传入 `revision`。若返回 `RELEASE_STALE`，重新调用 `search_context`。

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

`Playground → AgentCore → search_context → 模型生成 SQL → execute_sql（失败时带错误修正，最多重试两次）→ 回答`

配置模型后，SQL 由模型生成。未配置模型或问答请求传入 `"useModel": false` 时，AgentCore 选用与问题最匹配的已验证查询，同样经 `execute_sql` 执行。回答默认由结果行确定性生成；部署配置 `semantic.answerWithModel` 为 `true` 时，才把结果行（最多 100 行）发送给模型组织回答。发送给模型的内容为问题、表结构与描述、指标口径、SOP 摘要和非敏感列的样例值，用户 access token 不会发送给模型。启用前按组织的数据出境规则核对。

尚无批准语义模型的 Context 沿用早期的发布清单问答，工具为 `get_context` 与 `query_sql`，两者同样以 `contextId` 指定 Context，见[早期 SageContext 工作台记录](archive/context-workbench.md)及 [2026 年 12 月宁夏复验](production.md#2026-年-12-月-27-日宁夏-deepseek-与-mcp-复验)。
