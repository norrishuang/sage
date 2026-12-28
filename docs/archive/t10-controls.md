# T10 宁夏运行控制

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

操作范围为 `cn-northwest-1`。运行部署和 SSM 转发使用 `cn`，正式问答继续执行工作台现有的身份、角色和行范围检查。DeepSeek 仍限既有私网样例入口 `/api/ask` 的合成问题和逐次明确选择。正式 `/v1/ask` 的外部模型选项维持关闭。

## 禁用和恢复外部模型

通过升级窗口操作 `SageRuntime`。先查看 CDK 差异，只在更新结束且 AgentCore `WEB` 就绪、ECS 服务稳定后验收。运行参数由现有脚本读取部署元数据，ECS 沿用已配置的密钥引用。AgentCore 只持有私网转接地址。

```bash
bash scripts/t9-ningxia.sh runtime-diff -c externalModel=disabled --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t9-ningxia.sh runtime-deploy -c externalModel=disabled --require-approval never
node scripts/t10-controls.mjs disabled
bash scripts/t9-ningxia.sh runtime-diff --no-change-set
DOCKER_BUILDKIT=1 bash scripts/t9-ningxia.sh runtime-deploy --require-approval never
node scripts/t10-controls.mjs enabled
```

禁用后 Runtime 清除转接地址，两个运行入口禁用模型，ECS 任务停止监听转接端口，安全组关闭专用的 8081 路径。明确选择模型的请求使用固定问法时仍得到缺口 40 件。依赖模型解析的样例返回 503。恢复后原合成问法再次获得模型识别结果。运营停止窗口以新任务和 `WEB` 版本完成切换为准。

## 供应读取撤销和恢复

演练范围为 `SageT9Data` 合成供应对象。CDK 为已登记的 Lake Formation 数据位置角色，在该 S3 前缀临时加入 `s3:GetObject` 显式拒绝。保留表、已发布清单、快照以及另外的库存位置和 Cube 数据权限。

```bash
node scripts/t10-controls.mjs recovered
bash scripts/t9-ningxia.sh data-diff -c t9SupplyRead=blocked --no-change-set
bash scripts/t9-ningxia.sh data-deploy -c t9SupplyRead=blocked --require-approval never
node scripts/t10-controls.mjs outage
bash scripts/t9-ningxia.sh data-diff --no-change-set
bash scripts/t9-ningxia.sh data-deploy --require-approval never
node scripts/t10-controls.mjs recovered
```

执行期间记录请求 ID、发布和快照、Athena 执行 ID、状态及时间。演练步骤出现错误时，恢复正常参数后核对 `SageT9Data` 差异为零，实查供应问答成功。更新后可能短暂继续返回授权错误。恢复验证先读取独立库存映射，再使用供应映射重试并记录恢复窗口。独立 Cube 汇总和 Ontop 库存明细在供应失败时仍需通过。权限拒绝为 HTTP 403，有记录且缺口为零为 HTTP 200 / `answered`，无记录为 HTTP 200 / `no_records`，读取失败为 HTTP 503 / `TOOL_UNAVAILABLE`。

## 角色与数据边界

```bash
node --test runtime/agent/*.test.mjs
node scripts/t10-controls.mjs matrix
```

矩阵针对华东补货域。写入列用未知字段通过权限检查后预期收到 HTTP 400，请求不会修改工作台。匿名列走相同正式接口且不带认证头。有效发布和回滚另见 T10 升级记录。

| 既有测试身份 | 提问 | 编辑 | 审核 | 发布 | 管理数据 |
| --- | --- | --- | --- | --- | --- |
| 华东计划员 | 200 | 403 | 403 | 403 | 403 |
| 华南计划员 | 403 | 403 | 403 | 403 | 403 |
| 编辑者 | 200 | 400 | 403 | 403 | 403 |
| 审核者 | 403 | 403 | 400 | 403 | 403 |
| 发布者 | 403 | 403 | 403 | 400 | 403 |
| 数据负责人 | 403 | 403 | 403 | 403 | 400 |
| 管理员 | 200 | 400 | 400 | 400 | 400 |
| 匿名 | 401 | 401 | 401 | 401 | 401 |

验收脚本使用既有宁夏 KMS 测试签名和 SSM 转发，令牌保持在进程内。CloudWatch 和 Athena 读权限不足时，设置 `SAGE_T10_OBSERVE_PROFILE`，以及可选的 `SAGE_T10_OBSERVE_CONFIG`，使用从 `cn` 承担的同账户只读角色。脚本输出各项状态、标识符、日志组、起止时间和扫描计数。日志扫描匹配合成问句、数据行、OWL/SOP 文本、合成 JWT 声明和本次签发的完整及编码令牌。样例业务响应和原始日志留在内存。

