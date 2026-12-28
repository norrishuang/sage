# SAGE T2 业务域、身份与 HTTP 契约

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

基线 `dfc23d0`。服务入口为 `runtime/domains/server.mjs`，容器以非 root 用户监听 8080。宁夏部署通过私网和受控入口访问。HTTP 请求和响应均使用 UTF-8 JSON；只有 `GET /health` 可以匿名调用。

## 身份与授权

| 配置项 | 取值 |
| --- | --- |
| `SAGE_OIDC_ISSUER` | 固定 HTTPS issuer，JWT 的 `iss` 必须完全一致 |
| `SAGE_OIDC_AUDIENCE` | 专用于此 API 的 audience |
| `SAGE_OIDC_JWKS_URL` | 企业模式的固定 HTTPS 公钥集 URL |
| `SAGE_OIDC_BINDINGS_JSON` | 企业模式的服务器端 subject 授权配置，缺省无授权。示例 `{"enterprise-subject":[{"role":"planner","domainId":"replenishment","plants":["EAST"]}]}` |
| `SAGE_OIDC_JWKS_JSON` | 合成验收模式的公钥集，使用与企业模式独立的 HTTPS issuer、audience 和签名密钥。宁夏验收 issuer 默认是 `https://t2-fixture.sage.invalid` |

两个 JWKS 配置只能选一个。TLS 保护企业 JWKS 获取；服务使用 JOSE 校验 RS256 签名、`iss`、`aud`、`exp`，以及存在时的 `nbf`。JWT 的 `sub` 与配置的 issuer 共同决定授权。仅从 `Authorization: Bearer …` 读取会话；身份和权限由服务端绑定。请求头、正文和 JWT 中的额外角色、组、业务域、工厂声明均无法扩大授权。合法身份未登记时，`me` 和域列表返回空授权，业务操作返回 403。企业绑定读取于启动时，修改绑定后重新部署；授权撤销与 IdP 的令牌有效期须纳入生产运行流程。

| 合成 subject | 角色 | 授权业务范围 |
| --- | --- | --- |
| `planner-east` | planner | replenishment / EAST |
| `planner-south` | planner | quality / SOUTH |
| `editor-east` | editor | replenishment / EAST |
| `reviewer-east` | reviewer | replenishment / EAST |
| `publisher-east` | publisher | replenishment / EAST |
| `admin` | admin | replenishment / EAST、SOUTH；quality / SOUTH |

`runtime/domains/catalog.json` 登记业务域、工厂、别名和有效清单。补货样例在 EAST 有生效清单，SOUTH 在域登记中允许后续接入，当前没有生效清单。质量样例仅登记 SOUTH。问答权限和维护权限分别按域与工厂授权，清单详情与维护元数据要求覆盖清单的全部范围，避免返回部分获准的混合制品。

| 角色 | 获授权业务范围内可执行的操作 |
| --- | --- |
| planner | 正式问答、已发布清单、指标元数据 |
| data_owner | 已发布清单、数据源或 SOP 读取与登记、数据源重扫 |
| editor | 正式问答和已发布清单、读数据源、读写指标和本体、读取／创建／提交候选、预览、读校验 |
| reviewer | 已发布清单、读本体、读候选和校验、评审 |
| publisher | 已发布清单、读候选和校验、发布、回滚 |
| admin | 上述操作和执行校验。配置须明确授权其域和工厂 |

未来写入由接管该能力的模块按同一授权范围再次校验目标制品。编辑者与审核者须为不同的 issuer 和 subject 组合；发布可由同一获授权的审核者执行。

## 问答与维护接口

| 方法和路径 | 请求／响应 |
| --- | --- |
| `GET /health` | `{requestId,status:"ok"}` |
| `GET /v1/me` | `{requestId,issuer,subject,roles,domains}` |
| `GET /v1/domains` | `{requestId,domains:[{id,name,plants,roles,grants,exampleQuestions}]}`。单个 `grant` 为 `{role,plants}`，按角色使用对应工厂范围 |
| `POST /v1/ask` | `{question}`，服务端解析已授权域和工厂并固定已生效清单 |
| `POST /v1/domains/{domain}/preview` | `{question,candidateId}`，固定该候选的当前不可变修订 |
| `GET /v1/domains/{domain}/manifest` | `{requestId,domainId,releaseId,manifest}`，已生效清单 |
| `GET /v1/domains/{domain}/sources` | `{requestId,domainId,releaseId,sources,sops}` |
| `GET /v1/domains/{domain}/ontologies` | `{requestId,domainId,releaseId,ontology,mapping,vocbench}` |
| `GET /v1/domains/{domain}/metrics` | `{requestId,domainId,releaseId,cubeModel,tools}` |
| `GET /v1/domains/{domain}/validation` | `{requestId,domainId,releaseId,validation}` |
| `GET /v1/domains/{domain}/candidates` | `{requestId,domainId,candidates:[{candidateId,releaseId,contentSha256,scope}]}` |
| `GET /v1/domains/{domain}/candidates/{candidateId}` | `{requestId,domainId,candidateId,manifest}` |

有效问答示例为「华东组件 A 补货缺口是多少？」和「华南质量检验情况如何？」。当前样例给出缺口 40 件（库存 80、需求 120）和 20 批受检／18 批合格。EAST 草稿 `replenishment-draft` 固定到修订 `replenishment-draft.1`，在同一数据快照中计入在途量，返回缺口 0 件。HTTP 200 的 `answered` 响应包括 `requestId,status,answer,numbers,mode,view,domainId,plant,releaseId,contentSha256,effectiveAt,dataAsOf,evidence`，预览另有 `candidateId`。每条依据包含 `toolId,toolKind,revision,snapshotId,dataAsOf`。

