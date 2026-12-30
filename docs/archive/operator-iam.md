# 中国区 CDK 与验收权限

> 开发归档。当前部署和运行方式见[生产部署手册](../production.md)。

使用与 `cn` 同一个账户的管理员先确认中国区的现代 CDK bootstrap。SAGE 默认使用 `hnb659fds`。若 bootstrap 尚未部署，由管理员用组织批准的执行策略运行 `cdk bootstrap`，这一步由账号平台方管理。CloudFormation 执行角色须能创建数据栈与运行栈中的资源。为引导角色配置允许本账户部署身份接管的信任。 [CDK bootstrap](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-env.html) · [Bootstrap 引导角色](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-env.html#bootstrapping-env-roles)

在 SAGE 仓库根目录生成同账户策略。

```bash
sage_account=$(aws sts get-caller-identity --profile cn --query Account --output text)
node scripts/operator-policy.mjs "$sage_account" cn-northwest-1
```

| JSON | 用途 |
| --- | --- |
| `.sage-local/iam/bootstrap.json` | 一次性附加。覆盖默认中国区 CDKToolkit 的引导与回收权限。此策略与使用默认 CloudFormation 执行策略且无需自建 KMS 密钥的命令配套。 |
| `.sage-local/iam/lf-table-owner-grant.json` | 在采用 Lake Formation 的目录内，允许已拥有表权限的装载者临时调用 GrantPermissions。由装载者只向 Ontop 角色授予示例表的 SELECT。 |
| `.sage-local/iam/cdk-roles.json` | 允许 `cn` 接管该账户和区域里的部署、查找、文件和镜像发布角色。CloudFormation 执行角色由 CDK 部署角色传递。 |
| `.sage-local/iam/seed-data.json` | 允许 `cn` 查询 SAGE 输出、在专用工作组创建或验收示例表，以及访问相应的 S3 前缀。 |
| `.sage-local/iam/session-access.json` | 允许 `cn` 使用 Session Manager 转发到带 SAGE 标签的连接器及管理该用户自己的会话。 |

将需要使用的文件分别作为客户托管策略绑定到 `cn` 对应的 IAM 用户。IAM 用户的普通内联策略大小按用户聚合计入 2048 字符额度，因此采用独立的客户托管策略。生成目录已加入 Git 忽略。策略假设 SAGE 区域、默认 CDK qualifier、工作组和数据桶按运行手册创建。S3 桶名包含目标账户和区域，数据装载策略只覆盖 `data/` 与 `results/sage-seed/` 两个前缀。若使用自定义 bootstrap、SCP、权限边界或 Lake Formation 管理示例表，由管理员按组织权限模型补齐相应授权。 [IAM 配额](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html) · [Session Manager 权限](https://docs.aws.amazon.com/systems-manager/latest/userguide/getting-started-restrict-access-quickstart.html)

若管理员批准由普通部署身份一次性引导，把 `bootstrap.json` 作为独立客户托管策略暂时附加。它配合与 AWS CDK 默认相同的 CloudFormation 执行角色 `AdministratorAccess`，授权范围包含建立部署授权链。使用前确认该执行角色策略符合账户要求，完成引导后移除一次性策略。使用自定义执行策略时由账户管理员走下文的引导流程。普通部署保留 `cdk-roles.json`。

```bash
npx cdk bootstrap --profile cn --region cn-northwest-1 --no-bootstrap-customer-key
```

重跑前检查失败栈状态。若仍为 `ROLLBACK_FAILED`，先确认它是本次失败的新建引导栈并由具备相应权限的操作者清理。若 AWS 报同名资产桶已存在，先检查其归属和保留对象，再决定是否接管或使用新的资产桶名。

部署顺序为 CDK 数据栈、装载脚本、CDK 运行栈、Session Manager 连接和烟测。CloudFormation 的部署权限只授给账号批准的操作者。按组织策略管理引导角色权限以及测试完成后的访问权限。

## 管理员检查或初始化中国区 CDK 引导

如果 `cn` 可以查询 `SageData` 或示例 Glue 数据库，但 CDK 仍报 `sts:AssumeRole AccessDenied`，由同账户管理员使用自己的 AWS CLI profile 检查引导栈和角色。普通数据装载身份的权限不覆盖这些诊断命令。若运行 bootstrap 时在 `DescribeStacks(CDKToolkit)` 收到 `AccessDenied`，命令尚未判断引导栈是否存在。先换用有权管理本账户引导栈的 profile。

```bash
# 在已选定管理员 AWS_PROFILE 的终端执行
export AWS_REGION=cn-northwest-1
sage_account=$(aws sts get-caller-identity --query Account --output text)
aws cloudformation describe-stacks --stack-name CDKToolkit \
  --query 'Stacks[0].{Status:StackStatus,Outputs:Outputs}'
aws ssm get-parameter --name /cdk-bootstrap/hnb659fds/version --query Parameter.Value
for sage_purpose in deploy file-publishing image-publishing lookup; do
  aws iam get-role --role-name "cdk-hnb659fds-${sage_purpose}-role-${sage_account}-${AWS_REGION}" \
    --query 'Role.{Name:RoleName,Trust:AssumeRolePolicyDocument}'
done
```

- 若默认引导栈和角色尚未创建，管理员用获批的 CloudFormation 执行策略创建引导栈。用户侧的 `cdk-roles.json` 只授予接管权限。
- 若引导栈使用了自定义 qualifier 或不同名称，先让 SAGE 的栈合成器、角色策略和引导环境一致。
- 若默认角色已经存在，核对角色的信任策略是否允许账号中的部署主体，`cn` 实际对应的 IAM 用户是否获得 `sts:AssumeRole`。同时检查权限边界和适用的 SCP。仅授予读取版本参数的权限，CDK 仍无法发布资产或部署项目栈。

首次建立引导环境时，沿用上方选定的管理员 profile 和账户，填入获批的 CloudFormation 执行策略 ARN，再运行下列命令。 [CDK 引导与信任](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-customizing.html) · [IAM 角色信任](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_update-role-trust-policy.html)

```bash
: "${SAGE_CFN_EXECUTION_POLICY_ARN:?Set the approved CloudFormation execution policy ARN}"
npx cdk bootstrap "aws://${sage_account}/${AWS_REGION}" \
  --cloudformation-execution-policies "$SAGE_CFN_EXECUTION_POLICY_ARN"
```

管理员确认引导栈和角色就绪后，切回 `cn` 执行[项目部署步骤](china.md#1-确认环境并部署数据栈)。
