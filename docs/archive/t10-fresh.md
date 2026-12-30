# SAGE T10 中国区全新安装

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

全新安装在 `cn-northwest-1` 创建由 `SAGE_FRESH_NAMESPACE` 标识的独立 VPC、私有 DNS、Fargate 服务、AgentCore HTTP Runtime 和 `WEB` 端点、测试签名密钥、工作台、存储、数据目录、Athena 工作组及 Lake Formation 授权。VocBench 使用专用加密 EFS 和新生成的应用身份，RDF4J 使用另一套加密 EFS。Cube Core 固定两份模型的 SQL 和摘要，使用新的 Glue 库。正式工作台的明细经同任务的受控 Ontop 查询执行，与通过 SSM 支持的原始 Ontop 页面分别验证。该环境只包含仓库内合成数据。工作台采用合成角色签名，正式企业身份应按现有 OIDC 契约配置。 [T9 中国区接口与验收](t9-china.md) · [操作角色](operator-iam.md)

## 安装前提

- 亚马逊云科技中国区账号和 `cn` profile。由账号管理员预先完成 China region CDK Bootstrap，部署者可承担 bootstrap 的部署、文件发布、镜像发布和查找角色。若安装者使用 IAM role，设置 `SAGE_FRESH_OPERATOR_ARN` 为同账号 IAM role ARN。STS 的 assumed-role ARN 不能用作 KMS 密钥策略主体。
- CloudFormation 执行角色需能建立该命名空间的服务，并在 Lake Formation 注册专用 S3 路径、创建 Glue 库表、为该环境角色赋予表访问权。洁净账号的执行角色还需允许建立 AWS 服务相关角色，包括 AgentCore 网络服务角色。已有账号的 Lake Formation 和 CDK 组织策略仍适用。SSM 操作者需具备连接器的转发权限和合成身份所需的 KMS 签名权限。引导任务的验收需要 `ecs:DescribeTasks`，可使用具有该只读动作的 `SAGE_FRESH_OBSERVE_PROFILE`，默认 `cn`。可另设 `SAGE_FRESH_OBSERVE_CONFIG` 指向只读 profile 的 AWS CLI 配置。
- Node.js 22+、npm、AWS CLI v2、Session Manager 插件、curl、jq 和 Docker BuildKit/buildx。先确认 `docker buildx version` 可用。Docker 本身需要能构建 Linux AMD64 与 ARM64。浏览器验收还需要 Orca。需能从构建主机访问 npm、Docker Hub、Maven Central、GitHub、Bitbucket 和公开的 Athena JDBC 驱动下载地址。
- 镜像由仓库 Dockerfile 构建并推送到本账号中国区的 CDK bootstrap ECR。VocBench 15.2.0 的归档、RDF4J 5.3.2 的 WAR、Ontop 5.5.0 的镜像和 Simba Athena JDBC 2.3.0.1001 的 JAR 包在 Dockerfile 中绑定了版本与内容摘要。Cube Core 1.8.47 由 `extensions/cube/package-lock.json` 安装。工作台镜像还从 AWS 官方源码构建 Secrets Manager Agent，并以固定版本和校验和安装官方 `asm-exec`。洁净账号不需要现有 SAGE ECR 镜像、EFS、数据库、角色、导出、AgentCore、安装数据或运行时环境文件。
- 新生成的 VocBench 口令按原 T5 方式通过任务本地 Secrets Manager Agent、官方 `asm-exec` 和 `{{resolve:secretsmanager:...:SecretString:password}}` 解析。全新验收使用 AgentCore 固定处理模式。DeepSeek 的批准范围和旧环境的启停操作见交付运行手册。 [T5 中国区凭据流程](t5-china.md) · [全新安装的 CDK 入口](../../bin/fresh.ts)

## 部署与验收

从干净源码目录运行。选择一个账号中全新且专用于本次测试的 `sage-` 前缀，后接 3 到 10 位小写字母或数字，以字母开头。使用同一命名空间完成部署、检查和回收。

```bash
npm ci
npm run build
export SAGE_FRESH_NAMESPACE=sage-t10f
scripts/t10-fresh.sh synth
scripts/t10-fresh.sh foundation
scripts/t10-fresh.sh services
scripts/t10-fresh.sh bootstrap
scripts/t10-fresh.sh workbench
scripts/t10-fresh.sh seed
scripts/t10-fresh.sh checks
```

