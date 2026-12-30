# T1 Cube 双修订验证

基线为 `cb33c70`。验收在中国区 `cn-northwest-1` 私网运行。临时栈 `SageT1Cube` 复用 `SageRuntime` 的私网子网、SSM 连接器和现有 Cube 1.8.47 镜像摘要。CDK 为临时网关加入一条连接器出站规则，销毁时回收该规则。现有 Cube 继续由 `SageExtensions` 提供服务。

## 模型与访问范围

两个彼此独立的 Cube 进程各自只加载一个 YAML 模型。模型内容随 Fargate 任务定义交付，进程启动时重新计算 SHA-256 并校验摘要。两个模型使用同一组内联 Athena `VALUES` 合成数据，包含 EAST 的 A、B 组件、SOUTH 的 A 组件和一个旧时点。新口径在计算每种组件缺口时增加 10 件安全库存。查询固定在 UTC 2026-06-15 01:00。

| 口径 | EAST 缺口件数／缺料组件数 | EAST A | EAST B |
| --- | --- | --- | --- |
| A，按净需求减可用量 | 40／1 | 40／1 | 0／0 |
| B，保留 10 件安全库存 | 55／2 | 50／1 | 5／1 |

网关按 `POST /v1/revisions/{sha256}/load` 的路径绑定修订，核对后端进程返回的摘要后才向调用者返回数据。端口 14000 由连接器安全组访问，两个 Cube 进程只监听任务内回环地址。通过 IAM 获准开启 SSM 通道的操作者使用同一个测试身份范围 EAST。网关拒绝其他工厂，Cube 再按服务端安全上下文注入 EAST 过滤。T2 和 T7 负责企业身份、逐用户工厂授权及正式查询契约验收。

## 复现

在仓库根目录执行。使用已配置的 `cn`、CDK bootstrap 和 Session Manager 插件，以及 `.sage-local/observe-aws-config` 中的 `sage-observe` 只读配置。用 `T1_OBSERVE_CONFIG` 指向其他同名只读配置文件。固定栈名只支持同时运行一次。CDK 产物默认写入临时目录。

```bash
bash extensions/cube/t1-cloud.sh deploy
bash extensions/cube/t1-cloud.sh tunnel 15461
```

保持隧道开启，在另一个终端执行。

```bash
bash extensions/cube/t1-cloud.sh smoke http://127.0.0.1:15461
```

脚本以 A → B → A → B 顺序查工厂总计，再并发查询两个修订的组件明细。每次核对 HTTP 状态、响应头、响应体中的修订和业务值。随后核对冲突的请求头、无权工厂、未知修订、额外过滤条件和底层 Cube 路由。

## 中国区实测证据

2026-12-26 21:10–21:11（北京时间），Fargate 任务 `acb44144b8524551bd42bfdedf91f1e7` 为 `RUNNING/HEALTHY`，网关就绪检查返回 204。任务定义为 `SageT1CubeTask56CC3891:1`。三个容器均运行镜像 `sha256:ea09234776de8de42f0cfd0542738f0472477aacc6c6a1f422c8cd2d9869321b`。

| 修订 | 模型 SHA-256 | Athena 工厂汇总执行 ID | Athena 组件明细执行 ID |
| --- | --- | --- | --- |
| A | `6cc9c79785e1c6c91a5de58a67160c28f675eb71dae6eaabcbfcaffee0047943` | `2e771fba-c88f-4b66-aaf8-aa37f60e942d` | `c6e634b5-97a3-4f5f-8504-e943363d93f3` |
| B | `306094d038c5fda5daabff3d73232bd5b4e9ca933fb24596cd5b5dd483d094bf` | `06016160-f7dd-4c38-b99c-b2280239552d` | `23889ed7-7ced-4e28-91c1-f54da123181f` |

- 交错查询的四次响应均为 HTTP 200，EAST 依次为 **40／1、55／2、40／1、55／2**。并发明细为 A 修订下组件 A 40／1、组件 B 0／0，B 修订下组件 A 50／1、组件 B 5／1。
- 响应头和响应体均与请求路径摘要一致。在 A 路径附上 B 修订请求头时，实际仍返回 A 和 40／1。
- 两个修订上的 SOUTH 均返回 403，包含附加角色、工厂及修订请求头的请求。未知修订返回 404，额外过滤条件返回 400，直接访问网关上的底层 Cube 路由返回 404。
- Athena 的四条指标 SQL 均为 `SUCCEEDED`，每条扫描 0 字节，均含 `plant = 'EAST'` 及精确时点过滤。A 与 B 的 SQL 分别执行 `greatest(demand - available + 0, 0)` 和 `greatest(demand - available + 10, 0)`。

## 失败条件

任一进程未就绪、模型摘要与任务定义不符、后端返回摘要与请求路径不符、同一修订重复查询结果漂移、两修订聚合值或组件明细不符，均判定失败。旧时点或 SOUTH 行进入计算也会导致数值断言失败。SOUTH 返回 403，未知修订返回 404，自定义过滤条件返回 400，网关上的底层 Cube 路由返回 404。错误响应携带数据或模型修订、伪造请求头能改变绑定或扩大范围，均判定失败。

结束 SSM 隧道后执行回收，验证失败时也回收。

```bash
bash extensions/cube/t1-cloud.sh destroy
```

## 回收与现有服务复测

2026-12-26 21:14:06（北京时间），`SageT1Cube` 到达 `DELETE_COMPLETE`。临时任务已停止，ECS 服务与集群、Athena 工作组、CloudWatch 日志组、IAM 角色和连接器出站规则均已删除。两个 SSM 隧道已关闭。本次部署上传到共享 CDK bootstrap 桶的模板对象版本已单独删除，复查该键下的对象版本数为 0。复跑时可从本地 CDK 输出目录的 `SageT1Cube.assets.json` 定位模板键，并在栈删除完成后按版本 ID 清理本次新增的对象。

`sage-t1-cube` 使用 Athena 托管查询结果，结果自动保留 24 小时，存储免费。[Athena 托管查询结果](https://docs.aws.amazon.com/athena/latest/ug/managed-results.html)

现有 Cube 的两次独立 SSM 冒烟均通过。EAST 为 40 件、1 个，A 为 40 件，B 为 0 件，SOUTH 返回空数据。回收后，`SageExtensions` 的 Cube 任务仍为 `75eaf02c7286419b811da7222f0493ce`，服务部署状态为 `COMPLETED`。