`sage.model.request` 记录请求标识、入口、禁用标志和响应状态。`sage.model.egress` 记录同一请求标识、提供方状态、请求体字段名和消息角色。外发模块固定 HTTPS 目的地并拒绝重定向。出站序列化单元测试检查实际请求体；宁夏验收用同一请求标识关联 ECS、AgentCore 和 DeepSeek 返回状态。证据覆盖这条应用路径和列明的 CloudWatch 时段，不包含第三方留存或流量抓包。

## 2026-12-27 验收记录

- 源码基线 `6edb272`。本机 Node.js `26.11.1`、AWS CLI `2.43.2`、CDK CLI `2.1022.0`。部署配置的模型为 `deepseek-v4-flash`。运行验证包含 TypeScript 构建、15 项 Agent 测试、52 项 Domains 测试及正常和禁用形态的 CDK 合成。
- 华东正式问答生效发布为 `release-0ca43a9df6a469acfbd768256d2b1fbf1d19248be0863469d2162525b33e6fc9`，合成数据快照 `replenishment-east-2026-06-15t0100z`，数据时点 UTC `2026-06-15T01:00:00.000Z`。40 个角色矩阵请求全部符合表中预期。附加请求验证本地标记问句仍返回 40 件、正式模型选项 403（`03f45788-9834-4f4d-aa99-ba26cc5d2434`）、B 有记录且为零（`052c6bc9-f65a-4856-a117-ae464e590b0c`）、Z 无记录（`332378b6-5a44-4bb3-b88b-3aa8e1e470bb`）。
- 角色验收 UTC `08:49:26.176–08:50:21.495` 关联 44 条 Domains 审计，扫描以下日志组分别取得 68、8、23、0、0 条日志。问句、样例值和令牌标记匹配数均为 0。全量脱敏记录位于 `.sage-local/t10-controls-matrix.jsonl`。

  | 日志范围 | CloudWatch 日志组 |
  | --- | --- |
  | Domains 与已发布清单 Ontop | `SageDomains-DomainsLogs39497FB8-m3VE36M15EIl` |
  | Cube | `SageT7Metrics-Logs6819BB44-S4gLQFOtjNrT` |
  | AgentCore WEB | `/aws/bedrock-agentcore/runtimes/sage_grounding-eMoKg3H7m0-WEB` |
  | ECS Agent 网页与转接 | `SageRuntime-AgentTaskAgentLogGroupA3E9150D-X8cVFvwUaOtz` |
  | 旧 Ontop | `SageRuntime-OntopTaskOntopLogGroup0FC8ABF9-pwIlhBJMlYaV` |

