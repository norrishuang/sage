# SAGE T5 宁夏部署与验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

验收基线 `41fd822`。使用 `cn` 和 `cn-northwest-1`。本体工作区为补货域 EAST，使用私有项目 `sage-t5-replenishment-east`。运行时为 VocBench / Semantic Turkey 15.2.0。

## 隔离与身份

- `SageT5VocBench` 复用宁夏 Fargate 集群和私有子网，固定已部署的 15.2.0 镜像摘要。服务通过私有 DNS、专用安全组和加密 EFS 提供持久化。EFS IAM 授权限定到专用挂载点，启用传输加密。单任务运行，替换时先停止旧任务。
- `SageT5Credentials` 为编辑、审核、封存和引导管理员分别生成独立口令，并创建启用版本控制、阻止公开访问的制品桶。应用任务角色对前三项 Secret ARN 有读取权限，仅在制品桶 `t5/*` 允许读写。单次引导任务拥有引导 Secret 的读取权限。
- CDK 只传递 Secret ARN。容器内启动器用独立的随机 SSRF token 在任务回环接口启动官方 Secrets Manager Agent，构造 `{{resolve:secretsmanager:...:SecretString:password}}` 并由官方 `asm-exec` 解析。应用与浏览器不直接访问 Agent，密码不写入镜像、任务元数据、日志或本机文件。[AWS Toolkit 技能](https://raw.githubusercontent.com/aws/agent-toolkit-for-aws/554ab0a7d67c5f12181c09873c1cf19afa3b270a/plugins/aws-core/skills/aws-secrets-manager/SKILL.md)
- 浏览器经现有 SSM 启动器和隔离 SAGE OIDC 验收身份访问工作台。在工作台编辑页操作实时 Semantic Turkey 项目。引导管理员与实际审核身份分离。

## 部署顺序

以下命令在仓库根目录执行。使用可从 Ningxia ECR 发布 amd64 容器的 Docker BuildKit。

```bash
bash scripts/t5-ningxia.sh credentials-diff --no-change-set
bash scripts/t5-ningxia.sh credentials-deploy
bash scripts/t5-ningxia.sh vocbench-diff --no-change-set
bash scripts/t5-ningxia.sh vocbench-deploy
bash scripts/t5-ningxia.sh vocbench-probe
bash scripts/t5-ningxia.sh bootstrap-run new-instance
bash scripts/t5-ningxia.sh domains-diff --no-change-set
bash scripts/t5-ningxia.sh domains-deploy
```

确认匿名预检指向新建的 T5 私网服务，首次注册仅用 `new-instance`。已经注册管理员时用 `bootstrap-run reconcile` 完成幂等引导，或用 `open-only` 重新打开已配置项目。引导任务退出后自动结束。Domains 部署需要 backend、adapter、ui 三个待部署标记。

## 浏览器与 AWS 复核

分别启动两个 Orca 本体页面，使用 `--no-open` 时将启动器给出的本机 URL 放入两张标签页，并在 URL 后打开 `/ontologies/workspaces/EAST?domain=replenishment`。

```bash
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 node scripts/open-t3.mjs editor-east
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 node scripts/open-t3.mjs reviewer-east
node scripts/t5-browser.mjs
node scripts/t4-browser.mjs restored
node scripts/t5-browser.mjs --preview-regression
bash scripts/open-context.sh 41882
```

验收脚本从 T4 已登记且可读的 `sage_t4_replenishment.inventory` 读取来源修订。它使用独立合成 IRI，检查实际 Turtle 待审、退回理由、OWL 修正和受控编辑、R2RML 列关联及新修订、独立用户批准、同一封存分片导出、相同摘要和单条导出记录、摘要反查与发布清单一致性。启动前应处理残留的待审或正在执行的工作区操作。脚本结束后保留隔离制品和审核历史，关闭脚本创建的浏览器标签和 SSM 转发。旧 Context 从 `GET /api/versions` 仅读取 `published` 进行前后比较。

## 实际证据

2026-12-26 CST，`SageT5VocBench`、`SageT5Credentials` 和 `SageT5Bootstrap` 完成创建。隔离服务匿名访问页面与 `Users/getUser` 分别返回 200，列项目和列用户分别返回 401。AWS S3 返回制品桶版本控制为 `Enabled`。任务内官方 `asm-exec` 通过 SMA 成功解析，单次引导任务记录 `initialize → accounts → projects → identity-check → ready`，退出码 0。编辑者、审核者和封存身份分别通过了该隔离项目的访问检查。

| 宁夏真实流程 | 云端请求 ID |
| --- | --- |
| 计划员、跨域访问和审核者写入均被拒绝 | `1b69ae95-b1e6-44e6-bfaf-93b77ebf9795`、`bb7edf06-fe98-4a25-9ef3-cad8e8604c2c`、`6ff35aca-cc1a-49d0-a227-4e54aa7c7455` |
| 审核者看到首次 Turtle 待审差异，编辑者的批准尝试返回 403 | `9d682628-4a2d-47cf-b4b4-82b362b4e0fb`、`8e808eba-0a97-48e9-bab4-39817ba09793` |
| 独立审核者附理由退回并保存修订 4 | `047deb41-60d7-410e-9c04-ef875422ab6c` |
| OWL 导入及受控编辑形成两条实际待审差异，映射更新至修订 7 | `e8cf5a48-a36d-47a0-87be-ba4fac34f361`、`8a10f5fe-4567-465b-8a97-e3d8680739ec` |
| 独立审核者批准修订 9 并封存 | `0a6efb38-de75-4d6f-b1e9-5b6293b28e37` |
| T4 可读 Glue 列和历史 SOP 的 UTF-8 文本摘要 | `c967672b-1432-42cd-a8dc-0debf8609c83`、`9cd15e73-222f-406f-a96b-28c41d7c84f5` |
| T3 两个计划员的正式问答，以及编辑者的草稿 0 件、生效 40 件对照 | `31017d48-1c00-4b81-9a1d-1670bb3523cf`、`92cf4238-1d33-4366-8db3-e109f155d090`、`f7b8649f-20b6-40f4-9c97-bf7de07500ed`、`95998340-f19a-4644-907b-90b6e657c2cf` |

T4 浏览器确认当前列 `net_demand_7d_units` 可读。T3 原正式本体制品详情仍可访问。T2 API 42 项实测全部通过。

首次导出请求 `186be8b2-e2a3-4961-9346-f1c536c34ace` 返回 503。Semantic Turkey 日志确认 `HttpMediaTypeNotAcceptableException`。二进制请求改用 `Accept: */*`，继续校验响应媒体类型和 OWL XML，并按审批记录限定项目、只读分片与仓库。首次失败请求的随机操作号仅存在于已关闭的浏览器页面，服务没有写入该操作回执。恢复脚本为获批但未导出的修订使用固定标识，并按相同请求重放。

```bash
node scripts/t5-browser.mjs --resume-export 9
```

恢复操作 `t5-acceptance-resume-rev9` 于 15:54 UTC 新建导出修订 10。相同编号和请求体重放、不同操作编号重复请求，以及浏览器的「再次导出固定版」均返回同一修订及摘要。历史仅有一条导出记录。S3 版本列表确认 1 个对象版本、0 个删除标记、1448 字节。

| 复核项 | 实测值 |
| --- | --- |
| 固定分片及核心仓库 | `version-sage-t5-50196a7a7656b6de68905fb03ba422550256e827` |
| 原始 OWL SHA-256 | `3503db814cf1746640d5896891192cf789759ac915f42e59bd10f7180db8cd18` |
| 审批和映射 | 2 条实际批准历史，映射修订 7，Turtle SHA-256 `6e5724ddfc637e738f95dabe8e2b3ebadfed2eaefcbf35395d79b15095734a2b` |
| 导出、原请求重放、浏览器重复导出 | `07cd741d-aacc-476e-8a15-cc39896876df`、`c3b2125a-21c5-4b9c-b5dd-e86573609567`、`f433c7be-8140-41da-a4b1-ec0a2222783e` |
| 摘要反查及获批图浏览 | `8170366b-7ad3-4223-b460-8579e0747695`、`e8ac3a94-8641-4712-9518-e1ad67136d7d` |
| 生效发布 | Domains 清单仍为 `replenishment-2026-12-26.1`，旧 Context 发布指针前后均为 `14bbf352-57ff-4693-96b3-72998613b45d` |

浏览器通过摘要打开制品和映射归档，在历史看到原退回原因。导出的 OWL 含本次批准的类，退回类缺席。获批属性和关系可从工作区查询。可用 [scripts/t5-audit.mjs](../../scripts/t5-audit.mjs) 将验收 JSONL 里的请求 ID 与宁夏 CloudWatch 审计对应。

最终 VocBench 与 Domains 各保留一个私网任务，ECS 滚动部署均为 `COMPLETED`。Domains 健康检查为 `HEALTHY`，运行镜像摘要为 `sha256:306bb35c19c3fb832a732463ad6b766a13291c30a435149c92b70e04a56ad49d`。本轮引导任务已停止，验收标签和专用 SSM 转发已关闭，验收结束时 SSM 活动会话为 0。隔离工作区、项目、EFS、Secret 和 S3 制品留存，原共享管理员与正式业务数据未作变更。
