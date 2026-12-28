# SAGE T2 宁夏部署和验收

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

基线 `dfc23d0`。API 契约、角色矩阵与清单格式见 [T2 接口文档](t2-contract.md)。

## 私网服务

`SageDomains` 将领域 API 作为 Fargate 服务部署到 `SageRuntime` 的 ECS 集群和私有子网。AWS Cloud Map 提供私有地址 `api.domains.sage.internal:8080`。服务使用私有 IP，入站仅允许已有的 SSM 连接器安全组访问 8080。T2 栈向该连接器增设一条对应出站规则。可复用的 `DomainService` 构造接收集群、子网、私有命名空间及 OIDC 配置，提供服务、安全组、地址和日志组，供后续工作台栈引用。任务角色没有业务资源权限，ECS 执行角色负责镜像拉取和日志写入。CloudWatch 日志保留 30 天。

宁夏验收使用独立 issuer `https://t2-fixture.sage.invalid`、audience `sage-t2-ningxia` 和 `SageDomainsTestIdentity` 栈中的 KMS RSA-2048 `SIGN_VERIFY` 密钥。指定的同账户签名操作者在该密钥上获得 `kms:Sign` 和 `kms:GetPublicKey`，容器只获取固定的公钥集。验收程序使用 KMS 签发最长五分钟的 RS256 测试会话。会话只在验收进程内存中使用，私钥始终留在 KMS。测试报告只包含状态、请求 ID 和选定的响应与审计字段。本轮验证使用合成身份和合成业务结果。企业模式另用企业 HTTPS issuer、公钥集和服务器端 subject 绑定，部署到接入层时还需配置 API HTTPS。

## 复现

在仓库根目录执行。需要 Node.js 22、启用 BuildKit 的 Docker、AWS CLI、`jq`、Session Manager 插件、现有 `SageRuntime` 私网和连接器，以及宁夏 CDK 部署身份。`cn` 通过已有 `hnb659fds` bootstrap 的镜像发布角色推送镜像，由 CloudFormation 执行角色创建栈资源。读取 `SageRuntime` 资源和私有子网分别使用 `cloudformation:ListStackResources` 和 `ec2:DescribeSubnets`。 [宁夏账号引导和授权](operator-iam.md)

```bash
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1
export DOCKER_BUILDKIT=1
npm ci
npm --prefix runtime/domains ci
npm run build
npm --prefix runtime/domains test

export SAGE_T2_SIGNER_ARN=$(aws sts get-caller-identity --query Arn --output text)
bash scripts/t2-ningxia.sh signer-diff
bash scripts/t2-ningxia.sh signer-deploy
export SAGE_T2_SIGNING_KEY_ARN=$(aws cloudformation describe-stacks \
  --stack-name SageDomainsTestIdentity \
  --query "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]" --output text)
export SAGE_T2_OIDC_MODE=test
bash scripts/t2-ningxia.sh diff
bash scripts/t2-ningxia.sh deploy
bash scripts/t2-ningxia.sh tunnel 8084
```

密钥栈长期供宁夏验收复跑使用。将 `signer-deploy` 用于初次部署或更新获准签名主体，已部署时直接从栈输出取得密钥 ARN。若签名操作者与部署操作者使用不同 profile，额外设置 `SAGE_T2_SIGNING_PROFILE` 并将 `SAGE_T2_SIGNER_ARN` 指向签名操作者的 IAM ARN。

保持隧道开启，在另一个终端设置同一地区及密钥 ARN，运行下列命令。审计操作者需要 T2 日志组的 `logs:FilterLogEvents`。可通过 `SAGE_T2_OBSERVE_PROFILE` 指定已有只读 profile。完成后关闭 SSM 隧道。

```bash
mkdir -p .sage-local
node scripts/smoke-t2.mjs http://127.0.0.1:8084 > .sage-local/t2-smoke.jsonl
sage_t2_log_group=$(aws cloudformation describe-stacks --stack-name SageDomains \
  --query "Stacks[0].Outputs[?OutputKey=='LogGroup'].OutputValue | [0]" --output text)
node scripts/trace-t2.mjs .sage-local/t2-smoke.jsonl "$sage_t2_log_group" > .sage-local/t2-traces.jsonl
```

