# SAGE · Semantic Agent Grounding Engine

SAGE 是给 Agent 做语义 grounding 的引擎。Sage 也有“智者”之意。SAGE 使用业务本体定位事实，用可追溯的数据记录和规程条款支撑回答。

本仓库是 AWS Ontology 白皮书路线 C 的实现。S3、Glue Data Catalog、Athena、开源 Ontop 和自建 Agent 部署在 AWS 中国区，默认目标为宁夏。模型推理可由外部 DeepSeek API 提供，首轮固定问答无需模型。支持通过 CDK 将问答执行部署到 AWS 中国区的 AgentCore Runtime。当前版本面向补货合成数据和受限的单工厂演示入口。

## 仓库导航

| 位置 | 内容 |
| --- | --- |
| [宁夏运行手册](docs/ningxia.md) | CDK 部署、数据装载、浏览器访问、验收和资源回收。 |
| [CDK](deploy/stacks.ts) | 数据栈和运行栈。 |
| [Ontop](runtime/ontop/) | OWL、R2RML、镜像及 Athena JDBC 启动。 |
| [Agent](runtime/agent/) | 查询模板、SOP、浏览器 UI 及可选的 DeepSeek 意图识别。 |

## 本地检查

需要 Node.js 22 或更新的受支持版本。

```bash
npm ci
npm test
npm run build
npm run synth -- -c sessionAccess=true
```

测试使用合成查询结果。CDK synth 不会部署 AWS 资源。宁夏实测需要 AWS 中国区权限、可用的 Docker BuildKit 和 AWS CLI。第三方 Ontop 镜像及 Athena JDBC 驱动在构建时获取，其适用条款见各自上游。 [Ontop](https://ontop-vkg.org/) · [Athena JDBC](https://docs.aws.amazon.com/athena/latest/ug/jdbc-v2.html)
