# SAGE T10 宁夏交付手册

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

现有环境使用 `cn` profile 和 `cn-northwest-1`。升级复用 `SageRuntime`、`SageDomains`、`SageT9Data` 及现有的数据和治理栈。AgentCore 使用私网 `WEB` 端点，工作台正式问答走 `/v1/ask`。华东补货的权限、快照、指标和供应明细由现有发布清单绑定。

[新环境部署](t10-fresh.md) · [备份与恢复](t10-restore.md) · [运行控制](t10-controls.md) · [T9 问答接口](t9-contract.md)

## 用户入口

在本机保持下列进程运行，在浏览器打开输出的地址。程序通过 Session Manager 选择宁夏私网工作台，并用 `SageDomainsTestIdentity` 的 KMS 密钥为授权的验收身份签发短期会话。华东计划员使用 `planner-east`，编辑、审核及发布分别使用 `editor-east`、`reviewer-east`、`publisher-east`。退出时用 `Ctrl+C` 回收转发。

```bash
AWS_PROFILE=cn node scripts/open-t3.mjs planner-east
```

工作台在问题涉及多个已授权范围时要求选择业务域和工厂。导航按身份显示数据源、术语、指标、质量报告及发布模块。华东七天缺料的生效口径为 40 件、1 种。组件 A 有库存 80 件、需求 120 件，影响成品甲和成品乙，供应商甲的适用报价为 QT-001 V1。可展开数据、资质及 SOP 4.2 依据。对账用同一身份范围下的 BI 接口。

```bash
AWS_PROFILE=cn node scripts/t7-bi.mjs
# 在独立终端以 --no-open 启动工作台，再传入其实际地址。
node scripts/t9-browser.mjs "$workbench_url"
```

## 升级预检

在干净的源码目录使用 AWS CLI v2、Node.js 22+、npm、jq、shasum、Session Manager 插件及 Docker Buildx。Docker 需要支持 AgentCore 的 Linux ARM64 与 Fargate 的 Linux AMD64。`cn` 具备宁夏 CDK bootstrap 角色、既有 KMS 合成身份签名和 SSM 转发权限。ECS、ECR、AgentCore、CloudWatch 与 Athena 的验收查询使用账号中已有的只读角色，见[权限说明](operator-iam.md)。若默认 AWS 配置未注册该角色，按账户的角色授权将 `SAGE_T10_OBSERVE_CONFIG` 指向包含 `cn` 与该角色的 AWS 配置文件。现有批准的 DeepSeek 模型和 ECS 引用由运行栈元数据取得，VocBench 继续在任务内用官方 `asm-exec` 解析其引用。

```bash
npm ci
npm ci --prefix runtime/agent
npm ci --prefix runtime/domains
npm ci --prefix runtime/context
npm run build
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1
export SAGE_T10_OBSERVE_PROFILE=sage-observe
node scripts/t10-health.mjs
node scripts/t10-release.mjs read
node scripts/t9-api.mjs checks
node scripts/t7-core.mjs
```

在首次写入前，按[备份手册](t10-restore.md)记录版本化对象和运行状态，并取到上一个已验证的源版本。保留两份完整 CDK cloud assembly 和相应的 ECR 镜像及摘要。`verify-live` 比较模板的资源与输出，排除 CDK 生成的构造路径元数据。检查前版模板与当前栈一致，并用 ECR 验证旧 ECS Agent 及旧 AgentCore 标签仍指向预期摘要。过程中保持生效版本和已审批制品可读取。

