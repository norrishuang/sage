#!/usr/bin/env python3
"""Generates docs/architecture/sage-architecture.drawio: the lightweight SAGE deployment with AWS icons.

Run: python3 docs/architecture/make-architecture.py && \
  /Applications/draw.io.app/Contents/MacOS/draw.io -x -f png -s 2 -o docs/architecture/sage-architecture.png docs/architecture/sage-architecture.drawio
"""
from pathlib import Path
from xml.sax.saxutils import escape

cells = []
ids = iter(range(2, 10_000))


def add(value, style, x, y, w, h, parent='1', vertex=True, cid=None):
    cid = cid or 'n' + str(next(ids))
    cells.append(f'<mxCell id="{cid}" value="{escape(value, {chr(34): "&quot;"})}" style="{style}" '
                 f'{"vertex" if vertex else "edge"}="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry"/></mxCell>')
    return cid


def edge(source, target, label='', dashed=False, color='#24384A', exit=None, entry=None, points=None):
    cid = 'e' + str(next(ids))
    style = (f'edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=block;endFill=1;strokeWidth=1.6;strokeColor={color};'
             f'fontSize=11;fontColor=#1B2A36;labelBackgroundColor=#FFFFFF;' + ('dashed=1;dashPattern=6 4;' if dashed else ''))
    if exit:
        style += f'exitX={exit[0]};exitY={exit[1]};exitDx=0;exitDy=0;'
    if entry:
        style += f'entryX={entry[0]};entryY={entry[1]};entryDx=0;entryDy=0;'
    geometry = '<mxGeometry relative="1" as="geometry">'
    if points:
        geometry += '<Array as="points">' + ''.join(f'<mxPoint x="{px}" y="{py}"/>' for px, py in points) + '</Array>'
    geometry += '</mxGeometry>'
    cells.append(f'<mxCell id="{cid}" value="{escape(label)}" style="{style}" edge="1" parent="1" source="{source}" target="{target}">{geometry}</mxCell>')
    return cid


COLORS = {'compute': '#ED7100', 'storage': '#7AA116', 'database': '#C925D1', 'analytics': '#8C4FFF', 'security': '#DD344C',
          'management': '#E7157B', 'network': '#8C4FFF', 'ml': '#01A88D', 'containers': '#ED7100', 'general': '#232F3E'}


def icon(name, label, x, y, category, size=56):
    style = (f'sketch=0;outlineConnect=0;fontColor=#1B2A36;gradientColor=none;fillColor={COLORS[category]};strokeColor=#ffffff;dashed=0;'
             f'verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;'
             f'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.{name};')
    return add(label, style, x, y, size, size)


def plain_icon(shape, label, x, y, color='#232F3E', size=48):
    style = (f'sketch=0;outlineConnect=0;fontColor=#1B2A36;gradientColor=none;fillColor={color};strokeColor=none;dashed=0;'
             f'verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;aspect=fixed;shape=mxgraph.aws4.{shape};')
    return add(label, style, x, y, size, size)


def group(kind, label, x, y, w, h, stroke, fill='none', dashed=False):
    style = (f'points=[];outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=13;fontStyle=1;container=0;pointerEvents=0;'
             f'collapsible=0;recursiveResize=0;shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.{kind};strokeColor={stroke};fillColor={fill};'
             f'verticalAlign=top;align=left;spacingLeft=30;fontColor={stroke};' + ('dashed=1;' if dashed else 'dashed=0;'))
    return add(label, style, x, y, w, h)


def box(label, x, y, w, h, stroke='#5E7889', fill='#F3F7FA', dashed=False, bold=True, size=12, align='center'):
    style = (f'rounded=0;whiteSpace=wrap;html=1;strokeColor={stroke};fillColor={fill};fontColor=#1B2A36;fontSize={size};'
             f'verticalAlign=top;align={align};spacing=8;' + ('fontStyle=1;' if bold else '') + ('dashed=1;' if dashed else ''))
    return add(label, style, x, y, w, h)


def note(text, x, y, w, h, size=11, color='#4F6779', align='left'):
    return add(text, f'text;html=1;whiteSpace=wrap;fontSize={size};fontColor={color};align={align};verticalAlign=top;', x, y, w, h)


# Title
note('<b style="font-size:20px;color:#24384A">SAGE 架构（轻量模式 · AWS 中国区宁夏 cn-northwest-1）</b>', 20, 10, 900, 30, 20, '#24384A')
note('业务用户与数据 Agent 通过企业内网访问；数据保留在客户自己的 Glue / S3 中，按用户组由 Lake Formation 强制行列权限。', 20, 42, 1100, 20)

