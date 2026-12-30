# T1 VocBench 中国区验收

基线 `cb33c70`。区域 `cn-northwest-1`。VocBench 和 Semantic Turkey 镜像为 15.2.0。

## 2026-12-26 中国区实测

T1 验收通过。两个非管理员身份完成提交、退回、重新提交和批准。以批准后的封存分片为导出源，主分片随后推进，封存分片两次导出的 OWL 图及字节摘要一致。

| 验收点 | 观察结果 |
| --- | --- |
| 项目身份 | 三个会话各自调用 `Projects/getProjectInfo` 返回 200，确认项目 `sage-t1-vocbench`、OWL 模型、Base URI `https://example.invalid/sage/t1/vocbench/ontology`，History 和 Validation 均启用 |
| 独立身份和角色 | `Users/getUser` 返回独立的编辑者与审核者 IRI，两个用户的 `admin` 均为 `false`。项目绑定分别为 `ontologist` 和 `validator` |
| 退回 | 编辑者创建 `SupplierQualificationDraft`，待审差异有 2 条新增三元组。编辑者调用 `Validation/accept` 返回 403。审核者调用 `Validation/reject` 返回 200，待审列表清空 |
| 重新提交与批准 | 编辑者创建 `SupplierQualification`，生成新的待审 IRI。审核者批准返回 200，待审列表清空。History 按编辑者和审核者 IRI 过滤后找到唯一对应记录 |
| 封存 | `Versions/createVersionDumpUsingRepository` 返回 200，版本 `t1-review-1` 的分片和核心仓库均为 `version-t1-review-1`，`editable=false`。服务端封存时间 `2026-12-26T13:17:48.486Z` |
| 导出与复核 | `Export/export` 显式带 `ctx_project=sage-t1-vocbench&ctx_shard=version-t1-review-1`，仅导出 Base URI 对应图，格式为 RDF/XML。两次返回 200，均为 840 字节和 3 条三元组。获批类存在，退回类缺席。封存后又提交和批准 `PostSealCheck`，该类仅出现在主分片导出中 |
| SHA-256 | `340245ab353404ae942fe9c21209089358c72bfb1b5590349bf7dcf0d037f879` |

编辑者 IRI 为 `http://semanticturkey.uniroma2.it/users/sage-t1-editor@example.invalid`，审核者 IRI 为 `http://semanticturkey.uniroma2.it/users/sage-t1-reviewer@example.invalid`。

| 提交标识（均为 Base URI 加下列后缀） | UTC 时间 |
| --- | --- |
| 首次待审 `/metadata9f414129-5312-42dd-b7d2-63988fb62ee3` | 提交 `13:17:43.681Z`，退回观察时间 `13:17:45.446Z` |
| 修订待审 `/metadataea8d735d-115e-4fc7-ad9b-8198acb5537b` | 提交 `13:17:45.704Z` |
| 批准历史 `/metadatadd967274-b405-4e0f-80ea-fd235313843d` | 提交历史结束时间 `13:17:46.623Z` |

待审条目的 `commentAllowed=false`。工作台应自行保存退回决定和评语，将待审 IRI、批准后新增的 History IRI、审核者及封存版本绑定到发布清单。复核已有制品时比较原始字节和清单摘要。比较从同一版本重新序列化的 OWL 时也检查 RDF 图。

### 环境预检

| 检查 | 共享实例 21979 | 隔离实例 31979 |
| --- | --- | --- |
| `GET /vocbench3/` | 200 | 200 |
| `GET Users/getUser` | 200，结果为空对象 | 200，结果为空对象 |
| `GET Projects/listProjects?consumer=SYSTEM` | 401 | 401 |
| `GET Users/listUsers` | 401 | 401 |
| 浏览器 | `#/Registration/1`，提示无注册用户 | `#/Registration/1`，提示无注册用户 |

隔离栈 `SageT1VocBench-75352cd6` 创建了一个私网 Fargate 任务。它运行共享服务同一镜像，使用任务本地数据目录。它复用集群、私有子网、安全组和镜像拉取执行角色。任务定义中没有共享 EFS 挂载和应用任务角色，服务没有 Cloud Map 注册。共享实例只接收了匿名读请求，未提交首次管理员表单。检查本机 Orca 标签页和 1979 端口时未发现既有 VocBench 会话或监听器。

直接用 `cn` 调用 CloudFormation `CreateChangeSet` 返回 `iam:PassRole` 拒绝。用项目现有 CDK 部署角色提交同一模板后，隔离任务到达 `RUNNING` 并接受 SSM 转发。服务启动初期 `Users/getUser` 曾返回 500。重试后返回 200，页面进入首次注册。