```bash
assemblies="$PWD/.sage-local/t10-assemblies"
mkdir -p "$assemblies"
old_source=$(mktemp -d /tmp/sage-t10-baseline.XXXXXX)
git archive 6edb272 | tar -x -C "$old_source"
(
  cd "$old_source"
  npm ci
  npm ci --prefix runtime/agent
  export SAGE_T9_RUNTIME_CDK_OUT="$assemblies/baseline"
  bash scripts/t9-ningxia.sh runtime-synth --strict --quiet
)
bash scripts/t10-ningxia.sh verify-live runtime "$assemblies/baseline"
bash scripts/t10-ningxia.sh synth runtime "$assemblies/normal"
bash scripts/t10-ningxia.sh synth domains "$assemblies/domains"
bash scripts/t10-ningxia.sh synth data "$assemblies/data-normal"
bash scripts/t10-ningxia.sh verify-live domains "$assemblies/domains"
bash scripts/t10-ningxia.sh verify-live data "$assemblies/data-normal"
bash scripts/t10-ningxia.sh diff runtime "$assemblies/normal"
```

从旧程序集的 `SageRuntime.assets.json` 查出 Agent 及 AgentCore 镜像标签，再用只读角色核对旧标签的摘要。若使用独立 AWS 配置，保留它对 `cn` 源身份的引用。

```bash
jq -r '.dockerImages[].destinations[] | [.repositoryName,.imageTag] | @tsv' \
  "$assemblies/baseline/SageRuntime.assets.json"
AWS_CONFIG_FILE="${SAGE_T10_OBSERVE_CONFIG:-$HOME/.aws/config}" \
  aws ecr describe-images --profile "$SAGE_T10_OBSERVE_PROFILE" --region cn-northwest-1 \
  --repository-name "$image_repository" --image-ids "imageTag=$ecs_agent_tag" "imageTag=$agentcore_tag" \
  --query 'imageDetails[].[imageTags,imageDigest,imageManifestMediaType]'
```

首次升级的变更应仅为 Agent 的 ECS 任务定义及 AgentCore 镜像。停止并检查任何未计划的权限修改或持久资源替换，随后由同一操作者应用已审查的程序集。每次切换后核对 `WEB` 为 `READY`、ECS 部署完成且实际摘要正确，再做应用探测。CDK 会显示涉及权限扩大的变更以供操作者确认。

```bash
DOCKER_BUILDKIT=1 bash scripts/t10-ningxia.sh deploy runtime "$assemblies/normal"
bash scripts/t10-ningxia.sh verify-live runtime "$assemblies/normal"
node scripts/t10-health.mjs
node scripts/t9-api.mjs checks
```

## 治理发布、回滚与再升级

下面的样例提升现有加急补货 SOP 4.2 修订并写入审计。使用点验时读到的指针修订和发布标识替换变量。准备阶段通过数据负责人提交 SOP，编辑者准备候选，再由独立审核者批准。核对证据后由发布者切换生效指针。重复完整阶段时保留原操作标识和参数。

```bash
node scripts/t10-release.mjs read
node scripts/t10-release.mjs prepare upgrade-20261227 "$old_pointer"
node scripts/t10-release.mjs publish upgrade-20261227 "$old_pointer" "$preparation_id"
node scripts/t9-api.mjs checks
```

回滚先将发布指针切回已知的原发布，再通过原 CDK assembly 恢复旧 ECS Agent 镜像和旧 AgentCore 镜像。CloudFormation 可能分配新的任务修订和 AgentCore 版本号，以镜像摘要核对实际运行的旧程序，并通过问答和 BI 验证数据。再升级沿用已经验证的程序集，恢复原先批准的 T10 发布。两次治理切换用不同的操作标识。

```bash
node scripts/t10-release.mjs switch rollback-20261227 "$new_pointer" "$old_release"
bash scripts/t10-ningxia.sh diff runtime "$assemblies/baseline"
bash scripts/t10-ningxia.sh deploy runtime "$assemblies/baseline"
bash scripts/t10-ningxia.sh verify-live runtime "$assemblies/baseline"
node scripts/t10-health.mjs
node scripts/t9-api.mjs checks
node scripts/t7-core.mjs

bash scripts/t10-ningxia.sh diff runtime "$assemblies/normal"
bash scripts/t10-ningxia.sh deploy runtime "$assemblies/normal"
bash scripts/t10-ningxia.sh verify-live runtime "$assemblies/normal"
node scripts/t10-health.mjs
node scripts/t10-release.mjs switch forward-20261227 "$rollback_pointer" "$new_release"
node scripts/t9-api.mjs checks
node scripts/t7-core.mjs
```

