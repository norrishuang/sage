# T1 · RDF4J SHACL HTTP 验证

2026-12-26 在亚马逊云科技中国区 `cn-northwest-1` 的 `SageExtensions` 验证。请求经 `SageRuntime` 的 SSM 连接器到达 `rdf4j.extensions.sage.internal:8080`。云端 `GET /rdf4j-server/protocol` 返回 HTTP 200 和协议版本 `12`。[基线 `cb33c70` 的 Dockerfile](../../extensions/rdf4j/Dockerfile)固定 RDF4J Server/Workbench 5.3.2。

## 复现

在项目根目录用现有 `cn` profile 开启 SSM 隧道，保留该终端。示例使用独立本机端口 `28082`。

```bash
AWS_PROFILE=cn AWS_REGION=cn-northwest-1 bash scripts/open-extension.sh rdf4j 28082
```

在另一个终端运行 Node.js 22+ 脚本。脚本使用合成的 `SupplierQualification` 数据，为每次运行创建独立的 `sage-t1-shacl-<UUID>` 仓库，启用 `ShaclSail` 并装载项目本体及 SHACL。默认使用非持久化 `MemoryStore`，以便稳定清理验收数据。需要重放 `NativeStore` 结果时，在 URL 后加 `native`。结束后在第一个终端按 `Ctrl+C` 关闭隧道。

```bash
node extensions/rdf4j/t1-shacl.mjs http://127.0.0.1:28082/rdf4j-server/
```

## HTTP 接口与实测结果

相对于 `/rdf4j-server/repositories/<isolated-id>`，合规数据写入 `POST /statements`。两个无效样例各用独立事务。`POST /transactions` 返回 HTTP 201 和 `Location`，`PUT <Location>?action=ADD` 返回 HTTP 200，`PUT <Location>?action=COMMIT` 返回 HTTP 409。校验在提交时生效。

两份 409 响应的 `Content-Type` 都是 `application/shacl-validation-report+rdf+json`。用 RDF/JSON 图中的 `sh:ValidationReport` 找到 `sh:conforms=false`，沿 `sh:result` 读取每条 `sh:ValidationResult`。`sh:focusNode` 提供对象 IRI，`sh:resultPath` 提供字段 IRI，`sh:sourceConstraintComponent` 提供规则。沿 `sh:sourceShape` 可从报告内的形状读取 `sh:minCount` 或 `sh:lessThanOrEquals` 参数。形状空白节点标识在当前响应内解析。

下表中的对象 IRI 前缀为 `https://example.org/data/qualification/`，字段 IRI 前缀为 `https://example.org/ontology/replenishment#`，规则 IRI 前缀为 `http://www.w3.org/ns/shacl#`。

| 时间（UTC） | 样例 | HTTP | 对象 | 字段 | 规则及参数 |
| --- | --- | --- | --- | --- | --- |
| 13:08:22 | `valid.ttl` | 204 | `QF-001` | `validFrom=2026-06-01`，`validTo=2026-06-30` | 合规写入 |
| 13:08:23 | `missing-end.ttl` | 409 | `QF-MISSING-END` | `validTo` | `MinCountConstraintComponent`，`minCount=1` |
| 13:08:24 | `reversed-dates.ttl` | 409 | `QF-REVERSED` | `validFrom` | `LessThanOrEqualsConstraintComponent`，比较字段 `validTo` |

表中证据来自 `MemoryStore` 仓库 `sage-t1-shacl-f2f2a2c6-c39d-4d2c-aa22-6d5e74cc4187`。`NativeStore` 仓库 `sage-t1-shacl-8816c3fb-a64d-4920-ac0e-c68ac2b44567` 在 13:06:41 至 13:06:44 UTC 给出了相同的响应和校验结果。两个仓库的两次 `DELETE <Location>` 显式回滚均返回 204。每次回滚后 SPARQL 查询均只读到 `QF-001` 及以上两个 `xsd:date` 日期，对刚回滚的对象执行 SPARQL `ASK` 均为 `false`。仓库 `/size` 始终是 120 条语句（含本体和形状）。脚本输出 UTC 时间、仓库 ID、样例及报告字段。

## 失败条件与清理

- 隧道或请求超时、意外状态码、报告媒体类型不符、RDF/JSON 无法解析、报告或规则字段和预期不符，都会使脚本退出非零。应用集成可将可解析的 SHACL 409 转成资质问题，其余响应按接口错误处理。
- 两次显式回滚都需返回 204。只要回滚后资质记录、日期或语句数偏离基线，或还能查到被拒对象，验收即失败。
- 实测 NativeStore 仓库刚退出使用时，EFS 可能因 `.nfs` 临时文件返回删除 HTTP 500，此时 `/size` 已能返回 404。脚本只对当前仓库的这一已识别错误每 5 秒重试，最长等待 60 秒。删除后再次查 `/size` 确认 404。手动恢复时用输出中的完整 `sage-t1-shacl-<UUID>` 向 `/rdf4j-server/repositories/<id>` 重试 `DELETE`，再检查 `/size`，以删除成功和 404 为准。

`MemoryStore` 证据仓库于 13:08:26 UTC 删除成功，`DELETE` 返回 204，随后 `/size` 返回 404。四个 `NativeStore` 仓库中有三个在 HTTP 重试后返回删除 204。13:09:45 UTC 复查时，剩下的证据仓库 `sage-t1-shacl-8816c3fb-a64d-4920-ac0e-c68ac2b44567` 的 `/size` 返回 404，仓库列表中无本次仓库，但该仓库的删除仍因 EFS `.nfs` 文件返回 500，文件级清理待确认。最后，本机 `28082` 已停止监听，SSM 历史状态为 `Terminated`。

13:11:17 UTC，经新的中国区 SSM 隧道，仅对上述完整仓库 ID 重试了一次 HTTP `DELETE`。返回 HTTP 500，响应仍指出该目录下的 EFS `.nfs` 文件无法删除，随后 `/size` 返回 404。截至此次复核，API 中的仓库已移除，文件级清理仍被阻塞。复核后本机 `28082` 已关闭，此次 SSM 会话状态为 `Terminated`。
