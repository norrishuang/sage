# SAGE T6 宁夏部署与验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

基线 `cf9adf7`，环境为 AWS 宁夏 `cn-northwest-1`。补货域 EAST 的 T5 隔离工作区提供 `ontology` 候选，保留既有批准及导出历史。T6 不切换生效发布。

## 资源与范围

- `SageT6Data` 管理专用 Glue 来源 `sage_t6_replenishment.supplier_qualification`、两份有版本的合成输入、Lake Formation 读取授权和有扫描上限的 Athena v3 工作组 `sage-t6-qualification`。Domains 任务可读取限定表、访问该工作组结果和读写 `t6/*` 报告前缀。原 T4 工作组仍负责探测登记的来源。
- `SageDomains` 只对现有 RDF4J 私网组增加 TCP 8080 对等规则。每个批次通过单独的 MemoryStore ShaclSail 仓库执行，完成后删除该仓库。继续使用 T5 的私网服务和运行时口令配置。
- 样本使用同一合成对象 `QF-T6-001`，按服务端固定工厂、快照和记录上限抽取。专用的 T5 OWL 和映射从 T4 登记 `qualification-t6-east` 的资质列生成 `SupplierQualification` 和两个 `xsd:date` 属性。首次 T6 准备通过现有 T5 审批接口将该映射和对应本体封存。
- `baseline` 与 `drift` 分别固定到两个独立的 S3 对象版本。变更 `FixtureGeneration` 将指定版本复制到专用表的活动键，保留原对象版本、Glue 位置和列、工厂、快照 ID 以及登记来源修订。两个版本仅 `t6-repaired-4` 的日期值有差异，可用来验证实时发布门槛识别同构数据变化。

## 复现入口

在仓库根目录使用带 BuildKit 的 amd64 Docker 构建环境、Node.js 22+ 和 curl 7.84+。CloudFormation 差异应只涉及 T6 专用资源、任务定义和私网规则。

```bash
bash scripts/t6-ningxia.sh fixture-diff --no-change-set
bash scripts/t6-ningxia.sh fixture-deploy --require-approval never --parameters FixtureGeneration=baseline
bash scripts/t6-ningxia.sh domains-diff --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t6-ningxia.sh domains-deploy --require-approval never
```

Domains 部署等待三侧就绪文件。首次验收用 `missing` 检查缺报告门槛。以下脚本在每次调用结束时关闭自己创建的 SSM 隧道和浏览器标签。JSONL 只记录状态、请求和报告证据。发布者点击「请求发布」以验证同一个服务端门槛。

```bash
node scripts/t6-api.mjs missing
node scripts/t6-api.mjs prepare
node scripts/t6-api.mjs verify
node scripts/t6-browser.mjs
node scripts/t6-api.mjs regression
```

同构数据变化验收在已通过的最新报告对应 `t6-repaired-4` 时执行。切换到 `drift` 后运行 `node scripts/t6-api.mjs stale`。随后部署同栈的 `FixtureGeneration=baseline` 参数，重查旧报告仍失效，最后用 `node scripts/t6-api.mjs repaired` 重新验证并检查 T8 边界。另可运行 `node scripts/t6-api.mjs invalidate` 推进专用来源修订，验证旧通过失效后运行 `prepare` 和 `repaired`。

查询宁夏 CloudWatch、Athena 和 S3 证据使用 `node scripts/t6-audit.mjs ACCEPTANCE_JSONL [...]`。可通过 `SAGE_T6_OBSERVE_PROFILE` 选择具备只读权限的已有 AWS CLI profile。工作台入口也可单独通过 `AWS_PROFILE=cn AWS_REGION=cn-northwest-1 node scripts/open-t3.mjs quality-owner-east` 或 `publisher-east` 打开，分别访问 `/validation?domain=replenishment` 和 `/releases/ontology?domain=replenishment`。

## 宁夏真实 API 结果

2026-12-27 CST，`SageT6Data` 和 `SageDomains` 完成部署。三方就绪后合成的镜像资产标记为 `1008b8cc8dea14362e8f56cfb4122629914578366323c76ccc74e7659d2b1a5f`，与 ECS 任务修订 6 的运行镜像一致，健康检查为 `HEALTHY`，运行镜像摘要为 `sha256:77db22f65f2109fcba136400b19a24a3a7fe3e3a3de8016fe218c646e7e646e5`。