遇到栈更新失败时，先记录 CloudFormation 的失败逻辑资源和事件。等待 CloudFormation 回滚及 ECS 稳定，再复核镜像、指针和正式入口。发布写入失败时重放原请求并核对读到的指针。最后一次状态以治理接口和云端运行证据为准。

## 运行控制和收尾

按[运行控制手册](t10-controls.md)测试外部模型禁用、撤销供应读取、恢复权限及角色矩阵。使用下列程序集通过同一个操作者切换，两次写入间保留实际云端探测时间。

```bash
bash scripts/t10-ningxia.sh synth runtime "$assemblies/model-disabled" model-disabled
bash scripts/t10-ningxia.sh diff runtime "$assemblies/model-disabled"
bash scripts/t10-ningxia.sh deploy runtime "$assemblies/model-disabled"
node scripts/t10-health.mjs
node scripts/t10-controls.mjs disabled
bash scripts/t10-ningxia.sh diff runtime "$assemblies/normal"
bash scripts/t10-ningxia.sh deploy runtime "$assemblies/normal"
node scripts/t10-health.mjs
node scripts/t10-controls.mjs enabled

bash scripts/t10-ningxia.sh synth data "$assemblies/supply-blocked" supply-blocked
bash scripts/t10-ningxia.sh diff data "$assemblies/supply-blocked"
bash scripts/t10-ningxia.sh deploy data "$assemblies/supply-blocked"
node scripts/t10-controls.mjs outage
bash scripts/t10-ningxia.sh diff data "$assemblies/data-normal"
bash scripts/t10-ningxia.sh deploy data "$assemblies/data-normal"
node scripts/t10-controls.mjs recovered
node scripts/t10-controls.mjs matrix
```

复查 `runtime/normal`、`domains` 和 `data-normal` 三个程序集的实际栈差异。依次运行 API 和浏览器回放，因为现有 Ontop 消费通道一次处理一条查询。关联 Domains、AgentCore、Cube、Ontop 审计及 Athena 执行。

```bash
for target in runtime domains data; do
  case "$target" in
    runtime) assembly=normal ;;
    domains) assembly=domains ;;
    data) assembly=data-normal ;;
  esac
  bash scripts/t10-ningxia.sh verify-live "$target" "$assemblies/$assembly"
  bash scripts/t10-ningxia.sh diff "$target" "$assemblies/$assembly"
done
node scripts/t10-health.mjs
node scripts/t10-release.mjs read
# 指向已有的观察者 profile 配置，且该配置也包含 cn。
AWS_CONFIG_FILE="${SAGE_T10_OBSERVE_CONFIG:-$HOME/.aws/config}" SAGE_T9_OBSERVE_PROFILE="$SAGE_T10_OBSERVE_PROFILE" \
  node scripts/t9-audit.mjs "$started_at" "$final_api_jsonl" "$final_browser_jsonl"
```

## 依赖版本

| 组件 | 版本 |
| --- | --- |
| CDK CLI / CDK library / constructs | `2.1022.0` / `2.204.0` / `10.4.2` |
| 宁夏 CDK bootstrap | `28` |
| Node.js 容器基镜像 | `22-bookworm-slim`，部署后以镜像摘要核对 |
| AWS SDK for JavaScript Bedrock AgentCore 客户端 | `3.1197.0` |
| 既有获准的外部模型 | `deepseek-v4-flash` |
| VocBench / Semantic Turkey | `15.2.0` |
| RDF4J | `5.3.2` |
| Cube Core / Athena driver | `1.8.47` / `1.8.47` |
| Ontop / Athena JDBC | `5.5.0` / `2.3.0.1001` |
| 官方 `asm-exec` / Secrets Manager Agent 构建 | `554ab0a7` / `e374c491` |

