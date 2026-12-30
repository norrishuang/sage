# SAGE T3 中国区工作台

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

T3 静态页面和 T2 API 由中国区 `SageDomains` 的同一个 Fargate 容器提供。私有地址为 `api.domains.sage.internal:8080`，沿用 `SageRuntime` 的 SSM 连接器。页面所用的身份、清单、数据和工具结果来自该 API 的合成样例。 [页面地址](t3-ui.md) · [T2 接口](t2-contract.md)

## 打开浏览器

从仓库根目录执行。需要 Node.js 22 或更新版本、AWS CLI、Session Manager 插件，以及已获准读取中国区连接器和签名栈输出、启动与结束 SSM 会话并使用现有 KMS 测试签名密钥的 AWS profile。

```bash
AWS_PROFILE=cn node scripts/open-t3.mjs planner-east
AWS_PROFILE=cn node scripts/open-t3.mjs planner-south
AWS_PROFILE=cn node scripts/open-t3.mjs editor-east
```

每次启动只使用一个合成 subject。启动器打开默认浏览器，打印本次的 `http://127.0.0.1:<port>/`，由工作台导向获准的首页。需要固定本地地址时加 `--port 8130`，此时 Playground 地址为 `http://127.0.0.1:8130/playground`。可加 `--no-open` 只打印地址。按 Ctrl-C 结束进程和对应的 SSM 会话。`anonymous` 模式使用同一入口验证真实 API 的匿名响应。签名 profile 与连接器 profile 分开时，可设置 `SAGE_T2_SIGNING_PROFILE`。

启动器只监听 IPv4 回环地址。它核对浏览器的 `Host`、`Origin` 和 Fetch Metadata，向固定的 SageDomains 私网目标转发请求。短期测试会话由已有 KMS 密钥签名，在启动器内存中缓存和续签，仅随同源 `/v1/` 请求发往 SageDomains。操作员应在可信的本机运行，因为本机进程可访问回环监听。此入口适用于获准的合成样例验收。企业用户的接入由企业 OIDC 配置承接。浏览器访问无需运行本地 SageDomains 容器。

## 发布服务镜像

使用现有 `SageDomains` 和 `SageDomainsTestIdentity`，签名栈继续使用此前批准的签名主体。运行下列命令前确认工作台静态资源已纳入 `runtime/domains/Dockerfile`。Docker 只用于构建发布镜像。

```bash
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 DOCKER_BUILDKIT=1
export SAGE_T2_OIDC_MODE=test SAGE_T2_CDK_OUT=.sage-local/t3-cdk
export SAGE_T2_SIGNING_KEY_ARN=$(aws cloudformation describe-stacks \
  --stack-name SageDomainsTestIdentity \
  --query "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]" --output text)
npm ci
npm --prefix runtime/domains ci
npm run build
npm --prefix runtime/domains test
docker buildx version
bash scripts/t2-china.sh diff
bash scripts/t2-china.sh deploy
```

2026-12-26 21:44:36（北京时间），`SageDomains` 到达 `UPDATE_COMPLETE`。CDK 差异只有服务任务定义的镜像引用。ECS 部署状态为 `COMPLETED`，任务定义 `SageDomainsTask5662A8EF:2`，任务 `8bb7b898836141889a557dcd77cee4ac` 为 `RUNNING/HEALTHY`，运行实例数为 1，公有 IP 分配为 `DISABLED`。镜像摘要为 `sha256:adac40373b1e602f38a1b384c21e72b3abdc31f37602f8a124049c05b9df7567`。首次构建在 Docker CLI 未发现 Buildx 插件时停止。将已有插件加入临时 Docker 配置后，沿用同一 CDK 变更完成发布。

## 重放验收

在 Orca 工作区运行脚本。脚本为每个身份启动临时本机入口，驱动 Orca 浏览器做页面操作，输出仅含断言结果和选定的请求 ID。可以传入一个或多个待验收的角色，如 `editor-east anonymous`。可用 `SAGE_T3_ORCA_WORKTREE` 指定浏览器工作区。每组完成后关闭临时标签、本机入口与 SSM 隧道。

```bash
set -o pipefail
mkdir -p .sage-local
AWS_PROFILE=cn node scripts/smoke-t3-browser.mjs | tee .sage-local/t3-browser.jsonl
```

浏览器脚本仅在一条试问中模拟一次 `503 TOOL_UNAVAILABLE`，模拟响应限于该标签页。点击「重试」后，同一问题重新提交到中国区 API。匿名场景从真实中国区 API 得到 401。

T2 契约使用独立的私网隧道回归。在一个终端执行转发，在另一个终端带上发布步骤的 AWS profile、区域、签名密钥 ARN，运行烟测。观测日志时复用 T2 只读 profile。

```bash
bash scripts/t2-china.sh tunnel 8084
# 另一个终端
node scripts/smoke-t2.mjs http://127.0.0.1:8084 > .sage-local/t3-t2-smoke.jsonl
sage_t3_log_group=$(aws cloudformation describe-stacks --stack-name SageDomains \
  --query "Stacks[0].Outputs[?OutputKey=='LogGroup'].OutputValue | [0]" --output text)
AWS_CONFIG_FILE=.sage-local/observe-aws-config SAGE_T2_OBSERVE_PROFILE=sage-observe \
  node scripts/trace-t2.mjs .sage-local/t3-t2-smoke.jsonl "$sage_t3_log_group" > .sage-local/t3-t2-traces.jsonl
```