已获准使用企业 IdP 后，在部署终端选择 `SAGE_T2_OIDC_MODE=enterprise`，设置 `SAGE_OIDC_ISSUER`、`SAGE_OIDC_AUDIENCE`、`SAGE_OIDC_JWKS_URL` 和 `SAGE_OIDC_BINDINGS_JSON`。先运行 `diff`，再运行 `deploy`。独立验收环境继续使用测试栈与测试信任配置。

## 宁夏实测

2026-12-26 21:32:02 至 21:32:27（北京时间），通过现有 SSM 连接器访问宁夏服务，42 个 HTTP 请求全部符合断言。18 个返回 200，6 个返回 401，15 个返回 403，1 个返回 409，2 个返回 501。响应正文与 `X-Request-Id` 一一对应。

ECS 任务 `e50e713690c74e2a8f4ea717aa5cc9cc` 为 `RUNNING/HEALTHY`，任务定义 `SageDomainsTask5662A8EF:1`，镜像摘要 `sha256:623046703e96870401c43acb54d6d5d8fa5df6ac12ec0f11f806bef65febbecb`。ECS 部署状态为 `COMPLETED`，运行 1 个实例。任务使用私网子网，公有 IP 分配为 `DISABLED`。CloudFormation 于 21:32:59 到达 `CREATE_COMPLETE`。

华东正式补货为 40 件，华南质量为 20 批受检、18 批合格。草稿预览为 0 件，正式补货仍绑定生效修订。两个生效清单与一个草稿清单通过 Schema 和摘要校验。补货清单含 T1 的 VocBench 封存修订、RDF4J SHACL 范围与 Cube 模型摘要。获得评审或发布权限的两个写入请求抵达契约接口并返回 `501 NOT_IMPLEMENTED`。 [VocBench](../t1-vocbench.md) · [RDF4J](../t1-rdf4j.md) · [Cube](../t1-cube.md)

