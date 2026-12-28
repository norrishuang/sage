# SAGE T9 宁夏问答验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

T9 通过已认证的工作台 `POST /v1/ask` 使用宁夏 AgentCore Runtime 的 HTTP `WEB` 端点。Domains 根据现有 OIDC 身份选定业务域和工厂，在一轮中固定一份发布清单。AgentCore 编排问法和结论，Cube 读取指标，Ontop 读取业务明细，BI 使用同一 Cube 模型。部署使用 `cn` profile 和 `cn-northwest-1`。[服务接口](t9-contract.md) · [操作说明](t9-ui.md)

## 部署与切换

在干净目录安装 Node.js 22+、AWS CLI v2、Session Manager 插件、jq 及同时支持 ARM64 和 AMD64 的 Docker Buildx。部署沿用现有 T4–T8 产品栈、签名身份、私网连接器、AgentCore `WEB` 及模型的 ECS 引用。T9 的固定意图模式在宁夏处理。原 Agent 已有的外发选项按原审批范围运行。

```bash
npm ci
npm ci --prefix runtime/domains
npm ci --prefix runtime/agent
npm ci --prefix runtime/context
npm run build
bash scripts/t9-ningxia.sh data-diff --no-change-set
bash scripts/t9-ningxia.sh data-deploy --require-approval never
bash scripts/t9-ningxia.sh runtime-diff --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t9-ningxia.sh runtime-deploy --require-approval never
bash scripts/t9-ningxia.sh domains-diff candidate --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t9-ningxia.sh domains-deploy candidate --require-approval never
node scripts/t9-api.mjs register
node scripts/t9-api.mjs prepare
node scripts/t9-api.mjs publish
node scripts/t9-api.mjs checks /v1/ask/t9
node scripts/t9-api.mjs dual /v1/ask/t9
bash scripts/t9-ningxia.sh domains-diff active --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t9-ningxia.sh domains-deploy active --require-approval never
node scripts/t9-api.mjs checks
node scripts/t9-api.mjs race-prepare
node scripts/t9-api.mjs race
```

`SageT9Data` 在加密、版本化且禁止公开访问的 S3 中装载合成数据。Glue 表为 `sage_t9_replenishment.supply_snapshot`。Lake Formation 仅向现有 Domains/Ontop 任务角色开放表读取。数据负责人使用 T4 登记为 `supply-t9-east` 并提交 `t9-release-sop`。编辑者准备受管清单，审核者独立批准，发布者提交生效指针。T9 运行时只向同区域的指定 AgentCore 端点发起调用。已有 T7 Cube 和 T8 Ontop 的工厂及快照约束继续生效。

候选阶段在 `/v1/ask/t9` 运行 T9，原 `/v1/ask` 可用于同环境对比。激活后 `/v1/ask` 服务正式客户端，候选路由关闭。原应用的 `/api/ask` 可用对应 SSM 入口做兼容回归。

部署回退时先通过 T8 发布记录回滚到已核准版本。随后用 `bash scripts/t9-ningxia.sh domains-deploy rollback --require-approval never` 恢复原正式处理器。若需要回退 AgentCore 代码，使用前一次已验证源目录和同一 Runtime 部署参数部署其镜像。三种操作均应明确记录 CloudFormation 或 T8 审计事件。

## 使用工作台

使用已有的华东计划员测试身份，运行 `AWS_PROFILE=cn node scripts/open-t3.mjs planner-east`，打开命令输出的本地地址，如 `http://127.0.0.1:<port>/playground`。正式 API 客户端使用同一身份规范和 `POST /v1/ask`。

| 问题 | 验收值 |
| --- | --- |
| 华东未来七天有多少种组件缺料，共缺多少件？ | 华东同一快照 40 件、1 种组件，与 BI 一致 |
| 华东组件 A 的库存、需求和补货缺口是多少？ | 库存 80 件，需求 120 件，缺口 40 件 |
| 华东组件 B 的补货缺口是多少？ | 有库存记录，缺口为 0 件 |
| 华东组件 Z 缺多少件？ | 当前快照无记录 |
| 华东组件 A 影响哪些成品，哪家供应商能供货？ | 成品甲、成品乙。供应商甲报价 QT-001 V1，350 元。展开核对资质、报价适用日期和 SOP 4.2 |

浏览器检查可使用现有启动器的 `--no-open` 输出，再以本机 URL 运行 `node scripts/t9-browser.mjs <base-url>`。浏览器脚本中的前端故障注入属于界面断言。需要确认实际服务失败时，在候选阶段仅阻断 T9 专用合成数据的读取，运行 `node scripts/t9-api.mjs outage /v1/ask/t9`，随后恢复读取并重新验收。

