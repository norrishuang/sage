# 在亚马逊云科技中国区用 SAGE 自建 Context 解决方案，让自有 Data Agent 通过 MCP 接入

如果团队已经有采购助手，计划员可以在熟悉的聊天窗口继续问「华东工厂缺什么、找谁补货」。开发者给助手接入 **SAGE 的 MCP 服务**，它就能检索企业审核过的业务定义，按提问人的权限查数据，并把依据带回原来的对话。采购助手、BI 助手和 SAGE 自带的 Playground 可以各用各的模型，共用同一个业务 Context。

华东工厂急缺组件 A。报价表里，供应商甲报 350 元一件，供应商乙报 280 元一件。如果 Data Agent 只拿到这张表，按单价排序再取第一行就会选出乙。采购员问的却是「**2026 年 6 月 15 日这一天，谁有资格给华东工厂供这款组件？**」

乙的资质在 6 月 14 日到期。报价表里的 280 元完全正确，直接据此给出的采购建议却会出错。这是开源项目 **SAGE（Semantic Agent Grounding Engine）** 自带的补货样例。下面用这批数据看一看，业务规则如何从工作台走进你自己的 Agent。[SAGE 项目仓库](https://github.com/norrishuang/sage)

## 从一句「谁能供货」开始建本体

数据库的 schema 告诉 Agent，`supplier_id` 是字符串，`valid_to` 是日期。**业务本体（ontology）** 则告诉它，报价和供货资质是两种业务对象，各自对应哪张表，它们通过什么关系连起来。对采购来说，供应商给某家工厂的组件报过价、持有一条资质记录、在补货当天资质有效，是三个需要分别取证的事实。

在这个场景里，可以从计划员常问的两句话倒推模型。

| 业务问题 | 要建模的知识 | 漏掉后会怎样 |
| --- | --- | --- |
| 缺多少件，会影响哪些成品？ | 库存按「工厂、组件、快照」记录。一个组件可用于多个成品，缺口应先按组件计算。 | 组件 A 用于两个成品。先关联物料清单再汇总，会把同一笔缺口算两遍。 |
| 哪些供应商能给这个组件补货？ | 报价与资质按「工厂、组件、供应商」匹配，再以业务日期检查资质有效期。 | 只取最低报价会把资质过期的供应商选进来。 |

SAGE 把「有哪些对象、属性如何映射到列、对象怎样关联」放在本体里，再把指标定义、已验证 SQL 和采购规程（SOP）章节放进同一个 **Context（业务上下文）**。例如，本体给出报价到资质的关联键，《加急补货 SOP》4.2 则规定资质起止日期均含当天。编辑者可以先用「能力问题覆盖」检查真实问题涉及的概念、关系和维度，再给问题填入预期结果，检验最后查出的数。

## 把 SAGE 接到自己的 Agent

SAGE 工作台负责维护和发布 Context，面向 Agent 的入口是一个标准 **MCP（Model Context Protocol）** 服务。图中左下方的「外部数据 Agent / 脚本」代表企业自己的应用，它携带提问人的身份，经私有负载均衡器连接工作台的 `/mcp`。应用用自己的模型选择工具、组织答案，SAGE 提供业务定义、执行查询并落实数据权限。第二个团队获得授权后，可以直接使用第一个团队已经发布的 Context。内置 Playground 也是这套工具的一个客户端。

![企业自有 Agent 获取用户令牌后，通过私有入口调用 SAGE MCP 服务，并按访问组权限查询数据](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/architecture/security-integration.png)

### 在已有 MCP 客户端中添加 SAGE

接入前，从平台管理员处确认三件事。

- **服务地址。** 在 Context 概览页的「MCP 接入」复制完整 HTTPS 地址，也可以查看 Workbench 栈的 `ContextMcpUrl` 输出。协议选 **Streamable HTTP**。端点位于私有负载均衡器后，运行客户端的机器需要能解析该域名、通过企业内网或 VPN 访问它，并信任它的 TLS 证书。
- **调用身份。** 每次请求在 `Authorization: Bearer <access_token>` 中传递企业身份提供方（IdP）签发的当前用户访问令牌。`aud` 要匹配工作台配置，这个用户还需要目标 Context 的问数权限，例如 `planner`。多人共用一个聊天入口时，由应用后端为每次请求绑定对应用户。后台定时任务可以使用单独授权的服务身份。
- **业务域。** 概览页同时给出 `contextId`，内置补货样例为 `replenishment`。一个端点可以服务多个 Context，Agent 也可以先调用 `list_contexts`，让用户从自己有权查询的业务域中选择。

个人试用时，可以用 Kiro IDE 连接 SAGE。在项目根目录的 `.kiro/settings/mcp.json` 中添加下面的 `sage` 服务项，把 `url` 换成 Context 概览页复制的 MCP 端点，并在启动 Kiro 的环境中设置当前用户的 `SAGE_USER_ACCESS_TOKEN`。连接后，在 Kiro 对话框里问「我能查询哪些业务域？」，即可通过 `list_contexts` 核对当前账号的访问范围。[Kiro 官方 MCP 配置指南](https://kiro.dev/docs/mcp/configuration/)

```json
{
  "mcpServers": {
    "sage": {
      "url": "https://sage.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${SAGE_USER_ACCESS_TOKEN}"
      }
    }
  }
}
```

### 在自己的 Python Agent 中注册工具

如果已有应用是用 Python 写的，集成点就在它组装工具列表的地方。以下用 Strands Agents 1.71.0 举例（`pip install strands-agents==1.71.0`）。把应用现有的模型、工具、提示词和当前会话的历史消息传进来，再把 SAGE 的 MCP 客户端加入工具列表。`user_access_token` 由当前请求的登录会话提供，只进入 HTTP 请求头。

```python
from strands import Agent
from strands.tools.mcp import MCPClient


def ask_with_sage(
    question, *, model, existing_tools, system_prompt, mcp_url, user_access_token, history=None
):
    sage = MCPClient(
        url=mcp_url,
        headers={"Authorization": f"Bearer {user_access_token}"},
    )
    data_instructions = (
        "涉及业务数据时，先用 list_contexts 选业务域，再用 search_context 查口径。"
        "有对应指标就用 query_metric，否则参照已验证查询用 execute_sql。"
        "查询时传入刚检索到的 revision，回答时给出所用口径和依据。"
    )
    with Agent(
        model=model,
        messages=history,
        tools=[*existing_tools, sage],
        system_prompt=system_prompt + "\n" + data_instructions,
        callback_handler=None,
    ) as agent:
        return str(agent(question))
```

这里用一个请求创建一个带用户身份的客户端。华东和华南的计划员即便打开同一个采购助手，SAGE 也会分别解析各自的用户组和可见工厂。其他框架可以用各自的远程 MCP 适配器注册同一组工具。[Strands MCP 接入文档](https://strandsagents.com/latest/documentation/docs/user-guide/concepts/tools/mcp-tools/)

### 用一个问题验收接入

在自己的 Agent 里问「华东工厂 2026 年 6 月 15 日的库存快照中，未来七天缺口件数是多少、涉及几种缺料组件？」。以能查看华东的计划员为例，可以在客户端的工具调用记录里核对这条路径。

| 工具调用 | 这一步应该看到什么 |
| --- | --- |
| `list_contexts`，参数为 `{}` | 返回可用域 `replenishment`，工厂维度 `plant` 的允许取值中包含 `EAST`。 |
| `search_context`，传 `contextId` 和原问题 `question` | 返回缺口件数 `shortageUnits`、短缺组件数 `shortComponentCount`、相关 SOP 章节，以及本次检索的 `revision`。 |
| `query_metric`，传同一个 `contextId`、`revision` 和这两个指标 ID（`metrics`） | 用 `scopeValues={"plant":["EAST"]}` 收窄到华东，`timeRange={"from":"2026-06-15","to":"2026-06-16"}` 选择 15 日的快照，结束日期不含。样例结果为 **缺 40 件，涉及 1 种组件**。 |

首次联调可以给 `query_metric` 加上 `dry: true`，先看编译 SQL 中的工厂和日期条件。正式执行后，应用可以把结果行、计算口径和 Athena 执行 ID 一起返回给用户。

计划员接着问「那谁能供货？」。自有 Agent 可以结合对话历史，把问题补成「华东工厂 6 月 15 日缺料的组件有哪些合格供应商和报价？」交给 `search_context`。它会找到资质与报价的关联键、SOP 4.2 和已验证查询 `short-component-suppliers`。需要核对列时用 `describe_table`，然后把只读 SQL、`contextId` 和本次 `revision` 交给 `execute_sql`。按当天有效期筛选后，结果为 **S-01，350 元/件，报价版本 V1**。这两条路径都用 Strands 客户端连到项目的 MCP 服务在本地跑过，验证时由 DuckDB 在样例 CSV 上执行 SQL，云上部署由 Athena 执行。

如果自己用 MCP SDK 处理响应，先检查 `isError`，再从 `structuredContent` 读取结果或错误详情。若查询返回 `RELEASE_STALE`，说明两次调用之间发布了新修订，重新检索并按新修订构造查询即可。这样每个接入方都能说明自己的答案用了哪一版口径。[SAGE MCP 工具参数与返回字段](https://github.com/norrishuang/sage/blob/main/docs/context.md)

## 为什么在亚马逊云科技中国区做 SAGE

AWS Context 是托管服务，能把分散在数据源和文档里的业务知识组织成上下文图，供 Agent 通过 MCP 或 API 使用。**截至 2026 年 12 月 31 日**，官方支持区域列出美国东部（弗吉尼亚北部）、美国西部（俄勒冈）和欧洲（爱尔兰）。北京和宁夏尚未列入，使用中国区账号的团队目前无法在本区域直接开通这项服务。[AWS Context 服务介绍](https://docs.aws.amazon.com/context/latest/userguide/what-is-service.html) · [官方支持区域](https://docs.aws.amazon.com/context/latest/userguide/what-is-supported-regions.html)

另一条路是部署开源的 **Context Ontology Accelerator（COA）**。SAGE 参考了它从扫描数据源、建立本体到为 Agent 提供上下文的思路。项目评估的 **COA v0.4.1** 在部署指南中明确列出中国区不受支持。它用 Amazon DataZone 管理命名空间和数据资产，用 OpenSearch Serverless 做向量检索，并依赖 Bedrock 的生成与嵌入模型。部分栈按商业分区 `aws` 构造 ARN，默认模型配置使用美国跨区域推理配置文件。迁到中国分区 `aws-cn` 需要修改代码并逐项适配这些依赖。[COA v0.4.1 区域前提](https://github.com/aws/context-ontology-accelerator/blob/v0.4.1/external-docs/content/deploying.md#region-prerequisites)

SAGE 的出发点是复用中国区团队手上已有的数据湖。Glue 已经登记了业务表，Athena 已经能查询 S3，缺的是让不同 Agent 共用一份经过审核的业务口径，并沿用湖里的行列权限。团队在自己的账号中部署 SAGE，此后每增加一个业务域，都可以在工作台里接入。

## 方案架构

![SAGE 在亚马逊云科技中国区的部署架构，包含私有工作台、AgentCore、RDF4J、Athena 和 Lake Formation](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/architecture/sage-architecture.png)

项目用四个 CDK 栈部署。**Data** 提供补货演示数据和 Athena 工作组，**Runtime** 配置网络和运行在 Amazon Bedrock AgentCore Runtime 上的内置 Agent。**Rdf4j** 用 ECS Fargate 和 EFS 保存已发布的语义图，**Workbench** 提供私有负载均衡入口、工作台和 MCP Server。[查看架构原图](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/architecture/sage-architecture.png)

1. **发布一次业务口径。** 工作台读取 Glue 表结构，用 Athena 对列做抽样画像，结合 SOP 生成语义模型草稿。编辑者修改后提交，质量检查通过，再由另一名审核者批准。S3 保存文档、修订和审核记录，RDF4J 保存对应修订的语义图。库存和报价明细仍由 Athena 从客户数据湖读取。
2. **接收两种入口的提问。** Playground 把问题交给 AgentCore 中的内置 Agent。外部应用在自己的运行环境中完成编排，直接调用 Workbench 的 MCP Server。两条路径的正式问答都使用已批准的修订。
3. **以提问人的权限取数。** 工作台用 Athena `EXPLAIN` 检查实际要读的表和权限列，再以用户所属访问组的 IAM 角色执行查询。Lake Formation 的数据单元过滤器约束可见行列。例如，只获准查看华东工厂的计划员通过自己的 Agent 提问，数据权限同样跟随这个身份。[企业 Agent 接入](https://github.com/norrishuang/sage/blob/main/docs/guide/agents.md) · [访问控制界面与说明](https://github.com/norrishuang/sage/blob/main/docs/guide/access.md)

部署时还要区分数据查询和模型调用。项目可配置外部 DeepSeek API 归纳语义或生成 SQL，模型会收到该步骤需要的表结构、问题或文档片段。列画像中的样例值可以关闭发送。内置 Playground 默认在应用内组织查询结果，开启模型撰写答案后才会把结果行交给模型。企业自有 Agent 则由接入方决定怎样处理 MCP 返回的结果行，以及哪些字段会进入自己的模型。[架构与模型数据边界](https://github.com/norrishuang/sage/blob/main/docs/architecture.md)

## 在工作台里维护和使用 Context

### 接入数据表和业务文档

平台管理员建立 Context，挂载 Glue 数据库，选择纳入扫描的表。编辑者上传 SOP、术语表或指标说明，工作台按章节拆分文档。扫描产生的候选概念、关系和规则会标出来源，下一次扫描会保留人工确认和导入的定义。下图的供应链 Context 已覆盖四张表，编辑者可以同时看到草稿、生效修订，以及表之间已有的关联。

![供应链 Context 概览中的四张表、覆盖关系和修订状态](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/context-overview.png)

### 把口头术语落到表和列

在「本体」页选中「供应商资质」，右侧检查器可以编辑业务名称、同义词、主键和属性映射。选择一条关系还能核对关联列和基数。维护者可以用 Turtle 格式交换已有本体，也可以用一句业务描述请求 AI 提出修改，逐条校验后勾选应用。

![本体编辑器选中供应商资质，左侧为关系图，右侧为属性检查器](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/ontology.png)

### 固定指标的计算口径

图中的 `shortageUnits` 把「缺口件数」定义为逐组件计算 `max(0, 七天净需求 − 可用库存)` 后再求和，单位为件。这样组件 B 的富余库存不会抵消组件 A 的短缺。指标还声明允许使用的维度、过滤条件和时间粒度。问答命中这一定义时，页面会标注「确定性指标」。跨表维度需要可确定的关联路径，编译器会拒绝可能让同一行被重复计数的连接。

![语义模型里的组件缺口指标，显示聚合公式、件数单位和允许维度](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/model-metrics.png)

### 让业务问题参与发布审核

「质量」页有两种检查。业务规则用 SQL 找出违反条件的数据行。标准问题则按提交人的身份走与 Playground 相同的问答路径，把返回的结构化结果与预期值比较。图中的电商示例把「华北区的 GMV 是多少？」设为必选题，预期值 838，绝对容差 0.01。必选题失败或出现错误级规则违规，这个修订就不能获批。

![标准问题的预期值、数值容差和阻断发布设置](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/quality-questions.png)

### 按工厂授权

同一套供应商关系可以给多家工厂使用。管理员给 Context 选定行级权限维度「工厂」，把各表的权限列设为 `plant_id`，再给企业用户组分配可见取值。图中的供应链测试域勾选了华东和华南，计划员所属的用户组可以只获准查看其中一家工厂。

![访问控制页以工厂作为行级权限维度，华东和华南可用于配置授权](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/access.png)

### 从答案追到 SQL 和条款

业务用户可以在 Playground 用中文连续提问。点选某一轮回答，右侧就显示这一轮的结果、SQL、SOP 条款和生效修订。下图仍是电商示例。第二问追问订单数和客单价时，读者可以同时检查术语表对客单价分母的定义，以及编译 SQL 用了哪个字段去重。

![Playground 中的电商连续问答，右侧显示选中回答的查询结果、编译 SQL 和术语条款](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/playground.png)

## 回到华东工厂，谁能在 6 月 15 日供货？

项目有一段约一分钟的「谁在供货」操作录像。初问「一共有多少组件，哪些供应商供货的」时，Agent 只从华东报价记录数出 1 种组件、2 家供应商，给不出具体名称。编辑者随后把 `supplier_name` 映射到供应商资质概念，并补上「物料清单与供应商资质按工厂和组件匹配」的关系。下面的修订对比能看到这两项改动。[观看操作录像](https://youtu.be/lP2tpBoEurA) · [图文演示](https://github.com/norrishuang/sage/blob/main/docs/guide/ontology.md)

![发布页的修订对比，草稿新增了供应商名称属性和物料清单到资质的关系](https://raw.githubusercontent.com/norrishuang/sage/b0231090f52ffcbeb0dcfca9231ec4623a890266/docs/guide/images/releases-diff.png)

录像复问时列出了 S-01、S-02，还引用《加急补货 SOP》第 4 节，指出当次查询只匹配了报价与资质记录，尚未检查有效期。录像里两次回答标注了同一个生效修订。要看一条本体关系究竟给 Agent 增加了什么，可以在内置补货模型上做一个独立对照。

我们用同一句「缺料组件有哪些合格供应商和报价？」做了两次本地检索。暂时移除「资质对应报价」关系时，检索仍能找到库存、资质、报价三张表和 SOP 4.1、4.2，但返回给 Agent 的 `joins` 只有「库存 → 资质」一段。恢复关系后，返回结果多出「资质 → 报价」一段，明确给出 `plant_id`、`component_id`、`supplier_id` 三个关联键。[供应商问题的检索用例](https://github.com/norrishuang/sage/blob/main/runtime/workbench/context/retrieval.test.mjs)

要独立核对开篇的采购判断，可以在接好 SAGE 的自有 Agent 中选择「补货」Context，也可以在 Playground 用同一身份和数据范围复问。

> 华东工厂最新快照下未来七天缺多少件、涉及几种组件？
>
> 华东工厂短缺组件有哪些合格供应商及报价？

仓库为这两问提供了已验证 SQL。下表的缺口和合格供应商来自这两条 SQL 在本地 DuckDB 上的执行结果，库存、需求和资质日期可以逐项与原始 CSV 核对。[样例 CSV](https://github.com/norrishuang/sage/tree/main/fixtures/athena/fresh-core) · [两条已验证查询](https://github.com/norrishuang/sage/blob/main/fixtures/demo/replenishment/semantic-model.json)

| 2026-06-15 华东工厂快照 | 核对结果 |
| --- | --- |
| 哪种组件短缺？ | A 可用 80 件，未来七天净需求 120 件，缺 40 件。B 可用 100 件，需求 70 件。全厂共 **1 种组件缺料，缺口 40 件**。 |
| 280 元的乙能否入选？ | S-02 有 V1 报价，但资质已于 6 月 14 日到期。按业务日筛选后排除。 |
| 哪家符合条件？ | **S-01（供应商甲），350 元/件，报价版本 V1**。资质有效至 12 月 31 日，是这批样例中唯一满足条件的报价方。 |

想看清 280 元的报价在哪一步被排除，可以在 Athena 中选中演示数据库，给每份报价补一列「当天是否有资质」。

```sql
SELECT p.supplier_id, p.unit_price_cny, q.valid_to,
       DATE '2026-06-15' BETWEEN q.valid_from AND q.valid_to AS eligible_on_date
FROM supplier_quote AS p
LEFT JOIN supplier_qualification AS q
  ON q.plant_id = p.plant_id
 AND q.component_id = p.component_id
 AND q.supplier_id = p.supplier_id
WHERE p.plant_id = 'EAST' AND p.component_id = 'A'
ORDER BY p.unit_price_cny
```

这条查询保留两份报价，最便宜的一行显示 `false`。采购员可以沿着这一行核对过期日期，编辑者可以把工厂、业务日期和合格供应商的预期结果保存为发布前必跑的标准问题。以后即使另一个团队把 SAGE 接入自己的 BI 助手，在相同快照、修订和授权范围下调用同一指标，也能和采购助手核对这 40 件缺口的来源。业务口径只需在工作台审核一次，每个团队都可以从自己的入口使用它。[《加急补货 SOP》原文](https://github.com/norrishuang/sage/blob/main/fixtures/demo/replenishment/sop/expedited-replenishment.txt) · [SAGE 部署指南](https://github.com/norrishuang/sage/blob/main/docs/production.md)
