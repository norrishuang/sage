# SAGE T7 宁夏部署与验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

环境为 AWS 宁夏 `cn-northwest-1`，验收基线为 `10f13c9`。T7 使用补货域的合成 EAST 库存、T2 的签名测试身份和 T4 的数据源登记。指标页和受控 BI 均通过现有私网 Domains 服务查询。发布协调留给 T8，正式 Agent 接入留给 T9。[API 契约](t7-contract.md) · [指标页与 BI 调用](t7-ui.md)

## 部署

`SageT7Metrics` 配置独立私网 Cube、Athena v3 工作组 `sage-t7-metrics`、Glue 表 `sage_t7_replenishment.inventory_snapshot`、Lake Formation 读取授权和版本化的私有 S3 样例。Cube 网关只接受 Domains 安全组的 TCP 14000 流量。两个 Cube 1.8.47 进程各自只监听任务回环地址，复用按镜像摘要固定的现有 Cube 扩展镜像。单次 Athena 扫描上限为 10 MB，结果使用 Athena 托管存储。T4 运行角色仅增加这个表的 Glue 元数据权限及 Lake Formation 读取授权，并继续用原 T4 工作组执行来源探针。

两个模型分别对应已生效定义的库存与候选定义的库存加计划到货。CDK 分别锁定受信任清单中的定义摘要和可执行模型的 SHA-256。Domains 根据服务端模式选择绑定，经鉴权后调用固定的模型修订、工厂和快照。网关校验时点和快照 ID，Cube 注入 EAST 工厂过滤，实际 Athena SQL 同时按工厂、快照 ID 和 UTC 时点筛选。受控接口区分数值为零和无记录。

用已配置的 `cn` profile、CDK bootstrap、Node.js 22+、Session Manager 插件及 Docker Buildx 执行。Cube 脚本通过具备只读 ECS 和 ECR 权限的 `sage-observe` profile 获取当前镜像摘要。使用标准 AWS 配置，或通过 `SAGE_T7_OBSERVE_CONFIG` 指定配置文件，通过 `SAGE_T7_OBSERVE_PROFILE` 指定已获准的读取 profile。Domains 部署直接调用基础入口，启用 T4、T5、T6 和 T7 的 CDK 参数，保留 T5 的运行时配置及 T6 的私网 RDF4J 连接。安装依赖后即可从仓库检出目录执行。

```bash
npm ci
npm --prefix runtime/domains ci
npm run build
bash scripts/t7-ningxia.sh cube-diff --no-change-set
bash scripts/t7-ningxia.sh cube-deploy --require-approval never
bash scripts/t7-ningxia.sh domains-diff --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t7-ningxia.sh domains-deploy --require-approval never
node scripts/t7-api.mjs register | tee .sage-local/t7-register.jsonl
```

## 使用和重放

```bash
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 node scripts/open-t3.mjs planner-east
```

打开启动器输出的本机地址，再访问 `/metrics?domain=replenishment`。指标负责人可改用 `metric-owner-east` 查看候选口径。按 Ctrl-C 关闭入口及 SSM 会话。BI 示例在调用结束后自动关闭它的 SSM 会话。
浏览器验收默认使用项目在 Orca 的工作区。可通过 `SAGE_T7_ORCA_WORKTREE` 指定工作区，脚本结束时关闭本次创建的标签及 SSM 通道。

```bash
set -o pipefail
node scripts/t7-api.mjs verify | tee .sage-local/t7-api-acceptance.jsonl
node scripts/t7-browser.mjs | tee .sage-local/t7-browser-acceptance.jsonl
AWS_PROFILE=cn node scripts/t7-bi.mjs
AWS_PROFILE=cn node scripts/t7-bi.mjs --component A
node scripts/t7-audit.mjs .sage-local/t7-register.jsonl .sage-local/t7-{api,browser}-acceptance.jsonl | tee .sage-local/t7-audit.jsonl
node scripts/t7-core.mjs
AWS_PROFILE=cn SAGE_T2_EXPECT_T6_GATE=1 node scripts/t4-api.mjs t2
AWS_PROFILE=cn node scripts/smoke-t3-browser.mjs
node scripts/t6-api.mjs regression
```