多个授权业务范围符合问题时，返回 `{requestId,status:"clarification_required",clarification,options:[{domainId,domainName,plant,plantName}]}`。主题不匹配时返回空 `options` 和通用提示。当前使用登记的业务别名解析自由文本，每次请求独立解析；调用方可用完整业务问题表达已澄清范围。明确提及的无权域或工厂返回 403。确无记录返回 HTTP 200，`status:"no_records"`，保留范围及依据，省略 `numbers`。有记录且指标为零使用 `answered` 返回数值 0。

以下维护路径在 T2 完成路由与角色校验。取得相应权限后目前返回 `501 NOT_IMPLEMENTED`。表中的请求字段是后续模块的接入契约。

| 方法及业务域下的相对路径 | 权限 | 后续约定请求字段 |
| --- | --- | --- |
| POST `sources` | data_owner、admin | `{operationId,sourceBinding}` |
| POST `sources/{id}/scan` | data_owner、admin | `{operationId,expectedSourceRevision}` |
| POST `sops` | data_owner、admin | `{operationId,sop}` |
| POST `ontologies` | editor、admin | `{operationId,candidateId,expectedContentSha256,artifact}` |
| PUT `candidates/{candidateId}/metrics` | editor、admin | `{operationId,expectedContentSha256,cubeModel}` |
| POST `candidates/{candidateId}/validation` | admin | `{operationId,expectedContentSha256}` |
| POST `candidates` | editor、admin | `{operationId,baseReleaseId}` |
| POST `candidates/{candidateId}/submit` | editor、admin | `{operationId,expectedContentSha256}` |
| POST `candidates/{candidateId}/review` | reviewer、admin | `{operationId,expectedContentSha256,decision,reason}`，决定为 `approved` 或 `changes_requested`，退回需原因 |
| POST `candidates/{candidateId}/publish` | publisher、admin | `{operationId,expectedContentSha256,expectedActiveReleaseId}` |
| POST `releases/{releaseId}/rollback` | publisher、admin | `{operationId,expectedActiveReleaseId,reason}` |

## 发布清单 v1

[JSON Schema](../../runtime/domains/manifest.schema.json) 使用 JSON Schema Draft 2020-12。[补货生效清单](../../runtime/domains/manifests/replenishment-2026-12-26.1.json)、[补货草稿](../../runtime/domains/manifests/replenishment-draft.1.json)和[质量生效清单](../../runtime/domains/manifests/quality-2026-12-26.1.json)均由服务在启动时验证。制品以 URI、不可变 revision、原始字节 SHA-256 和媒体类型寻址。样例 `sage://fixture/…` 制品的确切 UTF-8 字节收录于 [artifact-fixtures.json](../../runtime/domains/manifests/artifact-fixtures.json) 的 JSON 字符串，启动时逐一校验摘要。真实业务制品应指向按版本可读的受控存储。

`releaseId` 是域内不可变清单编号。可编辑候选用独立 `candidateId` 指向修订。内容摘要为 `schemaVersion,domainId,scope,snapshot,sources,ontology,mapping,sops,shacl,cubeModel,toolContract,tools` 的 UTF-8 SHA-256。该 JSON 逐层按键排序，保留数组顺序，无额外空白。审批、SHACL 报告和回归报告必须绑定该摘要。生效或归档清单要求独立审核批准、同一工厂与数据快照的校验、回归通过和生效时间。清单的 `t1References` 保存 VocBench 封存 project/shard、批准历史 IRI 及原始导出摘要，RDF4J SHACL 证据范围及媒体类型，以及 Cube 模型摘要和按修订查询路径。这些条目是历史验证引用；样例审批和报告标记为 fixture。 [VocBench](../t1-vocbench.md) · [RDF4J](../t1-rdf4j.md) · [Cube](../t1-cube.md)

执行时用同一快照、工厂、工具配置和清单修订。服务校验返回依据的工具修订与数据时点；失配按后端不可用处理。在途请求保留已捕获的清单对象。T8 接入持久候选、制品准备、条件切换指针及回滚；T9 接入真实业务执行。当前服务执行可复现合成数据，没有外部模型调用。

## 错误和审计

错误响应为 `{requestId,error:{code,message}}`。每个响应的 `X-Request-Id` 与正文一致，值由服务生成。

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | JSON／参数无效、正文有未知字段或请求带查询参数 |
| 401 | `UNAUTHENTICATED` | 缺少会话，或签名、声明、有效期校验失败 |
| 403 | `FORBIDDEN` | 角色或范围未获授权，或正式问答提交版本／范围选择字段 |
| 404 | `NOT_FOUND` | 路径未知，或已授权候选入口中不存在目标 |
| 409 | `NO_ACTIVE_RELEASE` | 已授权范围尚无有效发布 |
| 413 | `BODY_TOO_LARGE` | 正文超过 8192 字节，问题至多 2000 字符 |
| 500 | `INTERNAL_ERROR` | 未分类服务错误 |
| 501 | `NOT_IMPLEMENTED` | 该维护写操作待接管 |
| 503 | `IDENTITY_UNAVAILABLE`、`TOOL_UNAVAILABLE` | 企业公钥服务或业务后端不可用 |

除健康探测外，每个请求记录一条 `sage.audit` JSON。记录包含 `requestId,at,action,status,durationMs`，按处理上下文加入 `identityDecision,actor,policyDecision,errorCode,domainId,plant,releaseId,contentSha256,snapshotId,dataAsOf,tools,resolution`。日志保留经过校验的主体标识和允许范围，审核人员可用请求 ID 关联响应及制品。原始问题、请求头、令牌、后端数据和异常原文不写入日志。

```sh
npm --prefix runtime/domains ci
npm --prefix runtime/domains test
docker build -t sage-domains runtime/domains
```