# Enterprise network
group('group_corporate_data_center', '企业网络', 20, 80, 250, 700, '#5E7889', '#FFFFFF')
users = plain_icon('users', '① 业务用户 / 编辑者 / 审核者<br>（浏览器）', 110, 120)
proxy = plain_icon('traditional_server', '② 企业登录代理<br>（OIDC 会话，转发 Bearer）', 110, 270)
agent_client = plain_icon('generic_application', '③ 外部数据 Agent<br>（MCP 客户端，Bearer）', 110, 420)
idp = plain_icon('client', '企业 IdP<br>（OIDC / 用户组）<br><span style="color:#4F6779">工作台经 NAT 读取 JWKS</span>', 110, 560)
ops = plain_icon('user', '运维人员<br>（SSM 端口转发）', 114, 690, size=40)

# External model
group('group_on_premise', '互联网', 1240, 70, 260, 150, '#5E7889', '#FFFFFF', dashed=True)
deepseek = plain_icon('generic_application', 'DeepSeek API<br>（扫描归纳、生成 SQL、组织回答）', 1346, 105)

# AWS cloud and region
group('group_aws_cloud_alt', 'AWS 云（中国区）', 300, 240, 1500, 800, '#232F3E', '#FFFFFF')
group('group_region', '宁夏区域 cn-northwest-1', 320, 275, 1460, 750, '#00A4A6', '#FFFFFF', dashed=True)
group('group_vpc', 'VPC（2 个可用区 · 私有子网 · NAT 出口）', 345, 315, 820, 690, '#8C4FFF', '#F8F6FF')

agentcore = icon('bedrock', '⑤ Bedrock AgentCore Runtime<br>SAGE Agent（MCP 客户端）<br>Playground 问答在这里编排', 712, 370, 'ml')
cells[-1] = cells[-1].replace('verticalLabelPosition=bottom;verticalAlign=top;align=center;', 'labelPosition=right;verticalLabelPosition=middle;verticalAlign=middle;align=left;spacingLeft=6;')
nat = plain_icon('nat_gateway', 'NAT 网关', 1060, 380, '#8C4FFF', 44)
alb = icon('elastic_load_balancing', '④ 私有 ALB<br>443：UI / API / MCP<br>8443：模型中转', 400, 560, 'network')
workbench = box('<b>Workbench（ECS Fargate，2 个任务）</b><br><span style="font-weight:normal;font-size:11px">工作台 UI · REST API · <b>MCP Server</b><br>'
                'OIDC 校验 · 扫描与 LLM 归纳 · 审核发布<br>EXPLAIN 校验 · 确定性指标编译<br>业务规则 · 发布门禁 · 每日质量检查<br>'
                'Lake Formation 同步 · 模型中转</span>', 600, 500, 280, 180, '#ED7100', '#FFF7EF')
cells[-1] = cells[-1].replace('spacing=8;', 'spacing=8;spacingTop=40;')
add('', 'sketch=0;outlineConnect=0;fontColor=#232F3E;fillColor=#ED7100;strokeColor=#ffffff;dashed=0;html=1;aspect=fixed;'
        'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.fargate;', 723, 508, 34, 34)
rdf4j = box('<b>RDF4J 语义图（ECS Fargate）</b><br><span style="font-weight:normal;font-size:11px">已批准修订的 RDF 图 · Cloud Map 内网 DNS</span>',
            615, 790, 250, 70, '#ED7100', '#FFF7EF')
efs = icon('elastic_file_system', 'EFS<br>图数据', 900, 800, 'storage', 48)
connector = icon('ec2', 'SSM 会话连接器<br>（EC2 t3.micro）', 404, 860, 'compute', 48)
s3_endpoint = plain_icon('endpoints', 'S3 网关终端节点', 1060, 880, '#8C4FFF', 44)

# Regional services
def region_box(label, x, y, w, h, stroke, fill):
    return add(label, f'rounded=0;whiteSpace=wrap;html=1;strokeColor={stroke};fillColor={fill};fontColor={stroke};fontSize=13;fontStyle=1;'
               'verticalAlign=top;align=left;spacingLeft=10;spacingTop=4;', x, y, w, h)

region_box('状态与可观测性', 1195, 315, 560, 185, '#7AA116', '#F7FAF2')
s3_state = icon('s3', 'S3 状态桶（版本控制）<br>admin/ · documents/ · semantic/', 1240, 350, 'storage', 48)
ddb = icon('dynamodb', 'DynamoDB<br>Playground 会话', 1400, 350, 'database', 48)
cloudwatch = icon('cloudwatch_2', 'CloudWatch<br>日志 · 指标 · 告警', 1535, 350, 'management', 48)
sns = icon('sns', 'SNS<br>告警通知', 1670, 350, 'management', 48)