- 演练前首次供应请求 `4097ce5b-33d8-4bb0-8c94-f394595abb76` 返回 503。该请求先于权限变更，未关联到 Athena 授权失败。随后在原权限下，请求 `81e70cdb-52ec-4645-9358-496a192a5489` 成功，关联到 `sage-t8-ontop` 的两次 Athena 执行 `a171e4d0-5437-446d-a0fb-0c56452f3655`、`07db31c1-6f19-48a6-9137-17e20f8594ab`，各读取 9,053 字节。独立 Cube 汇总为 40 件、1 种，Ontop 库存为 80 件、需求 120 件。供应桶的实查基线策略只有强制 TLS 的拒绝条款。
- `SageT9Data`（栈 ID 后缀 `948fd630-01cb-11f2-92df-06f1bd486e69`）在 UTC 08:53:36 完成供应范围更新。AWS 实查确认拒绝声明仅覆盖指定前缀与数据位置角色。请求 `a1e34c47-cf80-409a-83ab-d477f5c96d33` 得到 503 / `TOOL_UNAVAILABLE`，业务授权审计仍为允许，对应 Athena 执行 `c38d8010-b5cf-407d-8c9b-5a51b9b3e19a` 实际被拒。同期 Cube 请求 `c8f8cc4b-a381-4288-ac7b-4731e7d24393` 仍返回 40 件、1 种，Ontop 库存请求 `ecda873c-67fd-4ebe-99b0-9137e62b0816` 仍返回 80/120。UTC `08:54:21.857–08:55:33.986` 的扫描含前表五组及 `SageContext-WorkbenchTaskWorkbenchLogGroup8FFE01C9-GAKmF5NYCh5e`，六组分别为 10、2、5、0、0、0 条，标记匹配为 0。证据位于 `.sage-local/t10-controls-outage.jsonl`。
- `SageRuntime`（栈 ID 后缀 `96d05140-0013-11f2-9d74-0ac43d152361`）升级后 `WEB` 为 READY v4，ECS 为 `SageRuntimeAgentTask2A7D9630:10`。两个显式请求 `30d8dd6e-ff35-48c7-8427-689f078c6f6e`、`2a2f155b-41b1-4468-bef7-2c941a9cdfba` 各关联 1 次 DeepSeek HTTP 200，回复为缺口 40 件，模型状态为 `used`。同一窗口的未选择模型请求 `c96969b5-ed6e-4248-a347-8c3d06ab2098` 走固定查询。第二次模型请求附有合成数据行、OWL 和 JWT 声明的探测标记，以及签发的样例请求令牌。出站事件只显示固定系统提示和问题的消息角色及六个配置字段。UTC `09:01:13.029–09:01:49.459` 的六组扫描分别为 2、0、4、4、0、1 条，匹配为 0。证据位于 `.sage-local/t10-controls-enabled.jsonl`。
- 供应策略于 UTC 08:56:48 恢复。AWS 实查只保留强制 TLS，已部署模板 SHA-256 匹配原部署。`2317bb3a-e30e-4cce-b8b3-7b7d280738cc`、`dcd457b7-38ad-4664-aaf9-e5f645fef39b`、`fc1565e5-15b5-4e5d-b6c1-24c45c7ecd13` 在切换期间仍返回 503。UTC 09:02:18.987，正式供应请求 `04908bce-bdef-4003-b131-ea2813f5ed8a` 原发布、原快照恢复 200。Athena 执行 `7f1d1e03-cc66-4575-ac5f-604dc945a2d4` 成功读取 9,053 字节，并验证报价 QT-001。独立库存和 Cube 同时通过。UTC `09:01:13.029–09:02:24.640` 的六组扫描分别为 7、2、8、4、0、1 条，匹配为 0。证据位于 `.sage-local/t10-controls-recovered-propagation.jsonl`。
- 模型禁用栈于 UTC 09:13:16 完成，`WEB` 为 READY v5，ECS 为 `SageRuntimeAgentTask2A7D9630:11`。已部署模板匹配禁用形态，SHA-256 为 `3d8d9a517facdf5b33aa6b1292daff06889efd845dd1c541519d506168021ccd`。显式请求 `e418e534-2fa5-4f1b-93aa-9ae9665b6629` 的固定问法仍返回 40 件，依赖模型的请求 `4c756510-69a4-45cf-826f-7185eca65241` 返回 503。两条请求都关联 ECS 和 AgentCore 的禁用审计，匹配外发事件为 0。正式本地问答 `c4273c2f-929c-46d4-80e5-3f7a227427b6` 仍返回 40 件、1 种，正式外发选择 `e4c4f915-4bd6-4c12-8c3f-e032e4e696e8` 返回 403。UTC `09:13:36.307–09:14:17.617` 的六组扫描分别为 4、4、5、2、0、0 条，标记匹配为 0。证据位于 `.sage-local/t10-controls-disabled.jsonl`。
- 执行回退于 UTC 09:25:18 完成。已部署模板与 T9 基线一致，SHA-256 为 `eacbebb3a22f904620b8af81d559cf541e2b1de86bf33ea967eae46a12cb4aa3`。旧镜像运行在 `WEB` v6 和 `SageRuntimeAgentTask2A7D9630:12`。
- 正常 T10 形态于 UTC 09:37:43 恢复，`WEB` 为 READY v7，ECS 为 `SageRuntimeAgentTask2A7D9630:13`。显式请求 `ee03596e-d7cb-40bf-a764-3ef975da7de1`、`e17f4955-c053-45bb-88e1-9d35dc5a228e` 各关联 1 次 DeepSeek HTTP 200，回复缺口 40 件。未选择模型的请求 `7a2b7123-c5d9-4e04-9b87-2c346645dbef` 仍走固定查询。三次查询均使用 Context `14bbf352-57ff-4693-96b3-72998613b45d`。UTC `09:38:09.541–09:38:48.391` 的六组扫描分别为 3、4、4、4、0、0 条，标记匹配为 0。证据位于 `.sage-local/t10-controls-reenabled.jsonl`。
- 最终 AWS 实查确认 `SageRuntime` 和 `SageT9Data` 的模板均匹配各自正常部署，SHA-256 分别为 `ea88e1e444de24cd37b380ae8b3c86650825ebd38ffd901db3a4ce606d9203c5` 和 `0667ebcb252b1acaa3f3ccf50d7ddbdd7c75d4861922e43f819b0a0d767786a0`。最终模型验收的临时 SSM 转发在 UTC 09:38:47.568 已结束。
