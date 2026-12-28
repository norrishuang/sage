# SAGE 工作台前端

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

SageDomains 镜像同时提供工作台和 T2 API。相同容器使用 8080 端口，仍由私网接入层访问。页面外壳和固定的 `/sage-ui/` 静态资源可匿名读取，内容由浏览器同源请求获准的 `/v1/*` 接口加载。接入层负责给 API 请求安全附加有效会话。工作台以 `GET /v1/me` 返回的业务域和角色授权生成导航，服务端继续检查每个请求的角色、域、工厂和清单范围。

## 地址

| 页面 | 地址 | T2 可查看内容 |
| --- | --- | --- |
| Playground | `/playground` | 已生效口径的试问、澄清、返回数字与工具依据 |
| 数据源 | `/sources` · `/sources/stock?domain=replenishment` | Glue 表和字段、SOP 制品位置和条款编号 |
| 本体 | `/ontologies` · `/ontologies/ontology?domain=replenishment` · `/ontologies/mapping?domain=replenishment` | 本体、映射及 VocBench 历史证据 |
| 指标 | `/metrics` · `/metrics/cube-replenishment-summary?domain=replenishment` | Cube 模型引用及样例指标口径 |
| 校验 | `/validation` | 已生效清单的校验结果、覆盖范围与报告引用 |
| 发布 | `/releases` · `/releases/replenishment-2026-12-26.1?domain=replenishment` · `/releases/replenishment-draft?domain=replenishment` | 生效清单、候选修订、摘要变化和审批证据 |
| 草稿预览 | `/releases/replenishment-draft/preview?domain=replenishment` | 编辑者和管理员可试问，并对照同工厂、同快照的生效口径 |

根地址为有问答权限的身份打开 Playground，为仅具备治理权限的身份打开其获准的发布页或数据源页。旧 `/#playground`、`/#source`、`/#artifacts` 和模块同名锚点在浏览器中转换为对应的路径。治理页可按业务域筛选，详情链接保留域。直接进入不带域的详情时，若存在同名记录，页面列出当前身份可查看的业务域。

标记为「合成样例」的内容来自 T2 的合成快照与清单。数据源扫描状态、本体编辑、指标模型更新、校验执行和审批发布操作由后续工单接入。T2 返回制品引用和工具依据，未返回独立的 SOP 问答引用、完整术语关系图与校验违规明细。工作台展示本次请求实际获得的证据。

## 构建与验收

```sh
npm --prefix runtime/domains test
docker build -t sage-domains runtime/domains
```

部署沿用 [T2 宁夏部署和验收](t2-ningxia.md) 的 SageDomains 镜像路径与 KMS 合成身份。浏览器使用固定身份的同源联调入口。以计划员验证首页、指标详情、直接访问治理路由的权限提示，确认只出现业务消费功能。以编辑者验证草稿与生效口径分别为 0 件和 40 件、证据可以展开。以审核者、发布者验证发布和校验入口，以数据负责人验证数据源入口。每个模块测试直达、刷新与浏览器回退。

问答控件为「业务问题」「发送问题」「查看依据」及故障态的「重试」。示例「华东组件 A 补货缺口是多少？」可分别验证草稿和正式口径，将组件换成 Z 可验证无记录。多工厂授权下可用未注明工厂的补货问题验证业务范围澄清。
