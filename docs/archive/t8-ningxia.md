# SAGE T8 宁夏发布与回滚

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

T8 在宁夏 `cn-northwest-1` 为补货域 EAST 开启发布协调。旧的补货清单作为初始生效版本，可在发布后按原清单回滚。测试账号沿用 T2 的隔离签名身份，编辑、审核、发布及业务消费使用各自角色。[接口契约](t8-contract.md) · [工作台操作](t8-ui.md)

## 部署

`SageT8` 管理启用加密、版本化和拒绝公开访问的私有 S3 存储、独立的 `sage-t8-ontop` Athena 工作组和候选 Cube 服务。S3 的 `t8/` 保存持久发布状态、操作收据与不可变记录。Ontop 查询输出保存在 `results/ontop/`，当前结果七天后过期，非当前版本再保留七天。服务写入权限限定到发布前缀和查询结果前缀。已有 T6 和 T7 的 Lake Formation 读取授权用于固定的资质和库存表。

候选 Cube 服务使用已经部署的 T7 任务定义，运行独立的 Fargate 任务，注册地址为私有 `candidate.metrics.sage.internal`。准备和发布前复验使用候选地址。生效指标与业务问答继续从原 T7 私有网关读取固定修订。Domains 和 Ontop 共用一个私网 Fargate 任务，Ontop 只监听回环网卡。正式 Agent、Context 工作台、T7 Cube 和其他扩展保留原部署路径。

使用 `cn` profile、Node.js 22+、`jq`、AWS CLI、Session Manager 插件、CDK bootstrap、可构建 Linux AMD64 镜像的 Docker Buildx。脚本从现有 CloudFormation 栈读取 VPC、私有子网、集群和 Cube 任务定义。工作树无需协作标记或本地生成的合同行。保留用于审计的已授权只读 profile，可通过标准 AWS 配置提供。

```bash
npm ci
npm --prefix runtime/domains ci
npm run build
bash scripts/t8-ningxia.sh infra-synth --strict
bash scripts/t8-ningxia.sh infra-diff --no-change-set
bash scripts/t8-ningxia.sh infra-deploy --require-approval never
bash scripts/t8-ningxia.sh domains-synth --strict
bash scripts/t8-ningxia.sh domains-diff --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t8-ningxia.sh domains-deploy --require-approval never
```

## 重放

先通过现有 T4 登记 `inventory-t7-east` 及 `qualification-t6-east`。专用验收环境从只有资质映射的 T5 封存版本起步。下列脚本以实际 OIDC 测试身份通过私网 API 提交并审核新增的库存映射，验证新封存 OWL 的字节摘要，执行 RDF4J 批次，准备候选并独立批准。操作会写入补货 EAST 的治理历史。

```bash
node scripts/t8-api.mjs seed
node scripts/t8-api.mjs validate
node scripts/t8-api.mjs prepare
node scripts/t8-api.mjs approve
node scripts/t8-api.mjs change
node scripts/t8-api.mjs stale
```

使用已启用 T8 的宁夏验收环境，在仍生效的版本为基线时关闭专用候选服务。记录操作编号，并在恢复服务后以相同编号及既有指针修订重试。先差异检查，确认只有 `SageT8` 候选服务计数变化。T7 共用服务始终在运行。

```bash
bash scripts/t8-ningxia.sh infra-diff -c t8CandidateCube=off --no-change-set
bash scripts/t8-ningxia.sh infra-deploy -c t8CandidateCube=off --require-approval never
node scripts/t8-api.mjs outage t8-candidate-outage-01
bash scripts/t8-ningxia.sh infra-deploy --require-approval never
node scripts/t8-api.mjs prepare t8-candidate-outage-01
node scripts/t8-api.mjs approve
node scripts/t8-api.mjs race
node scripts/t8-api.mjs pinned
```

`interrupt` 会发送真实发布请求，在客户端等待超时后退出。用同样的操作号、准备摘要和指针修订启动新进程执行 `publish`。新的进程会提交同一请求，并读取服务器保存的原事件。验证跨发布的在途保护时，先保留一个已生效的 T8 版本，再执行新的 `prepare`、`approve` 和 `publish-pinned`。回滚用 `rollback` 或 `pinned`，后者同时启动需要 Ontop 的业务明细问题。

