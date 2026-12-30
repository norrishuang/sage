# T6 数据质量契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

## 工作台 HTTP 接口

接口以 `/v1/domains/{domainId}` 为前缀。请求和响应沿用 [T2 的身份、请求 ID 和错误格式](t2-contract.md)。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /validation` | 无 | 保留生效清单的 `validation`，另返回 `validationCandidates`。 |
| `GET /candidates` | 无 | 原有候选及 T6 绑定候选的范围，T6 项带 `validationManaged:true`。 |
| `GET /candidates/{id}` | 无 | 对 T6 候选返回 `candidate`。原有候选仍返回 `manifest`。 |
| `GET /candidates/{id}/validation` | 无 | `candidate`、按修订倒序的 `batches`。 |
| `POST /candidates/{id}/validation` | `{operationId,expectedRevision,sampleId?}` | `candidate`、`report`。重放带 `replayed:true`。 |
| `GET /candidates/{id}/validation/{reportId}` | 无 | `report`。 |
| `POST /candidates/{id}/publish` | 无或空 JSON | 发布门槛检查，当前交接点见下文。 |

`candidate` 含 `candidateId`、`plant`、`revision`、`sampleIds`、`defaultSampleId`、`latestReport` 和 `gateStatus`。修订从 0 开始。省略 `sampleId` 时使用固定的默认样本。候选视图检查 T4/T5 当前材料，`passed` 表示所存的批次通过。发布时另作一次无缓存的样本读取。

每份报告含 `reportId`、域、候选、工厂、修订、样本 ID、校验时点、样本数、命中目标数、状态和违规。报告绑定 T4 登记来源、已登记修订和扫描摘要、T5 封存修订和原始 OWL 及映射摘要、Athena 执行 ID、固定快照及数据时点、抽取时间、工厂及条数上限、实际抽取内容摘要和规则摘要。违规逐条记录对象 IRI、字段 IRI、规则 IRI、来源列和工作台链接。来源链接打开已登记表，报告自身保留该次使用的修订。制品链接按摘要打开封存版本。批次可为 `passed`、`failed` 或 `error`；空样本、目标缺失、来源不可读、制品不匹配和超时都不产生通过记录。出错时保留已取得的证据，未知的计数和材料为 `null` 或省略。

`quality_owner` 和 `admin` 可在获授权工厂发起校验。质量负责人可读取校验及其来源和本体，来源维护、本体变更和发布另按既有角色权限授权。已有的 `editor`、`reviewer` 和 `publisher` 继续在已授权工厂读取校验。只有 `release.write` 可请求发布。域和工厂由 OIDC subject 绑定及服务端候选配置共同限定。

## 绑定中国区合成候选

中国区的候选 `replenishment/EAST/ontology` 绑定 `qualification-t6-east`，表为 `sage_t6_replenishment.supplier_qualification`。使用现有隔离 T5 EAST 项目的新审批周期，历史导出和生效发布各自继续可读。按 [T4 合约](t4-contract.md)用数据负责人登记表并读取其修订。按 [T5 合约](t5-contract.md)用编辑者为当前工作区导入以下 Turtle，并用独立审核者批准，再由编辑者导出固定分片。写入和送审时使用最新工作区修订。

```turtle
@prefix sc: <https://example.org/ontology/replenishment#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

sc:SupplierQualification a owl:Class .
sc:validFrom a owl:DatatypeProperty ;
  rdfs:domain sc:SupplierQualification ;
  rdfs:range xsd:date .
sc:validTo a owl:DatatypeProperty ;
  rdfs:domain sc:SupplierQualification ;
  rdfs:range xsd:date .
