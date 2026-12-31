# 本体

本体是语义模型的概念层：业务里有哪些“东西”（概念，例如订单、客户），它们有哪些属性（映射到表的列），彼此是什么关系（例如订单 → 客户，多对一）。概念和关系决定了问答能理解哪些说法，也决定了指标能按哪些维度拆分。

编辑者可以编辑；其他角色看到只读的关系图。

## 演示：补全关系后回答“谁在供货”

[观看演示视频（1 分钟）](https://youtu.be/lP2tpBoEurA)

在“供应链测试” Context（华东工厂）中，用同一个问题比较补充本体关系前后 Data Agent 的回答：

1. **初次查询**。问“一共有多少组件，哪些供应商供货的”。Agent 只查了供应商报价表，答出 1 个组件、2 家供应商，但给不出供应商名称；追问后说明名称只在供应商资质表中，需要按工厂、组件和供应商关联。
2. **补全本体**。在[AI 建议](#ai-建议)中描述这一缺口，模型提出两项修改：把 `supplier_name` 映射为供应商资质概念的属性，新增“物料清单与供应商资质按工厂和组件匹配”关系。两项校验通过后点“应用所选”，再提交、审核并发布新修订。
3. **复查结果**。再问同一个问题，Agent 按工厂、组件和供应商关联报价与资质记录，答出供应商 S-01、S-02，并引用《加急补货 SOP》中筛选备选供应商的条款。

## 本体怎样进入 Context

业务本体回答「有哪些业务概念，它们怎样关联」。Context 还为 Data Agent 提供可执行的指标口径、已验证查询、SOP 条款、数据范围和生效修订。一个补货 Context 可以从「哪些组件缺料」和「会影响哪些成品」两道能力问题开始，逐步补齐以下内容。

1. **定义业务范围和问题**。从实际要回答的问题确定概念、术语和关系。例如用「库存头寸」表示某工厂某快照下的组件库存，用「影响成品」连接库存与物料清单。
2. **将概念落到数据**。把概念绑定到已登记的 Glue 表，把属性绑定到列，为关系填写基数和关联列。再定义缺口件数、缺料组件种数等指标及其可用维度。可以从已挂载的数据源扫描生成草稿，也可以把已有本体导入草稿。 [语义模型](model.md)
3. **验证并发布**。通过能力问题检查术语和关系覆盖，再用带预期结果的标准问题检验实际回答。编辑者提交后，发布门禁运行数据规则和标准问题，由另一名审核者批准修订。 [质量](quality.md) · [发布](releases.md)
4. **供 Agent 使用**。`search_context` 按问题返回相关表列、JOIN 路径、指标、已验证查询和文档章节。能绑定到指标时用 `query_metric` 确定性地生成 SQL，其余问题可以生成 SQL 后用 `execute_sql` 受控执行。Playground 和外部 Agent 使用同一组 MCP 工具。 [数据 Agent 接入](agents.md)

## 概念与关系

### 关系图与列表

“关系图”视图把概念画成节点、关系画成带名称的连线；“列表”视图逐项列出。点击节点或连线选中它，右侧检查器显示详情。

![本体页：关系图中选中“供应商资质”，右侧检查器编辑名称、同义词和列映射](images/ontology.png)

### 检查器

- **概念**：名称、说明、同义词（例如“买家”）、主键列、标签列，以及属性到列的映射（新增、改映射、移除）。
- **关系**：名称、说明、同义词、起点与终点概念、基数（多对一、一对多、一对一）和关联列。

修改后点“应用”，一次应用写成草稿的一个新修订，并记入编辑历史。检查器中有未应用的修改时，不能切换选中项或导入，避免丢失输入。

### 工具栏

| 按钮 | 作用 |
| --- | --- |
| 新增概念 | 选择数据表，填写名称和主键 |
| 新增关系 | 从选中的概念出发，选择终点、基数和关联列 |
| 合并… | 把一个概念并入另一个：名称变为同义词，关系和引用改指向保留的概念 |
| 删除… | 删除概念或关系。概念有关系时需勾选“同时删除关系” |
| 撤销 / 重做 | 按步撤销或重做本体编辑 |

被编辑的内容自动标记为人工确认，扫描不会覆盖。删除或合并概念时，引用它的指标维度会自动改指向或去掉（有警告）；被指标的必带过滤条件引用时会阻止删除，避免指标口径被悄悄放宽。

### 编辑历史

列出每一步修改、操作人和时间，可以“撤销到此处”。草稿被扫描或整体保存后，历史重新开始。

## AI 建议

在“修改意图”中用一句话描述想要的修改，例如“把客户和会员合并”“补充订单与商品的关系”，点“生成建议”。模型提出一组修改，每项逐条校验并显示是否有效。勾选想要的项后点“应用所选”，作为一次修改写入草稿。

- 模型只收到概念层、表与列的名称和类型以及相关文档章节，不包含样例值和数据行。
- 草稿在建议生成后又被修改时，建议标为过期，需要“重新校验”后才能应用。
- 不想要的建议点“丢弃”。

## 能力问题覆盖

[能力问题](glossary.md#能力问题)是没有填写预期结果的[标准问题](quality.md#标准问题)，用来检查本体是否足以回答业务问题。本区显示覆盖率，以及每个问题能绑定到哪些概念、指标、已验证查询和文档章节，缺什么：

| 缺口 | 含义 |
| --- | --- |
| 缺概念 | 问题中的词找不到对应的概念、属性或同义词 |
| 缺关系 | 涉及的两张表之间没有关系路径 |
| 缺维度 | 找到了指标，但不能按问题中的维度拆分 |
| 缺指标 | 问的是“多少”“占比”之类，但没有对应的指标或已验证查询 |

点“交给 AI 建议”会把缺口描述成修改意图并直接生成建议。检查只做检索，不执行 SQL，也不调用模型；同义词缺失也会显示为“缺概念”。

## 导入本体

### W3C 标准与支持范围

SAGE 采用 **W3C RDF 1.1 Turtle** 作为本体交换格式，用标准 IRI 表达类、属性和关系。导入器读取 OWL 2、RDFS 和 SKOS 中以下声明。表列映射和分析用的关系基数由 SAGE 的 `urn:sage:vocab#` 词汇补充。

| 用途 | 当前支持 |
| --- | --- |
| 文件格式 | 导入和导出使用 Turtle（`.ttl`）。RDF/XML 文件可先用 Protégé 等工具另存为 Turtle。 [W3C RDF 1.1 Turtle](https://www.w3.org/TR/rdf11-turtle/) |
| 类、属性和关系 | 显式声明的 `owl:Class`、`owl:DatatypeProperty`、`owl:ObjectProperty` 分别导入为概念、属性和关系。属性的 `rdfs:domain` 确定所属概念，关系的 `rdfs:domain` 和 `rdfs:range` 确定起点和终点。导入器要求上述 OWL 类型，只有 `rdfs:Class` 的文件会被拒绝。 [W3C OWL 2](https://www.w3.org/TR/owl2-overview/) · [W3C RDF Schema](https://www.w3.org/TR/rdf-schema/) |
| 术语 | `rdfs:label`、`rdfs:comment` 提供名称和说明，也可使用 `skos:prefLabel`、`skos:definition`。多个 `skos:altLabel` 可作为问答检索的同义词。 [W3C SKOS](https://www.w3.org/TR/skos-reference/) |
| 数据映射 | `sage:mappedTo` 和 `sage:keyColumn` 绑定来源表和主键列，`sage:column` 绑定属性列，`sage:join` 和 `sage:cardinality` 定义关联列和基数。这些是 SAGE 扩展。 [SAGE 词汇定义](https://github.com/norrishuang/sage/blob/main/runtime/workbench/semantic/vocabulary.ttl) |

完整 OWL 公理推理、`owl:imports` 解析、类继承和限制公理的执行超出当前支持范围。现行查询使用已批准语义模型编译或校验 Athena SQL。R2RML 映射和 SHACL 校验属于早期部署流程，现行表列映射和质量门禁分别由 SAGE 映射及 [SQL 规则与标准问题](quality.md) 承担。

### 导入示例

下面的 Turtle 片段使用内置补货演示的来源 ID。它把「组件库存头寸」和「物料清单条目」映射到两个来源，并用工厂和组件编号定义关联。要看到新增结果，可以在挂载相同来源、已有草稿且尚未定义这些概念的测试 Context 中导入。内置演示模型已有这些人工定义，直接导入时它们会计入「保留人工内容」。自有 Context 可在「语义模型」中核对实际来源 ID 和列名。

```turtle
@prefix : <https://example.com/replenishment#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix sage: <urn:sage:vocab#> .

:InventoryPosition a owl:Class ;
    rdfs:label "组件库存头寸"@zh ;
    sage:mappedTo "inventory-snapshot" ;
    sage:keyColumn "inventory_snapshot_id" .

:componentId a owl:DatatypeProperty ;
    rdfs:domain :InventoryPosition ;
    sage:column "component_id" .

:BomEntry a owl:Class ;
    sage:mappedTo "bill-of-materials" ;
    sage:keyColumn "bom_entry_id" .

:usedInProduct a owl:ObjectProperty ;
    rdfs:domain :InventoryPosition ;
    rdfs:range :BomEntry ;
    sage:cardinality "one-to-many" ;
    sage:join [ sage:fromColumn "plant_id" ; sage:toColumn "plant_id" ],
              [ sage:fromColumn "component_id" ; sage:toColumn "component_id" ] .
```

### 导入结果

在已有草稿或生效修订的 Context 中打开「本体 → 导入本体」，上传 Turtle。已有本体可以只写标准声明，再根据导入结果中的「待补全映射」选择来源表、属性列和关联列。完成映射的元素会合入草稿并标记为导入来源。已有人工编辑的元素会保留，缺少有效映射的元素会列在报告中。草稿通过审核发布后才进入正式问答。 [发布门禁](releases.md#发布门禁)

## 导出

把生效修订或当前草稿导出为 Turtle，可以在 Protégé 等 RDF 工具中查看。导出包含支持的 OWL/RDFS 概念和关系，以及通过 `sage:` 词汇表达的数据表、映射、指标、已验证查询和文档引用。批准后的模型另外写入 RDF4J 的版本命名图。将导出的 Turtle 再导入时，工作台按本节的范围合并概念、属性和关系。