在 Orca 中运行 `node scripts/t8-browser.mjs auth` 验证普通用户入口，然后用 `prepare`、`approve`、`publish`、`rollback` 顺序操作真实页面。可用 `SAGE_T8_ORCA_WORKTREE` 指定浏览器工作区。浏览器脚本仅清理自身创建的标签和会话。将各阶段标准输出存为 JSONL，使用 `node scripts/t8-audit.mjs <日志文件...>` 对照 CloudWatch、Athena 物理执行及 S3 指针版本。默认只读 profile 为 `sage-observe`，可通过 `SAGE_T8_OBSERVE_PROFILE` 指定。

## 2026-12-27 宁夏实测

合成 EAST 库存和资质分别继续使用 T7 与 T6 的登记来源。T5 新制品在真实 VocBench 审批后导出，工作区修订为 29。OWL SHA-256 为 `bc8672d8e60684ce6de31261cb96cd71f03a3b9fa9e9655f8ce56ec42929e96d`，双来源映射 SHA-256 为 `148f35291cef23564879c495b7ac97638914835d4b6ac50a93d3c66e5959ab4a`，导出请求为 `5e9b32f5-c497-4b6d-a50d-3fe7a58bff5d`。T6 通过报告 `16eac700c2e98c83722db6af33bae77c3075ce2df7becf5050a02c59eb7f0f8c`，资质实际执行 `4f57d530-bb9f-4528-b15e-e53c874c59a7`，报告范围是 `t6-repaired-4` 的 EAST 资质样本。