| 场景 | 实测请求 | HTTP | 错误码 | 请求 ID |
| --- | --- | --- | --- | --- |
| 匿名健康检查 | `GET /health` | 200 | — | `3c920d17-1190-4a8d-bfe6-c6addff98dee` |
| 缺少身份 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `53f5d818-40f4-48fb-9ad0-d86daafde141` |
| 华东计划员身份 | `GET /v1/me` | 200 | — | `cc2e88d7-42d1-4d92-bb62-51f7b98eb39e` |
| 华南计划员身份 | `GET /v1/me` | 200 | — | `80fa3afe-d501-455f-a06d-36109c16ac2e` |
| 编辑者身份 | `GET /v1/me` | 200 | — | `6a76d119-94f6-4c02-b267-d6ea4e98b838` |
| 审核者身份 | `GET /v1/me` | 200 | — | `3eb206a3-1108-43d7-8e2f-a6cf03a5c87f` |
| 发布者身份 | `GET /v1/me` | 200 | — | `c57b6b46-263c-4ffa-8a39-7c4f3aca9ece` |
| 管理员身份 | `GET /v1/me` | 200 | — | `346d333a-d1ef-4971-a738-0ff56e18e545` |
| 华东仅发现补货域 | `GET /v1/domains` | 200 | — | `b73bdc30-b410-408b-a618-f4cc572feb44` |
| 华南仅发现质量域 | `GET /v1/domains` | 200 | — | `654c1161-e714-4499-bd19-2c61dab8c0a9` |
| 华东正式补货样例 | `POST /v1/ask` | 200 | — | `af74df4b-b5db-4b48-b7c1-4e9c15a40ebb` |
| 华南正式质量样例 | `POST /v1/ask` | 200 | — | `6ad950a6-7d55-4dcd-82df-398ea198a299` |
| 华东计划员问华南补货 | `POST /v1/ask` | 403 | `FORBIDDEN` | `d992cdd7-df00-4c37-b983-9b26e3b2dd5b` |
| 华东计划员问华南质量 | `POST /v1/ask` | 403 | `FORBIDDEN` | `7954cb8d-0d14-4d2f-a809-400d702d3fcf` |
| 华南计划员问华东补货 | `POST /v1/ask` | 403 | `FORBIDDEN` | `0e0f1249-2112-4faa-bcb7-410629ebd7e7` |
| 正文伪造角色和范围 | `POST /v1/ask` | 403 | `FORBIDDEN` | `bb36a1c5-b616-430c-b931-fd059d91136e` |
| 请求头伪造角色和范围 | `POST /v1/ask` | 403 | `FORBIDDEN` | `49186401-27e1-4ade-abfd-6a20483e1fda` |
| 有效签名含伪造角色声明 | `POST /v1/ask` | 403 | `FORBIDDEN` | `40ec49bb-7357-43e1-bc28-130a98640803` |
| 未绑定主体提问 | `POST /v1/ask` | 403 | `FORBIDDEN` | `954863e3-b69b-470d-a043-7984da21264c` |
| 正式提问附带草稿选择 | `POST /v1/ask` | 403 | `FORBIDDEN` | `07f31132-e61d-4bf9-800c-4d4f66d0d9b0` |
| 管理员问题触发澄清 | `POST /v1/ask` | 200 | — | `9bd18328-4b48-4e1c-a2b7-42069401ee73` |
| 有权范围尚无发布 | `POST /v1/ask` | 409 | `NO_ACTIVE_RELEASE` | `7c390bd2-67da-4ddc-bf59-e9219b446ea1` |
| 正式问答有记录且缺口为零 | `POST /v1/ask` | 200 | — | `6d4c2ce0-1e5e-49f8-aaa2-5ba57b0fcb9c` |
| 正式问答无记录 | `POST /v1/ask` | 200 | — | `7a373254-b414-4f05-bed4-12be23392f22` |
| 计划员预览草稿 | `POST /v1/domains/replenishment/preview` | 403 | `FORBIDDEN` | `ae2b7892-bde4-40d9-8b41-247623f6b2f8` |
| 编辑者预览草稿 | `POST /v1/domains/replenishment/preview` | 200 | — | `0c14b23a-4ffd-470a-be7b-8fa9f0a76cea` |
| 编辑者跨厂预览 | `POST /v1/domains/replenishment/preview` | 403 | `FORBIDDEN` | `9dcbb834-5d30-4fce-b101-ec34993bc602` |
| 签名错误 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `0532b590-676e-46a2-89a3-0312372dd6d5` |
| issuer 错误 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `ed503517-2dcc-48a9-af01-157af773632b` |
| audience 错误 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `2e13bf2d-eb0c-4f52-8aa3-0abdad483474` |
| 会话过期 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `d247d5a0-941b-4485-b6aa-b195e8350248` |
| 会话尚未生效 | `GET /v1/me` | 401 | `UNAUTHENTICATED` | `7bfa0bc1-29ee-4f08-8364-15ee6c2ddfa4` |
| 华东补货清单 | `GET /v1/domains/replenishment/manifest` | 200 | — | `efe9a857-fb13-4736-8723-b194b8146543` |
| 华南质量清单 | `GET /v1/domains/quality/manifest` | 200 | — | `b4887e74-45dc-4ad9-bf2f-a8e2914ed39a` |
| 华东计划员读取华南清单 | `GET /v1/domains/quality/manifest` | 403 | `FORBIDDEN` | `1557d406-5569-4d0c-9f01-6d8947fcc94d` |
| 华南计划员读取华东清单 | `GET /v1/domains/replenishment/manifest` | 403 | `FORBIDDEN` | `dd8fc46c-0ac6-4fb9-8f1a-600b374f1559` |
| 计划员读取草稿清单 | `GET /v1/domains/replenishment/candidates/replenishment-draft` | 403 | `FORBIDDEN` | `db8b63da-bf6e-494e-8943-284ce5a690fb` |
| 审核者读取草稿清单 | `GET /v1/domains/replenishment/candidates/replenishment-draft` | 200 | — | `721f2931-65ae-4424-921b-fe618acddd9e` |
| 编辑者提交审核决定 | `POST /v1/domains/replenishment/candidates/replenishment-draft/review` | 403 | `FORBIDDEN` | `c6207005-f608-4343-9bd0-8b7a3534b041` |
| 审核者调用审批接口 | `POST /v1/domains/replenishment/candidates/replenishment-draft/review` | 501 | `NOT_IMPLEMENTED` | `2fd9f0fb-67a0-4a9d-ac15-606fe2e024a1` |
| 审核者调用发布接口 | `POST /v1/domains/replenishment/candidates/replenishment-draft/publish` | 403 | `FORBIDDEN` | `fa6c3f33-983b-4438-b872-7aa159ee7d6c` |
| 发布者调用发布接口 | `POST /v1/domains/replenishment/candidates/replenishment-draft/publish` | 501 | `NOT_IMPLEMENTED` | `ab89fc5d-34be-4475-ad1b-74fe9080b1d3` |