`foundation` 创建签名密钥、私网运行环境和样例来源。CDK 将账本样例上传至专用桶，并建立专用 Glue 表与访问策略。使用部署者身份运行旧 `scripts/seed.mjs` 会使用旧环境的种子授权。全新安装无需该命令。 `services` 启动 VocBench、RDF4J、独立 Cube 和候选 Cube。 `bootstrap` 通过 ECS 一次性任务建立 VocBench 应用身份和项目。 `workbench` 读取专用公钥生成 JWKS 后部署 OIDC 验证。 `seed` 由授权数据负责人登记库存、供应和资格来源，编辑者导入本体并加上 R2RML 映射，审核者批准，质量负责人实际执行 RDF4J SHACL，发布者再将独立批准的清单设为生效。脚本按错误退出，阶段故障可单独重跑。若 VocBench 已完成首次账号建立，恢复时使用 `scripts/t10-fresh.sh bootstrap reconcile`。若种子工作已开始，对照输出的申请、状态和修订号，从相应的 T6–T9 API 命令续跑。

```bash
scripts/t10-fresh.sh browser planner-east --no-open
node scripts/t9-browser.mjs http://127.0.0.1:<实际输出端口>
```

保持第一条命令运行，使用其输出地址打开 Orca Playground。预期华东汇总为 **40 件、1 种**，组件 A 为 **库存 80、需求 120、缺口 40**。合并问题返回成品甲、成品乙、供应商甲、QT-001 V1、350 元，并可展开 SOP 4.2。核验 BI 和问答使用同一发布与快照，组件 B 为有记录的零缺口，组件 Z 无记录，华南越权被拒绝。

脚本 `checks` 也经独立 SSM 端口转发检查 VocBench 的匿名边界、RDF4J 对缺失和倒置日期的拒绝及有效样例持久化、Cube 的真查询和独立 Glue 来源、旧核心 Ontop 到 AgentCore 的端到端结果。可运行 `scripts/t10-fresh.sh extensions` 单独测试依赖。需要定位服务时运行 `scripts/t10-fresh.sh tunnel <api|web|ontop|rdf4j|cube|vocbench> <本地端口>`。转接端口绑定本机回环，目标通过当前命名空间的 CloudFormation 输出取得。仅将直接扩展端口转发提供给有权查看该环境所有合成数据的测试和运维操作者。

## 回收

保存已脱敏的请求 ID、发布 ID、镜像摘要和栈终态，关闭验收浏览器和 SSM 会话，然后运行 `scripts/t10-fresh.sh destroy`。该命令核对 CDK 业务栈的命名空间前缀和 `SageFreshNamespace` 标签。新环境桶自动删除所有版本，专用 EFS 与 Glue、VPC 和 ECS 资源由 CloudFormation 清理。KMS 密钥删除遵循 AWS 等待期，CloudFormation 创建的 Secrets Manager 应用口令按服务删除规则处理。CDK bootstrap 及其共享的内容寻址资产继续由账号管理员管理。如需要清理保留的旧日志、Lambda 自动创建的日志和 AgentCore DEFAULT 端点日志，运行 `scripts/t10-fresh.sh purge-logs`。该命令在全部业务栈删除后列出本次命名空间的日志组，由短期 CDK 清理栈按确切名称删除。具备日志列表权限的只读 profile 可用于发现这些组。AgentCore 删除后，等待服务移除其网络接口再核对 VPC。用 CloudFormation 栈事件核对每个测试栈的 `DELETE_COMPLETE`，失败时仅核对该前缀或该栈资源记录所归属的残留资源。

## 2026-12-27 中国区实测

