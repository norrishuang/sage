# 在宁夏部署和验收 SAGE

`SageData` 创建加密 S3、Glue 数据库以及分离的装载和只读查询工作组。`SageRuntime` 创建私网、两个 Fargate 服务、内部 ALB 和可选的 Session Manager 连接器。Ontop 经 Athena 查询数据，Agent 通过私有 DNS 调用 Ontop。默认用一个华东测试权限入口，生产应接入企业身份，并将用户授权映射到各工厂的数据权限。

## 1. 确认环境并部署数据栈

使用有权限发布 CDK 资产和部署这两个栈的 AWS 中国区账号。数据装载身份另需在 `sage-seed` 工作组查询、写入指定 S3 数据与结果前缀，以及创建示例 Glue 表的权限。先检查本机 Docker BuildKit 和 AWS CLI。示例使用 `cn` profile。由同账户管理员先确认宁夏 CDK 引导已就绪。创建或修复引导资源使用管理员的 profile，下面的项目部署命令才使用 `cn`。见[账号引导、角色和最小授权](operator-iam.md)。

```bash
export AWS_PROFILE=cn
export AWS_REGION=cn-northwest-1
npm ci
sage_seed_principal=$(aws sts get-caller-identity --query Arn --output text)
npx cdk diff SageData -c "seedPrincipalArn=$sage_seed_principal"
npm run deploy:data -- -c "seedPrincipalArn=$sage_seed_principal"
node scripts/seed.mjs
```

装载脚本只在缺表时创建表。每次建表使用独立的 S3 目录，失败重试可避开残留数据。失败生成的孤立目录按组织保留策略处理，避免误删 Glue 表引用的对象。脚本最后验证 Athena 基准输出。预期为成品甲和成品乙两行，均显示缺口 40、供应商甲、报价 V1 和单价 350 元。

## 2. 部署运行栈

先以固定查询路径验收。示例启用 SSM 连接器，内部 ALB 无互联网入口。会创建按量计费的 NAT、Fargate、ALB 和可选的 EC2。复用企业内网时，应另配置网络路径、接入身份和证书。

```bash
npx cdk diff SageRuntime -c "seedPrincipalArn=$sage_seed_principal" \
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

## 4. 回收 POC

先关闭 SSM 会话，按实际部署时的 CDK context 回收 `SageRuntime` 和 `SageData`。S3 数据桶和 Glue 数据库被 CDK 保留。记录桶和库名，按保留政策处理数据、表和孤立目录。销毁后再次部署前，先处理同名 Glue 数据库，或按 CloudFormation 支持的方式导入保留资源。运行栈使用 30 天日志保留期，CDK bootstrap 资产独立管理。

```bash
npx cdk destroy SageRuntime SageData -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database
```