region_box('客户数据湖与权限（按提问人所属访问组执行）', 1195, 520, 560, 320, '#8C4FFF', '#F8F6FF')
sts = icon('identity_and_access_management', 'IAM / STS<br>每个访问组一个数据角色<br>SourceIdentity = 用户', 1240, 560, 'security', 48)
athena = icon('athena', 'Athena<br>每组专属工作组<br>扫描字节上限', 1410, 560, 'analytics', 48)
lf = icon('lake_formation', 'Lake Formation<br>数据单元过滤器（行级）<br>表与列授权', 1600, 560, 'analytics', 48)
glue = icon('glue', 'Glue Data Catalog<br>客户数据库与表', 1300, 720, 'analytics', 48)
lake = icon('s3', 'S3 数据湖<br>客户数据 + 演示数据', 1600, 720, 'storage', 48)

region_box('密钥与镜像', 1195, 860, 560, 145, '#DD344C', '#FFF5F6')
secrets = icon('secrets_manager', 'Secrets Manager<br>DeepSeek API Key', 1240, 895, 'security', 44)
kms = icon('key_management_service', 'KMS<br>日志与凭据加密', 1410, 895, 'security', 44)
ecr = icon('ecr', 'ECR<br>CDK 镜像资产', 1600, 895, 'containers', 44)

# Flows
edge(users, proxy, '', exit=(1, 0.5), entry=(1, 0.5), points=[(240, 144), (240, 294)])
edge(proxy, alb, '企业 OIDC 令牌', exit=(1, 0.5), entry=(0, 0.25), points=[(330, 294), (330, 574)])
edge(agent_client, alb, 'MCP', exit=(1, 0.5), entry=(0, 0.75), points=[(350, 444), (350, 602)])
edge(alb, workbench, 'UI / API / MCP', entry=(0, 0.5))
edge(workbench, agentcore, '', exit=(0.5, 0), entry=(0.5, 1))
edge(agentcore, alb, '⑥ 回调 MCP 工具与模型中转', dashed=True, exit=(0, 0.5), entry=(0.5, 0), points=[(428, 398)])
edge(workbench, nat, '', dashed=True, exit=(0.85, 0), entry=(0.5, 1), points=[(838, 475), (1082, 475)])
edge(nat, deepseek, 'LLM 调用（密钥运行时解析）', dashed=True, exit=(0.5, 0), entry=(0, 0.5), points=[(1082, 129)])
edge(workbench, s3_state, '状态、文档、修订', exit=(1, 0.1), entry=(0, 0.5), points=[(1180, 518), (1180, 374)])
edge(workbench, sts, '⑦ AssumeRole（按访问组）', exit=(1, 0.75), entry=(0, 0.5), points=[(1200, 635), (1200, 584)])
edge(sts, athena, '⑧ SQL')
edge(athena, lf, '⑨ 行列权限')
edge(lf, lake, '', exit=(1, 0.5), entry=(1, 0.5), points=[(1690, 584), (1690, 744)])
edge(workbench, glue, '扫描表结构', exit=(0.85, 1), entry=(0, 0.5), points=[(838, 744)])
edge(workbench, rdf4j, '批准修订写入图', exit=(0.5, 1), entry=(0.5, 0))
edge(rdf4j, efs, '')
edge(ops, connector, '端口转发', dashed=True, color='#5E7889', exit=(1, 0.5), entry=(0, 0.5), points=[(320, 710), (320, 884)])
edge(connector, alb, '', dashed=True, color='#5E7889', exit=(0, 0.5), entry=(0, 1), points=[(380, 884), (380, 616)])

# Legend and deployment notes
note('<b>CDK 栈（轻量模式）</b>：Data（演示数据湖与 Glue）· Runtime（VPC、ECS 集群、AgentCore、SSM 连接器）· Rdf4j（语义图与 EFS）· '
     'Workbench（ALB、工作台服务、状态桶、会话表、访问组角色与 Athena 工作组、告警）。<br>'
     '<b>高级模式</b>另含 Sources、VocBench、Quality（SHACL）、Supply、Metrics（Cube）、Release（Ontop）栈，仅用于早期补货治理流水线。<br>'
     '实线为请求方向；虚线为出站或运维路径。⑦–⑨ 每次查询都以提问人所属访问组的角色执行，并先经 EXPLAIN 校验表与行级权限维度。',
     20, 1055, 1780, 60, 12)

xml = ('<mxfile host="drawio"><diagram id="sage" name="SAGE 架构"><mxGraphModel dx="1800" dy="1100" grid="0" gridSize="10" guides="1" '
       'tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="1820" pageHeight="1130" math="0" shadow="0">'
       '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' + ''.join(cells) + '</root></mxGraphModel></diagram></mxfile>')
out = Path(__file__).with_name('sage-architecture.drawio')
out.write_text(xml, encoding='utf-8')
print(out)