## 2026-12-27 宁夏演练记录

时间为 UTC。基线源版本为 `6edb272`，本机使用 Node.js `26.11.1`、npm `11.20.0`、AWS CLI `2.43.2` 和 Docker Buildx `0.39.1`。独立源码目录无 `.sage-local`。其 TypeScript 构建及三份严格 CDK 合成通过，生成的规范化模板与用于演练的程序集逐一一致。另一次本地运行通过 69 项运行时及界面测试。

| 栈 | CloudFormation 栈标识后缀 |
| --- | --- |
| `SageRuntime` | `96d05140-0013-11f2-9d74-0ac43d152361` |
| `SageDomains` | `5e0858d0-0130-11f2-9d66-06533d073a21` |
| `SageT9Data` | `948fd630-01cb-11f2-92df-06f1bd486e69` |

基线 `SageDomainsTask5662A8EF:16` 的两个容器均健康。`sage_grounding-eMoKg3H7m0` 的 `WEB` 生效版本为 3。旧 ECS Agent 镜像摘要为 `sha256:13ade2634e0eca37fcceee05bc52b91142c277b1dec889455ab718fe19bca691`，旧 AgentCore 镜像摘要为 `sha256:d42a29fec2268cc4db58f38e113dca74021dc98cf25ff18bf6cdcfc635952ddc`。旧源合成的 `SageRuntime` 模板与部署版本匹配，规范化摘要为 `eacbebb3a22f904620b8af81d559cf541e2b1de86bf33ea967eae46a12cb4aa3`。

指针修订 9 的原生效发布是 `release-0ca43a9df6a469acfbd768256d2b1fbf1d19248be0863469d2162525b33e6fc9`，已留存 S3 对象版本 `ll9C0mfAd3FkUI..0NQ9byZ7Hryipl4X`。源清单的四个华东管理来源均显示可读。原 VocBench 工作区为已导出的修订 29，Orca 通过编辑身份显示封存 OWL 摘要 `bc8672d8e60684ce6de31261cb96cd71f03a3b9fa9e9655f8ce56ec42929e96d` 和审核历史入口。旧 Context 指针为 `14bbf352-57ff-4693-96b3-72998613b45d`。既有 Agent、Cube 和 T6 验证报告通过预检。

并行恢复演练固定 S3 历史点 `08:37:44Z`，以修订 9 重读原发布和治理摘要，独立计算同一数据结果。EFS 备份在 `08:52Z` 完成，隔离恢复验证了 RDF4J NativeStore 和 VocBench 封存分片。 [恢复证据及范围](t10-restore.md)

基线浏览器完成完整 Playground 场景。汇总请求 `97595c5f-9cfa-4317-9338-e60fab535a39` 显示 40 件、1 种；组件 A 请求 `58cdae02-8c43-445f-b284-602f73ef1129` 支持键盘展开依据；请求 `80dab4f2-21ab-4a9b-86a5-1ebc35762678` 验证续问和允许的供应商依据。

08:50:35，数据负责人请求 `42473420-b7f1-4e91-b83f-c8f7ec1b473c` 写入 SOP 修订 3。编辑者请求 `44c8529f-6b1a-4a33-badf-9abf44272d75` 完成候选证据验证。独立审核者请求 `25db7145-bb97-47ea-ac82-df420af75c16` 批准准备记录 `bc296d9f2446b9f43f8641a7b3924887c502f85eb9036e19b115968c9329412a`。