- 基线提交 `6edb272`。用无 `.sage-local` 的源码副本执行 `npm ci`、TypeScript 编译和全部新栈的严格合成。将本次新安装所需 CDK 变更应用于基线后，对比了旧 `SageData`、`SageRuntime`、`SageExtensions`、`SageContext`、`SageDomains`、`SageT5Bootstrap`、`SageT5Credentials`、`SageT7Metrics` 和 `SageT8` 的资源、输出、参数和条件，结果相同。合成检查仅验证模板。
- 目标命名空间为 `sage-t10f`。首次全新 Runtime 因 CDK 生成的 EC2 启动模板名称碰撞回滚至 `ROLLBACK_COMPLETE`，该次栈于 UTC 08:54 完成删除。修正后的模板名称为 `sage-t10f-session-connector`。一次试用旧装载者 IAM 策略得到 `glue:GetTables` 拒绝，故将新环境的基础示例装载交给 CDK。基础数据栈首次更新为 `UPDATE_ROLLBACK_COMPLETE`，原因是 Glue 库路径没有关联 Lake Formation 位置。将 Glue 库路径指向其专用桶的 `data/` 后，四张表和授权成功建立，基础数据栈于 UTC 08:57:10 为 `UPDATE_COMPLETE`。
- 实际测试 VPC 为 `vpc-0f1f484da9a3ec5ad`，与现有环境属于不同的 VPC。
- 用户经专用 SSM 连接器实际调用 Ontop SPARQL。组件 A 的库存为 80、需求 120、缺口 40，供应商甲资质编号为 QF-001。UTC 09:05:10 在 Orca 浏览器打开同一私有服务，页面标题为 `Ontop SPARQL endpoint v5.5.0`，可见查询输入控件。
- 实测环境使用 CDK CLI 2.1022.0、AWS CDK 库 2.204.0、Bootstrap 28、AWS CLI 2.43.2 和 Node.js 26.11.1。Docker 第二次发布前补齐本机 Buildx 插件。根目录 Agent 测试 10 项、Domains 测试 52 项通过。
- Runtime 栈于 UTC 09:13:10 为 `CREATE_COMPLETE`。实际新 Runtime 为 `sage_t10f_sage_grounding-uuU0baCzts`，`WEB` 版本 1 在 UTC 09:11:17 完成。UTC 09:13:50 通过专用内网网页实际调用 AgentCore，确认组件 A 缺口 40、成品 P-01/P-02、报价 QT-001 V1 及 350 元。该路径用于验证旧入口的兼容性。
- UTC 09:17:25 经 SSM 直接查询 Cube，返回华东缺口 40 件、缺料组件 1 种，实际来源为 `sage_t10f_sage_t7_replenishment.inventory_snapshot`，运行模型为 `20410a71f1a8b9aaf4819e990a5b3bd9381eb3eaa1c95b90cc3b04b5dabe0847`。Cube 服务及候选副本使用镜像 `sha256:ea09234776de8de42f0cfd0542738f0472477aacc6c6a1f422c8cd2d9869321b`。
- UTC 09:18:04 经私有 RDF4J 导入后，合法写入 HTTP 204，结束日期缺失和日期倒置分别 HTTP 409。SPARQL 读回的合规记录只有 `QF-001`。RDF4J 和 VocBench 各有本次独立的 EFS，AWS 未返回两者的自动备份策略。
- 首次 VocBench 任务成功解析专用凭据，启动器的固定主机校验拒绝了新域名，任务在创建项目之前以 1 退出。重试由专用 VPC 的私有 CNAME 将旧引导主机名指向新服务。工作台继续使用带命名空间的私有 DNS。引导任务在 UTC 09:25 以 0 退出，原引导程序和共用工作台镜像内容保持一致。
- 第一次工作台创建缺少两个跨栈导出，在创建服务之前回滚至 `ROLLBACK_COMPLETE`。全新应用现在在合成时始终包含工作台定义，其他栈在首轮部署就发布工作台依赖的 AgentCore ARN 和 RDF4J 网络导出。实测补齐两个输出后重建 Workbench，Domains 和 Ontop sidecar 均为 `HEALTHY`。
- 新工作台的本体验收由独立编辑者、审核者完成导入、映射、送审、批准及封存。审核请求 `7a608fd3-80c6-4524-ae9b-d9dbcdee8cc4`，封存请求 `261d625f-18b6-4ed4-ac12-acccda8c2eb1`，同一候选的实际 RDF4J 验证请求 `4ea7eb7a-2a06-4dce-a5a1-a6f425186ead` 通过。匿名 VocBench 打开 UI HTTP 200，列出项目和用户均为 HTTP 401。
- 新 SOP 第 1 版请求为 `46507c64-7f4d-4475-9041-10419d103f77`。准备请求 `e29868ef-cd98-4658-93ab-e071c2b6ad7f` 将同一快照的 Ontop 库存侧与 Cube 对账，合计库存 115、需求 155、缺口 40、缺料组件 1 种。独立审核请求 `d42400b1-632e-4f74-ba00-2716c047871d` 批准准确准备记录。UTC 09:36:50，发布者请求 `c6ad40f4-c8f1-4601-92f7-612720e09fa6` 写入指针修订 1。生效清单为 `release-321a624fe8007815912296e741f74c901cc01c3438ed24e891f794ba7a8df29b`，内容 SHA-256 为 `020a0db3d4091667f33b9a932baba6f271db52f07576a02c45e93c6eb4ab2159`。
- 正式请求 `3176f0c9-2fb7-41b7-a200-22121dc5f037` 与独立 BI 请求 `6fe598f6-fe6b-4aba-9f15-ef1c6d5172ed` 在同一发布、Cube 模型和快照得出 40 件、1 种。新工作台和专用 AgentCore WEB 日志关联了同一请求的计划和呈现事件。组合请求 `ab3510c2-bf9e-4fbd-9da1-bcffed12b4da` 返回库存 80、需求 120、缺口 40、成品甲和成品乙，并确认供应商甲的 QF-001、QT-001 V1、350 元和 SOP 4.2。B 为有记录零缺口，Z 无记录，跨工厂及指定草稿返回 403，匿名问答返回 401。
- 数据负责人的登记权限只覆盖本次命名空间。三个已登记来源从各自的专用 Glue 库读取；尝试登记旧环境的指标表，正式接口在查表前以请求 `ac4ad23e-0424-43ce-bd01-f45b701d9f6c` 返回 403。
- Orca Playground 共完成 10 项。汇总请求 `2e472179-1a05-4f6e-aa33-7241bfc68ae1` 得到 40 件、1 种，同源 API 与页面数据一致。供应商依据请求为 `4592af98-733c-43b1-b3c5-573c70c70454`，同一会话继续查询成品的请求为 `564d4058-db2b-42ef-828b-000bb5e2c9a9`。验证了键盘展开、零缺口、无记录、权限拒绝、界面故障注入后命中真实端点的重试与刷新后提问。

