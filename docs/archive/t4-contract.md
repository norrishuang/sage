# T4 数据源与 SOP 契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

T4 的维护接口位于 `/v1/domains/{domain}`。中国区入口沿用 T2 身份验证及请求 ID。每个请求由服务端账号绑定确定业务域和工厂。合成身份 `data-owner-east` 在 `replenishment/EAST` 有读写权限，`editor-east` 可读，计划员延续既有权限。生产 OIDC 继续使用配置的 subject 绑定。

## Glue 数据源

| 方法和路径 | 请求体 | 成功数据 |
| --- | --- | --- |
| `GET /sources` | 无 | 保留 T2 的 `domainId`、`releaseId`、`kind`、`sources` 和 `sops`，另返回 `managedSources`、`managedSops`。 |
| `GET /source-options` | 无 | `databases: [{name, tables: [string]}]`。仅含业务域及工厂白名单中通过实时探测的表。 |
| `POST /sources` | `{operationId, sourceBinding: {id, database, table}}` | `{domainId, source}`。登记前探测成功后保存修订 1。 |
| `POST /sources/{id}/scan` | `{operationId, expectedSourceRevision}` | `{domainId, source}`。每次已提交重扫推进一个修订，包含不可读结果。 |

`source` 包含 `id`、`plant`、`database`、`table`、`sourceRevision` 和 `scan`。`scan` 包含 `status`（`readable` 或 `unreadable`）、`readable`、`checkedAt`（UTC）、`columns`、`changes` 和 `impact`。列条目为 `{name,type,partitionKey}`，来自 Glue 的常规列及分区列。

- 运行时对候选表逐一执行 Glue `GetTable`。在专用 Athena 工作组中固定查询默认数据目录的准确限定表名，聚合至多一行中所有列的非空计数。Athena 对查询涉及的列执行授权。运行时查询执行状态，通过该状态判断可读性。
- Athena 每次使用新的请求令牌并显式禁用结果复用。响应和审计均无业务行、计数结果和 Athena 错误原文。获得执行 ID 后，审计事件 `t4Probes` 包含 `queryExecutionId`、`state`、`reusedPreviousResult` 和 `dataScannedInBytes`。没有统计值时用 `null`。未观察到终态的执行会尽力取消。
- 扫描失败时 `columns`、`impact` 为空，`changes` 为 `null`，`reason` 可为 `catalog_unavailable`、`query_failed`、`query_timeout` 或 `binding_revoked`。来源列表展示最后完成的扫描，已移除配置的表标为不可读。下次成功扫描仍与最近一次成功的结构基线比较。首次登记探测失败返回 503，候选列表会略过无法探测的表。
- `changes.added` 和 `changes.removed` 是列对象，`changes.changed` 条目为 `{name,before,after}`（类型或分区键角色变化），`possibleRenames` 条目为 `{from,to,basis:"same_type_and_partition_role"}`。只有相同结构中的一对一新增与删除产生推测性改名。影响项 `{kind,id,columns}` 使用绑定配置中的映射和指标列依赖，与实际删除、修改的列求交集。中国区夹具将 `net_demand_7d_units` 变更为 `planned_demand_7d_units`，定位 [Ontop 库存映射](../../runtime/ontop/replenishment.r2rml.ttl) 和 [Cube 两项缺料指标](../../extensions/cube/model/cubes/inventory.yml)。

## SOP 条款及历史

`POST /sops` 接收 `{operationId, sop:{id,title,text,expectedRevision}}`。首次上传填写 `expectedRevision:null`，后续填写当前正整数修订。上传 JSON 中的 `text` 为 UTF-8 纯文本，支持 `4.2 盘点`、`4.2. 盘点`、`## 4.2 盘点` 和 `第4.2条 盘点` 等编号标题。重复编号或无编号条款返回 400。服务保留文本原始字节以及条款索引 `{number,heading,text,line}`。索引正文去掉首尾空白并统一换行，`line` 为标题的 1 起始行号。

返回 `{domainId,sop:{id,plant,title,revision,contentSha256,revisions}}`，其中 `revisions` 从新到旧列出 `{revision,title,contentSha256,uploadedAt,manifestId}`。使用 `GET /sops/{id}/revisions/{revision}` 得到 `{domainId,sop,manifest}`，`sop` 含该修订的 `text`、`clauses` 及修订摘要。读取先通过工厂范围定位已提交修订，再验证清单、索引及原文摘要。旧修订保留自身的原文和条款，后续上传会生成新的清单。

每次 SOP 上传生成 `schemaVersion:1`、`kind:"t4-source-artifacts"` 的不可变清单，固定一个业务域和工厂、当时的已登记来源修订及这次上传的 SOP 修订。清单可由后续发布协调按内容摘要消费，发布应重新校验来源当前可读性并明确绑定所需 SOP 和完整业务范围。T4 清单独立于 T2 的生效发布，记录扫描状态的历史事实。

## AWS 配置、持久化与重试

环境变量同时提供 `SAGE_T4_BUCKET`、`SAGE_T4_WORKGROUP` 和 `SAGE_T4_BINDINGS_JSON`。白名单为 `[{domainId,plant,tables:[{database,table,dependencies?}]}]`。`dependencies` 形如 `[{kind:"mapping",id:"inventory-inventory_snapshot",columns:["net_demand_7d_units"]}]`，`kind` 支持 `mapping` 和 `metric`。数据库和表仅接受 ASCII 小写 SQL 标识符，且必须精确匹配配置。在业务域内一个表绑定只有一个工厂。没有配置 T4 时发布元数据仍可读取，新的维护接口返回 501。

私有版本化 S3 桶中，每个工厂范围使用 `t4/{domainId}/{plant}/state.json`。初次写入附带 `If-None-Match: *`，状态变更附带此前读取的 ETag（`If-Match`）。来源状态、SOP 修订指针和幂等记录在同一次条件写入中提交。不可变数据写入 `t4/{domainId}/{plant}/{kind}/{sha256}.{json|txt}`，`kind` 包括 `sources`（来源扫描）、`text`、`clauses`、`manifests` 和 `receipts`。对象内容按 SHA-256 校验。并行失败或重试可能留下未被提交记录引用的对象，接口只允许解引用已提交的清单。

`operationId` 按身份、业务域和工厂范围隔离。合法请求在同一范围用同一编号提交不同内容返回 `409 OPERATION_CONFLICT`。重放附带 `replayed:true`。重放来源操作时 `operationSourceRevision` 标识原操作修订，`source` 展示当前状态。此时不会新建探测或恢复之前已判为不可读的来源。SOP 重放仍指向原提交。更新前的修订值不匹配返回 `409 REVISION_CONFLICT`。当授权多个工厂且无法唯一解析写入范围时返回 `409 SCOPE_CONFLICT`。

单业务域最多配置 8 张表，单范围最多保留 16 个来源、24 份 SOP、每份 SOP 32 个修订和 2048 条已提交操作记录。上传正文最大 64 KiB、JSON 请求最大 128 KiB、每份 SOP 最多 128 个条款。来源接口的 JSON 最大 8 KiB。主体受工厂白名单及读取、写入权限约束，AWS 执行角色由专用基础设施限定 Glue、Athena、Lake Formation 与 S3 范围。错误使用 T2 的 `{requestId,error:{code,message}}`。

运行 `cd runtime/domains && npm test` 可验证 HTTP 授权、扫描状态、重试及版本条件、S3 条件写入、Athena 无结果复用和两份历史 SOP 清单。本地测试使用内存记录及 AWS 客户端测试替身。