已加载 AWS Toolkit 的 `aws-secrets-manager` 技能。官方 `asm-exec` 对未创建的专用探测引用返回 AWS MCP HTTP 401，本机无 Secrets Manager Agent。用户明确批准本次隔离测试在单个进程内随机生成并使用一次性合成口令和内存会话。测试未使用 AWS Secret，口令和 Cookie 未进入输出、文件或命令参数。

### 重放匿名预检

在不同终端运行转发命令。隔离栈名应与对应批次一致。

```bash
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 bash scripts/open-extension.sh vocbench 21979
```

```bash
export VOCBENCH_T1_STACK=SageT1VocBench-your-run
bash extensions/vocbench/t1-isolation.sh deploy
bash extensions/vocbench/t1-isolation.sh tunnel 31979
```

```bash
python3 extensions/vocbench/t1_check.py probe 21979
python3 extensions/vocbench/t1_check.py probe 31979
```

预检只发匿名请求。首次注册状态通过浏览器确认。初始化完成后，匿名 `getUser` 的返回值可能变化，不能据此判断账号或项目授权。转发中断、启动后持续 500、匿名项目或用户列表可读取，均应停止验收并记录状态。

## 重放已认证流程

仅用上面的隔离栈脚本建立专用隧道，并确认该新实例仍显示首次注册。合成口令的内存例外需适用于该次运行。共享端口只用于匿名预检。

```bash
export VOCBENCH_T1_STACK=SageT1VocBench-your-run
uv run --no-project --with 'rdflib==7.5.0' python -B extensions/vocbench/t1-workflow.py \
  --isolation-stack "$VOCBENCH_T1_STACK" --isolated-port 31979
```

脚本以同一 Python 进程内三个独立的 CookieJar 模拟会话，输出脱敏 JSON Lines。管理员注册账号、建立数据集和项目、配置角色及封存，编辑与审批均由两个专用角色完成。以下是实测的 API 行为。

- `MetadataRegistry/createDatasetAbstraction` 来自 `st-metadata-registry-services`。新项目通过 `Projects/createProject` 的 `mdrRegistration` 指向数据集。未关联的数据集项目尝试封存时返回 `IllegalArgumentException`。
- 管理员用 `Projects/accessProject` 打开项目。两个项目角色直接通过 `Projects/getProjectInfo` 确认访问，编辑者调用 `Projects/accessProject` 返回 403。
- `Validation/getCommits` 要传 `timeUpperBound`。审批脚本需同时检查 HTTP 状态和 `stresponse` 中的错误类型。实测缺参数和错误配置都可能以 HTTP 200 包装异常。
- 先存项目级 native repository configuration，再用 `Settings/storeSettings` 显式写入 `selectedRepositoryConfigurations`。省略后者时，封存接口在配置访问检查中返回 `NullPointerException`。
- 以 `Versions/createVersionDumpUsingRepository` 返回的 `shardName` 作为 `ctx_shard`。持久化产品制品时，保存原始导出字节以及批准记录、版本、仓库和 SHA-256。封存或自动导出不可用时，按交付计划评审维护者上传已批准快照及审批记录的替代交互。

对已另行保存的 RDF/XML 制品复核摘要和验收类。

```bash
uv run --no-project --with 'rdflib==7.5.0' python extensions/vocbench/t1_check.py \
  verify-export ./t1-review-1.owl --base-iri https://example.invalid/sage/t1/vocbench/ontology
# 复核时追加 --expected-sha256 并传入候选清单记录的值。
```

若两个会话指向同一用户、编辑者可批准、提交或决定无法关联、退回类进入制品、导出来自活动主分片、封存图随后发生变化，或原制品的摘要不符，则验收失败。上游文档说明了 staging、退回与封存工作流。 [History and Validation](https://vocbench.uniroma2.it/doc/user/history_and_validation.jsf) · [Versioning](https://vocbench.uniroma2.it/doc/user/versioning.jsf)

## 清理

三个合成会话均退出，专用标签页及本次 21979、31979、31980 的转发已关闭。AWS 于 `2026-12-26T13:20:46.950Z` 确认隔离栈 `DELETE_COMPLETE`，其 Fargate 任务已停止，服务已从集群列表消失，任务定义为 `INACTIVE`。共享服务复测仍为 1 个运行中任务、同一任务定义版本，匿名预检结果与开测前一致。销毁命令如下。

```bash
export VOCBENCH_T1_STACK=SageT1VocBench-75352cd6
bash extensions/vocbench/t1-isolation.sh destroy
```
