# T10 中国区备份恢复

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

演练日期 2026-12-27，区域 `cn-northwest-1`，AWS CLI profile `cn`。源代码基线 `6edb272`。工作台范围为补货域 EAST，生效发布为 T9 当前库存口径。恢复资源使用独立的桶、AWS Backup 保管库、EFS 文件系统及验证任务。验证任务都在私网运行。

## 数据清单

| 数据及配置 | 权威来源 | 恢复落点与检查 |
| --- | --- | --- |
| 生效指针、发布清单、审批、准备记录、回退历史、幂等记录 | `SageT8`，`t8/replenishment/domain/` | 通过指针解析原发布记录并核对内容摘要、审批、回归证据和末次回退 |
| 来源登记、可读性及列信息、SOP 版本及原始文本 | `SageT4Data`，`t4/replenishment/EAST/` | 核对发布清单固定的每项来源登记摘要及 SOP 文本摘要 |
| 本体编辑治理、封存 OWL、映射 | `SageT5Credentials`，`t5/replenishment/EAST/` | 核对 OWL、映射及封存分片。该栈还保存独立身份的 Secret 引用 |
| 质量验证记录和合成资质输入 | `SageT6Data`，`t6/replenishment/EAST/` 及 `fixture/replenishment/east/qualification/` | 从恢复对象读取原报告并核对报告摘要 |
| 查询输入 | `SageData:data/`、T4 库存夹具、T7 Cube 快照、T9 供应夹具 | 用恢复后的 T7 快照重算库存和缺口，用恢复后的 T9 数据核对发布证据的供应数据摘要及有效报价 |
| 旧工作台 Context | `SageContext:workspace/` | 核对发布指针及目标版本对象 |
| RDF4J 和旧扩展 VocBench | `SageExtensions` 共用 EFS，访问点分别位于 `/rdf4j`、`/vocbench` | AWS Backup 创建独立加密 EFS。对 RDF4J 5.3.2，启动单次隔离任务并查询恢复的 `sage-qualification` NativeStore |
| T5 VocBench 项目、治理实体及原生仓库 | `SageT5VocBench` 专用 EFS，`/vocbench/SemanticTurkeyData` | AWS Backup 恢复独立加密 EFS。检查项目、核心和发布指定的封存仓库可读，OWL 另按 S3 摘要核对 |
| CDK、Glue/Lake Formation、Athena、Cube 模型、Ontop、OIDC、模型和 IAM | 对应 CDK、已验证部署参数、镜像摘要和引用 | 从源代码和部署清单重建。记录 OIDC issuer/audience、测试 KMS 签名引用、AgentCore WEB 配置以及模型和 VocBench Secret 引用，接回获准服务时复用相应审批 |

`references` 仅提取部署引用。把输出放入权限受限的运维记录，文档只记录配置类型和非敏感标识。恢复代码没有读取 Secret 的权限。部署获准的模型与 VocBench 客户端时继续使用各自既有 ECS 注入和官方 Secrets Manager Agent + `asm-exec` 路径。EFS 完整副本可能包含应用身份状态和密码哈希，因此从备份到验证均保留在本账号的加密存储中，验证任务只输出摘要或数量。工作台 T9 路径沿用已批准的同区 AgentCore 调用。恢复验证从恢复的数据计算结果，不调用外部模型。

## 部署和 S3 复原

需要 Node.js 22+、AWS CLI v2、jq、Session Manager 插件、可用的 `cn` 及现有 CDK bootstrap。源栈名从 [T9 中国区部署记录](t9-china.md) 获取。两份核心恢复栈的 CDK 代码与 T10 新装和升级栈独立。

```bash
npm ci
npm run build
bash scripts/t10-restore.sh synth --strict
bash scripts/t10-restore.sh diff --no-change-set
bash scripts/t10-restore.sh deploy --require-approval never
bash scripts/t10-restore.sh efs-synth --strict
bash scripts/t10-restore.sh efs-diff --no-change-set
bash scripts/t10-restore.sh efs-deploy --require-approval never
```

在计划停写窗口锁定恢复点。记录 UTC 截止时间及 `t8/replenishment/domain/state.json` 的 S3 VersionId。在线演练可选取一份已发布的历史指针和同一 UTC 截止时间。人工确认各源业务数据和 EFS 的快照时间差，切换前按恢复的发布、来源、审批与图数据复核一致性。单个 S3 版本可精确读取，跨桶和 EFS 不提供原子快照。