`data-owner-east` 的真实 curl 请求 `f5495d3e-244c-41a6-ac64-aa89d9a4871a` 完成 T4 来源登记并读取资质列。编辑者导入 OWL 和保存映射，审核者对实际待审差异批准，请求 `eb938d2b-62f4-4c3a-9925-cde01957612f`。修订 15 的固定版导出请求为 `517cc94d-11eb-4d89-a960-e15c4bea7194`。原始 OWL SHA-256 为 `b1742f4e4b66935064be2530af6c14e12bcb6860e8c271f59f5db58cc53cc3fc`，映射修订 12 的 SHA-256 为 `a2c2948584a388344bf58f8fd149c329082fb28e872ced576aead2612ee6f453`。

真实 Domains 校验路由使用 T4 来源修订 1 及上述封存输入，Athena 查询限定 EAST、所列快照和最多 100 条记录，禁用结果复用。前四个非空样本均读取 1 条记录并核实 1 个 RDF4J SHACL 目标。规则 SHA-256 为 `0a64d7ded5e2bfe12da67131bfebaec21733e9147421a728f241c9e60a0717b4`。失败对象均为 `https://example.org/data/qualification/QF-T6-001`。

| 快照 | 校验完成（UTC） | 结果 | HTTP 请求 ID | Athena 执行 ID |
| --- | --- | --- | --- | --- |
| `t6-valid-1` | 16:36:15.722 | 通过 | `5c29f0f0-ca7d-41c6-8f0f-79ad949e88e6` | `bbca756e-f96e-442e-9d6a-b14194db3210` |
| `t6-missing-end-2` | 16:36:21.603 | `validTo` / `MinCountConstraintComponent` | `629d7248-9100-401d-a482-3f42418c4ccc` | `dfc88187-a7e2-4d88-870e-e583a3d2b3fe` |
| `t6-reversed-3` | 16:36:24.517 | `validFrom` / `LessThanOrEqualsConstraintComponent` | `1ad25c3b-88a0-4897-818e-f94e6a9b99db` | `16b4e3a0-2770-4c6b-9b3e-6dd3beb4b129` |
| `t6-empty-5` | 16:36:27.323 | 0 条记录，`EMPTY_SAMPLE` | `d561d164-c6c1-4a56-b378-bc817b9e386c` | `fe81df3f-e14d-4088-b17a-bdaf387b64e5` |
| `t6-repaired-4` | 16:36:30.115 | 通过 | `e7dda74a-3b1d-442b-867f-7aa3744df5d5` | `7082b4cb-314b-4f61-b9e9-f2d98fd1e0fc` |

缺报告的发布请求 `65628b23-c0cb-4cdf-95c9-5b22f16d8470` 返回 409 `VALIDATION_REQUIRED`。缺日期、倒置、空样本后分别发起真实发布请求，三次均返回 409 `VALIDATION_FAILED`。修复后的 `a43c8717-74c5-4d5d-9d8d-1ddea7744e35` 返回 501 `NOT_IMPLEMENTED`，进入 T8 边界。质量负责人请求发布时返回 403。发布者、编辑者、计划员和域外质量负责人尝试校验写入均返回 403。未配置快照返回 400。原请求重放 `a112637d-66d0-4e48-be07-38fd074d0ed0` 返回原批次和原 Athena ID，同编号改换快照返回 409 `OPERATION_CONFLICT`。

初轮五份报告均由第二个请求按摘要读回，并与原响应逐字段比较。私有桶的版本控制为 `Enabled`，每个报告键均只有一条现行 S3 版本且无删除标记。修复批次 `38bd395f0f6d5bbe84c1dd114a6f10803a9c88df6ba14365bb09a3017d4c61e4` 的报告对象为 1473 字节。CloudWatch 的两次门槛通过事件均记录 `gate=passed`，其所在 HTTP 发布请求返回 501。Athena 对应执行状态均为 `SUCCEEDED`，资格样本各扫描 196 字节，`ReusedPreviousResult=false`。

## 宁夏浏览器和回归

在真实 Orca 浏览器中，质量负责人从「校验」选择四个样本并点击「运行校验」或「重新校验」。发布者分别在候选详情点击「请求发布」。缺失和倒置批次显示具体对象、字段和规则，发布均被拦截。修复后选择缺日期的批次进行比较，再用批次地址重新打开修复后的报告。编辑者以只读身份打开缺日期的批次，通过链接到达 `valid_to` 字段和对应摘要的 OWL、R2RML 制品。