```bash
bash scripts/t9-ningxia.sh data-diff -c t9SupplyRead=blocked --no-change-set
bash scripts/t9-ningxia.sh data-deploy -c t9SupplyRead=blocked --require-approval never
node scripts/t9-api.mjs outage /v1/ask/t9
bash scripts/t9-ningxia.sh data-deploy --require-approval never
```

## 云端证据

审计脚本使用具有既有只读权限的 `sage-observe` profile 或 `SAGE_T9_OBSERVE_PROFILE`。收集各次调用的 JSONL 及 UTC 起始时间后运行 `node scripts/t9-audit.mjs <start-iso> <run.jsonl> ...`。由同一请求 ID 关联 Domains、AgentCore 应用记录和工具事件。AgentCore SDK 返回的 AWS 请求 ID 可分别核对计划和呈现调用。独立 Athena 查询记录按工作组、表、快照、工厂和工具执行时间窗口关联。审计脚本输出关联的候选请求 ID。时间窗口重叠时，同一物理查询可能对应多个候选请求。

### 2026-12-27 部署记录

- `SageT9Data` 部署了 Glue 供应表和 Lake Formation 表授权。正式盘点前补齐原样例 BOM 和资格记录编号，并添加同快照报价适用期。T4 数据负责人提交 SOP 第 1 版的请求为 `7185f69d-49ec-44a1-9ed7-7e2bfb463a4d`。
- `SageRuntime` 为 `UPDATE_COMPLETE`，AgentCore `WEB` 已报告 `READY`，生效版本为 3。旧问答通过 `/api/ask` 的固定及获准 DeepSeek 测试均返回组件 A、缺口 40 和成品编号 P-01/P-02。
- 第一次候选 Domains 启动失败。宁夏实际构建文件 `deploy/t5-runtime/Dockerfile` 漏装 T9 模块，ECS 保持旧任务提供服务。修正后在本机构建 Linux AMD64 镜像并验证模块导入。该次失败发布已通过 CloudFormation 回滚至 `UPDATE_ROLLBACK_COMPLETE`。
- 切换前 T2 完成 42 项 HTTP 验证，T3 完成 13 组浏览器检查。既有 Agent、Context 指针、Cube 扩展和 T6 报告也通过烟测。
- 修正后的 Domains 候选部署为 `UPDATE_COMPLETE`，任务定义 `SageDomainsTask5662A8EF:15` 的 Domains 和 Ontop 均为 `HEALTHY`。数据负责人请求 `60fd9469-ae89-4ff7-8c02-aa55509bb31a` 实际探测并登记 14 列的供应表修订 1。
- 候选计划员请求 `f2be6a79-9f89-4e28-b0ee-028e7516bed0` 调用 `InvokeAgentRuntime` 计划阶段 `eefaa767-669a-4506-8146-688a7e6977f8` 和呈现阶段 `2c7779e4-794e-4b05-9879-4d51261aba13`。两个 AgentCore 应用事件均与同一 Domains 请求关联。BI 请求 `610a4830-6996-4643-83d9-aa7f2d112743` 匹配同一华东发布、Cube 修订和快照，结果均为 40 件、1 种。
- 候选准备请求 `c060b32b-2887-415a-8406-6e9305fe3d03` 以 T7 现货口径对账，得到库存合计 115、需求 155、缺口 40 件、缺料组件 1 种。Ontop 实际执行库存查询 `050668ed-7ef9-492c-a782-59ab0998adb9` 和供应查询 `b70f1373-2160-4af1-bac3-df1302bc6ec1`。后一查询独立核实匹配 EAST、快照 ID 和精确 UTC 时点，读取 9,053 字节。
- 独立审核请求 `62a568a8-74c5-4d1d-beb1-043cda031b20` 批准准备记录。发布者请求 `82bc6e1c-4741-4429-b060-a13e6a6473de` 通过 T8 写入指针修订 7，生效清单为 `release-0ca43a9df6a469acfbd768256d2b1fbf1d19248be0863469d2162525b33e6fc9`。
- 双轨请求 `3c9e742a-5b73-4d1b-bb78-db2a1d5cc141` 和 `17104e04-76ab-4c7c-93f0-7c09ad6fefc0` 在同一清单、工厂和时点分别验证候选和原正式路径，均返回 40 件、1 种。候选明细 A 为 80 件库存、120 件需求，B 为有记录零缺口，Z 为无记录。
- 同轮组合请求 `51679870-7c8b-46bc-aa2a-d69ffb80432e` 读取 Cube 指标、Ontop 库存和 Ontop 供应。对应 AWS 调用为 `18545ef8-0b13-4326-9128-83c3d0f62c6c` 和 `59546820-7a6d-4a3c-927f-219be7f347a7`。Athena 库存 `ea369ded-47d3-45bd-80b4-b20458ad0c24` 与供应 `bbafe753-494f-45ac-8bd5-34dc9df1021c` 在相应工具调用窗口内成功。依据确认成品甲、成品乙、供应商甲的资格与 QT-001 V1 报价和 SOP 4.2。供应商乙的资格及报价过期。
- 现有多域管理身份的请求 `1e139787-0190-446f-8e4f-6fd2706498c3` 返回两个授权业务选项。独立身份尝试续接返回 409。原身份在同一对话选择华东补货，请求 `886d783f-f9a9-425a-86a9-28492d2809e1` 读取一致的实时发布口径。天气问题得到补充信息提示，越权工厂与指定草稿返回 403，匿名调用返回 401。
- 临时阻断专用供应对象的读取后，请求 `48661a41-286c-493b-a3b1-72180478a2ac` 返回 `503 TOOL_UNAVAILABLE`，对应 Athena 查询 `40bef856-06ae-4aab-a125-7eb5aeee7145` 因读取被拒而失败。独立请求 `0dd1955d-4066-4801-9eee-c5bdee819671` 仍从 Cube 返回 40 件、1 种。恢复后另一次实测短暂收到同一类型的授权错误，AWS 实查桶策略只含原有的 TLS 强制规则。
- 独立源码目录没有 `.sage-local`。安装各服务依赖后，TypeScript 构建及三个栈严格合成通过，Domains 测试 52 项、Agent 测试 13 项和 Context 测试 2 项通过。
- 正式切换后的 `SageDomainsTask5662A8EF:16` 两个容器均健康。实际 `/v1/ask` 汇总请求 `a4911344-68c1-4818-923a-1efbe089e1f6` 和 BI 请求 `8ed6a8b9-c75f-4577-81c6-adc64eecb5f0` 一致。此前的候选路径返回 404。华南授权质量样例仍返回 20 批检查、18 批合格，响应标识为 `mode:"fixture"`。有权访问的未发布补货范围返回 409。
- Orca Playground 请求 `80e44a9b-9806-465d-9dda-9989da149f2f` 与同源正式请求 `2bc5a01a-4d2f-4668-a007-375fa5c3975b` 的业务响应逐字段一致。浏览器续问请求 `d237fb2b-f56e-4a1f-a539-a279b9d7c549` 和 `9a25a2c8-44bc-4d99-85e3-8142aec2b911` 验证了恢复后的真实供应及成品查询。浏览器还核对 B 的零缺口和 Z 的无记录、权限拒绝、键盘展开依据及刷新后重新提问。
- 多工厂身份在 Orca 界面选择华东补货并提交后，请求 `332e05ff-6e45-4c90-bedd-ba3be77cfdd7` 沿用同一对话并返回同一快照的 40 件、1 种。
- UTC 08:35:29.557，组合请求 `f461dd74-9493-4ad2-bd42-1d307f648d0f` 固定原清单及 SOP 1。发布请求 `e8532d13-4f98-4926-bfb6-e6516c48c565` 于 08:36:13.753 写入指针修订 8。旧请求在 08:36:45.213 完成，仍引用 SOP 1 及原供应工具修订。新请求 `ce33db94-f48c-4e33-9130-61475f405e90` 使用生效清单 `release-c42fabab7cb0d301a50e59dc9cef561e25ec6e7915ee71c79150a91453c09e7b` 与 SOP 2。
- 发布者请求 `cc025f43-3124-4aab-bba3-68d7441c6dd7` 在 08:37:43.412 通过治理接口提交回滚事件，写入指针修订 9。随后正式组合请求 `ffb84c3a-4e9b-4327-9d67-77f0b59ae7ac` 恢复最初 T9 清单及 SOP 1。S3 版本 `ll9C0mfAd3FkUI..0NQ9byZ7Hryipl4X` 独立确认同一生效清单和指针修订。

### 回归和收尾

`SageRuntime`、`SageT9Data`、`SageDomains` 均为 `UPDATE_COMPLETE`，最终标准部署参数的三个 CDK 差异检查均为零。正式工作台以 T9 现货口径服务，AgentCore `WEB` 生效版本为 3。旧 Agent、Context 指针、Cube 扩展和 T6 历史报告在切换后再次通过烟测。脱敏证据位于 `.sage-local/t9-final-audit.jsonl` 和对应 API、浏览器、部署日志。

最终审计关联 57 个请求并核对 41 条成功、2 条失败的实际 Athena 执行。失败记录来自供应权限演练和恢复过渡期间。验收浏览器标签、SSM 转发、临时 Docker 配置和源码副本已清理。宁夏连接器的活动 SSM 会话数为 0，构建虚拟机已停止。
