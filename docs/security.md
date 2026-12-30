# SAGE 安全设计与企业身份集成

本文说明 SAGE 如何认证用户、如何授权、如何保护数据，以及如何对接企业真实的身份系统。面向安全评审、平台运维和身份系统管理员。部署配置见[生产部署手册](production.md)，整体架构见[架构](architecture.md)。

![SAGE 身份认证与安全集成](architecture/security-integration.png)

图的源文件为 [security-integration.drawio](architecture/security-integration.drawio)，由 [make-security.py](architecture/make-security.py) 生成。

## 1. 设计原则

- **SAGE 不管理账号和密码。** 用户身份来自企业身份提供方（IdP，例如 Keycloak、Microsoft Entra ID、Okta、ADFS 或国内 IDaaS）。SAGE 是 OAuth 2.0 中的**资源服务器**：只验证 IdP 签发的访问令牌，不提供登录页，不签发令牌，也不保存凭据。
- **令牌只证明“你是谁”，权限由 SAGE 决定。** 令牌中的用户组只用来匹配部署配置里已声明的访问组；角色、可访问的 Context 和行级维度取值从不取自令牌。
- **数据权限由 AWS 强制，而不只靠应用。** 每条查询以提问人所属访问组的 IAM 角色执行，由 Lake Formation 数据单元过滤器限制行列；工作台的预检只是第一层。
- **默认拒绝，失败即拒绝。** 令牌无效返回 401；无法取得公钥返回 503；授权不明确（例如同属两个访问组）直接拒绝；门禁检查不可用时不能批准。
- **最小权限与职责分离。** 平台管理员、Context 管理员、编辑者、审核者权限分开；审核者不能批准自己提交的修订，也不能跳过发布门禁。

## 2. 身份认证

### 2.1 认证方式

所有业务请求（工作台页面调用的 `/v1/*` 接口、`/mcp`、模型中转接口）都必须带：

```
Authorization: Bearer <JWT>
```