| 快照 | 浏览器校验请求 ID | 浏览器发布请求 ID | 返回 |
| --- | --- | --- | --- |
| `t6-valid-1` | `eed5cd09-cc63-4325-9123-716249b8b91d` | `c226eb7a-cd60-45c7-bac6-89af92940c9c` | 501，T8 边界 |
| `t6-missing-end-2` | `2fd446e1-ae2b-42b6-af35-07183b48b8e8` | `d92b40dc-1a77-409b-a2e1-3004f4ca2a6b` | 409 |
| `t6-reversed-3` | `0b532048-550e-4b20-aacf-1e281ae256b4` | `3fe59b3a-fb50-44d0-a212-8bb6a459df88` | 409 |
| `t6-repaired-4` | `d071ec42-e928-4c66-ac5d-4eff66bca969` | `a2cfcd18-d43b-4a93-a454-20fbd6ad3d66` | 501，T8 边界 |

比较使用缺日期批次 `b70e6e1014855710b5956bf2db337d7c58b3356b9b96846b0e6206fdc48e58d3` 和修复批次 `27839710b8ebf61c7a8952efa7d470e634b79b27fbe9fffeb128ff5b32d6a117`。

- T3 浏览器仍显示华东缺口 40 件、华南检查 20 批合格 18 批，以及编辑者的草稿 0 件和生效 40 件对照。请求 ID 为 `e32fbdd2-d552-4602-831e-a73f8686c63d`、`754b3ec3-c6a0-4be3-9dc4-d8fe5f23bb0f`、`f923d973-ebc1-4568-a593-5da8180a007c`。
- T4 浏览器仍显示旧库存来源的 `net_demand_7d_units` 可读，旧 SOP 修订 1 的文本摘要通过核对，请求 `0fff6ce0-0f89-4c1d-9071-ab352f427fd6`。
- T5 先前审批的 OWL 仍可按原摘要读取，请求 `32d6288b-19cd-4616-935c-de983f385f7d`。旧草稿仍可预览，使用真实发布路由时同样需要校验，发布请求 `7b2838cc-0cd3-46e4-99be-08d72e5ba221` 返回 409。

## 来源重扫和 T5 恢复

同结构重扫专用来源，将修订 1 推进到 2。扫描请求 `6f34e88f-826c-45af-8657-68255547654c` 显示来源仍可读，发布请求 `ce522824-7676-4677-91d9-1504dc27d669` 返回 409 `VALIDATION_STALE`。

重封存时，审批请求 `dab7472a-27b6-41a1-83e7-bfc8a9c22562` 和原参数重放 `ab899d96-1197-4f32-8e3f-e27d6c7329de` 返回 503。真实上游诊断显示待审数为 0，主管理历史和同编辑者及审核者筛选历史各新增 1 条。重构的八条待审语句与保留审批日志中的原始补丁摘要 `c495aeeca9237cca70abaf582faee756ccd5c3fc21e581cba0cebd96851dabe3` 一致。只读分片重新导出的原始 OWL 与此前归档字节摘要一致，其中已存在七条语句。实际批准历史只含新增的 `T6SourceRevision2` 类，摘要为 `25a4234f2d8bd1595d35da19fc5044822eecd3a4e3edecb2ee8552d0d99674cb`。

一次性恢复任务复用现有 T5 运行时身份和官方 `asm-exec`，校验原操作、工作区和来源修订、原始及实际补丁、只读分片和批准历史后，由原 T5 审批处理器继续封存。审批日志保留原始补丁摘要，正常条件写入完成修订 19，产生固定分片 `version-sage-t5-9e535b5df2a1f1e8e4a23b8c3766279efb0f0a16`。恢复任务退出码 0。

T5 适配器现可在接受一份有限的纯命名 IRI 新增补丁前，记录工作图中已经明确断言的语句。审批重放仍要求真实 History 与剩余补丁完全一致。36 项 Domains 本地测试通过，其中新回归覆盖重申语句后续封、丢失响应重放和历史不匹配时继续阻断。新 ECS 任务修订 7 健康，运行镜像摘要 `sha256:4279de906318c560dd70dbafaa3b4e0a38aa855131021ddca1badcb98408f122`，资产标记 `0c058a122e1a0d6bc0d6369f6f010ea825b02b1108f41f829c28c9fb70b8e169` 与重新合成一致。

