# SAGE Context 与 MCP 接入

SAGE Context 以生效发布为准，把获准业务域和工厂的数据快照、来源、只读查询及业务语义交给 Agent。当前生产配置支持华东工厂的补货业务。配置和首发步骤见[生产部署手册](production.md)。

## Playground 问答

`Playground → AgentCore → MCP get_context → SQL 生成 → MCP query_sql → Athena → Playground`

1. Playground 把问题提交给工作台的 `POST /v1/ask`。工作台验证企业 OIDC 身份，确定业务域、工厂和生效发布，再调用 AgentCore 的 `WEB` 端点。
2. AgentCore 携带用户授权调用 `get_context`，读取同一份发布的快照、表字段和 SQL 口径。AgentCore 根据问题选择库存或供应查询。
3. 配置 `deepSeek` 后，Playground 默认使用指定模型生成 SQL。省略该配置时使用 Context 提供的固定 SQL。已启用模型的环境也可在问答请求中传入 `"useModel": false`。模型调用失败时，请求返回查询错误。
4. AgentCore 调用 `query_sql`，MCP 服务校验语句并执行 Athena 查询。AgentCore 将结果整理成回答。Playground 展示生效版本、数据时点及查询依据，使用 DeepSeek 时显示模型名称，执行 SQL 时显示 Athena 执行 ID。

已发布问答和独立的 Cube BI 共享同一份发布清单。工作台维护人员从候选发布页试问草稿时，服务按候选制品、快照以及 Cube 和 Ontop 工具执行受控查询。

Workbench 的模型转发入口通过 ALB 的 8443 专用监听器接收请求，安全组只允许 AgentCore 连接该端口。Workbench 任务通过 `asm-exec` 解析凭据。发送给 DeepSeek 的内容包含问题、识别出的查询意图、生成 SQL 所需的表结构、查询示例及指标语义。Athena 数据行、报价结果、SOP 正文和用户 access token 保留在服务端。启用模型前按组织的数据出境规则核对问题内容和表元数据。

## 其他 Agent 或 MCP 客户端接入

1. 从 `<namespace>-Workbench` 栈的 `ContextMcpUrl` 输出取得私网 HTTPS `/mcp` 地址。客户端需要能解析并访问该域名，并信任工作台的 TLS 证书。
2. 选择 **Streamable HTTP**。每次请求发送 `Authorization: Bearer <access token>`。客户端从企业 IdP 获取并刷新 token，audience 使用工作台配置中的值。主体需要所查工厂的 `ask` 权限，例如 `planner`。
3. 完成 MCP `initialize`，通过 `tools/list` 发现工具。会话采用无状态处理。读取 `get_context` 的结果后，把其 `releaseId`、选中的操作和 SQL 传给 `query_sql`。

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `get_context` | `domainId`、`plant`，例如 `replenishment / EAST`。 | `releaseId`、发布摘要、快照、来源和工具修订、业务语义及允许的 `statements`。 |
| `query_sql` | `domainId`、`plant`、`releaseId`、`operation`、`sql`。从 Context 选取 `inventory` 或已发布的 `supply` 查询，保留 `?` 占位符。 | 经发布摘要校验的结果行、来源、Athena `queryExecutionId`，以及供应查询对应的 SOP 依据。 |

MCP 只执行 Context 中的参数化 SELECT。工厂、快照 ID 和时点由服务端绑定。每种查询上限为 250 行，并使用有单次扫描上限的 Athena 工作组。两次调用之间若切换了发布，重新运行 `get_context` 后再构造查询。处理工具响应时检查 `isError`，成功结果可从 `structuredContent` 读取。

[宁夏端到端验收](production.md#2026-年-12-月-27-日宁夏-deepseek-与-mcp-复验) · [早期 SageContext 工作台记录](archive/context-workbench.md)
