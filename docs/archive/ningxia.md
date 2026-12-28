# 在宁夏部署和验收 SAGE

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

`SageData` 创建加密 S3、Glue 数据库以及分离的装载和只读查询工作组。`SageRuntime` 创建私网、两个 Fargate 服务、内部 ALB 和可选的 Session Manager 连接器。Ontop 经 Athena 查询数据，Agent 通过私有 DNS 调用 Ontop。默认用一个华东测试权限入口，生产应接入企业身份，并将用户授权映射到各工厂的数据权限。

## 1. 确认环境并部署数据栈

使用有权限发布 CDK 资产和部署这两个栈的 AWS 中国区账号。数据装载身份另需在 `sage-seed` 工作组查询、写入指定 S3 数据与结果前缀，以及创建示例 Glue 表的权限。先检查本机 Docker BuildKit 和 AWS CLI。示例使用 `cn` profile。由同账户管理员先确认宁夏 CDK 引导已就绪。创建或修复引导资源使用管理员的 profile，下面的项目部署命令才使用 `cn`。见[账号引导、角色和最小授权](operator-iam.md)。

```bash
export AWS_PROFILE=cn
export AWS_REGION=cn-northwest-1
npm ci
sage_seed_principal=$(aws sts get-caller-identity --query Arn --output text)
npx cdk --app 'npx tsx bin/sage.ts' diff SageData -c "seedPrincipalArn=$sage_seed_principal"
npm run deploy:data -- -c "seedPrincipalArn=$sage_seed_principal"
node scripts/seed.mjs
```

装载脚本只在缺表时创建表。每次建表使用独立的 S3 目录，失败重试可避开残留数据。失败生成的孤立目录按组织保留策略处理，避免误删 Glue 表引用的对象。脚本最后验证 Athena 基准输出。预期为成品甲和成品乙两行，均显示缺口 40、供应商甲、报价 V1 和单价 350 元。

## 2. 部署运行栈

先以固定查询路径验收。示例启用 SSM 连接器，内部 ALB 无互联网入口。会创建按量计费的 NAT、Fargate、ALB 和可选的 EC2。复用企业内网时，应另配置网络路径、接入身份和证书。

```bash
npx cdk --app 'npx tsx bin/sage.ts' diff SageRuntime -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database
npm run deploy:runtime -- -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database
node scripts/grant-ontop.mjs
```

