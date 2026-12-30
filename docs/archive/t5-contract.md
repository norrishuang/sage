# T5 本体协作 HTTP 契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

T5 在 `runtime/domains/server.mjs` 中接管本体工作区。浏览器沿用 [T2 身份与授权](t2-contract.md)，可从工作台「本体」模块进入。产品页面在 SAGE 同源地址显示工作区、实际 VocBench 图和待审核差异。工作区中的编辑页通过后端绑定的 Semantic Turkey 项目提交变更。SAGE 以固定项目、只读分片与审批历史准备制品供后续发布流程使用。

## 路由

以下路径相对于 `/v1/domains/{domainId}/ontologies/workspaces`。所有响应都含 `requestId` 和 `domainId`。写操作请求都需要 `operationId` 和期望的整数 `expectedRevision`。工作区从修订 0 开始。读取当前修订后再写，响应不确定时用原操作编号、原修订和原请求重试。

| 方法与路径 | 请求额外字段 | 响应 |
| --- | --- | --- |
| GET / | 无。HTTP 路径以 workspaces 结尾 | workspaces |
| GET /{plant} | 无 | workspace, graph |
| GET /{plant}/diff | 无 | workspace, diff.commits |
| GET /{plant}/history | 无 | workspace, history |
| GET /{plant}/artifacts/{sha256} | 无 | workspace, revisions, artifact, owlBase64, mappings |
| POST /{plant}/editor | 无 | workspace, editor |
| POST /{plant}/import | `artifact: {format:"turtle" 或 "owl",text}` | workspace |
| POST /{plant}/edit | `edit: {kind:"createClass",iri,parentIri?}` | workspace |
| PUT /{plant}/mapping | `mapping: {turtle,bindings:[{sourceId,sourceRevision,columns}]}` | workspace |
| POST /{plant}/submit | 无 | workspace |
| POST /{plant}/review | `decision:"approved" 或 "changes_requested",reason?` | workspace |
| POST /{plant}/export | 无 | workspace |

项目、业务域、工厂、上游身份、待审核标识及封存制品均由服务端决定。编辑者可维护、送审和导出，审核者可读工作区及差异并决定。管理员可执行明确获授权范围内的操作，仍需分别配置与所用角色匹配的独立上游身份，且无法自审。编辑页返回 `editor:{mode:"embedded",url}`。页面提供固定项目的新增 OWL 类操作与上级类选项。可用 OWL/RDF/XML 或 Turtle 导入所需的类、属性与关系；文件上限 256 KiB。退回必须提供原因。审核前的差异来自同一项目的 Validation 待审提交。T5 本体页保留原有效清单的资料，新路由提供维护状态。已有清单、候选、预览、数据源和 SOP 接口保持兼容。

`POST /v1/domains/replenishment/ontologies/workspaces/EAST/import` 示例请求使用 UTF-8 JSON。

```json
{
  "operationId": "ontology-import-01",
  "expectedRevision": 0,
  "artifact": {
    "format": "turtle",
    "text": "<https://example.invalid/sage/StockItem> a <http://www.w3.org/2002/07/owl#Class> ."
  }
}
```

## 映射、状态和制品

R2RML 写入接受 64 KiB 以内的 Turtle。受支持的映射使用 `rr:tableName`、列、模板、常量和引用父 triples map 的列连接。一张简单表也可只定义类的 subject map。每个 `rr:tableName` 必须唯一对应请求所列、由 T4 登记的来源。SQL 文本逻辑表不在当前配置支持范围。T5 校验每个请求列和映射实际引用的列相符，在保存、送审与首次批准前通过 T4 刷新 Glue 列及 Athena 读取权限。修订中记录精确来源编号、来源修订、列、映射摘要和修订。有效发布切换前仍须走后续校验和发布流程。

编辑者持有草稿。送审固定服务端已知的全部待审提交，进入 `pending_review`。审核者退回后进入 `changes_requested`。退回及理由永久记录，编辑者重新提交修正后的实际变更。批准时记录提交修订、待审 IRI、批准历史 IRI、审核身份及 VocBench 固定版本。批准后导出固定只读分片的原始 RDF/XML 字节并保存 SHA-256。同一批准修订的再次导出返回已存记录。新的编辑周期可在导出成功后开始。历史和摘要回查继续返回旧的审批、原始 OWL 和映射版本。相同 OWL 字节曾关联多个审批时，摘要查询返回这些审批对应的修订，每个修订保留自己的项目、封存和映射记录。单工作区可保留 256 次成功变更，单份 RDF/XML 制品最大 2 MiB。

## 存储、恢复和错误

`SAGE_T5_BUCKET` 指向私有版本化 S3 存储桶，运行角色需要 `t5/*` 的 GetObject 和 PutObject。存储沿用 T4 的 ETag 条件写入、不可变对象条件创建和检查。OWL 按固定项目和版本通过条件创建保存为 `.owl`，历史记录持久化原始字节的 SHA-256，支持摘要反查和读取时复核。制品写入后若修订提交中断，重试直接重用已经保存的字节。映射按原始 Turtle 字节的摘要存为 `.ttl`。项目私网配置与 `SAGE_T5_WORKSPACES_JSON` 的 `[{domainId,plant,project,candidateId?}]` 配对，默认候选键为 `ontology`。每个范围使用独立、预置且仅经受控后端写入的持久 VocBench 项目。身份、启动和区域配置见中国区部署记录。

常规 T2 错误格式适用。修订过期返回 `REVISION_CONFLICT`，重复编号搭配不同请求返回 `OPERATION_CONFLICT`。不符合状态转换或待审核差异发生变化返回 `WORKFLOW_CONFLICT`。映射来源不可读、来源修订过期或列不匹配返回 `INVALID_MAPPING_BINDING`。未完成的上游变更返回 `WORKFLOW_BUSY`。服务先用条件写入持久化操作意图，再调用上游。遇到超时后重试同一请求，经等待窗口结束，用已观察到的待审新增提交完成导入或编辑，批准则使用相同的审批标识恢复并复用封存版本。若上游状态无法确认，系统保留操作意图，暂停该工作区的其他写入。管理员须通过隔离 VocBench 项目的审核记录与运行状态确认该操作，确认前不要变更项目、重置意图或另起同一请求。工作台审计含请求 ID、业务范围、操作、修订、结果和适用的摘要，省略本体文件、映射正文、审核理由及上游会话。

`npm --prefix runtime/domains test` 覆盖 T2 至 T5 本地接口。T5 测试使用内存存储和 Semantic Turkey 测试替身，覆盖授权、退回与重提、T4 权限变化、写入后丢失响应的恢复、只读分片摘要回查及幂等导出。