| 快照和口径 | 工厂缺口 | 缺料组件数 | 组件 A 库存／可用／需求 |
| --- | ---: | ---: | --- |
| 2026-06-15 01:00 UTC，库存 | 40 | 1 | 80／80／120 |
| 2026-06-15 01:00 UTC，库存加计划到货 | 0 | 0 | 80／120／120 |
| 2026-06-14 01:00 UTC，库存 | 500 | 1 | 0／0／500 |

当前 B 的缺口为 0，Z 返回无记录。使用 EAST 计划员或 BI 身份调用 SOUTH 返回 403。这套样例专用工作组只由私网 Cube 查询，审计脚本将 Domains 和 Cube 的请求事件关联到具有对应模型表达式与快照筛选的 Athena 执行。Cube 可能缓存相同查询，因此多个 HTTP 请求可能对应同一个物理执行。

## 宁夏实测

2026-12-27 北京时间，`SageT7Metrics` 完成创建与最小权限更新。Cube 任务 `ebc3578c207b4750ac0dd1a8e11e3649` 为 `RUNNING/HEALTHY`，任务定义 `SageT7MetricsTask945D0E00:1`，三个容器运行镜像 `sha256:ea09234776de8de42f0cfd0542738f0472477aacc6c6a1f422c8cd2d9869321b`。实查禁用公网 IP，TCP 14000 入站仅允许 Domains 安全组。合成库存对象版本为 `5iZFhuwhXR6RYSJMCu8AVWh3F.Td4WuK`。

| 口径 | 可执行模型 SHA-256 | 定义 SHA-256 |
| --- | --- | --- |
| 库存 | `8f530d60cc4c9410c45121e015c772d14a86fc5e8707bda5cba18918538bef0b` | `5015ad46950efa691e6793fba7755b260012c6bfc16e684da53e73e223602964` |
| 库存加计划到货 | `a6c810a04b65e11b0f6b258c34d1363c4bb333c950f64389f5db1c2dfffbc145` | `126cf0a680ad6592c3da8ea9b376a28d91d497022e572c6d0ca45e39ce35b4b3` |

`SageDomains` 于 12:30:50 完成更新。任务 `0a6ff4c3290348e1b40caeddb91a8023` 为 `RUNNING/HEALTHY`，定义 `SageDomainsTask5662A8EF:8`，镜像 `sha256:f896e5bea2f4bfc77d6c972e4e0f310fc7036d3d24330cd6867f953af4ed3043`。数据负责人通过真实 T4 登记得到 `inventory-t7-east` 修订 1，请求 `5b050bf8-46d0-4fde-b394-e697c2b50c91`。T4 Athena 探针 `d6586599-c154-4f00-8f6a-62589f262c00` 成功扫描 396 字节。

| 场景 | Domains API 请求 ID | Athena 执行 ID |
| --- | --- | --- |
| 当前 EAST 共缺 40 件、1 种 | `0257e923-154c-4cab-b0c7-3e8e5ba799ea` | `b1632d61-feb6-49e9-8932-d0830bd1d439` |
| 当前组件汇总对账 | `411d6431-10b9-45bb-bfe6-871baa817ce4` | `98676c1e-7fd8-40a6-ac70-210be95c114b` |
| A 库存 80、需求 120、缺口 40 | `77d91868-bb23-48fb-bcd4-2001fee4cc11` | `89d598ff-e346-46a1-9652-8c0efe1e7734` |
| B 缺口 0 | `d387f3ef-746d-4229-992d-debe70fadf37` | `616050a2-2ab5-459b-a08f-cf3e2d751d71` |
| Z 无记录 | `ad92491e-374d-44b6-9121-e0dcd14d78ff` | `ff9e96c2-cc76-40af-835a-9df7e2c0f01c` |
| 较早快照 EAST 共缺 500 件、1 种 | `78e8421b-34fe-44f0-8adf-75850a81fd39` | `cdaa5d76-3076-4a21-bc11-f4acc31281aa` |
| 草稿 A 可用 120、缺口 0 | `c512b006-cb80-449b-9131-cc11c0db3b2b` | `6e61750e-ee68-4da3-aebc-8c02e9740e13` |
| 草稿 EAST 缺口 0、缺料组件 0 | `bc2eac1f-2d9c-428e-b221-b8063149898c` | `9237e953-35c8-4adb-8e44-a6586b03cd7b` |

