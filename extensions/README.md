# 路线 C 云上扩展

> 这里记录可选 `SageExtensions` 的早期部署与验收。现行部署见[生产部署手册](../docs/production.md)。

`SageExtensions` 是 SAGE CDK 应用中的可选堆栈。它复用 `SageRuntime` 的 VPC、带 NAT 的私有子网及 Session Manager 连接器。VocBench、RDF4J Server/Workbench 和 Cube Core 各由 ECS Fargate 服务运行，镜像随 CDK 资产发布到 ECR。Cloud Map 提供私网服务名称。VocBench 项目和 RDF4J 仓库分别使用独立的 EFS 访问点，服务更新时复用各自的数据目录。

## 部署

先完成 [SAGE 宁夏运行手册](../docs/archive/ningxia.md)中的基础环境部署和样例数据装载。准备可构建 Linux AMD64 镜像的 Docker BuildKit，以及已完成引导的 AWS 中国区账号。以下命令适用于启用了 DeepSeek 和 AgentCore 的部署。沿用当前基础栈的部署参数，以免改变现有问答路径。

```bash
export AWS_PROFILE=cn
export AWS_REGION=cn-northwest-1
sage_seed_principal=$(aws sts get-caller-identity --query Arn --output text)

npx cdk --app 'npx tsx bin/sage.ts' deploy SageExtensions \
  -c "seedPrincipalArn=$sage_seed_principal" \
  -c sessionAccess=true -c lakeFormationQueryGrants=database \
  -c "deepSeekSecretArn=$SAGE_DEEPSEEK_SECRET_ARN" \
  -c deepSeekModel=deepseek-v4-flash -c agentCoreMode=active \
  -c productionExtensions=true
```

若基础栈曾启用 Ontop Portal 或设置滚动版本参数，保留该配置。首次部署后，由样例表所有者或有授权权限的 Lake Formation 管理员仅授予 Cube 任务角色对 `inventory_snapshot` 的 `SELECT`。

```bash
bash scripts/grant-cube.sh
```

## 从本机打开云上页面

每条命令在独立终端中运行，保持会话开启。命令从当前环境的 SSM 连接器转发到宁夏 Fargate，无需在本机运行服务容器。

| 命令 | 浏览器入口 | 验收动作 |
| --- | --- | --- |
| `bash scripts/open-extension.sh vocbench` | [VocBench](http://127.0.0.1:1979/vocbench3/) | 首次创建管理员。新建 OWL 项目，启用 History 和 Validation，导入 `runtime/ontop/replenishment-ontology.ttl`。检查 `SupplierQualification`，用编辑者和审核者分别验证提交、批准和导出。 |
| `bash scripts/open-extension.sh rdf4j` | [RDF4J Workbench](http://127.0.0.1:18082/rdf4j-workbench/) | 在 Change Server 输入容器内部地址 `http://localhost:8080/rdf4j-server`，随后选择 `sage-qualification`。 |
| `bash scripts/open-extension.sh cube` | [Cube Playground](http://127.0.0.1:14000/) | 选择 Shortage Units 和 Shortage Components，按 Plant 分组，在 UTC 2026-06-15 的样例快照上验证 EAST 为 40 件和 1 个。 |

可选的第二个参数指定本机端口。若浏览器访问另一个环境的同名服务，使用不同本机端口并核对会话命令。

## 验收脚本

保持 RDF4J 和 Cube 的隧道开启，在另一个终端运行：

```bash
node extensions/rdf4j/smoke.mjs
node extensions/cube/smoke.mjs
```

RDF4J 脚本加载 OWL 和 SHACL，验证合规写入返回 HTTP 204，缺少结束日期和日期倒置返回 HTTP 409。SPARQL 应只查到合法的 `QF-001`。Cube 脚本按 2026-06-15 01:00 UTC（北京时间 09:00）的精确快照查询宁夏 Athena。预期 EAST 为 **40 件、1 个**，组件 A 为 40、B 为 0。固定华东范围时，查询 SOUTH 返回空结果。

该验证环境只允许经 SSM 访问，Cube Playground 使用开发模式和固定工厂范围。生产环境启用应用认证、TLS、审计和由受信身份派生的工厂授权，再把指标查询接入 Agent 和 BI。RDF4J 的写入接口由治理人员使用。获得 SSM 转发权限的操作者可以访问这些扩展页面及其 API。

## 回收

先结束 SSM 会话。部署上下文保留 `productionExtensions=true` 和 `sessionAccess=true`，按原部署参数执行 `npx cdk --app 'npx tsx bin/sage.ts' destroy SageExtensions`，再按需销毁基础栈。EFS 文件系统设置为保留，删除前导出或备份项目数据。重新打开同一验证环境时，需按组织流程处理保留的文件系统及项目数据。