JWT 由企业 IdP 签发，SAGE 用 IdP 公布的 JWKS 公钥验证签名。浏览器用户由前置的**企业登录代理**完成 OIDC 登录并附上令牌（见 [2.4](#24-浏览器登录企业登录代理)）；程序和数据 Agent 直接携带令牌调用（见 [2.5](#25-mcp-与程序化调用)）。

不需要认证的只有：健康检查 `/health`、前端静态资源 `/sage-ui/*`、页面外壳，以及使用指南 `/help/*`。它们不含业务数据，且同样只在私有 ALB 后可达。

### 2.2 令牌校验规则

实现见 `runtime/workbench/authz/identity.mjs`（基于 `jose` 库）。

| 检查项 | 规则 | 失败结果 |
| --- | --- | --- |
| 头部格式 | 恰好一个 `Authorization` 头，值为 `Bearer` 加三段式 JWT | 401 `UNAUTHENTICATED` |
| 签名算法 | 只接受 **RS256**，拒绝 `none`、HS256 等其他算法 | 401 |
| 签名公钥 | 按令牌头的 `kid` 在 JWKS 中查找 RSA 公钥 | 401 |
| `iss` | 必须与配置的 `oidc.issuer` 完全相同 | 401 |
| `aud` | 必须包含配置的 `oidc.audience` | 401 |
| 必需声明 | `iss`、`aud`、`sub`、`exp` 必须存在，`sub` 为非空字符串 | 401 |
| 有效期 | 校验 `exp`，令牌带 `nbf` 时同时校验；不设时钟容差 | 401 |
| 公钥服务不可用 | JWKS 请求超时（3 秒）、无法解析或网络失败 | 503 `IDENTITY_UNAVAILABLE` |

JWKS 的获取：

- `oidc.jwksUrl` 必须是固定的 HTTPS 地址，不能带用户名、密码或片段。签发方 `oidc.issuer` 也必须是 HTTPS。
- 公钥在任务内缓存（默认 10 分钟）；遇到未知 `kid` 时重新拉取，两次拉取间隔至少 30 秒，IdP 轮换密钥后新令牌最多延迟 30 秒被接受。
- JWKS 服务由企业内部 CA 签发证书时，在 `oidc.jwksCaPem` 填写该 CA。它只用于 JWKS 请求，仍校验主机名；响应超过 64 KiB 即中止。
- 工作台任务位于私有子网，经 NAT 访问 JWKS。IdP 在企业内网时，需要网络团队打通 VPC 到 IdP 的路由，或把 JWKS 发布到 VPC 可达的地址。

### 2.3 用户标识与用户组

- **用户标识**是 `iss` + `sub` 的组合。审计日志、限流、会话归属都使用它。
- **用户组**取自令牌中由 `oidc.groupsClaim` 指定的声明（默认 `groups`），可以是字符串数组，也可以是空格分隔的字符串，最多取 200 个。用户组只用于匹配部署配置 `accessGroups[].idpGroups` 中**已声明**的组：令牌里多出的组被忽略，令牌也无法给自己增加角色或数据范围。
- 匹配到的访问组决定用户的角色和可见的维度取值；工作台“访问控制”页还可以给访问组或单个 `sub` 追加 Context 授权。

### 2.4 浏览器登录：企业登录代理

SAGE 没有内置登录页。浏览器用户经企业登录代理（也叫认证网关或 BFF）访问工作台。代理负责 OIDC 授权码登录、会话与令牌刷新，并在转发时附上令牌。代理必须满足：

1. **完成 OIDC 授权码流程**（建议带 PKCE），在服务端保存会话；浏览器只持有 `HttpOnly`、`Secure`、`SameSite=Lax` 或更严格的会话 Cookie，令牌不进入浏览器脚本。
2. **始终覆盖 `Authorization`**：丢弃客户端自带的 `Authorization`，换成当前会话用户的访问令牌；令牌过期前用刷新令牌续期。
3. **转发的令牌满足 [2.2](#22-令牌校验规则)**：RS256 JWT，`iss`、`aud` 与 SAGE 配置一致。很多代理默认转发 ID Token，它的 `aud` 是客户端 ID，这时 `oidc.audience` 填客户端 ID；IdP 支持为 API 签发 JWT 访问令牌时，更推荐转发访问令牌，`aud` 为 SAGE 的 API 标识。
4. **防跨站请求伪造（CSRF）**：工作台以 Bearer 令牌认证、不读取会话 Cookie，CSRF 防护由代理负责——对 POST、PUT、DELETE 校验 `Origin` 或 `Sec-Fetch-Site` 为同源。
5. **TLS 到工作台**：通过 HTTPS 连接私有 ALB，校验证书，并以工作台域名作为 SNI；保留 ALB 的粘性 Cookie。
6. **注销**：清除代理会话，并调用 IdP 的结束会话接口。

常见实现有 oauth2-proxy、企业 API 网关或统一认证网关。以 oauth2-proxy 为例（示意，参数以其版本文档为准）：

```
oauth2-proxy \
  --provider=oidc \
  --oidc-issuer-url=https://idp.example.com/realms/corp \
  --client-id=sage-workbench --client-secret-file=/etc/sage/client-secret \
  --redirect-url=https://workbench.example.com/oauth2/callback \
  --upstream=https://workbench.example.com/ \
  --cookie-secure=true --cookie-httponly=true --cookie-samesite=lax \
  --pass-authorization-header=true \
  --skip-provider-button=true
```

此例转发的是 ID Token，SAGE 的 `oidc.audience` 应设为 `sage-workbench`（客户端 ID）。

### 2.5 MCP 与程序化调用

外部数据 Agent 和脚本直接调用 `ContextMcpUrl`（`https://<工作台域名>/mcp`）和 `/v1/*`：

- **代表最终用户**（推荐）：Agent 应用通过授权码 + PKCE 或设备码流程取得用户令牌，Agent 看到的数据范围就是该用户的权限。
- **服务账号**：IdP 支持客户端凭据流程时，以客户端身份取得令牌（`sub` 通常是客户端 ID），在 `oidc.roles` 或 `accessGroups` 中为它授予最小的角色和维度取值。
- 令牌应短期有效（建议不超过 1 小时）。`/mcp` 请求如果带 `Origin` 头，必须等于部署配置的工作台地址，否则拒绝，防止网页脚本跨站调用。
- 每个用户每分钟的 MCP `execute_sql` / `query_metric` 次数受 `rateLimits.sqlPerMinute`（默认 60）限制，Playground 提问受 `askPerMinute`（默认 20）限制，超出返回 429。

### 2.6 AgentCore 内部调用链

Playground 问答经 Amazon Bedrock AgentCore 编排，身份在整条链路上保持为提问人：

1. 工作台收到 `/v1/ask`，先验证提问人令牌和 Context 授权。
2. 工作台调用 AgentCore 时，把提问人的 `Authorization` 放在自定义头 `X-Amzn-Bedrock-AgentCore-Runtime-Custom-SageAuthorization` 中；AgentCore 运行时只放行这一个自定义头。
3. Agent 用同一个令牌回调工作台的 `/mcp`（443）和模型中转 `/internal/model/semantic-*`（8443）。工作台对每次回调**重新验证令牌**，并再次检查 Context、维度取值和草稿权限。
4. 模型中转端口 8443 只允许 AgentCore 安全组访问；443 端口上的 `/internal/*` 一律返回 404。DeepSeek 等模型的 API Key 只在工作台内使用，不交给 Agent。

## 3. 授权

### 3.1 角色

| 角色 | 主要权限 |
| --- | --- |
| `planner`（问数用户） | Playground 提问、MCP 查询 |
| `bi_reader` | 只读指标 |
| `editor`（编辑者） | 提问；查看与编辑语义模型、本体、业务规则、标准问题；扫描；试运行；提交审核 |
| `reviewer`（审核者） | 查看语义模型与本体；审核与批准修订 |
| `quality_owner` | 查看语义模型与质量检查 |
| `admin`（管理员） | 以上全部，外加 Context 管理（`catalog.admin`） |

完整权限表见 `runtime/workbench/authz/identity.mjs` 的 `rolePermissions`。

### 3.2 授权的三个来源

| 来源 | 配置位置 | 适用 |
| --- | --- | --- |
| 主体绑定 `oidc.roles` | 部署配置，按 `sub` 授予 | 平台管理员、少量服务账号 |
| 访问组 `accessGroups` | 部署配置，企业 IdP 组 → 角色、Context、维度取值，并部署专属数据角色 | **推荐**，所有业务用户 |
| Context 授权 | 工作台“访问控制”页，按访问组或 `sub` 授予 | Context 管理员日常维护 |

- **平台管理员**：部署配置中授予 `admin` 的身份，可以新建 Context、浏览 Glue、挂载数据源。
- **Context 管理员**：在某个 Context 的“访问控制”页被授予 `admin`，只能管理该 Context 的成员、文档和设置，不能挂载数据源。

### 3.3 职责分离

- 修订必须由**另一名**审核者批准；提交人批准自己的修订会被拒绝。
- 审核者不能跳过发布门禁，也不能重新运行门禁；门禁以服务身份检查业务规则、以提交人身份运行标准问题。
- 草稿（未审核的修订）能读取的表和行级权限列以已批准修订和 Context 配置为准，草稿自身不能扩大权限。

### 3.4 行级权限维度

Context 可以设置行级权限维度（例如“区域”），每条授权带有可见的维度取值（例如 `NORTH`）。查询必须按这些取值过滤权限列；不设置维度的 Context，授权覆盖整个 Context。

## 4. 数据访问控制

每条 Playground 或 MCP 查询经过两层控制：

### 4.1 工作台预检

1. 词法检查：只允许单条只读 `SELECT`，拒绝写语句、多语句和危险函数。
2. Athena `EXPLAIN (TYPE IO)`：取得实际读取的表和过滤条件，确认只读该 Context 的表，并按提问人的维度取值过滤了权限列；否则返回 `SQL_TABLE_FORBIDDEN` 或 `SQL_SCOPE_REQUIRED`，Agent 可据此修正。预检以服务身份执行，因为数据单元过滤器会对受限角色隐藏输入表。
3. 确定性指标由编译器按指标定义生成 SQL，同样经过预检。

### 4.2 AWS 强制执行

1. **按访问组的 IAM 角色**：工作台以 STS `AssumeRole` 取得提问人所属访问组的数据角色凭据。
   - 信任策略只允许工作台任务角色扮演，并要求 `sts:SetSourceIdentity` 和 `sts:TagSession`。
   - 会话 `SourceIdentity` 为提问人的 `sub`（不符合 STS 字符规则时为 `sub-` 加签发方与 `sub` 的摘要），会话标签 `sage:group`，会话时长 15 分钟（角色最长 1 小时）。CloudTrail 中可按 `SourceIdentity` 追溯到具体用户。
2. **专属 Athena 工作组**：每个访问组一个工作组，强制工作组设置，限制单次扫描字节数，查询结果写入独立 S3 前缀（SSE-S3 加密），组之间不能读取彼此的结果。
3. **Lake Formation**：批准修订、保存授权或维度取值时，工作台为每个访问组和每张带权限列的表维护名为 `sage_<组>_<表>` 的数据单元过滤器（例如 `region_code IN ('NORTH')`），排除标记为“受限”的列，并把过滤器的 `SELECT` 授予组角色。即使绕过工作台直接用组角色查询，也只能读到被授权的行列。

注意：

- 按 `oidc.roles` 绑定 `sub` 的用户没有专属数据角色，查询以工作台任务角色执行，只受第 1 层预检约束。生产环境的业务用户应全部使用访问组。
- 一个用户同时属于多个对同一 Context 有问数权限的访问组时，无法确定使用哪个数据角色，查询以 `ACCESS_AMBIGUOUS` 拒绝。
- `IAMAllowedPrincipals`、LF-Tag 授权以及不以 `sage_` 开头的过滤器不受 SAGE 管理，可能放宽访问，应由数据湖管理员清理。

## 5. 网络与传输

- 工作台 ALB 是**内网负载均衡器**，位于私有子网，没有公网入口。443 入站只允许配置的企业入口网段、SSM 会话连接器和 AgentCore 安全组；8443 只允许 AgentCore。
- TLS 使用 ACM 证书和 ALB 推荐的 TLS 安全策略。ALB 到工作台任务在 VPC 内转发。
- 工作台、RDF4J、AgentCore 都在私有子网，出站经 NAT（访问 JWKS 和模型 API），访问 S3 经 S3 网关终端节点。
- 运维通过 SSM 会话连接器端口转发访问私有 ALB，连接器不开放任何入站端口。

## 6. 应用层防护

- **安全响应头**：`Content-Security-Policy` 只允许同源脚本、样式和请求，禁止被嵌入（`frame-ancestors 'none'`）、禁止表单外发；`X-Content-Type-Options: nosniff`；接口响应 `Cache-Control: no-store`；`Referrer-Policy: no-referrer`。
- **输入约束**：除修订对比外，接口不接受查询字符串；请求体有大小上限；所有标识（Context、修订、规则）按固定格式校验。
- **前端**：界面用 DOM API 构建，不拼接 HTML；使用指南在服务端渲染并转义全部文本。
- **限流**：按用户每分钟限制提问与 SQL 次数，计数存于 DynamoDB，按用户标识摘要。

## 7. 密钥与数据保护

- **模型 API Key**：存放在 AWS Secrets Manager。工作台容器内的 Secrets Manager Agent 与 `asm-exec` 在启动时解析，密钥不写入部署配置、环境变量文件、日志或前端；配置了模型但密钥解析失败时工作台拒绝启动。
- **状态存储**：S3 状态桶开启版本控制和 SSE-S3 加密，强制 TLS，阻止公共访问；删除栈时保留。DynamoDB 会话表使用默认加密。AgentCore 日志使用 KMS 客户管理密钥加密。
- **发送给模型的数据**：扫描只发送表结构、统计值和低基数非敏感列的样例值（可关闭；机密和受限列的样例值不发送）；AI 本体建议只发送概念层与文档章节；问答默认不发送结果行，开启 `semantic.answerWithModel` 后才发送。

## 8. 审计与监控

- 工作台为每个请求输出结构化日志，包含 `requestId`、操作、身份（`iss`、`sub`）、Context、授权决定与结果；MCP 工具调用、发布门禁、规则运行、每日质量检查各有事件类型（如 `sage.context.tool`、`sage.semantic.quality`）。
- CloudTrail 记录组角色会话的 `SourceIdentity`；Athena 查询历史按访问组工作组分开。
- CloudWatch 告警覆盖工作台 5XX、时延、资源、健康目标数、Context SQL 失败和每日质量检查失败，可发送到 SNS。
- 工作台还记录 Context 新建、数据源挂载、授权变更和修订审核历史。

## 9. 对接企业身份系统：操作步骤

### 9.1 IdP 需要满足的条件

| 要求 | 说明 |
| --- | --- |
| 标准 OIDC | 有固定的签发方地址（`iss`）和 HTTPS JWKS 地址 |
| JWT 令牌 | 转发给 SAGE 的令牌为 RS256 签名的 JWT，带 `iss`、`aud`、`sub`、`exp` |
| 稳定的用户标识 | `sub` 对同一用户长期不变，且不会复用 |
| 用户组声明 | 令牌中带用户组（声明名可配置），用于映射访问组 |
| 网络可达 | 工作台任务能经 NAT 或专线访问 JWKS |

企业微信、钉钉、飞书等使用自有 OAuth 协议、不直接签发标准 OIDC JWT 的身份源，需要先接入支持 OIDC 的 IDaaS 或统一认证平台，由它向 SAGE 签发令牌。

### 9.2 步骤

1. **在 IdP 注册应用**：为登录代理注册机密客户端，回调地址为代理的回调 URL；需要时为 SAGE API 定义受众（audience）。
2. **配置令牌内容**：签名算法 RS256；加入用户组声明；访问令牌有效期建议 1 小时以内，启用刷新令牌。
3. **建立用户组**：例如 `sage-north-planners`、`sage-ecommerce-editors`、`sage-reviewers`，按业务和区域划分，避免一个人同时属于对同一 Context 有问数权限的两个组。
4. **填写部署配置**：

```json
{
  "oidc": {
    "issuer": "https://idp.example.com/realms/corp",
    "audience": "sage-workbench",
    "jwksUrl": "https://idp.example.com/realms/corp/protocol/openid-connect/certs",
    "groupsClaim": "groups",
    "roles": { "platform-admin-subject-id": ["admin"] }
  },
  "accessGroups": [
    { "id": "north-planners", "idpGroups": ["sage-north-planners"],
      "grants": [{ "role": "planner", "domainId": "ecommerce", "scopes": ["NORTH"] }] },
    { "id": "ecommerce-editors", "idpGroups": ["sage-ecommerce-editors"],
      "grants": [{ "role": "editor", "domainId": "ecommerce", "scopes": ["NORTH", "WEST"] }] }
  ]
}
```

   内部 CA 签发的 JWKS 证书填写 `oidc.jwksCaPem`。用 `npm run deploy` 部署后，每个访问组会获得专属数据角色和 Athena 工作组。
5. **部署登录代理**：按 [2.4](#24-浏览器登录企业登录代理) 配置，并把工作台域名解析到代理。
6. **验证**：
   - 不带令牌调用 `GET /v1/me` 返回 401；带有效令牌返回用户标识和角色。
   - 篡改令牌、`aud` 不符、过期令牌都返回 401；临时阻断 JWKS 时返回 503。
   - 工作台“系统设置 → 当前身份”显示匹配到的访问组。
   - 问数用户只能看到授权的维度取值；越权提问被拒绝。
   - CloudTrail 中组角色会话的 `SourceIdentity` 为该用户。
7. **移除验证用的测试签发方**（见第 10 节）。

### 9.3 常见 IdP 提示

具体菜单和参数以各 IdP 官方文档为准。

| IdP | 要点 |
| --- | --- |
| Keycloak | 签发方为 `https://<主机>/realms/<realm>`，JWKS 为 `.../protocol/openid-connect/certs`；用受众映射器加入 SAGE 受众，用组成员映射器输出 `groups`（关闭完整路径时组名不带 `/`） |
| Microsoft Entra ID（含世纪互联运营版本） | 为 SAGE 注册 API 应用并以其应用 ID URI 作为受众；令牌中的组默认是组对象 ID，`idpGroups` 需填写这些 ID；世纪互联版本的签发方与 JWKS 地址与全球版不同 |
| Okta | 使用自定义授权服务器签发访问令牌，`aud` 为该服务器的受众；添加 `groups` 声明并设置过滤条件 |
| ADFS | 使用 OIDC 应用组，签发方形如 `https://<主机>/adfs`；通过声明规则输出用户组 |
| 国内 IDaaS（如 Authing、阿里云 IDaaS） | 选择标准 OIDC 应用，确认访问令牌为 RS256 JWT 并能输出用户组 |

## 10. 验证环境的测试签发方

`sage-prodval` 没有接入企业 IdP。为验收，运维在执行机上生成了一对 RSA 密钥，作为临时签发方：

- **公钥**：以 JWKS 形式由工作台 ALB 上的一条固定响应规则提供，地址 `https://workbench.sage-prodval.sage.invalid/.well-known/jwks.json`，配合私有托管区解析。这条规则和托管区在仓库之外单独部署，仅用于验证。
- **私钥**：`oidc.key`，保存在执行机的 `.sage-local/` 目录。验收脚本和命令行用它为指定的 `sub`（例如 `cnval-admin`）签发短期令牌，因此可以“直接以管理员登录”。
- **风险**：任何持有该私钥的人都能以任意身份访问。它只能用于验证环境，**不得用于生产**。

切换到企业 IdP 后：

1. 把部署配置的 `oidc.issuer`、`oidc.audience`、`oidc.jwksUrl` 改为企业 IdP，移除测试用户的 `oidc.roles` 绑定，按 9.2 配置访问组并重新部署。
2. 删除 ALB 上提供 `/.well-known/jwks.json` 的固定响应规则，以及仅为测试签发方创建的私有托管区记录。
3. 删除执行机上的 `oidc.key` 和由它签发的任何令牌缓存。

## 11. 上线检查清单

- [ ] 已接入企业 IdP，测试签发方及其私钥已删除。
- [ ] 登录代理覆盖 `Authorization`、校验同源写请求、使用安全的会话 Cookie。
- [ ] 业务用户全部通过访问组授权；`oidc.roles` 只保留平台管理员和必要的服务账号。
- [ ] 没有用户同时属于对同一 Context 有问数权限的两个访问组。
- [ ] 所有挂载的表存储位置已在 Lake Formation 注册；已清理 `IAMAllowedPrincipals` 等不受 SAGE 管理的授权。
- [ ] 敏感列已标记为机密或受限；按需关闭扫描时发送样例值；确认是否开启 `answerWithModel`。
- [ ] ALB 入口网段只包含企业入口；告警已接入 SNS 和值班。
- [ ] CloudTrail 已启用，并按 `SourceIdentity` 抽查过一次查询。