```bash
umask 077
mkdir -p .sage-local/recovery
run=t10-20261227-example
cutoff=2026-12-27T08:37:44Z
pointer=ll9C0mfAd3FkUI..0NQ9byZ7Hryipl4X
jq -n --arg run "$run" --arg cutoff "$cutoff" --arg pin "$pointer" \
  '{action:"backup",$run,$cutoff,pointerVersionId:$pin}' > .sage-local/recovery/backup-request.json
bash scripts/t10-restore.sh invoke .sage-local/recovery/backup-request.json > .sage-local/recovery/backup.json
jq '{action:"restore",run,indexVersion,indexSha256}' .sage-local/recovery/backup.json \
  > .sage-local/recovery/restore-request.json
bash scripts/t10-restore.sh invoke .sage-local/recovery/restore-request.json > .sage-local/recovery/restore.json
node scripts/t10-restore-source.mjs ask > .sage-local/recovery/source-ask.json
```

为每次演练使用不同的 `run`。备份桶清单保留原 VersionId、时间和删除标记。每个实际对象版本独立归档，内容用 SHA-256 核对。恢复桶的对象使用新 VersionId，保留映射到源版本的清单，路径为 `<run>/<alias>/<原 key>`。恢复器先写制品和状态依赖，再写发布指针，最后写 `<run>/ready.json`。同一操作可安全重试。直到 `ready.json` 出现才可读作完整恢复。历史版本保存在归档桶。切换工作台时将这些别名和路径映射成各服务常规的桶或前缀，按原 CDK 重建 Glue 表、只读授权和工作组，检查角色权限与后端切换后再开放流量。本演练以从恢复材料产生的等价问答做验证。

## EFS 原生恢复

先运行 `node scripts/t10-restore-source.mjs rdf4j` 保存源协议、语句数和标准化 N-Quads 摘要。AWS Backup 的 `backup`、`backup-status`、`restore`、`restore-status` 请求均通过 `bash scripts/t10-restore.sh efs-invoke <JSON 文件>` 执行。两份 EFS 分别使用 `source:"extensions"` 和 `source:"vocbench"`，`run` 可以相同。

1. 用 `{action:"backup",run,source}` 提交备份。给同一运行重试时沿用相同参数。
2. 用 `{action:"backup-status",run,source,backupJob}` 等到 `COMPLETED`，记录恢复点 ARN 和创建、完成时间。
3. 用 `{action:"restore",run,source,backupJob,attempt:1}` 提交到新的加密 EFS。若 AWS 返回失败，根据状态修复缺失项并增加 `attempt`。用 `{action:"restore-status",run,source,backupJob,attempt,restoreJob}` 记录结果，只有 `COMPLETED` 且 `encrypted:true` 时可以挂载验证。
4. 导出 `SAGE_T10_RESTORE_PROBE_JOB` 指向步骤 3 的状态请求 JSON。运行 `bash scripts/t10-restore.sh probe-deploy <source> <run> <已验证 fs-id> --require-approval never`，RDF4J 另加 `-c graphSha256=<源哈希> -c graphSize=<源语句数>`，VocBench 另加 `-c shard=<S3 恢复结果中的 sealedShard>`。验证任务通过受限访问点只读挂载 `aws-backup-restore_*` 恢复目录。RDF4J 进程在任务临时文件系统读取该仓库并对语句查询。VocBench 核对项目描述和两个仓库的文件可读性。
5. 用 `bash scripts/t10-restore.sh probe-invoke <source> <包含 {} 的请求 JSON 文件>` 查看脱敏证据。任务退出码必须为 0 且 `evidence` 非空。重复源 RDF4J 读操作核对源图在观测期间未变化。
6. 若验证任务失败，保留该任务的退出码和阶段。确认旧任务退出后，修正问题并在同一探针栈的部署参数中增加 `-c probeAttempt=2` 重新运行。该操作保留已恢复的 EFS。

## 中国区演练记录

### S3 与问答

