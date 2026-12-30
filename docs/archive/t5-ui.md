# T5 本体工作台浏览器验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

本体模块地址为 `/ontologies`。选择业务域和工厂已关联的工作区后，地址为 `/ontologies/workspaces/EAST?domain=replenishment`。列表仍可查看生效制品。工作区、项目编辑、修订历史和摘要追溯可独立刷新，并支持浏览器前进和后退。

## 验收前置条件

- 需要部署 T5 工作台、后端和隔离 Semantic Turkey 服务，配置 `replenishment/EAST` 项目与独立编辑者、审核者身份。取得项目 Base IRI，用于准备合成本体文件。
- 需要一张已登记并通过 T4 扫描的 EAST 来源表。用数据负责人在「数据源」确认实际库、表、列名和最新修订。可用此前的库存夹具，也可使用 T5 专用的授权来源。
- 在中国区隔离验收环境为 `editor-east`、`reviewer-east`、`planner-east` 各启动一个入口。启动器使用固定合成身份，分别在不同的本机地址打开，适用于部署验收。

```sh
AWS_PROFILE=cn node scripts/open-t3.mjs editor-east --no-open
AWS_PROFILE=cn node scripts/open-t3.mjs reviewer-east --no-open
AWS_PROFILE=cn node scripts/open-t3.mjs planner-east --no-open
```

## 编辑、退回、重提和导出

1. 在编辑者页面选择「本体」和「华东工厂」。记下「项目上下文」显示的 VocBench 项目和修订。选择「本体文件」上传 UTF-8 `.ttl`，或在「文件格式」选择 OWL / RDF/XML 并上传 `.owl`。使用「导入本体」，核对「VocBench 变更差异」中出现来自项目的新增三元组。
2. 在「OWL 本体浏览」依次选「类」「属性」「关系」，用「搜索本体」按名称或 IRI 筛选。项目浏览显示 Semantic Turkey 可见资源，初次导入的待审变更以「VocBench 变更差异」为准。
3. 在「R2RML 映射与来源字段」输入独立的 R2RML Turtle。展开已授权来源表，勾选 Turtle 实际引用的列，再选择「保存 R2RML 与字段绑定」。验证保存后记录映射 SHA-256、来源修订及所选列。
4. 点击「提交当前变更」。在审核者页面打开同一工作区或刷新，核对状态「待审核」以及新增和删除三元组、待审 IRI 与 VocBench 作者。选择「退回修改」。空理由时确认表单阻止提交。录入具体理由后点击「确认审核决定」。
5. 回到编辑者页面刷新。在「审核记录」核对退回理由。重新导入修订过的文件，或选择「进入 VocBench 项目编辑」，在 SAGE 内输入「类 IRI」和可选父类并点击「保存编辑」。通过「返回工作区」查看待审变更，再次「提交当前变更」。审核者刷新后核对新的待审 IRI，再选择「批准」与「确认审核决定」。
6. 编辑者刷新并点击「导出固定版 OWL」。核对显示只读分片及 SHA-256。点击「再次导出固定版」，确认工作区修订、摘要和分片一致。点击「按摘要查询」，查看关联修订的审核决定、待审和批准历史 IRI 与映射修订，并通过「下载原始 OWL」保存原始字节。用 `shasum -a 256 <file.owl>` 对照页面摘要。点击「查看修订历史」，核对两轮审核记录。对比验收前后的生效制品或 Context 指针应保持一致，正式发布归 T8。

### 夹具内容

把 `https://example.invalid/sage/t5/ontology#` 换成获准项目的 IRI 前缀。本例含类、属性及类的关联。第一轮可使用 `SupplierQualificationDraft`，退回后改成 `SupplierQualification` 并重新导入。最终 OWL 应包含修订后的类。

```turtle
@prefix : <https://example.invalid/sage/t5/ontology#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .

:SupplierQualification a owl:Class ;
  rdfs:subClassOf :Qualification .
:Qualification a owl:Class .
:qualificationCode a owl:DatatypeProperty ;
  rdfs:domain :SupplierQualification .
```

以下 R2RML 结构绑定单表单列。把 `db.table` 和 `column_name` 分别替换为 T4 页面给出的授权来源和实际字段。保留 R2RML 中的 `{…}` 列模板语法，并选中替换后的同一列。

```turtle
@prefix rr: <http://www.w3.org/ns/r2rml#> .

<#Qualification> a rr:TriplesMap ;
  rr:logicalTable [ rr:tableName "db.table" ] ;
  rr:subjectMap [ rr:template "https://example.invalid/qualification/{column_name}" ] .
```

## 越权及窄屏检查

- 计划员默认进入 Playground，导航中没有本体与发布维护入口。直接访问已知工作区、编辑、历史及摘要链接应显示无权限。编辑者访问质量域或补货 SOUTH 工作区应显示无权限。
- 审核者可查看差异、历史与制品，只有待审时可选择审核决定。直接打开编辑链接应显示无权限。编辑者看不到审核按钮。具有双重授权的身份提交自身草稿后仍不能进行自审。
- 以 390 px 宽度检查工作区、差异与摘要页面。长 IRI 应折行，表单和按钮可点击。刷新项目编辑页保留域和工厂上下文，从编辑页返回工作区并检查授权没有变化。
- 在编辑者页与另一窗口同时打开相同修订，在一页成功保存后从另一页尝试写入。确认页面提示修订冲突，选择「加载最新修订」后显示已保存状态。写入响应不确定时，可在当前标签页保留原输入并点击「重试」。刷新后若修订未变化，在同一标签重新填写完全相同的输入或重选同一文件，工作台会沿用操作编号。若审核期间待审差异锁定，在「重试审核决定」重填原决定和理由。标签页只保留操作编号及摘要。
