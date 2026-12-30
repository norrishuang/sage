# 数据 Agent 接入

外部数据 Agent 通过 MCP 使用 Context，与 Playground 用的是同一组工具和同一套权限。

## 连接

- **端点**：Context 概览页“MCP 接入”区块中的地址，形如 `https://<工作台域名>/mcp`（Streamable HTTP）。
- **认证**：企业 IdP 签发的、代表最终用户的 Bearer 令牌。Agent 拿到的数据范围就是该用户在各 Context 中的角色和维度取值。
- **contextId**：概览页显示的 Context 标识。

## 工具

| 工具 | 用途 |
| --- | --- |
| `list_contexts` | 列出当前身份可用的 Context、行级权限维度和可见取值 |
| `search_context` | 按问题检索相关的表、概念、指标（含可用维度与时间粒度）、已验证查询和文档章节，并返回生效修订 |
| `describe_table` | 查看一张表的列、类型、说明和权限列 |
| `query_metric` | 按指标定义确定性地查询：选择指标、分组维度、过滤条件和时间范围，可 `dry` 只看编译后的 SQL |
| `execute_sql` | 执行一条只读 SQL；必须只读该 Context 的表，并按可见取值过滤权限列 |

推荐用法：先 `search_context`；问题能对应到指标时用 `query_metric`，否则参照返回的已验证查询写 SQL，用 `execute_sql` 执行。所有调用都带上 `search_context` 返回的 `revision`，修订变化时会收到 `RELEASE_STALE`，重新检索即可。

## 常见错误

| 错误码 | 含义 | 处理 |
| --- | --- | --- |
| `SQL_SCOPE_REQUIRED` | 受控表没有按可见的维度取值过滤 | 加上 `权限列 IN (...)`，取值见返回的 `allowed` |
| `SQL_TABLE_FORBIDDEN` | 读取了不属于该 Context 的表 | 只用 `search_context` 返回的表 |
| `METRIC_*` | 指标查询被编译器拒绝 | 见[指标](model.md#指标)中的错误码说明 |
| `RATE_LIMITED` | 超过每分钟调用上限 | 稍后重试 |

完整协议、请求示例和全部错误码见仓库中的 Context 与 MCP 指南（`docs/context.md`）。
