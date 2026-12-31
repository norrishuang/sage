#!/usr/bin/env python3
"""Generates docs/architecture/mcp-integration.drawio: SAGE as one governed context service that any enterprise agent uses
through MCP.

Run: python3 docs/architecture/make-integration.py && \
  /Applications/draw.io.app/Contents/MacOS/draw.io -x -f png -s 1.5 -o docs/architecture/mcp-integration.png docs/architecture/mcp-integration.drawio
"""
from pathlib import Path
from xml.sax.saxutils import escape

cells = []
ids = iter(range(2, 10_000))


def add(value, style, x, y, w, h):
    cid = 'n' + str(next(ids))
    cells.append(f'<mxCell id="{cid}" value="{escape(value, {chr(34): "&quot;"})}" style="{style}" vertex="1" parent="1">'
                 f'<mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry"/></mxCell>')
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


COLORS = {'security': '#DD344C', 'analytics': '#8C4FFF', 'storage': '#7AA116', 'management': '#E7157B', 'network': '#8C4FFF',
          'ml': '#01A88D', 'compute': '#ED7100'}


def icon(name, label, x, y, category, size=52, label_right=False):
    position = ('labelPosition=right;verticalLabelPosition=middle;verticalAlign=middle;align=left;spacingLeft=6;' if label_right
                else 'verticalLabelPosition=bottom;verticalAlign=top;align=center;')
    style = (f'sketch=0;outlineConnect=0;fontColor=#1B2A36;gradientColor=none;fillColor={COLORS[category]};strokeColor=#ffffff;dashed=0;'
             f'{position}html=1;fontSize=12;aspect=fixed;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.{name};')
    return add(label, style, x, y, size, size)


def plain(shape, label, x, y, color='#232F3E', size=46):
    style = (f'sketch=0;outlineConnect=0;fontColor=#1B2A36;gradientColor=none;fillColor={color};strokeColor=none;dashed=0;'
             f'verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;aspect=fixed;shape=mxgraph.aws4.{shape};')
    return add(label, style, x, y, size, size)


def group(kind, label, x, y, w, h, stroke, fill='#FFFFFF', dashed=False):
    style = (f'points=[];outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=13;fontStyle=1;container=0;'
             f'pointerEvents=0;collapsible=0;recursiveResize=0;shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.{kind};strokeColor={stroke};'
             f'fillColor={fill};verticalAlign=top;align=left;spacingLeft=30;fontColor={stroke};' + ('dashed=1;' if dashed else 'dashed=0;'))
    return add(label, style, x, y, w, h)


def box(label, x, y, w, h, stroke='#5E7889', fill='#F3F7FA'):
    style = (f'rounded=0;whiteSpace=wrap;html=1;strokeColor={stroke};fillColor={fill};fontColor=#1B2A36;fontSize=11;'
             'verticalAlign=top;align=left;spacing=8;spacingTop=6;')
    return add(label, style, x, y, w, h)


def region(label, x, y, w, h, stroke, fill):
    return add(label, f'rounded=0;whiteSpace=wrap;html=1;strokeColor={stroke};fillColor={fill};fontColor={stroke};fontSize=13;'
               'fontStyle=1;verticalAlign=top;align=left;spacingLeft=10;spacingTop=4;', x, y, w, h)


def note(text, x, y, w, h, size=11, color='#4F6779'):
    return add(text, f'text;html=1;whiteSpace=wrap;fontSize={size};fontColor={color};align=left;verticalAlign=top;', x, y, w, h)



note('<b style="font-size:20px;color:#24384A">SAGE 与企业 Agent 的 MCP 集成</b>', 20, 10, 900, 30, 20, '#24384A')
note('SAGE 只做上下文治理与受控执行：把数据表和业务文档整理成经审核的 Context，以标准 MCP 提供给任何 Agent。Agent 可以随时替换，口径、权限和审计留在 SAGE。', 20, 42, 1560, 20)

# Any MCP client
region('任意 MCP 客户端（企业自己的 Agent）', 20, 80, 360, 610, '#ED7100', '#FFF7EF')
clients = [
    '<b>Bedrock AgentCore 上的 Agent</b><br>Strands Agents、自研 Agent Runtime',
    '<b>开发者与 IDE 助手</b><br>Claude Code、Kiro、Cursor 等',
    '<b>编排平台与框架</b><br>LangGraph、LlamaIndex、Dify、n8n 等',
    '<b>企业内部 Copilot 与业务系统</b><br>客服、运营、BI 助手，定时报表脚本',
    '<b>SAGE Playground</b><br>内置示例客户端，经 AgentCore 调用同一 MCP',
]
client_ids = []
for i, label in enumerate(clients):
    y = 125 + i * 108
    client_ids.append(box(label, 40, y, 300, 62, '#ED7100' if i < 4 else '#5E7889', '#FFFFFF' if i < 4 else '#F3F7FA'))
note('……任何支持 MCP 的 Agent', 40, 655, 190, 20, 12, '#ED7100')
idp = box('<b>企业身份提供方（IdP）</b><br>Keycloak / Entra ID / Okta / IDaaS<br>签发代表最终用户的 OIDC 令牌', 20, 710, 360, 70, '#5E7889', '#F3F7FA')

