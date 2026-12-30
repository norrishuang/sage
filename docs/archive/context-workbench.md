# 在中国区部署 SAGE Context 工作台

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

可选 CDK 栈 `SageContext` 在中国区私有子网部署工作台。它复用 `SageRuntime` 的 VPC 和 SSM 连接器，使用加密且启用版本控制的 S3 桶保存上传制品，并用独立的 Athena 工作组 `sage-context` 查询数据。工作台内部的 Ontop 进程按所选版本加载 OWL 和映射。已发布版本由 S3 上的条件更新指针标识。

## 部署与授权

先按[中国区运行手册](china.md)完成 CDK 引导、基础栈部署和样例装载。工作台要求启用 SSM 与 AgentCore。使用 `agentCoreMode=active` 可使正式网页与 Playground 都走已发布的 Context。使用当前基础栈的部署配置。以下为已启用 DeepSeek、AgentCore、Ontop Portal 和扩展服务的例子。

```bash
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1
sage_seed_principal=$(aws sts get-caller-identity --query Arn --output text)
npx cdk --app 'npx tsx bin/sage.ts' deploy SageContext \
  -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database \
  -c "deepSeekSecretArn=$SAGE_DEEPSEEK_SECRET_ARN" \
  -c deepSeekModel=deepseek-v4-flash -c agentCoreMode=active \
  -c ontopPortal=true -c productionExtensions=true -c contextWorkbench=true
bash scripts/grant-context.sh
```

由样例表所有者或有授权权限的 Lake Formation 管理员运行授权脚本。该脚本只授予工作台角色对四张样例表的 `SELECT`。

## 打开工作台与验收

在独立终端启动转发并保持会话，再打开 [Context 工作台](http://127.0.0.1:8082/)。

```bash
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 bash scripts/open-context.sh
```

工作台容器滚动更新后，如果已有隧道无法返回页面，结束旧会话并重新运行命令。

1. 在 Glue 数据源区选择 `replenishment_poc` 和四张样例表。展开表名以查看字段和类型。
2. 为 Context 命名。上传 [OWL 本体](../../runtime/ontop/replenishment-ontology.ttl) 和 [R2RML 映射](../../runtime/ontop/replenishment.r2rml.ttl)，保存草稿。
3. 打开 Playground。一般用户直接在默认发布版本中提问。维护者在版本菜单选择刚保存的草稿，输入「华东工厂组件 A 未来七天缺多少件？哪家供应商符合补货要求？」并发送。期待回答为库存 80 件、需求 120 件、缺口 40 件，推荐供应商甲，报价 QT-001。展开「查看数据依据和 SOP 条款」核对库存快照和规则。
4. 勾选 DeepSeek 后可用「第一种组件」等别称。只把问题文本发送给模型。库存、报价和供应商有效性由 Agent 依据查询结果计算。
5. 草稿查到业务数据后可发布。发布后的下一次默认问答使用新版本。重新发布一个已验证的旧版本即可回滚。每个回答显示此次查到的 Context 名称和版本编号。列表显示最近 25 个版本及当前发布版本。
6. 可用下列脚本在**样例环境**验证版本隔离。脚本创建两份合成映射，暂时切换工作台和正式 Agent 共用的发布指针，并在已有发布版本时恢复它。标准映射缺口为 40 件，测试映射模拟库存等于需求，缺口为 0 件。

```bash
node scripts/smoke-context.mjs http://127.0.0.1:8082
```

## 中国区实测

2026 年 12 月 26 日，工作台浏览器和正式问答入口均通过 AgentCore WEB 端点读取了同一已发布版本。工作台问「华东工厂组件 A 未来七天缺多少件？哪家供应商符合补货要求？」，页面在已加载的版本上用时 7.6 秒，返回缺口 40 件、成品甲和成品乙、供应商甲的 350 元报价 QT-001。展开依据可见库存快照 I-001 和《加急补货 SOP》3.1、4.2、5.1。正式问答入口启用 DeepSeek 后，用「第一种组件」提问得到了相同结果。

同一问题在标准版本得到 40 件，在模拟库存等于需求的草稿中得到 0 件。试问草稿时，默认入口仍返回 40 件。发布测试版本后默认回答变为 0 件，回滚后恢复为 40 件。验收结束已恢复测试前的发布指针。

## 首版边界与回收

首版目录范围为同账号同区域的 `AwsDataCatalog`、`replenishment_poc` 及四张示例表。上传格式为 Turtle。映射支持 `rr:tableName` 和字段模板。用已授权的表或视图承载需要 SQL 或联接的映射。SPARQL 查询限于 SELECT 和 ASK，SELECT 最多返回 100 行。SSM 连接器权限授予能够维护合成数据 Context 的操作者。工作台按需加载所选版本并串行查询。生产多用户需要应用认证、权限隔离、审计和独立查询执行能力。

问题类型目前覆盖补货场景已有的库存、需求、BOM、资质和报价。SOP 与查询模板随 Agent 镜像发布。每次问答由 Agent 在私网读取工作台发布指针并锁定版本，然后对同一版本执行各项读取。正式网页仅使用已发布版本。

按原部署上下文销毁 `SageContext`，再按需回收基础栈。制品桶保留，便于导出版本及上次验收查询。
