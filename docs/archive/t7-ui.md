# T7 指标工作台与 BI

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

从导航打开「指标」，或访问 `/metrics?domain=replenishment`。目录中的缺口件数、缺料组件数、可用件数和七天净需求各有独立详情地址。直接链接示例为 `/metrics/inventory.shortage_units?domain=replenishment`。详情显示指标口径、单位、粒度、负责人和可用维度。

首次打开详情时按授权工厂的默认快照查询。可切换服务端提供的工厂和快照，填写组件编号后点击「查询指标」。查询结果显示数据时点。展开「查看查询依据」可核对接收时间、快照标识、模型修订、来源登记修订、定义清单及请求 ID。

## 华东样例核对

1. 使用默认快照查询缺口件数与缺料组件数。2026-06-15 09:00（北京时间）的汇总是 **40 件、1 种**。
2. 点击「查看组件明细和对账」。组件 A 的现有库存为 80 件，七天净需求为 120 件，缺口为 40 件。对账比较同工厂、快照、来源修订和模型修订下的汇总及组件合计。
3. 点击组件 B 查看数值 **0 件**。输入组件 `Z` 查看「所选范围和快照没有匹配的记录」。
4. 清空组件，选择 2026-06-14 09:00 快照。该时点的 500 件缺口单独显示。

计划员可查询获准工厂的指标。具备草稿权限的指标负责人、编辑者或管理员可打开「指标负责人操作」，点击「对照草稿口径」。默认快照上，当前口径用现有库存计算可用量，草稿口径计入计划到货，显示 **40 件／1 种**与 **0 件／0 种**。对照使用同一工厂和快照，通过独立的草稿接口读取。T7 的草稿操作范围是预览及对照，发布编排进入 T8。[指标接口契约](t7-contract.md)

## 中国区工作台

在仓库根目录启动现有同源代理。此入口依赖已部署的 T7 Domains 配置及已登记的 `inventory-t7-east` 数据源。[中国区部署与验收](t7-china.md)

```bash
AWS_PROFILE=cn node scripts/open-t3.mjs planner-east
AWS_PROFILE=cn node scripts/open-t3.mjs metric-owner-east
```

## 受控 BI 查询

示例使用现有中国区 SSM 通道和 KMS 短期合成身份 `bi-east`，向工作台使用的 `POST /v1/domains/replenishment/metrics/query` 发起请求。该身份仅有华东补货指标读取权限。脚本输出一条 JSON，可读入 BI 工具并展开 `rows`。保留 `snapshotId`、`dataAsOf` 和 `provenance` 可与浏览器结果对照。

```bash
AWS_PROFILE=cn node scripts/t7-bi.mjs --snapshot replenishment-east-2026-06-15t0100z
AWS_PROFILE=cn node scripts/t7-bi.mjs --snapshot replenishment-east-2026-06-15t0100z --detail
AWS_PROFILE=cn node scripts/t7-bi.mjs --snapshot replenishment-east-2026-06-15t0100z --component B
```

省略 `--snapshot` 时由接口选择此工厂的默认快照。工厂汇总的 `rows[0].shortageUnits` 和 `rows[0].shortageComponents` 对应工作台的缺口件数及缺料组件数。`status` 为 `no_records` 时，`rows` 为空。

## 本机验证

```bash
npm run build
npm --prefix runtime/domains test
```

本机 Orca 浏览器运行工作台、同源代理、Domains 路由及角色鉴权，使用内存存储和固定 Cube 响应进行验证。中国区执行结果由部署验收记录提供。