### CloudWatch 审计

日志组 `SageDomains-DomainsLogs39497FB8-m3VE36M15EIl` 中，41 个非健康请求全部按请求 ID 对应到唯一审计事件。复核使用已有 `sage-observe` 只读配置及 bootstrap lookup 角色。`cn` 直接读取该组返回 AccessDenied。审计校验覆盖允许／拒绝、身份校验失败、清单编号、数据时间及工具修订。测试报告保存于本机 `.sage-local/t2-smoke.jsonl` 和 `.sage-local/t2-traces.jsonl`。

- 华东正式问答 `af74df4b-b5db-4b48-b7c1-4e9c15a40ebb` 从 `planner-east` 解析到 `replenishment/EAST`，读 `replenishment-2026-12-26.1`、快照 `replenishment-east-2026-06-15t0100z`。审计记录 `policyDecision=allowed`、清单摘要 `aea388b54680165efb2d64173140253968f4c04686ca225384a285bc118432d9`、样例工具 `ontop-component-detail` 及修订 `8245f2e79125cc0926bca84dae2710b2aaa7fad74406ac2e988068776ec1e676`。
- 华南正式问答 `6ad950a6-7d55-4dcd-82df-398ea198a299` 绑定 `quality-2026-12-26.1`、快照 `quality-south-2026-06-15t0100z` 和样例工具 `cube-inspection-summary`。编辑者预览 `0c14b23a-4ffd-470a-be7b-8fa9f0a76cea` 保持 EAST 和同一数据快照，使用候选修订 `replenishment-draft.1`，记录不同的清单与工具摘要。
- 跨工厂请求 `7954cb8d-0d14-4d2f-a809-400d702d3fcf` 记录 `identityDecision=authenticated`、`policyDecision=denied` 和 `FORBIDDEN`。签名错误 `0532b590-676e-46a2-89a3-0312372dd6d5` 记录 `identityDecision=unauthenticated` 和 `UNAUTHENTICATED`，审计主体为空。

## 入口与后续

现有网页和 Context 工作台继续走各自入口。本轮为 T3 前端和 T4 至 T7 后端联调新增独立私网入口。T8 接管候选、发布持久化、条件更新与回滚。T9 接管 Cube、Ontop 和真实制品执行，进行双轨问答后再决定原 Agent 入口切换。企业 IdP 和发布链的生产验收留待对应接入。

部署后，原 AgentCore 网页问答通过回归，华东 A 为 40、B 为 0、华南为 HTTP 403。原 Cube 在 EAST 返回 40 件、1 个组件，A 为 40、B 为 0，SOUTH 为空。原 Context 工作台的健康和发布查询均返回 200，指针为 `14bbf352-57ff-4693-96b3-72998613b45d`。其原有 Playground 试问先对「华东工厂组件 A 未来七天缺多少件？」返回 503，随后对显式日期的标准问题返回 200、缺口 40。第二次请求按旧接口行为更新该版本的试问验证记录，发布指针仍指向同一版本。

本次 SSM 隧道均已关闭。保留 `SageDomains`、`SageDomainsTestIdentity` 及其镜像、日志和签名密钥供后续联调。原有部署角色和只读角色沿用既有授权。首次本机构建在 legacy Docker builder 选择 AMD64 平台时失败，启用 BuildKit 后沿用同一份 CDK 定义完成发布。
