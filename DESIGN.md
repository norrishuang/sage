---
name: SAGE Workbench
description: Each Context is a survey sheet; ice-white drafting paper, grey-blue linework, lemon only where work is needed.
colors:
  paper: "#ffffff"
  ice: "#f3f7fa"
  frost: "#e6eef3"
  mist: "#d4e0e8"
  rule: "#c5d4de"
  grey: "#5e7889"
  muted: "#4f6779"
  ink: "#1b2a36"
  deep: "#24384a"
  deeper: "#1a2a38"
  bar-text: "#e4edf2"
  bar-dim: "#b9cbd7"
  bar-rule: "#3c5468"
  lemon: "#f3e14a"
  lemon-edge: "#cdb92a"
  lemon-wash: "#fbf6c6"
  ok: "#2f6f52"
  ok-wash: "#e3f0e8"
  warn: "#8a5a12"
  warn-wash: "#f7eedb"
  bad: "#a3442a"
  bad-wash: "#f7e5df"
typography:
  figure:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "32px"
    fontWeight: 750
    lineHeight: 1.15
    fontFeature: "\"tnum\""
  headline:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "24px"
    fontWeight: 750
    lineHeight: 1.3
    letterSpacing: "0em"
  sheet-title:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "22px"
    fontWeight: 750
    lineHeight: 1.3
  conclusion:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "20px"
    fontWeight: 700
    lineHeight: 1.45
  title:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "15px"
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.55
    fontFeature: "\"tnum\""
  body-sm:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "12px"
    fontWeight: 650
    lineHeight: 1.5
  wordmark:
    fontFamily: "system-ui, -apple-system, \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif"
    fontSize: "15px"
    fontWeight: 750
    letterSpacing: "0.2em"
  mono:
    fontFamily: "ui-monospace, \"SF Mono\", SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  none: "0px"
  sm: "3px"
  md: "4px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.deep}"
    textColor: "{colors.paper}"
    rounded: "{rounded.md}"
    padding: "6px 14px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.deeper}"
  button-secondary:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.deep}"
    rounded: "{rounded.md}"
    padding: "6px 14px"
    height: "34px"
  button-secondary-hover:
    backgroundColor: "{colors.frost}"
    textColor: "{colors.ink}"
  button-destructive:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.bad}"
    rounded: "{rounded.md}"
    padding: "6px 14px"
  button-destructive-hover:
    backgroundColor: "{colors.bad-wash}"
  button-destructive-confirm:
    backgroundColor: "{colors.bad}"
    textColor: "{colors.paper}"
  badge:
    backgroundColor: "{colors.frost}"
    textColor: "{colors.deep}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "1px 8px"
  badge-ok:
    backgroundColor: "{colors.ok-wash}"
    textColor: "{colors.ok}"
  badge-warn:
    backgroundColor: "{colors.warn-wash}"
    textColor: "{colors.warn}"
  badge-blocked:
    backgroundColor: "{colors.bad-wash}"
    textColor: "{colors.bad}"
  panel:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.md}"
    padding: "16px 18px"
  title-block:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "14px 18px"
  flow-step:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.muted}"
    rounded: "{rounded.none}"
    padding: "8px 12px"
  flow-step-current:
    backgroundColor: "{colors.lemon}"
    textColor: "{colors.ink}"
  gap-row:
    backgroundColor: "{colors.lemon}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "8px 12px"
  top-bar:
    backgroundColor: "{colors.deep}"
    textColor: "{colors.bar-text}"
    height: "48px"
    padding: "0 20px"
  rail-item:
    backgroundColor: "{colors.frost}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "8px 10px"
  rail-item-current:
    backgroundColor: "{colors.paper}"
  tab:
    textColor: "{colors.muted}"
    typography: "{typography.body-sm}"
    padding: "9px 14px"
  tab-current:
    textColor: "{colors.ink}"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "6px 9px"
    height: "34px"
  filter-chip:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.deep}"
    rounded: "{rounded.md}"
    padding: "5px 12px"
  filter-chip-current:
    backgroundColor: "{colors.deep}"
    textColor: "{colors.paper}"
---

# Design System: SAGE Workbench

## Overview

**Creative North Star: "The Survey Sheet (测绘图幅)"**