```

后续推进来源修订时更新映射中的来源修订，并用实际新增的术语变更开启新的 T5 审批周期。已有声明继续从工作区封存。

送审前通过 T5 `PUT /ontologies/workspaces/EAST/mapping` 登记以下映射。请求的 `bindings` 仅含 `{sourceId:"qualification-t6-east",sourceRevision:<当前 T4 修订>,columns:["qualification_id","valid_from","valid_to"]}`。

```turtle
@prefix rr: <http://www.w3.org/ns/r2rml#> .
@prefix sc: <https://example.org/ontology/replenishment#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<https://example.org/mapping/qualification> a rr:TriplesMap ;
  rr:logicalTable [ rr:tableName "sage_t6_replenishment.supplier_qualification" ] ;
  rr:subjectMap [
    rr:template "https://example.org/data/qualification/{qualification_id}" ;
    rr:class sc:SupplierQualification
  ] ;
  rr:predicateObjectMap [
    rr:predicate sc:validFrom ;
    rr:objectMap [ rr:column "valid_from" ; rr:datatype xsd:date ]
  ] ;
  rr:predicateObjectMap [
    rr:predicate sc:validTo ;
    rr:objectMap [ rr:column "valid_to" ; rr:datatype xsd:date ]
  ] .
```

封存后，以质量负责人身份对 `ontology` 使用不同操作号，依次校验 `t6-valid-1`、`t6-missing-end-2`、`t6-reversed-3`、`t6-repaired-4`，另用 `t6-empty-5` 检查空样本。每次用当前校验修订。缺结束日期应定位 `validTo` 的最小基数规则，日期倒置应定位 `validFrom` 的顺序规则。通过只能作为所列快照范围的证据。

## 持久化与发布门槛

`SAGE_T6_BUCKET` 指定版本化私有桶。 `SAGE_T6_CANDIDATES_JSON` 为 `[{domainId,plant,candidateId,sourceId,sampleIds,defaultSampleId}]`。部署同时为 Athena 配置 `SAGE_T6_WORKGROUP` 和 `SAGE_T6_SAMPLE_BINDINGS_JSON`，每条快照绑定为 `{domainId,plant,database,table,snapshotId,snapshotAt}`。RDF4J 固定私网地址通过 `SAGE_T6_RDF4J_URL` 提供。Domains 任务读写的报告前缀为 `t6/*`。T4 权限、T5 只读分片与既有运行时身份继续适用。

`t6/{domainId}/{plant}/{candidateId}/state.json` 使用 ETag 条件写入。批次开始时占用一个修订，按身份和操作号记录请求指纹并保留执行租约。并发请求在租约内返回 `VALIDATION_BUSY`，当前修订不符返回 `REVISION_CONFLICT`，相同操作号搭配不同请求返回 `OPERATION_CONFLICT`。若请求中断，原操作可在 120 秒租约过期后按原请求重试，或者使用当前修订发起替换批次。过期进程不能提交。每候选可保存最多 256 份报告和 512 个操作记录。

报告 JSON 按 SHA-256 仅创建一次，保存于该候选的 `reports/{reportId}.json`。只有条件提交后的报告可读，读取会校验报告字节摘要及范围。原请求在条件提交成功后重放同一报告，即使收到的初始响应丢失。审计记录关联请求 ID、状态、规则摘要和 Athena 执行统计，省略原始样本行、本体和映射正文。

发布检查最新已提交批次。缺报告返回 `409 VALIDATION_REQUIRED`，失败或技术错误返回 `409 VALIDATION_FAILED`。已通过报告须匹配当时与当前的 T4 来源、T5 封存、规则及样本绑定。服务重新查询同一范围并比较快照和实际数据摘要，之后再次确认材料及候选状态版本。失效返回 `409 VALIDATION_STALE` 并条件标记该报告失效。历史批次仍可读。在启用校验的域，未接入校验的已有候选也返回 `VALIDATION_REQUIRED`。通过后审计标记 `gate:"passed"`，HTTP 返回 `501 NOT_IMPLEMENTED`，供 T8 接入真实发布编排。

回归测试运行 `npm --prefix runtime/domains test`。中国区复现命令和请求证据见[部署及验收记录](t6-china.md)。
