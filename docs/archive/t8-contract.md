# T8 发布协调契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

接口在 `/v1/domains/{domainId}` 下，使用 [T2 身份和错误协议](t2-contract.md)。鉴权按登录主体、域、工厂和操作计算。编辑者准备候选和试问，审核者批准或退回精确的准备记录，发布者发布和回滚。质量负责人可读取记录。管理员可执行各项操作，同一登录主体仍不能审核自己准备或申请的候选。正式问答与 BI 仅可读取授权范围内的当前生效口径。

| 方法和相对路径 | 请求体 | 成功数据 |
| --- | --- | --- |
| GET `/releases` | 无 | `activeReleaseId`、`pointerVersion`、可见的 `candidates`、`releases` 和 `history` |
| GET `/releases/{releaseId}` | 无 | `manifest`。协调器发布的版本同时返回冻结的 `prepared`，含当时的证据及审核决定 |
| GET `/candidates/{id}/release` | 无 | `candidateId`、`plant`、`prepared`、`activeReleaseId`、`pointerVersion` |
| POST `/candidates/{id}/prepare` | `{operationId, expectedPointerVersion}` | 候选发布详情 |
| POST `/candidates/{id}/review` | `{operationId, preparationId, decision, reason?}` | 候选发布详情。决定为 `approved` 或 `rejected`，退回必须提供理由 |
| POST `/candidates/{id}/publish` | `{operationId, preparationId, expectedPointerVersion}` | `{event, manifest, replayed}` |
| POST `/releases/{releaseId}/rollback` | `{operationId, expectedPointerVersion}` | `{event, manifest, replayed}`。路径指定已留存的目标版本 |
| POST `/preview` | `{candidateId, question, preparationId?}` | 草稿回答与使用的 `contentSha256`。提供准备编号时，接口核对当前准备记录 |

候选沿用 T6 注册的范围。准备结果含 `preparationId`、`preparedAt`、`preparedBy`、`pointerVersion`、`manifest` 和 `evidence`。审核决策记录于 `review`，批准后另有 `approval`。重复执行准备会创建新的准备记录，批准和退回仅适用于被审核的准备编号。需要审核版本、执行检查或查看候选制品时，从候选详情使用明确的准备编号。T5 本体审批和 T6 校验仍由各自的原接口管理。

## 发布条件和恢复

准备阶段从 [T4](t4-contract.md)、[T5](t5-contract.md)、[T6](t6-contract.md) 和 [T7](t7-contract.md) 解析来源、SOP、封存本体、映射、校验批次和可执行指标模型。在同一工厂、库存快照和粒度上用 Cube 与 Ontop 对账。准备编号覆盖清单、材料证据、对账和发起人。发布前重新检查材料、校验范围和数据、执行修订及对账。通过后将原准备记录和批准与发布清单一起留存。发布历史记下事件、人、时间、前后版本及指针版本。回滚创建独立事件并指向已留存的完整清单。

配置 `SAGE_T8_BUCKET` 后，协调器使用版本化 S3 存储的 `t8/{domainId}/domain/`。每个域以已部署的基线清单和指针版本 0 初始化。准备记录、操作回执及清单先按摘要条件创建。域状态的 ETag 条件写同时提交清单索引、生效指针、历史和操作回执。一次条件写是生效边界。未提交的暂存对象无法从 API 读取。发布或回滚还要求执行者获当前及目标清单的所有工厂授权。

操作编号按主体和域隔离，支持 1 至 128 个字母、数字、点、下划线或连字符。连接超时或返回不明时用相同主体、操作编号、路径和请求体重试。已提交的操作返回原结果，即使指针已再次移动或服务已重启。相同编号在保留后用于其他请求返回 `409 OPERATION_CONFLICT`。过期指针或冲突审核返回 `409 RELEASE_CONFLICT`。缺少准备或批准分别返回 `RELEASE_PREPARATION_REQUIRED` 和 `RELEASE_APPROVAL_REQUIRED`。内容变化时重新准备、审核和发布，错误可能为 `RELEASE_STALE` 或相关的来源、校验错误。执行后端不可用返回 `503 TOOL_UNAVAILABLE`。

## 消费与保留

Domains 问答和正式指标查询在一次请求中只解析一次生效清单。产品请求用该清单上的快照、来源修订及运行配置。新的请求使用届时的生效版本。草稿和历史读取使用独立的维护权限。保留发布记录及其固定制品版本，并保持可按模型修订访问的 Cube 和 Ontop 运行配置。历史快照事实由底层数据服务负责保留，精确重放取决于相应数据是否仍可读取。

`npm --prefix runtime/domains test` 覆盖越权、拒绝客户端审批、退回重提、证据变化、后端中断、并发指针写入、已提交但响应丢失后的重试，以及问答和 BI 在发布和回滚期间的口径一致性。
