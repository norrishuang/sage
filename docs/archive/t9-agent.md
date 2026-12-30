# T9 AgentCore 问答运行时

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

正式 API 和 Playground 共用 Domains 的鉴权、对话状态、业务域解析和发布清单。Domains 在每轮确定范围后读取一次生效清单。它先向中国区 AgentCore 的 `WEB` 端点请求问答计划，再用固定清单执行 Cube、Ontop 和 SOP 读取，最后交给同一 Runtime 生成回答。两次 Runtime 调用之间无需共享会话。追问所需的最小业务状态由 Domains 按身份保存，每轮重新检查授权。

| Runtime 步骤 | 入参 | 结果 |
| --- | --- | --- |
| `plan` | `protocol: "sage-t9"`、`action`、`requestId`、`plant`、`domainId`、`question`、可选的 `previous` 和 `useModel` | `body.plan` 包含意图、组件、业务日期及澄清或就绪状态 |
| `render` | 同一 `requestId` 和工厂、原计划及已校验事实 | `body.result` 包含 `answered` 或 `no_records` 和业务回答 |

内部 HTTP 使用 `POST /invocations`，成功封装为 `{status:200,body:{backend:"agentcore",...}}`。业务错误的状态位于封装中。Domains 对计划操作、范围和固定清单负责，并给响应附上清单、数据时点及工具证据。库存与需求可显示具体件数，缺料种数按工厂汇总。成品和供应商需要明确组件，可在对话中补充。供应商回答使用已校验的资质、适用日期、报价编号和版本以及 SOP。无记录、零件缺口和部分事实缺失各有对应提示。

Runtime 为每个成功阶段记录 `sage.agentcore` 事件、服务生成的 `requestId` 和阶段。用该 ID 对应 Domains 的授权和执行审计。渲染在中国区运行，只将已经校验的业务事实转换成中文。部署初次启用时 `SAGE_T9_USE_MODEL` 留空。启用既有 DeepSeek 转接仍要求用户对当轮明确选择，只传该轮合成问题文本，保留的对话状态和工具结果均在中国区处理。

## 部署切换

先部署新增内部协议的 AgentCore 镜像。保留原来使用的 `WEB` 端点，限制 Domains 任务角色只调用指定 Runtime 和端点。Domains 的 `SAGE_T9_MODE=candidate` 在同一认证机制下通过 `POST /v1/ask/t9` 供验证。确认真实模型、快照和来源的证据后，使用 `SAGE_T9_MODE=active` 启用正常的 `POST /v1/ask`。Playground 使用该同源地址。移除该模式可以恢复此前的 Domains 问答行为。旧版合成演示的 `/api/ask` 及原有 Context 调用继续适用现有运行手册。 [既有 AgentCore 部署和演示](china.md#4-把问答执行迁到-agentcore-runtime)

## 本地验证

```sh
node --test runtime/agent/*.test.mjs
```

覆盖真实 HTTP 处理器的规划与渲染、无授权选择字段、短回复继承和显式模型同意，还覆盖组合回答、供应商版本及规程引用、零和空记录以及既有调用回归。实际中国区调用和切换由部署验收记录提供。
