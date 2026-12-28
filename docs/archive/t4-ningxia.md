# SAGE T4 宁夏数据源与 SOP

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

`SageDomains` 在宁夏私网提供工作台和 T4 API。数据负责人 `data-owner-east` 可在补货域维护 EAST 的合成数据源和 SOP。编辑者可读取，计划员继续使用正式问答和指标。 [T4 API](t4-contract.md) · [工作台操作](t4-ui.md)

`SageT4Data` 管理独立的 `sage_t4_replenishment.inventory`、`sage-t4-probe` 工作组、Lake Formation 授权与私有版本化 S3 桶。探针角色的 Glue 和 Athena 权限限定到该表及工作组，底层数据由 Lake Formation 授权。两个合成样本只含 EAST 库存。结果前缀有生命周期，T4 状态与 SOP 制品保存在持久前缀。依赖索引使用 Ontop 库存映射中的列和 Cube 库存模型的两个缺口指标。 [Ontop 映射](../../runtime/ontop/replenishment.r2rml.ttl) · [Cube 模型](../../extensions/cube/model/cubes/inventory.yml)

## 发布和访问

使用获准的宁夏 `cn` profile、已有 CDK bootstrap、Docker Buildx、Node.js 22 或更新版本、AWS CLI 和 Session Manager 插件。工作台继续沿用 `SageDomainsTestIdentity` 的合成身份及 `SageRuntime` 的 SSM 连接器。浏览器启动器只在回环地址监听。

```bash
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 DOCKER_BUILDKIT=1
npm ci
npm --prefix runtime/domains ci
npm run build
npm --prefix runtime/domains test
docker buildx version
bash scripts/t4-ningxia.sh fixture-diff baseline
bash scripts/t4-ningxia.sh fixture-deploy baseline
bash scripts/t4-ningxia.sh diff
bash scripts/t4-ningxia.sh deploy
```

```bash
AWS_PROFILE=cn node scripts/open-t3.mjs data-owner-east
```

使用输出的本机地址打开工作台，然后选择「数据源」。按 Ctrl-C 结束启动器及对应的 SSM 会话。其他角色可使用 `editor-east` 或 `planner-east`。只有合成数据和合成 SOP 适用于这套验收入口。

## 重放云端验收

在单一验收窗口串行运行以下命令。再次执行时复用已登记的 Glue 表并用新 ID 上传一份 SOP 的两个修订。若 Orca 当前工作区没有挂载仓库，设置 `SAGE_T4_ORCA_WORKTREE` 为验收所用工作区 ID。浏览器脚本会自动关闭本次创建的标签、回环入口及 SSM 隧道。API 脚本通过独立的私网转发访问真实服务。

```bash
set -eo pipefail
mkdir -p .sage-local
node scripts/t4-browser.mjs baseline | tee .sage-local/t4-browser-baseline.jsonl
node scripts/t4-api.mjs baseline | tee .sage-local/t4-api-baseline.jsonl

trap 'bash scripts/t4-ningxia.sh fixture-deploy baseline' EXIT
bash scripts/t4-ningxia.sh fixture-deploy rename
node scripts/t4-api.mjs rename | tee .sage-local/t4-api-rename.jsonl
node scripts/t4-browser.mjs rename | tee .sage-local/t4-browser-rename.jsonl

bash scripts/t4-ningxia.sh fixture-deploy revoke
node scripts/t4-api.mjs revoke | tee .sage-local/t4-api-revoke.jsonl
node scripts/t4-browser.mjs revoke | tee .sage-local/t4-browser-revoke.jsonl

bash scripts/t4-ningxia.sh fixture-deploy baseline
trap - EXIT
node scripts/t4-api.mjs restored | tee .sage-local/t4-api-restored.jsonl
node scripts/t4-browser.mjs restored | tee .sage-local/t4-browser-restored.jsonl
node scripts/t4-api.mjs t2 | tee .sage-local/t4-t2-smoke.jsonl
node scripts/t4-browser.mjs t3 | tee .sage-local/t4-t3-browser.jsonl
```