- `SageT10Restore` 的栈 ID 后缀为 `8211c7f0-01d2-11f2-ae7a-0607d5d6c021`。使用 CDK CLI 2.1022.0、aws-cdk-lib 2.204.0、Node 26.11.1、AWS CLI 2.43.2、Lambda Python 3.12。初次直接调用 Lambda 受操作员权限拒绝，栈更新后仅向该中国区操作员授予此函数调用权限。源对象读取保留在仅限清单前缀和版本的函数角色。
- 两次演练均归档 339 条版本记录，选择并核对 148 个还原对象。最终演练 `t10-20261227-b` 的索引 VersionId 为 `1441u9mfE_U0_ntxTIHPyOdhyvgIF9Mc`，索引 SHA-256 为 `e2ed117a5d1c7ce8d6475f10623833130508c59aa4647f473d7f000432a6c651`。
- 固定点 `08:37:44Z`，源指针 `ll9C0mfAd3FkUI..0NQ9byZ7Hryipl4X`、修订 9。恢复读取 `release-0ca43a9df6a469acfbd768256d2b1fbf1d19248be0863469d2162525b33e6fc9`，内容摘要 `33be6cf8ff39b49ccb832e9f290fb6da44a237aeed28a9f77d3b7b2f13445e3e`。恢复的末次治理事件为 `08:37:43.412Z` 回退，前一发布为 `release-c42fabab7cb0d301a50e59dc9cef561e25ec6e7915ee71c79150a91453c09e7b`。恢复的 Context 版本为 `14bbf352-57ff-4693-96b3-72998613b45d`。
- 封存 OWL SHA-256 为 `bc8672d8e60684ce6de31261cb96cd71f03a3b9fa9e9655f8ce56ec42929e96d`，映射为 `148f35291cef23564879c495b7ac97638914835d4b6ac50a93d3c66e5959ab4a`，SOP 为 `4cfbb73ebc19e84142aa29d6ba02e6c3399020097e6779cd203497898ac64448`，验证报告为 `16eac700c2e98c83722db6af33bae77c3075ce2df7becf5050a02c59eb7f0f8c`，回归证据为 `2ae24dd97f9d5bff0efaaa4080a5aa85ba53307a69c52a4ebe5e5308d5847f44`。恢复器从原发布记录解析这些依赖。
- 实际源 `/v1/ask` 请求 `10287a25-e9e0-411c-ac48-7bad4562ec3f` 于 `08:52:55.421Z` 读到同一发布及摘要。恢复数据独立重算同一快照 `replenishment-east-2026-06-15t0100z` 的库存 115、需求 155、缺口 40、缺料组件 1 种。恢复的供应数据摘要 `ef6717233840802b5e1c0626391e4da02b9b37324cb9d60cf6f9d994f453ecf7` 与发布证据相同，组件 A 对应成品 P-01/P-02，生效报价 QT-001 V1，350 元。
- 演练后只读盘点已看到源状态对象在 `08:52:00Z` 新增版本 `zVpsCFHYakGizbCzf0nwQ9t8e.syOyp2`。恢复点固定为历史版本，源问答仍返回同一生效发布和摘要。恢复流程的 IAM 授权对源桶为只读。
- 以源只读问答作为模拟故障观测点，S3 恢复点相距 15 分 11.421 秒。两次观测的发布相同。最终演练实际恢复与功能核验用时 3.173 秒（`08:55:25.788Z` 至 `08:55:28.961Z`），包括逐对象恢复后重读及问答等价检查。CDK 部署、初始备份、EFS 和业务切换的计时独立。

### Amazon EFS

- `SageT10RestoreEfs` 的栈 ID 后缀为 `a2d5fec0-01d2-11f2-a356-0afded66da43`。专用保管库为 `sage-t10-restore`。共享扩展源为 `fs-0b5e853418b0799a5`，T5 专用源为 `fs-0dee4273e817b7632`。
- 共享扩展备份作业 `b99d3c7e-6258-464c-b1e3-115562fc50a2` 于 `08:52:49.015Z` 开始，`08:52:56.053Z` 完成，恢复点后缀为 `d350b993-7eec-47a4-aefc-c9f5a9460378`。T5 备份作业 `d093f389-1eae-479a-8798-007c9ab99444` 于 `08:52:51.750Z` 开始，`08:52:58.808Z` 完成，恢复点后缀为 `4a2b9474-57dd-44fa-a604-54895056c530`。按作业创建时间计算，两份备份距离同一模拟故障观测点分别为 6.406 秒和 3.671 秒，作业时间不能确认应用事务的精确截点。
- 首次恢复作业 `289410b2-2f1d-4fed-bbc2-b50445268ebe` 和 `e6060734-c3fb-4e87-a8b9-2439f46e92b0` 因 AWS Backup 要求加密目标的 `KmsKeyId` 而失败。两次失败均未返回目标 EFS。恢复器使用各源 EFS 的密钥 ID 重试到新的目标。共享扩展作业 `76a85d19-d2ec-408f-b3d8-9df66e6eba5c` 在 `08:58:20.458Z` 完成，生成 `fs-08b130a4f5aa0a8db`，校正后的作业耗时 94.994 秒。T5 作业 `233ff35d-8a67-4a2e-9acd-c14d1dd7519a` 在 `08:58:30.003Z` 完成，生成 `fs-04daea4a818bbdc7a`，校正后的作业耗时 101.938 秒。AWS 确认目标均加密并可用。
- `SageT10RestoreProbe-extensions/d5b01280-01d3-11f2-beaa-0ae196e06437` 上的任务 `3482543ea98e4aaa949c923a705f62d8` 使用镜像 `sha256:6c6b1fbe27e95c6e71e2aa1de9731c5836df0c776a4d02063f6e2a8aac1e7e5c`，成功从恢复后的 NativeStore 启动 RDF4J 5.3.2 并返回协议 12、120 条语句、排序摘要 `9bc0ec4fd3b7a8f76e82e08a8134119b6c0d8f736bc1feb286b18949e06bb155`。源图在 `08:52:50.454Z` 和 `08:59:03.491Z` 两次只读采样具有同一语句数和摘要。
- `SageT10RestoreProbe-vocbench/d5e9e730-01d3-11f2-bdd5-06cea76c5457` 首次通过项目描述读取，随后在仓库路径检查处退出。更新探针沿恢复目录定位发布指定分片，并接受核心仓库的 `core` 或 `main` 目录。同一加密恢复 EFS 上的重试任务 `a0402233ac3941c289dfda48b384057d` 使用 VocBench 15.2.0 镜像 `sha256:fc52fe5d7363647a3d24fc9c9f175b29769af02565efa02b53ec65bc9908265c`，在 `09:06:48.387Z` 退出，退出码 0。项目描述可读，主仓库和发布分片 `version-sage-t5-f904046c01d868e0ce211c9418de0f840d9da9fb` 各读取 21 个非空文件。S3 中与该分片对应的封存 OWL 摘要也通过核验。
- 从最早 EFS 恢复请求到最后一项功能检查退出共 13 分 27.423 秒，含 KMS 参数修正、次轮 AWS Backup 复原、挂载、Fargate 验证和 VocBench 探针重试。若从纠正后的第一个恢复请求起算，整组耗时 10 分 02.923 秒。这些数据属于演练用时，正式业务切换与服务重建另行计时。