原入口通过各自的 SSM 转发验证。保持各转发开启，在另一终端执行读操作，完成后关闭转发。

```bash
bash scripts/open-web.sh 18141
bash scripts/open-context.sh 18142
bash scripts/open-extension.sh cube 18143
```

```bash
node scripts/smoke.mjs http://127.0.0.1:18141 --agentcore
curl -fsS http://127.0.0.1:18142/health
curl -fsS http://127.0.0.1:18142/api/versions | jq '{published}'
node extensions/cube/smoke.mjs http://127.0.0.1:18143
```

部署后，T2 的 42 个 HTTP 断言全部通过。状态分布为 18 个 200、6 个 401、15 个 403、1 个 409、2 个 501。41 个非健康请求全部与 CloudWatch 审计记录一一对应，报告位于 `.sage-local/t3-t2-smoke.jsonl` 和 `.sage-local/t3-t2-traces.jsonl`。原 AgentCore 网页入口返回华东 A 缺口 40 件、B 缺口 0 件、华南问答 403。原 Context 健康和版本查询返回 200，发布指针为 `14bbf352-57ff-4693-96b3-72998613b45d`。原 Cube 的 EAST 总量为 40 件、1 个组件，A 为 40 件、B 为 0 件，SOUTH 为空。

## 中国区浏览器实测

2026-12-26 21:45–21:47（北京时间），Orca 浏览器在本机 Docker 已关闭的情况下，通过 SSM 完成 13 组断言。报告位于 `.sage-local/t3-browser.jsonl`。

| 场景 | 页面观察 | 中国区请求 ID |
| --- | --- | --- |
| 华东计划员 | 首页仅显示 Playground 和指标，业务权限为 EAST 补货。组件 A 缺口 40 件，展开显示 Ontop 工具修订、快照和时点。跨范围发问显示权限提示，接口返回 403。 | `505169ef-4956-4d4b-a94a-ff4d5f4bf175` · `89505cee-6a99-4372-9d34-247bd504e8fe` |
| 华南计划员 | 首页仅显示 Playground 和指标，业务权限为 SOUTH 质量。检查 20 批、合格 18 批，展开显示 Cube 工具依据。跨范围发问返回 403。 | `cce68cf3-bc0d-48bf-bdb3-d8e0cd18666c` · `a38a8882-8eb0-44f2-9648-32480696816d` |
| 计划员直达和历史 | 两个角色各有七个受限直达入口显示权限提示，覆盖数据源、本体、校验、发布、候选详情、草稿预览及对方业务域指标。旧 `/#metrics` 进入 `/metrics`，点击详情后硬刷新仍显示该详情，后退返回列表。 | — |
| 华东编辑者 | 打开库存数据源、本体制品、指标定义、校验报告和生效发布的详情。从候选详情打开草稿试问，组件 A 为 0 件，同页对照为 40 件。另从正式 Playground 提问仍为 40 件。 | 草稿 `d8a9ca87-4d0c-40b3-96ec-0a7a00bbfcf6` · 正式 `e9681448-0448-462c-b635-416f416e3497` |
| 业务澄清 | 管理员提问「华南补货和质量检验」后看到两个可选范围。含多个业务域的原问题需要改写为一个域再提交。在同一问答页明确提问华南质量后，得到 20 批受检、18 批合格。 | 澄清后 `7a25a94e-8671-45f4-84ba-b384a0f2cd41` |
| 零值与无记录 | 华东组件 B 显示 0 件，组件 C 显示「无记录」且保留数据快照。 | `9d6a1854-fd22-43a9-8a6b-1725cb505022` · `1f87d0cb-bbec-4548-b9c3-72cb4c670376` |
| 匿名 | 页面要求有效会话，隐藏功能导航和表单。`GET /v1/me` 由真实中国区 API 返回 401。 | `c1b5e8b2-cc52-4f36-b220-75645d75151d` |
| 故障恢复 | 浏览器在一次问答中模拟 503，页面保留原问题。「重试」得到真实中国区 200，组件 A 缺口为 40 件。 | 重试 `8b566841-c8b4-4618-9d7b-dc71298deb05` |
| 窄屏 | 390 CSS 像素视口下提交问题、读取 40 件和展开证据，文档宽度为 390，无横向溢出。 | `359c8ada-282c-4400-8962-3e41089eb5b2` |

本机代理在异常 Host、跨源、直接 API 导航、绝对目标和治理写入场景依次返回 421、403、403、400 和 405。正常入口只监听 `127.0.0.1`，合成角色在各自进程启动时选定。

报告记录的 12 个中国区浏览器请求 ID 均匹配 CloudWatch 审计事件，关联结果位于 `.sage-local/t3-browser-traces.json`。验收后检查连接器的活跃 SSM 会话为 0，临时浏览器标签、回环入口、Docker 配置和构建 VM 均已关闭或清理。保留运行中的 `SageDomains`、镜像及原有签名栈供复跑。
