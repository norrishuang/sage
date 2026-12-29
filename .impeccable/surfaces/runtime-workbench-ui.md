---
version: 1
slug: "runtime-workbench-ui"
primary_target: "runtime/workbench/ui"
related_targets: []
---

# Surface brief: SAGE Workbench (Context detail and governance flow first)

Scope: the whole Workbench UI (runtime/workbench/ui) as one replacement world; the Context detail page with its 概览 tab is the first surface, then the Context list, every Context tab, the Playground and 系统设置. Mode: Operate.
Audience: platform admins, Context editors and reviewers (long governance sessions) and business askers in the Playground, equally (PRODUCT.md).
Job: know at a glance where a Context stands (scan, draft, gate, review, live), what is modelled and what is missing, and what to do next; ask and trust an answer.
Constraints: vanilla DOM + one stylesheet, strict CSP (no external fonts, no inline style), Chinese copy, existing tests stay meaningful, desktop first; lemon yellow only for the one next action or gap; avoid generic SaaS look and AI-flashy effects.
Open decisions: none.

## Direction contract

THESIS: Each Context is a survey sheet (图幅). The page tells what has been surveyed (modelled tables, concepts, metrics), what is still blank, and the one place that needs work, refusing the category default of KPI cards on a white admin console.

OWN-WORLD: Ice-white drafting paper (#F3F7FA) with a frost second neutral (#E6EEF3) for rails; grey-blue linework (#5E7889 rules, #24384A ink and the top bar); hairline 1px rules, square-ish 4px corners, no soft card shadows. Lemon (#F3E14A) is a highlighter: the current governance step, the open gap, the focus ring. Numbers are tabular; codes are monospace only where they are code.

STORY: The editor opens 电商测试, reads the title block (版次 R8 草稿, 生效 R7, 指标 5, 覆盖 2 / 3 表), sees the flow stopped at 质量门禁 in yellow, sees on the coverage map that orders and customers are modelled and one question gap is open, opens the violated rule from the gate list, fixes and resubmits. A planner sees the same sheet read-only and goes to 试问.

FIRST VIEWPORT: 48px deep grey-blue top bar (SAGE mark, Context / Playground / 系统设置, identity and 维度取值 at right). 232px frost rail listing Contexts with revision and state. Main column: title block bordered in grey-blue with a right-hand cell strip (版次, 生效, 指标, 覆盖); tabs; a five-step flow strip; the coverage map (signature move: tables as surveyed regions on a faint coordinate grid, relationships as ink lines, unmodelled hatched, gaps in lemon). Right 344px column: 发布门禁 checklist with the primary action; destructive actions isolated below a dashed rule.

FORM: Assigned direction 测绘图幅, position 6 of the grounded list (测绘地形图 coverage sheet). seed:a3f2ca5332929f12. Raises: destructive isolation (console), continuous numbering R/运行 # (catalog sleeve), one 8px grid (Crouwel), weight-not-size rank in tables (timetable), same-scale revision comparison (botanical).

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