宁夏本次 POC 的 Glue 表已启用 Lake Formation 权限控制。数据栈向装载者授予示例库的 `CREATE_TABLE` 和 `DESCRIBE`，运行栈向 Ontop 任务角色授予数据库的 `DESCRIBE`。四张表由装载者通过 Athena 创建，运行脚本以该身份授予 Ontop 任务角色这四张表的 `SELECT`。用[一次性表授权策略](operator-iam.md)调用授权 API，或请 Lake Formation 管理员执行该脚本。 [Lake Formation 隐式权限](https://docs.aws.amazon.com/lake-formation/latest/dg/implicit-permissions.html)

如要启用 DeepSeek，在同账户、同区域的 Secrets Manager 创建 `sage/deepseek`。选择“其他类型的密钥”，在“纯文本”中存入 API Key 本身。提供带随机后缀的完整 Secret ARN，任务启动时由 ECS 注入密钥值。示例使用 DeepSeek 官方 API 列出的 `deepseek-v4-flash`。示例仅在用户选择允许外发时，将合成问题发给模型进行组件识别。库存、报价、工厂权限和 SOP 全文在宁夏处理。 [DeepSeek API](https://api-docs.deepseek.com/) · [ECS 引用 Secrets Manager](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)

```bash
npm run deploy:runtime -- -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database \
  -c "deepSeekSecretArn=${SAGE_DEEPSEEK_SECRET_ARN}" \
  -c "deepSeekModel=${SAGE_DEEPSEEK_MODEL:-deepseek-v4-flash}"
```

## 3. 打开网页并复测

安装 Session Manager plugin，用有权访问连接器的身份执行下列命令。

```bash
bash scripts/open-web.sh
```

在另一终端运行 `node scripts/smoke.mjs http://127.0.0.1:8080`，或在浏览器打开 `http://127.0.0.1:8080`。如在 Secrets Manager 更新了原密钥值，保留相同的 Secret ARN，并给运行栈部署命令加 `-c "agentRolloutNonce=$(date +%s)"`，让 ECS 新任务重新加载密钥。启用 DeepSeek 后可加 `--model`。脚本会问“华东工厂第一种组件需要补货多少”，确认输出中的组件来自模型识别。网页上须勾选允许把合成问题发送给 DeepSeek。验收脚本校验华东组件 A 缺口 40、受影响的两个成品、两家供应商的资质结论和 SOP 引用，华东组件 B 返回零缺口，以及华南请求被拒绝。初次查询会初始化 Ontop 的 JDBC 和映射。宁夏实测用新的 Ontop 任务运行整组烟测约需 28 秒。

如果 Athena 对照通过而 Ontop 失败，先检查 ECS 日志和对应工作组的查询历史，再核对 Simba JDBC 驱动的中国区端点、凭证提供器和工作组。独立核对日期、时间和小数的转换精度。Ontop 使用私有 SPARQL 接口，需通过应用或有相应网络权限的受控调试入口操作。 [Ontop Athena 配置](https://ontop-vkg.org/guide/databases/athena)

## 4. 把问答执行迁到 AgentCore Runtime

部署使用 HTTP 协议和 ARM64 镜像。Runtime 子网需要能访问 ECR、S3 和 CloudWatch Logs，参考栈使用 HTTPS 出站、现有 NAT 路径和 S3 网关端点。Runtime 创建时会先初始化 `DEFAULT` 端点，执行角色需要对该 Runtime 的默认日志组拥有 `logs:CreateLogGroup`。应用使用预先创建并经 KMS 加密的 `WEB` 日志组。AgentCore 通过私有 VPC 网络直接访问 Ontop，并可通过内部模型转接服务调用 DeepSeek。网页入口仍通过 SSM 和内部 ALB 访问，其任务角色签名调用 AgentCore 的 `WEB` 端点。DeepSeek 密钥由原有 ECS 执行角色注入转接服务，AgentCore 只传递用户允许发送的合成问题。 [AgentCore 容器规范](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-service-contract.html) · [中国区 AgentCore 差异](https://docs.amazonaws.cn/en_us/aws/latest/userguide/bedrock-agentcore.html)

把下列参数附加到此前启用 DeepSeek 的部署命令。预览阶段保持正常网页查询路径，并提供只从同一私网入口访问的验收路径。通过预览验收后，再切换正式网页调用。若需要临时恢复 Fargate 问答，可重新部署预览模式。

1. 加 `-c agentCoreMode=preview`。部署完成后运行 `node scripts/smoke.mjs http://127.0.0.1:8080 --model --agentcore --preview`。
2. 改为 `-c agentCoreMode=active` 并部署。运行 `node scripts/smoke.mjs http://127.0.0.1:8080 --model --agentcore` 和不带 `--model` 的对应命令。验收检查 `backend=agentcore`，且自然语言问题须返回 `modelStatus=used`。
3. 在网页勾选允许发送合成问题给 DeepSeek，输入“华东工厂第一种组件的补货缺口是多少？请给出审批规程。”核对库存、两个成品、供应商报价与 SOP。验收同时覆盖零缺口和跨工厂拒绝。

## 5. 通过 SSM 使用 Ontop Portal

保留运行栈现有的模型、AgentCore 和数据授权参数，另加 `-c sessionAccess=true -c ontopPortal=true` 并重新部署。Portal 使用现有私网 SSM 连接器。持有该连接器端口转发权限的操作者可以用 Ontop 的读取权限直接查询示例表。SAGE 问答的工厂限制在问答入口执行，因此只把连接器会话权限授予允许查看全部示例数据的操作者。

```bash
bash scripts/open-ontop.sh
```

保持会话开启，在浏览器打开 `http://127.0.0.1:8081/`。可通过脚本参数改用其他本地端口。将此前的部署参数中的 `ontopPortal` 改为 `false` 后重新部署，即可关闭 Portal 并移除从连接器到 Ontop 的访问规则。 [Ontop Portal 与 SPARQL 接口](https://ontop-vkg.org/guide/cli.html#ontop-endpoint)

## 6. 部署本体治理与指标服务

需要验证本体协作、SHACL 或共享指标时，按[云上扩展运行手册](../../extensions/README.md)部署可选堆栈 `SageExtensions`。该栈沿用本节的基础栈部署参数和 SSM 连接器，并为扩展应用提供私网容器、EFS 和独立的 Athena 指标工作组。

## 7. 回收 POC

先关闭 SSM 会话，按实际部署时的 CDK context 回收 `SageRuntime` 和 `SageData`。S3 数据桶和 Glue 数据库被 CDK 保留。记录桶和库名，按保留政策处理数据、表和孤立目录。销毁后再次部署前，先处理同名 Glue 数据库，或按 CloudFormation 支持的方式导入保留资源。运行栈使用 30 天日志保留期，CDK bootstrap 资产独立管理。

```bash
npx cdk --app 'npx tsx bin/sage.ts' destroy SageRuntime SageData -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database
```
