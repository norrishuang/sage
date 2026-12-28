# SAGE 开发记录

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

以下内容保留了早期架构和部署方式。生产部署见[生产部署手册](../production.md)。

SAGE 是给 Agent 做语义 grounding 的引擎。Sage 也有“智者”之意。SAGE 使用业务本体定位事实，用可追溯的数据记录和规程条款支撑回答。

本仓库是 AWS 本体论白皮书路线 C 的参考实现，默认部署到 AWS 中国区宁夏（`cn-northwest-1`）。SAGE 用补货合成数据验证两种能力。Agent 从业务表检索事实并引用 SOP，运维人员可以独立验证本体治理和共享指标。固定问答无需模型，自然语言问答可以用外部 DeepSeek API 识别组件。

## 整体架构

```mermaid
flowchart TB
    Operator["浏览器和运维终端"]
    DeepSeek["外部 DeepSeek API<br/>组件识别"]

    subgraph Ningxia["AWS 中国区宁夏"]
        subgraph Runtime["SageRuntime · 问答与虚拟知识图"]
            Connector["Session Manager<br/>私网 EC2 连接器"]
            ALB["内部 Application Load Balancer"]
            Web["SAGE 网页<br/>ECS Fargate"]
            Agent["SAGE Agent<br/>AgentCore Runtime · WEB 端点"]
            Relay["DeepSeek 转接<br/>与网页共用 Fargate 任务"]
            Ontop["Ontop<br/>ECS Fargate · 私有 SPARQL"]
            Ontology["版本化 OWL 与 R2RML"]
            SOP["SOP 原文与只读查询模板"]
            Secrets["AWS Secrets Manager"]
            Connector --> ALB --> Web
            Web -->|"IAM 签名调用"| Agent
            Agent -.->|"独立部署模式"| Ontop
            Agent -->|"已获同意的问题"| Relay
            Ontology --> Ontop
            SOP --> Agent
            Secrets -->|"ECS 注入 API Key"| Relay
            Connector -->|"可选 Portal"| Ontop
        end

        subgraph Extensions["SageExtensions · 可选的治理与指标服务"]
            VocBench["VocBench + Semantic Turkey<br/>本体协作与审核"]
            RDF4J["Eclipse RDF4J<br/>RDF 存储 · SPARQL · SHACL"]
            Cube["Cube Core<br/>共享指标模型与 Playground"]
            Metrics["Athena 指标工作组<br/>sage-metrics"]
            EFS["Amazon EFS<br/>两个独立访问点"]
            VocBench -->|"本体项目"| EFS
            RDF4J -->|"RDF 仓库"| EFS
            Cube -->|"AWS SDK"| Metrics
        end

        subgraph Data["SageData · 托管湖仓"]
            Athena["Amazon Athena<br/>样例装载 sage-seed<br/>问答查询 sage-query"]
            Glue["AWS Glue Data Catalog<br/>四张样例表"]
            Lake["AWS Lake Formation<br/>库和表授权"]
            S3["Amazon S3<br/>Parquet 业务数据和查询结果"]
            Athena --> Glue
            Athena --> S3
            Metrics --> Glue
            Metrics --> S3
            Lake -.->|"读取范围"| Athena
            Lake -.->|"读取范围"| Metrics
        end

        subgraph Context["SageContext · 可选的 Context 工作台"]
            Workbench["Context 工作台<br/>Fargate · Glue 目录 · 上传 · 版本发布"]
            Preview["独立 Ontop 进程<br/>按版本加载 OWL 和 R2RML"]
            Artifacts["独立 S3 制品桶<br/>版本、验收问题及发布指针"]
            ContextQueries["Athena 工作组<br/>sage-context"]
            Workbench --> Artifacts
            Workbench -->|"Playground 自然语言提问"| Agent
            Agent -->|"解析发布版本或预览草稿，读取业务数据"| Preview
            Preview -->|"Athena JDBC"| ContextQueries
        end

        Connector --> VocBench
        Connector --> RDF4J
        Connector --> Cube
        Connector --> Workbench
        Ontop -->|"Athena JDBC · sage-query"| Athena
        Workbench -->|"读取表结构"| Glue
        ContextQueries --> S3
        Lake -.->|"读取范围"| ContextQueries
        VocBench -.->|"审核后导出，由维护者发布"| Ontology
    end

    Operator -->|"SSM 端口转发"| Connector
    Relay -->|"HTTPS"| DeepSeek
```

- **正式问答**。计划员通过 SSM 隧道进入网页。AgentCore 检查工厂范围，调用固定 SPARQL 模板，计算补货缺口，按业务日期核对供应商资质，并引用 SOP。Ontop 用 OWL 和 R2RML 将 SPARQL 重写为 Athena SQL，查询 S3 源表。勾选模型选项后，私网转接服务才将问题文本发给 DeepSeek，接收组件识别结果。
- **本体治理**。VocBench 支持本体协作编辑、审核和导出。从 VocBench 指向 OWL 的虚线表示由维护者将获批版本发布到 Ontop。RDF4J 提供独立的 RDF 存储和 SHACL 校验，宁夏验证覆盖合规记录写入及两类反例拒绝。VocBench 的多角色审批流程需要初始化管理员后验收。
- **共享指标**。Cube 已用独立任务角色和 `sage-metrics` 工作组查询库存快照。宁夏实测得到华东缺口 40 件、缺料组件 1 个。Agent 与 BI 共用 Cube 指标接口属于下一阶段集成。现有 SAGE 问答经 Ontop 查询事实，并在 AgentCore 内计算补货缺口。