### 回收前的栈清单

| 栈 | CloudFormation ID 后缀 | 状态 |
| --- | --- | --- |
| `sage-t10f-Data` | `627ebe20-01d2-11f2-8163-0a98d860363d` | `UPDATE_COMPLETE` |
| `sage-t10f-Identity` | `627d3780-01d2-11f2-9d66-06533d073a21` | `UPDATE_COMPLETE` |
| `sage-t10f-Metrics` | `c3898c60-01d5-11f2-934d-0a71a00f3fbd` | `UPDATE_COMPLETE` |
| `sage-t10f-Quality` | `15413970-01d3-11f2-a8ea-02fff9e3d47f` | `CREATE_COMPLETE` |
| `sage-t10f-Rdf4j` | `c3871b60-01d5-11f2-b530-02659450876d` | `UPDATE_COMPLETE` |
| `sage-t10f-Release` | `366fc370-01d6-11f2-8e1d-02ffc8b243e5` | `CREATE_COMPLETE` |
| `sage-t10f-Runtime` | `87790810-01d3-11f2-9d74-0ac43d152361` | `UPDATE_COMPLETE` |
| `sage-t10f-Sources` | `d2615220-01d2-11f2-9c96-0add3098f957` | `CREATE_COMPLETE` |
| `sage-t10f-Supply` | `15128850-01d3-11f2-af45-06d1bd824f53` | `CREATE_COMPLETE` |
| `sage-t10f-VocBench` | `c38853e0-01d5-11f2-ae1c-066842519dfb` | `CREATE_COMPLETE` |
| `sage-t10f-VocBenchBootstrap` | `7f0a0960-01d6-11f2-b84a-02293c805961` | `UPDATE_COMPLETE` |
| `sage-t10f-VocBenchCredentials` | `d242a690-01d2-11f2-a442-0ac9c7aac01b` | `CREATE_COMPLETE` |
| `sage-t10f-Workbench` | `f8972c80-01d7-11f2-9bba-0a23517d268b` | `CREATE_COMPLETE` |

### 回收结果

验收连接器的活动 SSM 会话归零后，UTC 09:42:15 开始按依赖顺序删除，13 个业务栈于 UTC 10:14:56 全部达到 `DELETE_COMPLETE`。AgentCore `WEB` 和 Runtime 已删除，AWS 随后移除两条 `agentic_ai` 网络接口，VPC 才完成删除。独立检查确认测试 VPC、两个 EFS、命名空间的 S3 桶及 VocBench 应用口令均已从服务列表消失。运行期间的两个 KMS 密钥为 `PendingDeletion`，AWS 排定删除日期为 2027-01-26。

日志清理栈处理了旧回滚、Lambda 和 AgentCore 的残留日志。第一次清理后延迟到达的 Lambda 日志重新建立了清理栈自身的组。给清理任务角色禁止建组后重试，清理栈 `023ec6b0-01df-11f2-a442-0ac9c7aac01b` 已删除。命名空间业务、Lambda 和 AgentCore 三个日志前缀各剩 0 个日志组，CloudFormation 无活动测试栈。部署与回收使用 `cn`，部分状态与日志核对使用同区域只读 `sage-observe`。