恢复后，真实导出请求 `ec19d8dc-9282-412a-94b7-fed251cf1f82` 封存修订 20。最终镜像再次提交七条重复断言和一个新类，审批 `310022d7-71a9-4543-b001-921dcf546911` 成功，导出 `ddcd230e-04d5-417a-af7e-0814395e171f` 封存修订 24，OWL SHA-256 为 `e2ba53c538e58253dee611a3910096ac1f0816efa03acdf1f0874b5282969307`。随后复跑完整 API、T3 问答及预览、T4 旧来源和 T5 历史制品。最终镜像浏览器的四次校验请求分别为 `62682ceb-5b32-4cc4-8014-8fe0062313ef`、`3d7df02a-e92a-491e-bf10-73e9b5a32cf7`、`0d90dc46-e86b-476b-aa26-9f2766401b94`、`449f9851-064e-4798-89ac-5ce932ef5ab1`，对应真实发布请求分别返回 501、409、409、501。

## 同结构数据变化和收尾

首次变更 Glue 位置时，Lake Formation 拒绝更新，CloudFormation 回滚。随后将操作改为从固定 S3 版本复制到专用活动键。整个验收使用同一 Glue 位置、限定读取授权和查询范围。改值阶段和基线均使用来源修订 2、OWL 修订 24、同一映射、规则、快照 ID、快照时间及记录上限。

| `t6-repaired-4` 数据阶段 | 校验批次 | Athena 执行 ID | 样本 SHA-256 |
| --- | --- | --- | --- |
| 基线 | `9dd349ba48bb689ddfcdf5b40d8c3ba9ddab17639f907e8ba32a490060966cc6` | `a8d39604-b504-4cdb-8312-1ca98c7bc21b` | `e72a52c864f5d501b04af111d8439b06901edbfcabf0b3508e0c6ce53a50edb4` |
| 仅日期值变化 | `5d5cbd719d0ee187dc2e3034a53934bdee853d75f18c330810dfc995079d472a` | `24732ce9-9379-446d-a13c-9062624abf64` | `e73295fe61f6523fe44de1e865daae3903f1347d4b22f946ff00fbaa458ce53d` |
| 恢复基线并重跑 | `0a61cb698649fea1144c91138ebbb6bf4b9e0c3ff5dce4874042281bfc73bc21` | `15030647-06f8-49fc-b0ef-4b57d014baef` | `e72a52c864f5d501b04af111d8439b06901edbfcabf0b3508e0c6ce53a50edb4` |

切换到改值版本后，真实发布请求 `57510cfd-b966-4a5f-a834-ee45c3b92a63` 重新抽样，Athena 执行 `f8af1ef9-371b-425b-b973-fd4072ee9e7f` 成功，旧通过报告触发 409 `VALIDATION_STALE`。改值样本重验仍通过。恢复基线后发布请求 `b4db769d-6c47-42ae-844d-d0f9c0c1d011` 再次实时抽样并拒绝改值报告，Athena 执行 `7bb87623-0ed1-4b1c-9c93-a1d6a7abe640`。恢复后的新批次读取 1 条记录并匹配 1 个目标，发布请求 `5daa2509-c368-4310-bc83-90535d8c7ab0` 审计记录门槛通过，返回 501 并停在 T8。

`SageT6Data` 恢复为 `baseline`，活动对象版本 `NjQncgjzjrNS_uHc48dY_7JS_Ko.KDuh`，确认 SSE-S3，样本前缀保留五个对象版本和零删除标记。RDF4J 前后清单中 `sage-t6-*` 均为零。一次性诊断和恢复任务已停止，三项临时 CloudFormation 栈及两组临时 Lambda 日志已删除。保留版本化样本、业务报告和 Domains 运行审计。验收前后 Domains 生效清单均为 `replenishment-2026-12-26.1`，Context 生效指针均为 `14bbf352-57ff-4693-96b3-72998613b45d`。

验收浏览器标签和本机转发已关闭，宁夏活动 SSM 会话复核为 0。脱敏请求、Athena 执行和报告版本证据归档于 `.sage-local/t6-final-api-audit.jsonl`、`.sage-local/t6-final-drift-audit.jsonl` 和 `.sage-local/t6-drift-comparison.json`。