# MCP bus
bus = add('<b>MCP</b><br><br>Streamable<br>HTTP<br><br>+<br><br>Bearer<br>令牌', 'rounded=1;whiteSpace=wrap;html=1;strokeColor=#ED7100;fillColor=#ED7100;'
          'fontColor=#FFFFFF;fontSize=12;align=center;verticalAlign=middle;', 390, 125, 72, 494)

# SAGE
group('group_aws_cloud_alt', 'SAGE（部署在客户自己的亚马逊云科技中国区账号）', 480, 80, 680, 700, '#232F3E')
governors = plain('users', '平台管理员<br>编辑者 · 审核者', 520, 130)
workbench = box('<b>Workbench 管理面：按业务组织 Context</b><br>'
                '数据源（Glue）· 业务文档（SOP / 术语表）· 语义模型与指标口径 · 本体<br>'
                '质量门禁（业务规则、标准问题）· 双人审核发布 · 访问控制（用户组 × 行级维度）', 640, 125, 495, 72, '#24384A', '#F3F7FA')
mcp = box('<b>MCP Server　/mcp</b>　（无状态）<br><br>'
          '<b>list_contexts</b>　可用 Context 与维度取值<br><b>search_context</b>　表、指标、已验证查询、SOP 章节<br>'
          '<b>describe_table</b>　列、类型、权限列<br><b>query_metric</b>　确定性指标查询<br><b>execute_sql</b>　受控只读 SQL',
          505, 290, 300, 150, '#ED7100', '#FFF7EF')
guard = box('<b>受控执行</b><br>① 校验 OIDC 令牌（RS256，iss / aud / exp）<br>② 按用户组解析 Context 角色与维度取值<br>'
            '③ 只读 SELECT + EXPLAIN 预检表与权限列<br>④ 以该组 IAM 角色执行（STS，SourceIdentity = 用户）<br>⑤ 审计日志与限流',
            835, 290, 300, 150, '#5E7889', '#FFFFFF')
release = box('<b>只对外提供已批准的生效修订</b><br>草稿、扫描结果和未通过门禁的内容不会被 Agent 看到；每次调用携带 revision，修订变化时返回 RELEASE_STALE。',
              505, 480, 630, 62, '#7AA116', '#F6FAEE')
note('<b>MCP 是唯一的数据接口</b>：同一套工具、同一套权限，Playground 与外部 Agent 没有区别。'
     '口径、权限和审计都在 SAGE 内，更换 Agent 框架或模型不需要改动 Context。', 505, 570, 630, 50, 12, '#24384A')

# Customer data
region('客户数据（留在客户账号，不复制）', 1190, 80, 390, 700, '#8C4FFF', '#F8F6FF')
glue = icon('glue', 'Glue Data Catalog<br>表结构', 1230, 135, 'analytics', 48)
athena = icon('athena', 'Athena<br>按组的工作组', 1225, 340, 'analytics', 48)
lf = icon('lake_formation', 'Lake Formation<br>行列权限', 1360, 340, 'analytics', 48)
lake = icon('s3', 'S3 数据湖', 1495, 340, 'storage', 48)
model = icon('bedrock', '大模型（Bedrock / DeepSeek 等）<br>用于扫描归纳与 Playground', 1230, 540, 'ml', 48, label_right=True)

# Flows
for i, cid in enumerate(client_ids):
    edge(cid, bus, '', color='#ED7100', exit=(1, 0.5), entry=(0, (156 + i * 108 - 125) / 494))
edge(idp, client_ids[4], '登录取得令牌', dashed=True, exit=(0.85, 0), entry=(0.85, 1))
edge(bus, mcp, '', color='#ED7100', exit=(1, (365 - 125) / 494), entry=(0, 0.5))
edge(governors, workbench, '')
edge(workbench, mcp, '审核通过后发布', color='#7AA116', exit=(0.3, 1), entry=(0.75, 0), points=[(788, 250), (730, 250)])
edge(mcp, guard, '')
edge(workbench, glue, '扫描与挂载', dashed=True, exit=(1, 0.5), entry=(0, 0.5), points=[(1175, 161), (1175, 159)])
edge(guard, athena, '组角色', exit=(1, 0.5), entry=(0, 0.5))
edge(athena, lf, '')
edge(lf, lake, '')

note('接入一个新的 Agent 只需三样东西：MCP 端点 <b>https://&lt;工作台域名&gt;/mcp</b>、企业 IdP 签发的用户令牌、contextId。SAGE 不绑定任何 Agent 框架或模型。',
     20, 795, 1560, 30, 12)

xml = ('<mxfile host="drawio"><diagram id="sage-mcp" name="SAGE 与企业 Agent 的 MCP 集成"><mxGraphModel dx="1600" dy="840" grid="0" gridSize="10" '
       'guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="1600" pageHeight="850" math="0" shadow="0">'
       '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' + ''.join(cells) + '</root></mxGraphModel></diagram></mxfile>')
out = Path(__file__).with_name('mcp-integration.drawio')
out.write_text(xml, encoding='utf-8')
print(out)
