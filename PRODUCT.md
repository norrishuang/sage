# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two groups matter equally (confirmed):

- **People who build and govern Contexts.** Platform administrators attach Glue databases and manage access. Context editors scan sources, refine the semantic model, ontology, metrics, business rules and standard questions. Reviewers approve revisions behind the release gate. They work in long, careful sessions: comparing revisions, reading validation errors, fixing a draft, resubmitting.
- **Business users who ask questions.** Planners and analysts use the Playground to ask questions in Chinese about a Context they are permitted to see (for example 华北区 GMV, 缺料件数). They need a correct number, the evidence behind it, and confidence that they only see their permitted rows.

Data agents also consume Contexts over MCP; they do not use the UI, but the UI must make what agents receive legible to humans.

## Product Purpose

SAGE is an Amazon Web Services China alternative to the Context Ontology Accelerator. It connects to a customer's own Athena and Glue, turns tables and documents into a reviewed semantic model (concepts, relationships, metrics, verified queries, SOP sections, business rules, standard questions), and serves that context to data agents over MCP with SQL executed under Lake Formation permissions per user group. Success: an organisation can onboard a business domain as a Context without redeploying, and every answer is correct, governed and explainable.

## Positioning

Ontology-centric context built automatically (scan plus LLM) and governed lightly: drafts, independent review, a release gate of business rules and standard questions, deterministic metric compilation, and Lake Formation row-level permissions per user. It runs entirely in Amazon Web Services China regions on the customer's own data.

## Operating Context

- Desktop browsers on office machines; wide screens are the norm (confirmed). Mobile layouts are not a goal.
- Reached on a private network, often through an SSM tunnel to an internal ALB.
- Users switch between the Context list, a Context's tabs (概览、数据源、文档、语义模型、本体、质量、发布、访问控制、试问、设置) and the Playground.
- Typical artefacts: Glue tables, SOP and glossary documents, Turtle ontology files, compiled SQL, Athena execution IDs.

## Capabilities and Constraints

- Stack: vanilla ES modules and DOM (`runtime/workbench/ui`, helpers `el()` in `ui/parts.mjs` / `ui/views.mjs`), one stylesheet `ui/style.css`, no build step, served by the Workbench with UI tests on a fake DOM (`test-support/fake-dom.mjs`). Redesign must keep this stack and keep existing tests meaningful.
- Strict CSP: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'` and no `font-src`. No external fonts, CDNs or inline styles; any bundled font would need a CSP change and must ship in the image.
- User-facing copy is Simplified Chinese. Terminology: Context, 行级权限维度, 维度取值, 权限列, 草稿, 修订, 发布门禁, 标准问题, 业务规则, 确定性指标.
- Roles gate what each person sees and can do (planner, editor, reviewer, admin, platform admin); read-only views must stay clear and calm.
- Errors surface as a Chinese explanation plus an error code; codes must stay visible for support.
- There is one deployment topology; the earlier advanced mode and its "高级治理（补货示例）" pages were removed.

## Brand Commitments

- Keep the name **SAGE** (confirmed). No existing logo or brand guide; a wordmark may be designed.
- Palette requested by the user: 冰白 (ice white), 灰蓝 (grey blue), 柠檬黄 (lemon yellow).

## Evidence on Hand

- Live demo Contexts on sage-prodval: `replenishment` (补货, dimension 工厂), `ecommerce-test` (电商, dimension 区域), `product-catalog` (no dimension), `supply-test`.
- Real answers to show in examples: 华东缺料 40 件 / 1 种组件; 华北 GMV 838 元, 金卡会员 649 元.
- No customer testimonials, logos or usage metrics exist; do not invent them.

## Product Principles

1. Every number is explainable: show which metric, SQL, document section and revision produced it.
2. Governance without ceremony: drafts, review and the release gate should feel like one clear path, not a bureaucracy.
3. Permissions are visible: users always know which Context and which 维度取值 they are seeing.
4. One place for each thing: each concept is edited in exactly one tab; other tabs link to it.
5. Errors are actionable: say what happened, what to do next, and keep the code.
