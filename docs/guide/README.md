# SAGE 使用指南

SAGE 把企业自己的数据表和业务文档整理成经审核的“业务上下文”（Context），让业务人员在 Playground 用中文问数，让数据 Agent 通过 MCP 取得口径一致、权限受控的数据。本指南按角色和功能模块说明每个页面做什么、怎么用。工作台中每个模块标题旁的 **?** 链接会直接打开本指南的对应章节。

## 我是谁，从哪里开始

| 角色 | 你通常要做的事 | 从这里开始 |
| --- | --- | --- |
| 平台管理员 | 新建 Context、挂载 Glue 数据库、确认 Lake Formation 权限 | [平台管理员](roles.md#平台管理员) |
| Context 管理员 | 管理某个 Context 的成员与权限、文档和设置 | [Context 管理员](roles.md#context-管理员) |
| 编辑者 | 扫描数据、完善语义模型和本体、编写业务规则与标准问题、提交审核 | [编辑者](roles.md#编辑者) |
| 审核者 | 检查修订差异和发布门禁，批准或退回 | [审核者](roles.md#审核者) |
| 问数用户 | 在 Playground 提问，读懂答案和依据 | [问数用户](roles.md#问数用户) |
| 数据 Agent 开发者 | 让自己的 Agent 通过 MCP 使用 Context | [数据 Agent 接入](agents.md) |

## 功能模块

| 模块 | 作用 |
| --- | --- |
| [Context 列表与概览](contexts.md) | 所有 Context 的状态；单个 Context 的标题栏、治理流程、覆盖图、发布门禁和最近活动。 |
| [数据源](sources.md) | 把 Glue 数据库挂到 Context，检查 Lake Formation 权限。 |
| [文档](documents.md) | 上传 SOP、术语表、制度，让扫描和问答遵循业务规则。 |
| [语义模型](model.md) | 扫描生成草稿；查看和编辑数据表、概念、关系、指标、已验证查询；试运行。 |
| [本体](ontology.md) | 可视化编辑概念与关系、撤销重做、AI 修改建议、能力问题覆盖、Turtle 导入导出。 |
| [质量](quality.md) | 业务规则、规则推断、标准问题和每日定时检查。 |
| [发布](releases.md) | 提交审核、发布门禁、批准、修订对比与回滚。 |
| [访问控制](access.md) | 行级权限维度、成员授权、Lake Formation 同步。 |
| [Playground 与试问](playground.md) | 用中文提问，理解答案、SQL 和依据。 |
| [设置](settings.md) | Context 的名称、说明与归档；系统设置。 |

不清楚某个词的意思，见[术语表](glossary.md)。