首次准备触发独立 Ontop 工作组的 JDBC 元数据请求。Athena 识别了 `SHOW TABLES` 的 Glue 读取权限缺口，补充限定库表的元数据权限后，该请求成功。T8 使用 Simba JDBC 2.3 的 `MetadataRetrievalMethod=ProxyAPI`，通过 Athena 元数据 API 解析库表。当前查询组权限限定为 `sage-t8-ontop`，目录元数据限定为 `AwsDataCatalog`，目录列举限定为宁夏区域。原 Context 和正式 Agent 的 JDBC 配置保持原样。[Athena JDBC 2.x 指南](https://docs.aws.amazon.com/athena/latest/ug/jdbc-v2.html) · [Athena IAM 权限](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonathena.html)

Orca 中 planner-east 的导航没有治理操作，候选读取请求 `7a639af7-de38-4f0d-8bb1-0fb591058d2c` 返回 403，浏览器启动器拒绝该角色发送发布写入并返回 405。真实 T3 浏览器回归的 13 个场景已通过。

一次准备跨部署重试同一操作号 `t8-ningxia-27d6bc91-a82e-4734-9d58-fb03d4f95904`，最终返回 200，准备摘要 `df12e27663794ccad9d667fc24885393d716c9be418d20aa967cb74baa97b4b4`。独立 Athena 执行 `768716a4-14db-440b-8c64-710f3acf2891` 返回同一快照的 A 与 B 两行，A 库存 80、计划到货 40、需求 120，B 库存 35、计划到货 0、需求 35。准备请求 `a0b2a122-ea75-4550-922b-d0a32cb15caa` 比对 Cube 工厂汇总、Cube 组件明细及 Ontop 明细，确认合计库存 115、可用量与需求均为 155、缺口 0 件及缺料组件 0 种。

独立发布审核请求 `f34283b2-3bdd-4a54-b861-4f4699e923a2` 批准 SOP 修订 1。数据负责人上传修订 2 后，旧审批发布请求 `6b20a765-6463-439e-9a48-2c43efc34011` 返回 `409 RELEASE_STALE`，发布指针和旧清单字节摘要保持一致，旧指标共缺 40 件。

只将 `SageT8-CandidateCube-0j3zmUanXkol` 缩容至 0。ECS 实查期望和运行数均为 0，准备请求 `bc0106ee-5e71-48ff-b971-acee8254f3ce` 使用操作号 `t8-candidate-outage-01` 返回 `503 TOOL_UNAVAILABLE`。生效清单仍为 `replenishment-2026-12-26.1`，原 T7 服务通过请求 `e11628c6-8b33-41a5-8035-c99793e0a44a` 返回 40 件。

恢复专用候选 Cube 后，同一操作号 `t8-candidate-outage-01` 在新进程返回 200（请求 `d2833107-3b69-4ae0-b6dd-ce3d0346a7ec`）。修订 2 获得新的独立批准。两次并行发布针对相同的指针修订 0。请求 `11f60627-c97f-4c64-87ef-1b1920c8b8f8` 成功，另一次 `1f833e97-1338-4684-9f59-2f432f15abde` 返回 `409 RELEASE_CONFLICT`。用相同请求重试返回同一事件和指针修订 1，改动参数却重用操作号返回 `409 OPERATION_CONFLICT`。计划员、编辑者、审核者和异域计划员的直接发布请求均返回 403。

生效后，新指标请求 `e6b21bbe-c1ff-4b86-a9ab-ad931810ed41` 和问答请求 `6572aee2-4fa5-4d9f-9cc0-f28eb39cf5b0` 绑定 `release-b1b98b8a09d5861ca1ed5ce41df6a6d7f8a8764d5b3ae8e72a5c6f05bae57f70`，实际读取 Cube 新口径，缺口为 0。回滚请求 `af622a01-6bd9-489d-aebc-104bf82846e2` 写入指针修订 2 和独立回滚事件，恢复整份基线清单 SHA-256 `b6a412a7b375a74f608f261081d9d362a2887d11325f6ad98b06989d255f3888`。在途 Ontop 明细请求 `7c068e1d-c648-4f67-b5c9-d1e3b6327b46` 在回滚响应之后完成，仍用已锁定的发布版本返回 A 缺口 0 件。新的问答和指标重新返回 40 件。

Orca 页面以编辑者准备（`5c7ebf8e-601f-4aa4-9c4b-6fc8745fbd86`）、审核者批准（`bbd19737-6b35-46a0-bdbe-8a816c25d2c1`）及发布者发布（`a45e2da1-d872-43cb-a4af-7fd671b72496`），创建指针修订 3。下一次发布请求 `cb9505d3-341e-4e3a-9bc9-01c343eabe0e` 于 07:22:49.451 UTC 创建指针修订 4。在途明细请求 `998dd52f-fbe0-405d-9f20-54cd9963c4ad` 于 07:22:49.153 UTC 锁定修订 3 对应的清单，于 07:22:51.537 UTC 在客户端完成。随后请求 `5b12ea3b-e7eb-436d-9e08-3b1dd0b4d1db` 读取新清单。两条明细均由 Ontop 执行。

客户端中断等待后，以独立进程恢复操作 `t8-live-interrupted-publish-01`。原请求 `2f417a88-8b23-4ee9-80bc-4d5b4b626a7f` 在 CloudWatch 记录一次成功切换。重试请求 `e42ddb58-3b0e-4403-bc84-922b5ff8c547` 与 `75b647c3-8c19-4b40-8b9f-068051b00bdd` 都返回同一事件 `event-846887dd41192990258935f83e431e4272e955b1f76593bcc1b1fe27a9fc7e16`、指针修订 5 和 `replayed: true`。Orca 发布者随后通过请求 `a0945f22-89b0-49de-8757-45faf9228202` 回滚到基线，写入指针修订 6。

## 回归与收尾

T2 的 42 项 HTTP 检查、T3 的 13 组浏览器场景、T4 历史 SOP、T5 历史制品、T6 当前报告、T7 指标与 BI 查询、正式 Agent、原 Cube、原 Context 指针均通过。Domains 本地测试 50 项、Agent 本地测试 8 项、Context 本地测试 2 项和 TypeScript 构建通过。无 `.sage-local` 的独立目录安装依赖后，两栈严格合成通过。最终 CDK 差异检查均为零。

`SageT8` 和 `SageDomains` 均为 `UPDATE_COMPLETE`。Domains 任务定义 `SageDomainsTask5662A8EF:13` 的应用与 Ontop 容器均为 `HEALTHY`。恢复后的候选 Cube 服务终态为 1 个健康任务，并使用原 T7 任务定义和镜像摘要。已保留后续准备所需的候选服务和治理资料。构建虚拟机已停止。

只读审计将 HTTP 请求与 CloudWatch 的发布时间、锁定时间、Cube 修订及验证探针关联，并独立查得 `sage-t7-metrics` 的 27 次成功库存查询与 `sage-t8-ontop` 的 16 次成功库存查询。记录还保留修复前 JDBC 元数据的失败执行。经 S3 单独读取，`t8/replenishment/domain/state.json` 的当前版本为 `9tguCd.n7MgIhbL7xQh3iqU3YJdwR6nr`，生效清单 `replenishment-2026-12-26.1`、指针修订 6，包含 6 个切换事件。T7 回归再次验证基线清单字节摘要。

验收浏览器标签、端口转发和临时构建配置已清理。宁夏连接器活动 SSM 会话数为 0。脱敏证据保存在 `.sage-local/t8-final-audit.jsonl`、`.sage-local/t8-final-status.jsonl`、`.sage-local/t8-candidate-off-ecs.json`、`.sage-local/t8-final-task-health.jsonl` 及对应阶段的 JSONL 中。使用 `AWS_CONFIG_FILE` 可指定已存在的只读审计配置。部署命令通过标准 `cn` profile 运行。