08:50:51 开始更新 `SageRuntime`，08:58:17 `WEB` 切换到版本 4，09:00:27 栈进入 `UPDATE_COMPLETE`。AWS 实查新 AgentCore 镜像摘要为 `sha256:6d1ef8253eefcf18b5184848480a99ca30bcca913c819891e064b385bd7a8ce0`。新 ECS Agent 镜像摘要为 `sha256:7c49fd78d64770de0d857d7bcf1658d7d8791a4dc03a3aa9174d1db9e9549e21`。正常升级程序集的规范化摘要是 `ea88e1e444de24cd37b380ae8b3c86650825ebd38ffd901db3a4ce606d9203c5`。升级后的正式汇总 `002cd498-b4e7-4929-9bd1-8fe853ae4db0` 与 BI `6dad8815-eb87-4473-9cd2-574139131964` 同为 40 件、1 种，并均访问原基线业务发布。

08:53:36 至 08:56:48，`SageT9Data` 的合成供应前缀进入临时拒绝窗口。供应请求 `a1e34c47-cf80-409a-83ab-d477f5c96d33` 得到 503，Athena 执行 `c38d8010-b5cf-407d-8c9b-5a51b9b3e19a` 实际读取对象时被拒。Cube `c8f8cc4b-a381-4288-ac7b-4731e7d24393` 和 Ontop 库存 `ecda873c-67fd-4ebe-99b0-9137e62b0816` 仍成功。CloudFormation 恢复原供应读取策略后，Athena 的首次恢复请求仍遇到访问拒绝。09:02:18，恢复请求 `04908bce-bdef-4003-b131-ea2813f5ed8a` 在原清单和快照答复，Athena 执行 `7f1d1e03-cc66-4575-ac5f-604dc945a2d4` 成功扫描 9,053 字节。 [运行控制证据](t10-controls.md)

09:04:08，发布者请求 `beb02d61-62fb-4117-b077-bcf00177a69a` 提升指针到修订 10，生效清单为 `release-4ee8fe7752383f48d7815f813d0fdbeedecea22854f671c9c0f256119f5668b3`，内容摘要为 `d0f3f5130e1f6d338d2a129630acda07b5b902a7e90a3034933c46cd623c150c`，S3 指针版本为 `maD3CsF_ov7ij0kpIAB78cHhKOaPeIj0`。生效 SOP 变为修订 3，原 OWL、映射和 Cube 模型摘要一致。发布后的正式组合请求 `db4398d2-c367-4340-a1d4-5eada80623b0` 通过，Orca 汇总 `19bb8f46-e1ac-426f-b50f-31b374c05fe5` 和供应续问 `69ff0344-73c7-430e-b153-6b862f255c74` 也使用同一清单。并行执行的首轮组合请求在 Ontop 消费通道返回 503，重试后通过。

09:07:54，发布者请求 `114c0b39-f796-43d1-be4f-4fef159cd51c` 回滚到基线清单及 SOP 修订 1，指针修订为 11，S3 版本为 `5QmtFG_eFvDC7DV28eQEDsHxmUtlFtNb`。正式汇总 `9b51de8e-deec-4bcc-8f23-cb492ef38e51` 和 BI `962d65c2-a0b4-4708-a614-74a32e9eb0e5` 实测恢复原发布口径。

09:13:16 完成外部模型禁用部署，AgentCore `WEB` 为版本 5，ECS Agent 为 `SageRuntimeAgentTask2A7D9630:11`。明确请求模型的固定问题 `e418e534-2fa5-4f1b-93aa-9ae9665b6629` 仍得到缺口 40，依赖模型的问题 `4c756510-69a4-45cf-826f-7185eca65241` 返回 503，两次均无外发事件。正式本地问答 `c4273c2f-929c-46d4-80e5-3f7a227427b6` 返回 40 件、1 种，正式模型选项拒绝请求 `e4c4f915-4bd6-4c12-8c3f-e032e4e696e8` 返回 403。[运行控制](t10-controls.md)

