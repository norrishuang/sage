# T7 指标服务契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

工作台指标页和 BI 共用受控 HTTP 查询。Agent 适配器在服务端复用该查询实现。请求以可信 OIDC 账号的域、角色和工厂授权为准，沿用 [T2 身份、请求 ID 与错误协议](t2-contract.md)。

## 查询

下列路径以 `/v1/domains/{domainId}` 为前缀。

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET `/metrics` | 无 | `domainId`、`catalog`、`canPreviewDraft`，以及当前身份可读取的 T2 元数据 |
| POST `/metrics/query` | `{plant?,snapshotId?,groupBy?,component?}` | 当前查询口径的指标结果 |
| GET `/metrics/draft` | 无 | `domainId`、`view:"draft"`、`catalog` |
| POST `/metrics/draft/query` | 同正式查询 | 隔离草稿口径的指标结果 |

`catalog.metrics` 列出指标的 `id`、`label`、`description`、`unit`、`grain`、`owner`。补货提供缺口件数、缺料组件数、可用件数和七天净需求。库存实数随对账明细返回。`catalog.dimensions` 为 `["plant","component"]`。`catalog.scopes` 只列出授权工厂及可查询快照。每项含 `plant`、`defaultSnapshotId`、`snapshots:[{id,dataAsOf}]`、`modelRevision` 和样例口径 `availableBasis`。

省略工厂时，服务选择唯一已授权且配置在该视图的工厂。多个可用工厂要求明确选择。省略快照时取登记的默认快照。`groupBy` 为 `plant`（默认）或 `component`。组件过滤要求按组件分组，接受 1 至 40 个大写字母、数字或连字符。每次只查询一个工厂、一个快照。每次组件列表查询上限 250 行。超过上限返回故障，避免呈现不完整的对账。调用者只可指定上述业务参数。Cube measures、filters、SQL、模型摘要、发布、草稿、Glue 库表和源记录均由服务端管理。

结果包括 `requestId`、`domainId`、`plant`、`snapshotId`、`dataAsOf`、`groupBy`、`view`、`status`、`rows`、`provenance`。每行返回 `plant`、`stockUnits`、`availableUnits`、`demandUnits`、`shortageUnits`、`shortageComponents`。组件明细另有 `component`。Cube 聚合按工厂内组件缺口求和，缺料组件按不同组件计数。服务检查原始行的工厂、组件、记录数及非负安全整数。`answered` 有业务行，数值可以为零。`no_records` 返回空数组并保留依据。

```json
{"plant":"EAST","groupBy":"component","component":"A"}
```

中国区当前时点为 `replenishment-east-2026-06-15t0100z`。EAST 汇总为 40 件、1 个组件。A 库存与可用量均为 80 件、需求 120 件、缺口 40 件。B 有库存记录，缺口为 0。Z 返回 `no_records`。可用 `replenishment-east-2026-06-14t0100z` 单独查询历史数据，基准缺口为 500 件。隔离草稿把已计划到货计入可用量，当前时点 A 库存仍为 80 件，可用量为 120 件，缺口为 0。

## 角色与依据

正式查询要求 `metrics.read`。合成主体 `planner-east`、`bi-east`、`metric-owner-east`、`editor-east` 和 `admin` 按其域及工厂授权消费。专用 BI 角色只有指标读权限。草稿目录和查询要求 `metrics.write`，限指标负责人、既有编辑者及管理员。草稿通过单独路径查询部署已准备的候选模型。T7 提供候选定义查阅与对账。候选定义写入、治理和发布由后续编排接管。

`provenance.modelRevision` 和 `modelDigest` 为实际 Cube YAML 的 SHA-256。`definitionReleaseId`、`definitionContentSha256` 标识定义来源清单。`source` 包含已提交的 T4 登记项 `{id,revision,sha256,database,table}`。响应另绑定快照 ID 与业务时点。T7 的执行证据使用真实 T4 登记。原有发布清单及 Agent 入口继续服务原有路径。

| HTTP | 错误 | 触发条件 |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | 未知参数、非法组件或维度、不兼容的参数组合 |
| 403 | `FORBIDDEN` | 角色、域、工厂或治理字段越权 |
| 404 | `NOT_FOUND` | 授权工厂的快照不在登记范围 |
| 409 | `SCOPE_CONFLICT` | 无法自动解析唯一工厂 |
| 409 | `NO_ACTIVE_RELEASE` | 在该范围没有可匹配的有效定义或部署 |
| 503 | `METRICS_SOURCE_UNAVAILABLE` | T4 登记缺失、不可读、歧义或所需列缺失 |
| 503 | `TOOL_UNAVAILABLE` | Cube 超时、技术故障、修订或绑定不匹配、无效响应 |

## 部署连接

`SAGE_T7_CUBE_URL` 配置 Domains 可访问的固定私网网关 origin。私网安全组是 Domains 到网关的服务边界。网关按 `POST /v1/revisions/{modelRevision}/load` 寻址固定模型。Domains 发送已授权工厂、快照 ID、精确的 UTC 时点、分组、可选组件和服务请求 ID。网关必须返回匹配的模型修订请求头与 JSON 摘要，以及精确的查询范围、源库表和 Cube 原始行。Cube 再注入工厂过滤，执行确切的快照 ID 和时点等值查询。不存在替代源或修订回退。

`SAGE_T7_BINDINGS_JSON` 配置 `[{domainId,plant,database,table,sourceId?,modelRevision,definitionDigest,draftModelRevision?,draftDefinitionDigest?,defaultSnapshotId,snapshots:[{id,dataAsOf}]}]`。定义摘要与服务端固定的有效或候选清单 `cubeModel.sha256` 匹配。工厂、默认快照和状态也须匹配。每个草稿模型均需配套草稿定义摘要。若省略 `sourceId`，只接受指定工厂库表唯一对应的 T4 登记项。中国区通过 T4 数据负责人将专用表 `sage_t7_replenishment.inventory_snapshot` 注册为 `inventory-t7-east`。源数据重放依赖部署的数据保留策略。

域服务加载已提交 T4 状态与原始扫描制品，验证制品摘要、可读标记和必需列。Cube 的数据平面权限继续由 Athena 和 Lake Formation 强制执行。审计以请求 ID 关联域、工厂、快照、口径、模型与源修订、结果状态。请求参数中的组件、原始业务行、令牌、Cube 响应正文和底层异常不写入域服务日志。

## Agent 接入

`configureT7(...).runAgentTool(context,input)` 是服务端只读工具。可信 `context` 含已验证的 `grants`、`domainId`、`plant`、`snapshotId` 和可选 `requestId`。`input` 只含 `groupBy?` 与 `component?`。工具验证同一工厂的问答和指标读权限，使用与工作台及 BI 相同的正式口径解析、查询和结果校验。现有 `POST /v1/ask` 的工具切换由 T9 接管。

本地执行 `npm --prefix runtime/domains test` 验证实际 HTTP 路由、T4 登记、权限、结果分类和固定修订。私网部署与真实 Cube/Athena 证据见 [中国区验收](t7-china.md)。