`rename` 通过 Glue 实际更新列名，`revoke` 保留改名后的列并删除同一探针角色的 Lake Formation `SELECT` 授权。角色对 Glue 表的 `DESCRIBE` 独立保留。CDK 的专用控制器负责显式调用 Lake Formation 的授予和撤销 API。控制器的 Lake Formation 授权限于这张合成表。最后用 `baseline` 恢复原列名和授权。四张共享补货表位于另一个 Glue 数据库，工作台生效清单继续使用原发布。T4 的制品清单侧重固定 SOP 原文和条款修订，每次上传产生独立清单。

在获准读 `SageDomains` CloudWatch 日志及 Athena 探针执行元数据的 profile 下运行追踪。项目现有只读观测配置使用 `AWS_CONFIG_FILE=.sage-local/observe-aws-config SAGE_T2_OBSERVE_PROFILE=sage-observe`。追踪核对 SAGE 请求和 Athena 物理执行 ID，并验证没有重用旧探针或在幂等重放时再次发起查询。

```bash
sage_t4_log_group=$(aws cloudformation describe-stacks --stack-name SageDomains \
  --query "Stacks[0].Outputs[?OutputKey=='LogGroup'].OutputValue | [0]" --output text)
AWS_CONFIG_FILE=.sage-local/observe-aws-config SAGE_T2_OBSERVE_PROFILE=sage-observe \
  node scripts/t4-trace.mjs "$sage_t4_log_group" \
  .sage-local/t4-api-{baseline,rename,revoke,restored}.jsonl > .sage-local/t4-athena-audit.jsonl
```