启用 Context 工作台时，Playground 和正式问答入口共用 AgentCore 的 WEB 端点。每次提问解析一次已发布版本，也可在工作台显式试问草稿。回答附带实际使用的版本，查询使用该版本的映射和工作组。

## 部署与访问

| CDK 栈 | 职责 |
| --- | --- |
| `SageData` | 创建 S3、Glue 示例库和 Athena 工作组。先装载并校验四张样例表。 |
| `SageRuntime` | 创建 VPC、SSM 连接器、Fargate 网页和 Ontop。先验收固定问答，然后按运行手册启用 AgentCore，依次验证 `preview` 与 `active`。 |
| `SageExtensions` | 用 `productionExtensions=true` 启用。复用 VPC 和 SSM 连接器，部署三个私网 Fargate 服务、加密 EFS 和指标工作组。部署后由表所有者授权 Cube 读取库存表。 |
| `SageContext` | 用 `contextWorkbench=true` 启用。经 SSM 访问独立工作台，绑定 Glue 表，上传本体和映射，在 Playground 验证后发布版本。 [操作手册](context-workbench.md) |

先按[宁夏运行手册](ningxia.md)完成基础部署和问答验收，再按[云上扩展运行手册](../../extensions/README.md)部署及验收扩展。浏览器入口均由 SSM 转发。运行下表命令后，保持相应终端会话开启。

CDK 将容器镜像发布到 ECR，服务日志进入 CloudWatch。Fargate、Ontop Portal 和扩展服务使用私网入口。部署时给 Ontop 与 Cube 配置独立的任务角色和 Lake Formation 授权，分别使用各自的 Athena 工作组。

| 服务 | 命令 | 浏览器入口 |
| --- | --- | --- |
| SAGE 问答 | `bash scripts/open-web.sh` | `http://127.0.0.1:8080/` |
| Ontop Portal（需启用） | `bash scripts/open-ontop.sh` | `http://127.0.0.1:8081/` |
| VocBench | `bash scripts/open-extension.sh vocbench` | `http://127.0.0.1:1979/vocbench3/` |
| RDF4J Workbench | `bash scripts/open-extension.sh rdf4j` | `http://127.0.0.1:18082/rdf4j-workbench/` |
| Cube Playground | `bash scripts/open-extension.sh cube` | `http://127.0.0.1:14000/` |
| Context 工作台 | `bash scripts/open-context.sh` | `http://127.0.0.1:8082/` |

## 仓库导航

| 位置 | 内容 |
| --- | --- |
| [宁夏运行手册](ningxia.md) | CDK 部署、数据装载、浏览器访问、验收和资源回收。 |
| [基础 CDK 栈](../../deploy/stacks.ts) | 数据湖与问答运行环境。 |
| [扩展 CDK 栈](../../deploy/extensions.ts) | VocBench、RDF4J 和 Cube 的私网部署。 |
| [Ontop](../../runtime/ontop/) | OWL、R2RML、镜像及 Athena JDBC 启动。 |
| [Agent](../../runtime/agent/) | 查询模板、SOP、浏览器 UI 及可选的 DeepSeek 意图识别。 |
| [云上扩展](../../extensions/README.md) | 通过可选 CDK 栈部署 VocBench、RDF4J 和 Cube Core，并经 SSM 验收。 |
| [Context 工作台](context-workbench.md) | 通过可选 CDK 栈配置 Glue 数据源、上传本体和映射，并在 Playground 验证和发布版本。 |

## 本地检查

需要 Node.js 22 或更新的受支持版本。

```bash
npm ci
npm test
npm run build
npx cdk --app 'npx tsx bin/sage.ts' synth SageData SageRuntime -c sessionAccess=true
```

测试使用合成查询结果。CDK synth 不会部署 AWS 资源。宁夏实测需要 AWS 中国区权限、可用的 Docker BuildKit 和 AWS CLI。第三方 Ontop 镜像及 Athena JDBC 驱动在构建时获取，其适用条款见各自上游。 [Ontop](https://ontop-vkg.org/) · [Athena JDBC](https://docs.aws.amazon.com/athena/latest/ug/jdbc-v2.html)


## 阶段与验收记录

| 阶段 | 记录 |
| --- | --- |
| T1 扩展验证 | [VocBench](../t1-vocbench.md) · [RDF4J](../t1-rdf4j.md) · [Cube](../t1-cube.md) |
| T2 企业身份与 API | [部署](t2-ningxia.md) · [契约](t2-contract.md) |
| T3 工作台 | [部署](t3-ningxia.md) · [界面](t3-ui.md) |
| T4 Glue 与 SOP | [部署](t4-ningxia.md) · [契约](t4-contract.md) |
| T5 本体治理 | [部署](t5-ningxia.md) · [契约](t5-contract.md) |
| T6 质量校验 | [部署](t6-ningxia.md) · [契约](t6-contract.md) |
| T7 共享指标 | [部署](t7-ningxia.md) · [契约](t7-contract.md) |
| T8 审计与发布 | [部署](t8-ningxia.md) · [契约](t8-contract.md) |
| T9 受控问答 | [部署](t9-ningxia.md) · [契约](t9-contract.md) |
| T10 交付演练 | [全新安装](t10-fresh.md) · [原地升级](t10-ningxia.md) · [恢复](t10-restore.md) · [运行控制](t10-controls.md) |
