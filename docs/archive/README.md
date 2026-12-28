# SAGE 开发归档

这里保存原型、阶段设计、部署复现命令和验收证据。按各文档标注的阶段理解当时的架构和操作。文中的源码路径以提交 `5108d15` 为准，之后 `runtime/domains` 改为 `runtime/workbench` 并按模块分目录，`deploy/t*-*.ts` 按职责重命名，对照见[开发指南](../development.md#模块对照)。现行操作见[生产部署手册](../production.md)及 [Context 与 MCP 指南](../context.md)。

- 早期架构和部署。[原开发说明](development.md) · [宁夏手册](ningxia.md) · [阶段 IAM 策略](operator-iam.md) · [SageContext 工作台](context-workbench.md) · [云上扩展](extensions.md)
- 需求和交付基线。[产品需求](workbench-requirements.md) · [设计稿](workbench-design.md) · [开发与验收计划](workbench-delivery.md)

| 阶段 | 归档材料 |
| --- | --- |
| T1 扩展验证 | [VocBench](t1-vocbench.md) · [RDF4J](t1-rdf4j.md) · [Cube](t1-cube.md) |
| T2 企业身份与 API | [部署验收](t2-ningxia.md) · [接口契约](t2-contract.md) |
| T3 工作台 | [部署验收](t3-ningxia.md) · [界面](t3-ui.md) |
| T4 Glue 与 SOP | [部署验收](t4-ningxia.md) · [接口契约](t4-contract.md) · [界面](t4-ui.md) |
| T5 本体治理 | [部署验收](t5-ningxia.md) · [接口契约](t5-contract.md) · [界面](t5-ui.md) |
| T6 质量校验 | [部署验收](t6-ningxia.md) · [接口契约](t6-contract.md) · [界面](t6-ui.md) |
| T7 共享指标 | [部署验收](t7-ningxia.md) · [接口契约](t7-contract.md) · [界面](t7-ui.md) |
| T8 审计与发布 | [部署验收](t8-ningxia.md) · [接口契约](t8-contract.md) · [界面](t8-ui.md) |
| T9 受控问答 | [部署验收](t9-ningxia.md) · [接口契约](t9-contract.md) · [Agent 协议](t9-agent.md) · [界面](t9-ui.md) |
| T10 交付演练 | [全新安装](t10-fresh.md) · [原地升级](t10-ningxia.md) · [恢复](t10-restore.md) · [运行控制](t10-controls.md) |

T1 的三份扩展验收记录保留原路径，供仓库中的发布清单及草稿清单引用。

各阶段的 CDK 入口（`bin/sage.ts`、`bin/fresh.ts`、`bin/domains.ts`、`bin/t5.ts`、`bin/t7.ts`、`bin/t10-*.ts`）、`deploy/context.ts`、`deploy/t10-restore*`、`runtime/context` 工作台和 `scripts/` 下的阶段脚本在提交 `56f24b6` 之后移出仓库，现行代码只保留 `bin/production.ts` 及其依赖。复现文中的命令时，先检出该提交，例如 `git worktree add ../sage-stages 56f24b6`，或用 `git show 56f24b6:scripts/t10-fresh.sh` 查看单个文件。原 `extensions/README.md` 移至[云上扩展](extensions.md)。
