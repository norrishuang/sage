#!/usr/bin/env python3
"""Generates docs/architecture/security-integration.drawio: how SAGE authenticates users with an enterprise IdP and
keeps their identity through AgentCore down to Lake Formation.

Run: python3 docs/architecture/make-security.py && \
  /Applications/draw.io.app/Contents/MacOS/draw.io -x -f png -s 1.5 -o docs/architecture/security-integration.png docs/architecture/security-integration.drawio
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


note('<b style="font-size:20px;color:#24384A">SAGE 身份认证与安全集成</b>', 20, 10, 900, 30, 20, '#24384A')
note('身份来自企业 IdP；SAGE 只验证令牌，权限由 SAGE 配置决定；身份一路保持到 AgentCore 与 Lake Formation，数据权限由 AWS 强制执行。', 20, 42, 1300, 20)

# Enterprise network
group('group_corporate_data_center', '企业网络', 20, 80, 390, 820, '#5E7889')
users = plain('users', '业务用户（浏览器）', 70, 120)
proxy = box('<b>企业登录代理 / 认证网关</b><br>· OIDC 授权码 + PKCE 登录<br>· 服务端会话，HttpOnly / Secure Cookie<br>'
            '· 始终覆盖 Authorization 为用户令牌<br>· 写请求校验 Origin（防 CSRF）<br>· TLS 校验工作台证书', 40, 240, 250, 140, '#ED7100', '#FFF7EF')
idp = box('<b>企业身份提供方（IdP）</b><br>Keycloak / Entra ID / Okta / ADFS / IDaaS<br>· 签发 RS256 JWT（iss、aud、sub、exp）<br>'
          '· 发布 HTTPS JWKS 公钥<br>· 令牌带用户组声明（groups）', 40, 450, 250, 120, '#5E7889', '#F3F7FA')
agent = box('<b>外部数据 Agent / 脚本</b><br>· 授权码 / 设备码：代表最终用户<br>· 客户端凭据：服务账号<br>· ③ 以 Bearer 令牌调用 /mcp', 40, 650, 250, 100, '#5E7889', '#F3F7FA')

# AWS
group('group_aws_cloud_alt', '亚马逊云科技中国区', 440, 80, 1340, 820, '#232F3E')
group('group_vpc', 'VPC（私有子网，无公网入口）', 465, 120, 700, 760, '#8C4FFF', '#F8F6FF')
alb = icon('elastic_load_balancing', '私有 ALB（ACM 证书）<br>443：UI / API / MCP<br>8443：模型中转，仅 AgentCore<br>443 上 /internal/* 返回 404', 500, 300, 'network')
cells[-1] = cells[-1].replace('verticalLabelPosition=bottom;verticalAlign=top;', 'verticalLabelPosition=top;verticalAlign=bottom;')
workbench = box('<b>Workbench（ECS Fargate）</b><br>'
                '<b>① 令牌校验</b>：仅 RS256；iss、aud 精确匹配；必需 iss/aud/sub/exp；校验 exp/nbf<br>'
                '　JWKS 仅 HTTPS，缓存 10 分钟，未知 kid 30 秒后重取；不可用 → 503<br>'
                '<b>② 授权</b>：oidc.roles（按 sub）+ accessGroups（按 IdP 组）+ Context 授权<br>'
                '　角色与维度取值从不取自令牌；同属两个问数组 → ACCESS_AMBIGUOUS<br>'
                '<b>③ 预检</b>：只读 SELECT + EXPLAIN 校验表与权限列<br>'
                '<b>④ 防护</b>：CSP、限流、审计日志（iss/sub/requestId）', 700, 250, 440, 160, '#ED7100', '#FFF7EF')
agentcore = icon('bedrock', 'Bedrock AgentCore Runtime<br>只放行自定义头<br>…-Custom-SageAuthorization', 760, 560, 'ml', label_right=True)
nat = plain('nat_gateway', 'NAT 网关', 600, 160, '#8C4FFF', 42)
secrets = icon('secrets_manager', 'Secrets Manager<br>模型 API Key<br>（容器内 asm-exec 解析）', 1010, 700, 'security', 46)

region('数据权限（按提问人所属访问组强制执行）', 1190, 120, 565, 470, '#8C4FFF', '#F8F6FF')
sts = icon('sts', '⑦ STS AssumeRole（以提问人所属组）<br>SourceIdentity = 用户 sub<br>会话标签 sage:group · 15 分钟', 1230, 170, 'security', 48)
role = icon('role', '访问组数据角色<br>信任策略：仅工作台任务角色', 1450, 170, 'security', 48, label_right=True)
athena = icon('athena', 'Athena 专属工作组<br>扫描上限 · 独立结果前缀', 1230, 360, 'analytics', 48)
lf = icon('lake_formation', 'Lake Formation<br>sage_&lt;组&gt;_&lt;表&gt; 数据单元过滤器<br>排除受限列', 1450, 360, 'analytics', 48)
lake = icon('s3', 'S3 数据湖（客户数据）', 1640, 360, 'storage', 48)

region('审计与监控', 1190, 610, 565, 270, '#E7157B', '#FFF5FA')
cloudtrail = icon('cloudtrail', 'CloudTrail<br>按 SourceIdentity 追溯到用户', 1230, 650, 'management', 48)
cloudwatch = icon('cloudwatch_2', 'CloudWatch<br>审计日志 · 告警', 1450, 650, 'management', 48)

# Flows
edge(users, proxy, '① HTTPS + 会话 Cookie', exit=(1, 0.5), entry=(0.6, 0), points=[(190, 143)])
edge(proxy, idp, '② OIDC 登录，取得令牌', dashed=True, exit=(0.3, 1), entry=(0.3, 0))
edge(proxy, alb, '③ Authorization: Bearer JWT', exit=(1, 0.5), entry=(0, 0.3), points=[(450, 310), (450, 316)])
edge(agent, idp, '取得令牌', dashed=True, exit=(0.7, 0), entry=(0.7, 1))
edge(agent, alb, '', exit=(1, 0.5), entry=(0, 0.8), points=[(470, 700), (470, 342)])
edge(alb, workbench, 'TLS 终止后转发', exit=(1, 0.4), entry=(0, 0.35))
edge(workbench, nat, '④ 拉取 JWKS', dashed=True, exit=(0.05, 0), entry=(1, 0.5), points=[(722, 181)])
edge(nat, idp, '', dashed=True, exit=(0, 0.5), entry=(1, 0.25), points=[(420, 181), (420, 480)])
edge(workbench, agentcore, '⑤ 转发用户令牌（自定义头）', exit=(0.25, 1), entry=(0.5, 0))
edge(agentcore, alb, '⑥ 回调 /mcp 与 8443，每次重新验证', dashed=True, exit=(0, 0.5), entry=(0.5, 1), points=[(528, 586)])
edge(workbench, sts, '', exit=(1, 0.2), entry=(0, 0.5), points=[(1180, 288), (1180, 194)])
edge(sts, role, '')
edge(role, athena, '⑧ 组角色凭据执行 SQL', exit=(0.5, 1), entry=(0.5, 0), points=[(1474, 310), (1254, 310)])
edge(athena, lf, '⑨ 行列权限')
edge(lf, lake, '')
edge(workbench, secrets, '启动时解析', dashed=True, exit=(0.7, 1), entry=(0.5, 0))
edge(workbench, cloudwatch, '审计事件', dashed=True, color='#E7157B', exit=(1, 0.9), entry=(0.5, 0), points=[(1185, 421), (1185, 600), (1474, 600)])

note('<b>不需要认证</b>：/health、前端静态资源、/help 使用指南（均不含业务数据，仍只在私有 ALB 后可达）。'
     '<b>验证环境</b>使用本地测试签发方（私钥在执行机，JWKS 由 ALB 固定响应提供），上线前必须替换为企业 IdP 并删除。', 20, 915, 1760, 40, 12)

xml = ('<mxfile host="drawio"><diagram id="sage-security" name="SAGE 身份认证与安全集成"><mxGraphModel dx="1800" dy="980" grid="0" gridSize="10" '
       'guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="1800" pageHeight="970" math="0" shadow="0">'
       '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' + ''.join(cells) + '</root></mxGraphModel></diagram></mxfile>')
out = Path(__file__).with_name('security-integration.drawio')
out.write_text(xml, encoding='utf-8')
print(out)