八条实际指标 SQL 均为 `SUCCEEDED`，各扫描 396 字节，均过滤 EAST、准确快照 ID 与相等的 UTC 时点上下界。草稿查询实际使用 `stock_units + scheduled_receipt_units`，随后的同一现行口径查询仍返回 40 件和 1 种。计划员和 BI 身份查询 SOUTH、调用草稿均为 403。指定模型、快照范围和未知快照分别返回 400、400、404。CloudWatch 核对上述拒绝请求均未到达 Cube。

Orca 浏览器完成目录、指标路由、现行汇总、明细对账、A、B、空结果、历史快照、刷新和前进后退。指标负责人浏览器的真实草稿对照请求 `73f4df19-242e-43b7-94bd-72201411da05` 返回 0 件，现行同时显示 40 件。受控 BI CLI 与浏览器逐字段比较行值和来源、快照、模型及定义依据，汇总请求分别为 `fce584dc-8a75-439a-9fff-572828e9e631` 与 `27f59d4f-7c6b-4da8-b8e6-e94a9fcf796a`，A 明细分别为 `327ba811-0649-4d09-bce1-b0a542c64432` 与 `11c35cd9-1b3b-45a4-9930-826ab4cd434e`。

脱敏记录保存在 `.sage-local/t7-register.jsonl`、`.sage-local/t7-api-acceptance.jsonl`、`.sage-local/t7-browser-acceptance.jsonl`、`.sage-local/t7-bi-comparison.jsonl` 和 `.sage-local/t7-final-audit.jsonl`。最后一份记录包含执行 ID、物理 SQL、扫描量和拒绝日志关联。

## 回归与收尾

T2 的 42 项 HTTP 检查与 T3 的 13 组真实浏览器场景通过。T2 回归以 `SAGE_T2_EXPECT_T6_GATE=1` 核对已有的 `409 VALIDATION_REQUIRED`。T3 编辑者回归明确打开历史本体制品与历史校验记录，并再次对照草稿 0 件和生效 40 件。真实 T4 已登记来源与历史 SOP、T5 封存 OWL、T6 校验报告均仍可读取。现有 AgentCore 正式入口与原 Cube 扩展各自通过业务冒烟。Domains 本地测试 41 项、Agent 本地测试 8 项和 TypeScript 构建通过。

补货域生效清单前后为 `replenishment-2026-12-26.1`，同一响应内容摘要为 `b6a412a7b375a74f608f261081d9d362a2887d11325f6ad98b06989d255f3888`。Context 生效指针前后均为 `14bbf352-57ff-4693-96b3-72998613b45d`。T6 基线对象版本仍为 `NjQncgjzjrNS_uHc48dY_7JS_Ko.KDuh`，修复样本的通过报告仍为 `0a61cb698649fea1144c91138ebbb6bf4b9e0c3ff5dce4874042281bfc73bc21`。

从新的 CDK 输出目录重放两套差异检查，Cube 与 Domains 均为零项差异。两栈为 `UPDATE_COMPLETE` 并继续服务。验收浏览器标签和本地转发已关闭，宁夏连接器活动 SSM 会话为 0。临时 Docker 配置已清理，构建虚拟机已停止。