### 保留与边界

演练确认两个恢复 EFS 与两个恢复点均不存在，探针栈、S3 栈和日志清理栈均已删除。S3 自定义资源的自动生成日志组由只对该日志组授权的临时栈清理，随后确认该前缀下的 Lambda 日志组数为 0。AWS 在 `09:09:56.887Z` 记录 EFS 栈 `DELETE_COMPLETE`，随后复查所有 `SageT10Restore*` 栈均无活动或删除失败状态。

演练资源包含同区版本桶、短期 AWS Backup 恢复点、EFS 存储、短时 Lambda/Fargate 和日志费用。归档桶、恢复桶和恢复点设置 7 天生命周期作为未清理时的上限目标，S3 生命周期执行有异步延迟，版本化桶的当前对象过期后其非当前版本另行计时。验证任务退出后删除两个 `SageT10RestoreProbe-*` 栈并等挂载目标删除。用 `delete-restored` 清理经过同一作业验证的恢复 EFS，再用 `delete-backup` 删除两个本演练恢复点。两者使用上述作业 ID 和尝试编号。用 `restore-cleanup-status` 和 `backup-cleanup-status` 等待 `filesystemAbsent:true` 和 `recoveryPointAbsent:true`。最后删除 `SageT10RestoreEfs` 和 `SageT10Restore` 并等到 `stack-delete-complete`。共享 CDK bootstrap 的内容寻址构建制品沿用原治理策略。

本次范围为中国区同账号的一个业务域和工厂、用于该发布的物化输入及其测试和治理记录。结果缓存、旧查询结果、会话、日志和审计系统、外部身份源、秘密值、外部模型账户以及区域级故障切换均由其他流程管理。S3 单对象上限 8 MiB，范围内最多 2,000 个版本记录。历史点遇到同一 S3 时间戳的冲突写入与删除时中止，规划中的正式恢复应暂停写入或提供经确认的精确版本。EFS 物理验证不覆盖 VocBench 的交互身份验证、相邻环境的样例项目或 SAGE 各计算服务的整栈切换。

源码验证从 `6edb272` 的干净副本安装依赖，仅加入本演练文件并通过 TypeScript 构建和 S3、EFS、RDF4J、VocBench 四份严格 CDK 合成。该副本没有 `.sage-local`。脱敏的中国区验证记录位于工作目录中 `.sage-local/t10-restore-*.json`，现场数据备份按演练收尾删除。

[需求 R9](workbench-requirements.md) · [实施 T10](workbench-delivery.md) · [AWS Backup 恢复 Amazon EFS](https://docs.aws.amazon.com/aws-backup/latest/devguide/restoring-efs.html) · [AWS Backup 定价](https://aws.amazon.com/backup/pricing/)
