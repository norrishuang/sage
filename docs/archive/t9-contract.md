# T9 受控问答与发布契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

正式入口与 Playground 共用 `POST /v1/ask`，使用 [T2 登录身份](t2-contract.md)。中国区候选验证启用 `SAGE_T9_MODE=candidate`，由同一身份入口调用 `POST /v1/ask/t9`。验收后用 `active` 在正式路径启用。维护者通过现有 `POST /v1/domains/{domainId}/preview` 查询 T8 已准备的产品候选。

## HTTP 与对话

请求为 `{question, conversationId?, optionId?, useModel?}`。服务验证 OIDC 主体及工厂和业务域授权。正文只使用问题和可选的对话字段，拒绝发布编号、工厂、域、权限及其他工具参数。每轮重新验证身份，并按登记的业务词语、明确范围及同一对话中已确认的范围解析。

多种授权范围适用时，响应为 `{requestId,status:"clarification_required",conversationId,clarification,options}`。每个选项包含 `optionId, domainId, domainName, plant, plantName`。客户端沿用 `conversationId` 提交简短业务范围回复，也可同时提交服务器返回的 `optionId`。服务验证所选项来自该主体当前待处理的澄清，并检查这轮的授权范围；无匹配时提供通用提示。确认范围后，用原业务问题执行。组件等业务参数可用自然语言在后续轮次补充。

对话状态在进程内保留 15 分钟、最多 500 条，同时只处理一轮。进程重启或切换任务后的客户端可开始新对话。不会保存业务事实或绑定上轮发布。选域后读取一次生效清单，工具和渲染均使用本轮固定引用。发布期间已经取得清单的请求继续使用该清单。下一轮重新读取指针。

| HTTP | 结果 | 含义 |
| --- | --- | --- |
| 200 | `answered` | 存在可回答记录，指标可为数值 0 |
| 200 | `no_records` | 授权来源查询成功，未找到请求的业务记录或没有满足资质及报价的供货记录 |
| 200 | `clarification_required` | 尚需确定业务范围、组件或其他提问条件 |
| 401 | `UNAUTHENTICATED` | 登录会话无效 |
| 403 | `FORBIDDEN` | 当前身份无权访问请求范围或执行操作 |
| 409 | `NO_ACTIVE_RELEASE` | 当前授权范围或能力无实质发布 |
| 409 | `CONVERSATION_EXPIRED` / `CONVERSATION_BUSY` | 对话已过期或当前还有一轮在执行 |
| 503 | `IDENTITY_UNAVAILABLE` / `TOOL_UNAVAILABLE` | 无法验证身份或执行/确认业务数据 |

实际回答包含 `answer, domainId, plant, releaseId, contentSha256, effectiveAt, snapshotId, dataAsOf, mode, view, evidence`。有对应数量时含 `numbers`。依据含 `toolId, toolKind, revision, snapshotId, dataAsOf, label`，按操作附来源、记录键、数量、目标成品、资质和报价引用，或 SOP 正文及修订。组合问题可同时有可用事实和缺项提示。业务日期必须与生效快照日期匹配。既有质量演示清单按相同授权继续服务质量样例，返回 `mode:"fixture"`。补货能力需要实际执行绑定。基线的 T7 可执行指标仍通过受控 Cube 路径查询。

## 发布材料与工具

- 正式汇总通过 T7 的 Agent 工具，与指标页及 BI 使用同一访问层和权限。华东基线口径可验证 40 件及 1 种缺料。库存详情使用 T8 已批准 OWL/R2RML 路径，校验工厂、快照、时点及清单固定的库存结果摘要。测试快照中 A 的库存/需求为 80/120，B 有记录且缺口为零，Z 无明细。组合数量请求同时校验 Cube 汇总与 Ontop 明细加总。 [T7 契约](t7-contract.md)
- 成品和供应资格使用 T8 配置的 `supplySourceId`，引用 T4 按工厂注册且可读的专用快照表。T8 准备和重新验证时使用固定只读 Ontop 适配器执行相同 SPARQL，核对源修订、配置、具体快照和结果摘要，并将其写入候选清单。既有 T8 库存本体和 T6 资质校验继续保持各自的证据和审核。 [T8 契约](t8-contract.md) · [T4 契约](t4-contract.md)
- 供应快照只能从配置的表及对应版本读取。在生效快照日期，同一工厂、组件和供应商的有效资质以及有效版本报价必须同时存在，才能作为可供货选项。日期区间含开始和结束日。过期资质及报价可在证据中按适用性查看。执行还读取清单引用的精确 T4 SOP 修订并验证字节、条款摘要及 `4.2` 引用。实际 SOP 的业务适用性要求由准备和发布审核确认。
- AgentCore 的 `plan` 和 `render` 阶段接收 Domains 验证的请求 ID 与工厂。服务校验意图、组件和日期，使用发布内的工具生成事实，再由中国区 Runtime 本地确定性渲染。审计连接 AWS SDK 调用 ID、Domains 请求 ID 和实际工具修订。只有已明确授权的合成身份部署可以启用可选模型，且每轮还需调用方明确提供 `useModel: true`。发布时留空 `SAGE_T9_USE_MODEL`。 [AgentCore 契约](t9-agent.md)

供应表的 Glue 列均为字符串，列名为 `plant_id,snapshot_id,snapshot_at_utc,record_kind,record_id,component_id,product_id,product_name,supplier_id,supplier_name,valid_from,valid_to,quote_version,unit_price_cny`。时点为 UTC ISO 8601 毫秒精度，业务日期为 `YYYY-MM-DD`。每个工厂快照内各类型及编号唯一。BOM 记录需要成品编号和名称，资质需要供应商编号、名称和日期，报价需要供应商编号、日期、版本和人民币单价。其他空值保留为空。T8 首次产品发布用 `availableBasis:"stock"` 可保留 40 件基准口径。省略此字段沿用计划到货口径。`availableBasis` 仅影响新候选，既有发布始终按自己的配置摘要重放。

## 验证

```sh
npm --prefix runtime/domains test
node --test runtime/agent/*.test.mjs
```

Domains 本地用例通过真实 HTTP 路由验证跨身份和越权、对话选项、组合工具、零与空记录、后端故障、在途清单固定和回滚。准备适配器用例验证 Ontop 结果、已注册数据和 SOP 修订不匹配时拒绝输出。中国区调用、Athena 查询和浏览器验收由部署记录提供。