角色矩阵实际核对 44 个 HTTP 请求及对应的审计记录。Orca 匿名路径请求 `63cbf738-f211-42e8-9581-db86bac5ad73` 返回 401。首次升级中 CloudFormation 已完成时，ECS 主部署仍有短暂稳定窗口，旧兼容入口的第一个组件 B 探测返回 503。ECS 稳定后重跑旧 Agent、Context 指针、Cube 和 T6 历史报告均通过。早期 T2/T3 回放还含现货数据切换前的固定答案、发布状态码及来源页面链接断言，本轮以 T9 正式回放、当前治理 API 和浏览器实测复核对应能力。

09:15:41 开始部署原 `6edb272` 程序集，09:23:08 切换 `WEB` 至版本 6，09:25:18 `SageRuntime` 进入 `UPDATE_COMPLETE`。任务 `SageRuntimeAgentTask2A7D9630:12` 和 `WEB` 版本 6 实际使用上述两个原 T9 镜像摘要，部署模板摘要也完全恢复到基线。组合请求 `09a40a19-9275-46df-a015-8679fe45dbca` 使用指针修订 11 的原发布及 SOP 1，检索成功。独立 BI 请求 `7ba21ffe-498f-4b3f-97ff-3079c98a7ca1` 仍得到 40 件、1 种。回滚后的 16 项正式 API 检查和四项既有核心回归均通过，另关联了八条 Athena 实际执行。

09:28:12 开始再升级，09:37:43 `SageRuntime` 返回 `UPDATE_COMPLETE`。`WEB` 版本 7 与 ECS `SageRuntimeAgentTask2A7D9630:13` 使用上述升级镜像摘要，ECS 部署稳定。09:38:33，发布者请求 `ad9dd195-1816-4f65-b2b6-63f64ce57d4e` 重新激活完整 T10 清单，指针修订 12，S3 版本 `E9caPKS1DxArYFf22PPmgUMJeVxlb6Ij`。发布记录保留原清单和回滚历史。最终两次明确启用模型的请求 `ee03596e-d7cb-40bf-a764-3ef975da7de1` 与 `e17f4955-c053-45bb-88e1-9d35dc5a228e` 获得 DeepSeek HTTP 200；六个扫描日志组中合成标记命中为零。 [外发检查](t10-controls.md)

收尾通过 16 项正式 API、10 项 Orca 浏览器和四项既有核心检查。最终正式汇总 `3b568279-1566-44b1-ad64-2e340d203e6d`、独立 BI `4c9efc3d-0db7-4ed4-bbb9-f1354753b177` 以及 Orca 汇总 `872ea262-466b-4080-a17b-dbe13c0a6e3c` 同为华东 40 件、1 种。组合请求 `0c8878eb-0e3a-4666-9b52-2202b3801b36` 关联 AgentCore 计划 `848f126f-fbd2-4111-8574-b41cdd6db99a`、呈现 `9430162d-3aba-4696-b710-7aefdf766278`、Cube、Ontop 库存及 Ontop 供应记录，使用 SOP 修订 3。最终审计关联 27 个请求和 14 条成功的实际 Athena 执行。

`SageRuntime`、`SageDomains`、`SageT9Data` 均为 `UPDATE_COMPLETE`，用当前源码重新合成的三栈差异均为零。既有 14 个栈处于稳定状态，10 个 ECS 服务的主部署均已完成，`SageDomainsTask5662A8EF:16` 的 Domains 和 Ontop 容器均健康。保留两份 CDK 程序集及对应镜像用于回滚。验收证据位于 `.sage-local/t10-final-*.jsonl`、`.sage-local/t10-final-*-diff.log` 和模型控制记录，均限于本次样例数据及脱敏运行标识。

本次验收浏览器标签、转发、临时源码目录和专用 Buildx 配置已回收。活动环境连接器的 SSM 活动会话实查为 0。共享构建虚拟机留给独立新环境演练。