持续费用包括原工作台的一份 Fargate 任务，以及 S3 存储、版本保留和请求、Athena 扫描、ECR 镜像及 CloudWatch 日志和指标。工作组为每次探针设置 10 MB 扫描上限。Athena 按扫描量计费，成功查询按每条至少 10 MB 计费，失败查询免收扫描费用。验收结束保留服务、SOP 样本、目录表及授权，供后续复现。 [宁夏 AWS 定价](https://www.amazonaws.cn/pricing/) · [Athena 中国区定价](https://www.amazonaws.cn/athena/pricing/)

## 2026-12-26 宁夏实测

`SageT4Data` 创建于北京时间 22:19，私网 `SageDomains` 滚动更新于 22:22，任务 `2f81864f80374794b1c95e1a522f8112` 为 `RUNNING/HEALTHY`。任务定义为 `SageDomainsTask5662A8EF:3`，镜像摘要为 `sha256:b9a665a9e0fb8a2cc314df6ca4bc2083bc991f8fbbf95d374c73b57b4e530765`。服务维持单任务，公网 IP 分配为 `DISABLED`。S3 版本化为 `Enabled`，工作组为 `ENABLED` 并强制使用专用结果位置。

首次将表的 `DESCRIBE` 和 `SELECT` 拆成两个原生 CloudFormation 资源时遇到同一物理资源 ID，初始栈滚回，遗留测试桶已删除。随后 CloudTrail 显示原生授权更新只补授 `DESCRIBE`，因此将 `SELECT` 改由独立角色的控制器管理。控制器添加该表的 Glue 元数据读取权限后于 22:35 发布成功。

| 场景 | 实测记录 |
| --- | --- |
| 浏览器登记、重扫 | `data-owner-east` 只看到专用 Glue 表，登记与重扫均返回 200，两次 Athena 查询各扫描 82 字节。登记请求 `bb169bd0-b637-4884-ae35-692e85d5144a`，重扫请求 `537876e6-fc07-4f1e-b9b7-bbbe1687541c`。 |
| 浏览器上传和历史 | 上传第 1、2 版后重新访问第 1 版，页面显示条款 4.2。上传请求 `108479fe-61ed-4dd8-b42f-faa75cf944ab`、`b5571356-a601-4fc3-87a1-fb84c1418ce1`，重读第 1 版请求 `03888090-bc2c-4dac-b031-d89393cf154f`。 |
| 授权 | 编辑者可浏览无写入控件。计划员直达数据源页面被拒；直接写入及跨域发现、写入和登记共享表的 API 均为 403。 |
| T2、T3 回归 | T2 HTTP 断言 42 项通过，41 项业务请求匹配 CloudWatch。T3 浏览器复核华东缺口 40 件、有证据可展开，华南质检 20 批且合格 18 批，以及编辑者草稿 0 件与生效 40 件的对照。 |
| 真实 Glue 改名 | 将 `net_demand_7d_units` 改为 `planned_demand_7d_units`，API 报出移除、新增及可能改名。影响涉及 `inventory-inventory_snapshot`、`inventory.shortage_units` 和 `inventory.shortage_components`，浏览器显示同一报告。重扫请求 `7814ee22-fa21-4bf9-afe1-fb5b6b4a2c39`。 |
| Lake Formation 撤权 | CloudTrail 事件 `30aa0f3b-d7b5-4db3-9974-d4d80c710a74` 记录对探针角色撤销专用表的 `SELECT`。候选列表变空，重扫返回不可读且列为空，浏览器显示不可读。重扫请求 `12358482-7413-4223-b608-8478c180265d`，Athena 执行 `87768c63-dcee-47f3-8e3b-498d4f188d36` 返回 `FAILED`、错误类型 1500、0 字节，原因包含列无法解析或请求者无权访问。 |
| 恢复与重试 | CloudTrail 事件 `7ad2d9a8-6e35-41a8-b573-e8ed4d774cde` 记录恢复同一角色的 `SELECT`。恢复原列名后，重扫请求 `e0f11ff7-dee0-4dc6-a5b5-d9f528c76d10` 再次成功。原操作 ID 重放返回 `replayed:true`，没有新探针。同一 ID 换参数及过期源修订分别返回 `OPERATION_CONFLICT` 和 `REVISION_CONFLICT`。 |
| 两份不可变清单 | 编辑者在新版本已存在时分别解引用修订 1 的条款 4.2 和修订 2 的条款 4.3。请求 `788a785c-b07f-4c81-9d85-341e44734e0d`、`883d7cd2-5a4d-4a6a-93a9-62d83b297cc9` 对应不同的清单摘要、内容摘要和 S3 对象版本。这两个清单对象直接经 S3 HEAD 确认为 AES256 加密。 |
| 生效清单 | 验收结束时补货域仍返回 `replenishment-2026-12-26.1`，请求 `4ccfb168-18ca-4cac-9532-6299921c3bce`。 |

32 个 T4 HTTP 请求均匹配云审计。独立核实的 8 个 Athena 执行 ID 互不相同，结果重用均为 false，6 次成功各扫描 82 字节，撤权后的 2 次失败均扫描 0 字节。列改名阶段的成功查询与撤权阶段的失败查询都使用改名后的列。可从 `.sage-local/t4-athena-audit.jsonl`、`.sage-local/t4-lf-{revoke,restore}-cloudtrail.jsonl`、`.sage-local/t4-s3-manifest-heads.jsonl` 和 `.sage-local/t4-browser-write-audit.jsonl` 查看核对记录。

验收完成后，`SageT4Data` 为 `UPDATE_COMPLETE`，`net_demand_7d_units` 和 `SELECT` 均已恢复。服务、测试映射、储存的 SOP 版本和合成样本继续可用。

验收时创建的浏览器标签和本机转发均已关闭。使用只读观测角色核对 SSM 连接器，活动会话数为 0。构建 VM 已停止，临时 Docker 配置已清理。

已补跑完整 T3 浏览器回归。更新验收脚本以识别工作台入口 URL，并在数据源列表中明确打开既有库存样例。全部 13 组场景通过，逐项结果保存于 `.sage-local/t4-full-t3-browser.jsonl`。可通过 `AWS_PROFILE=cn node scripts/smoke-t3-browser.mjs` 重放。