Every Context is drawn as a sheet from a topographic survey: a bordered title block with its edition cells, a coordinate grid underneath, surveyed regions outlined in grey-blue ink, unsurveyed ground hatched and dashed, and a single highlighter stroke of lemon wherever work is still owed. The interface reads like drafting paper rather than an admin console: ice-white ground, hairline linework, ink-weight type, no floating cards.

Depth comes from rules, tints and fills, never from lift. The one saturated colour is a highlighter, not a brand accent: it marks the current governance step, the open coverage gap, the selected node and the focus halo, and nothing else. Status colours (forest, ochre, rust) appear only as pale washes behind dark text, so a page full of statuses stays calm.

The category default this world refuses is the white SaaS console of KPI cards with soft shadows and coloured icon tiles; the coverage map and the title block do the summarising instead.

**Key Characteristics:**
- Ice paper (#f3f7fa) ground, white sheets, frost rail, one 48px deep grey-blue top bar.
- 1px grey-blue hairlines carry all structure; grey (#5e7889) frames the sheet, rule (#c5d4de) divides inside it.
- Lemon (#f3e14a) is a highlighter for the one place that needs work, always under ink text.
- Dashed or hatched means not yet confirmed: unmodelled tables, LLM-proposed items.
- Tabular numerals everywhere; monospace only for identifiers, revisions and code.

## Colors

A cold grey-blue drafting palette on ice-white, with a single lemon highlighter and three muted status washes.

### Primary
- **Drafting Ink** (#24384a, `deep`): the top bar, primary buttons, current tab underline, done-step dots, relationship lines on the map, link colour and the focus outline.
- **Night Ink** (#1a2a38, `deeper`): hover for primary buttons and the open account summary.

### Secondary
- **Highlighter Lemon** (#f3e14a, `lemon`): the current flow step, coverage gap rows, legend "需要处理", selected ontology node or choice, the outer focus halo, text selection, the skip link, the SAGE mark stroke and the active top-nav underline. Its edge (#cdb92a, `lemon-edge`) outlines gap rows.

### Neutral
- **Survey Paper** (#ffffff, `paper`): every sheet, panel, title block, input and secondary button.
- **Ice** (#f3f7fa, `ice`): page ground, table header band, composer textarea, nested form wells.
- **Frost** (#e6eef3, `frost`): the Context rail, modelled regions on the coverage map, inline code chips, in-panel hairlines, the faint 32px grid.
- **Mist** (#d4e0e8, `mist`): scrollbar thumbs only.
- **Rule** (#c5d4de, `rule`): panel borders, tab baseline, sheet internal dividers, hatch stroke.
- **Survey Grey** (#5e7889, `grey`): outer frame of the title block, composer and current rail item; region outlines; secondary button borders.
- **Muted Ink** (#4f6779, `muted`): secondary text, labels, captions, table headers.
- **Ink** (#1b2a36, `ink`): body text and any text placed on lemon.
- **Bar tints** (#e4edf2 `bar-text`, #b9cbd7 `bar-dim`, #3c5468 `bar-rule`): text, inactive nav and dividers inside the top bar only.

### Status
- **Forest** (#2f6f52 on #e3f0e8): ready, human-confirmed, imported.
- **Ochre** (#8a5a12 on #f7eedb): warnings, pending notes, LLM-proposed (as a dashed outline on paper).
- **Rust** (#a3442a on #f7e5df): blocking gate items, problems, destructive actions.

### Named Rules
**The Highlighter Rule.** Lemon marks where the next piece of work is: the current step, an open gap, a selection, focus. It is never a decorative fill, never a heading colour, never text, and text on it is always Ink.

**The Wash Rule.** Status colours appear as a pale wash with dark same-hue text; a status is never a solid saturated block except the destructive confirm state.

## Typography

**Body Font:** system-ui with the Chinese stack ("PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC"), the only face the strict CSP permits.
**Mono Font:** ui-monospace, "SF Mono", Menlo, Consolas, for Context ids, revision hashes, check ids, SQL and error codes.

Rank comes from weight more than size: the ramp is narrow (12 to 24px, plus a 32px figure) and headings sit at 700 to 750. Numerals are tabular throughout (`font-variant-numeric: tabular-nums` on the root).

### Hierarchy
- **Figure** (750, 32px, 1.15): a metric's computed value, with its unit at 15px/500 muted beside it.
- **Headline** (750, 24px, 1.3): top-level page headings (Context list, Playground).
- **Sheet Title** (750, 22px, 1.3): the Context name in the title block.
- **Conclusion** (700, 20px, 1.45): the leading sentence of a Playground answer.
- **Title** (700, 15px): panel and sheet heads (发布门禁, 覆盖图, 数据源).
- **Body** (400, 15px, 1.55; paragraphs 1.65, measure 72ch): running text.
- **Body Small** (14px): tables, lists, nav, tabs, buttons (buttons at 600).
- **Label** (650, 12px): table headers, fact labels, title-block cell labels, rail title; usually Muted Ink.
- **Wordmark** (750, 15px, 0.2em tracking): "SAGE" in the top bar only.
- **Mono** (12px or 0.84em in running text): code chips on frost with a 3px corner.

### Named Rules
**The Weight Not Size Rule.** Tables use two sizes only (14px cells, 12px headers) and rank rows by weight (600 for row heads), never by bumping size.

**The Code Keeps Its Mono Rule.** Monospace is for things a person would copy: ids, hashes, SQL, error codes. Chinese prose and labels are never set in mono.

## Layout

Desktop first with a 1024px minimum width. The shell is a sticky 48px top bar over a two-column grid: a 232px frost rail (sticky, own scroll) and a fluid main column padded 20px 28px 56px. The rail is drawn by a background gradient with a 1px rule at its edge, so it reaches the bottom of the page.

The Context detail page stacks title block, tabs, flow strip, then a `minmax(0, 1fr) 344px` sheet layout with 16px gap; the 344px side column is sticky at 64px and holds the gate and revision status. Below 1180px the side column moves above the main column and the title-block cells wrap into rows. The Playground fills the window without page scroll: the conversation above a fixed composer, and a 40% (min 380px) answer-detail panel at the right. Below 1180px the panel becomes a collapsible area between the conversation and the composer.

Spacing steps observed: 4, 8, 12, 16, 20, 28px; panels pad 16px 18px, stacked panels separate by 12px, page heads sit 20px above content. Fact grids use `auto-fit, minmax(180px, 1fr)` with 18px column gaps.

## Elevation & Depth

Flat. Structure is tonal layering (ice ground, frost rail, paper sheets) plus 1px rules; nothing floats over the page except the account popover.

**Shadow Vocabulary:**
- **Popover** (`box-shadow: 0 8px 24px rgb(27 42 54 / 16%)`): the account panel dropdown only, because it overlays content.
- **Focus halo** (`outline: 2px solid #24384a; outline-offset: 2px; box-shadow: 0 0 0 5px #f3e14a`): every focusable element.

### Named Rules
**The Linework Rule.** A surface is separated by a 1px rule or a tint step, never by a resting shadow. If a panel needs to stand out, give it the grey (#5e7889) frame instead of the rule (#c5d4de) frame.

## Shapes

Two corner families. Sheet artefacts (title block, coverage sheet, flow strip, gap rows) are square-cornered, like a printed map sheet. Controls and containers (panels, buttons, inputs, rail items, chips, composer, answer) take a 4px corner; badges and code chips take 3px. Region outlines on the coverage map use 4px rx with a 2px inner contour.

Line language carries meaning: solid 1px rules for structure; a heavier grey frame for the sheet's own edges; dashed (5 4) outline plus 45-degree hatch for unmodelled ground; dashed ochre outline for LLM-proposed items; a 2px underline for current tabs and nav.

### Named Rules
**The Dashed Means Unconfirmed Rule.** A dashed edge or hatch says "not yet surveyed or not yet confirmed by a person". Confirmed things are solid; never use dashes as decoration.

## Components

### Top Bar
Ink band, quiet text. 48px, Drafting Ink ground, 28px gaps. Nav links are 14px/550 in `bar-dim`, white on hover; the current link is white with a 2px lemon bottom border. A secondary nav group sits after a 1px `bar-rule` divider. The account summary is a 4px outlined chip that fills Night Ink when open.

### Context Rail
A sheet index. Items pad 8px 10px with a transparent 1px border; hover fills #f1f6f9 with a rule border; current fills paper with a grey border. Name 14px/600, scope 12px muted.

### Title Block (signature)
The map sheet's legend box. Paper, 1px grey frame, square corners. Left: Context name (22px/750), its id in a code chip, badges, a 13px muted description. Right: a strip of cells (min 96px, 10px 14px padding, divided by rule hairlines, the strip itself by a grey hairline) each with a 12px muted label and a 15px/700 value: 版次, 生效, 指标, 覆盖, 行级权限维度.

### Flow Strip (signature)
Five joined cells (扫描, 草稿, 质量门禁, 审核, 生效) in a single rule-bordered paper strip. Each cell: a 9px ring dot, a 13px/650 step name, a 12px status. Done steps fill the dot in Drafting Ink; the current step fills the whole cell lemon with an ink dot and 750 weight; hover is frost.

### Coverage Map (signature)
Tables as surveyed regions on a 32px frost coordinate grid. Modelled regions fill frost with a solid 1.5px grey outline and an inner contour; unmodelled regions are hatched with a dashed outline. Relationships are 1.8px Drafting Ink lines with 4px node dots and haloed 11px labels. Cell codes (A1, A2) are 11px mono. A legend in the sheet head repeats the three fills. Open question gaps list below as lemon rows with a lemon-edge border and an ink action link at right.

### Gate Checklist
A ruled list in the side column. Each row: a 10px mark (solid rust for blocking, ochre ring for warning), the check name at 600 with its id in mono, the result (rust 600 when blocking), and a link to where it is fixed. Actions sit right-aligned below.

### Conversation
Turns run top to bottom: the question at 650 weight, then its answer card (badges, a 20px conclusion line, body text, scope). The card is the control: Tab reaches it, Enter selects it. The selected card takes a lemon wash with an Ink border; the panel then shows its table, SQL, SOP sections and basis as ruled sections. A failed turn tints its card rust and keeps the code in mono.

### Buttons
Ink primary, outlined secondary. 34px min height, 6px 14px, 4px corners, 14px/600, 0.15s ease-out colour transition. Primary: Drafting Ink fill, white text, Night Ink hover. Secondary: paper with grey border and ink-blue text, frost hover. Disabled: 55% opacity. Busy: progress cursor. Compact secondary inside tables: 28px, 2px 9px, 13px.

### Destructive Actions
Outlined, set apart. Rust text on paper with a #cfa597 border, rust-wash hover; they fill solid rust only on focus or at the confirm step.

### Badges
Tinted, never shouting. 12px/600, 1px 8px, 3px corner, frost by default; forest, ochre and rust washes for status; LLM-origin is paper with a dashed ochre border.

### Inputs
Paper, 34px, 6px 9px, 1px rule border, 4px corner; hover grey border, focus Drafting Ink border plus the lemon halo. Labels are 13px/650 above the field. Placeholders use Muted Ink at full opacity.

### Panels
Paper on ice, 1px rule border, 4px corner, 16px 18px padding, 15px/700 head. No shadows.

### Tabs and Filter Chips
Context tabs: 14px/550 muted, a 2px Drafting Ink underline and 700 weight on the current tab, over a 1px rule baseline. Filter chips: paper, rule border, 13px; the current chip fills Drafting Ink with white text.

### Tables
Full width, collapsed, 8px 10px cells, frost row rules, an ice header band with 12px/650 muted headers above a rule line. Numeric tables right-align every column but the first.

### Problems and Notices
Problems: rust wash, #ddb8ab border, dark rust text, the error code in 12px mono below. Pending notes and confirmations: ochre wash with #e3cf9f border, a tinted box rather than a side bar.

## Do's and Don'ts

### Do:
- **Do** put lemon (#f3e14a) only on the current step, an open gap, a selection or the focus halo, with Ink (#1b2a36) text on it.
- **Do** separate surfaces with 1px rules (#c5d4de inside, #5e7889 for the sheet frame) and tint steps (ice, frost, paper).
- **Do** draw unconfirmed things dashed or hatched and confirmed things solid.
- **Do** keep error codes, ids and revision hashes visible in mono (12px).
- **Do** rank table content by weight (600) within two sizes (14px, 12px).
- **Do** keep square corners on sheet artefacts (title block, coverage sheet, flow strip, gap rows) and 4px on controls and panels.

### Don't:
- **Don't** add resting shadows to panels or cards; the 0 8px 24px popover shadow is for overlays only.
- **Don't** use lemon as a brand fill, a heading colour or text colour, or on more things than need work.
- **Don't** build KPI-card grids or coloured icon tiles; summarise in the title block cells and the coverage map.
- **Don't** fill status states with saturated colour; use the wash plus dark text (except the destructive confirm).
- **Don't** set Chinese prose or labels in monospace.
- **Don't** load external fonts, CDNs or inline styles; the CSP forbids them.
