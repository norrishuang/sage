"""Launch a private SMA and hand resolved environment variables to the workload."""
import os
import secrets
import signal
import subprocess
import sys
from time import sleep


if sys.argv[1:2] == ["--resolved"]:
    os.environ.pop("AWS_TOKEN", None)
    print("T5 task-local credential resolution completed.", flush=True)
    os.execvp(sys.argv[2], sys.argv[2:])

env = {
    **os.environ,
    "AWS_TOKEN": secrets.token_urlsafe(32),
    "AWS_SECRETS_MANAGER_AGENT_ENDPOINT": "http://127.0.0.1:2773",
    "ASM_EXEC_MCP_ENDPOINT": "http://127.0.0.1:1",
}
env.pop("AWS_SESSION_TOKEN", None)
for key in tuple(env):
    if key.startswith("T5_SECRET_ARN_SAGE_T5_ST_"):
        arn = env.pop(key)
        env[key.removeprefix("T5_SECRET_ARN_")] = "{{resolve:secretsmanager:" + arn + ":SecretString:password}}"
deepseek_arn = env.pop("SAGE_CONTEXT_DEEPSEEK_SECRET_ARN", None)
deepseek_key = env.pop("SAGE_CONTEXT_DEEPSEEK_SECRET_KEY", "")
if deepseek_arn:
    env["DEEPSEEK_API_KEY"] = "{{resolve:secretsmanager:" + deepseek_arn + ":SecretString:" + deepseek_key + "}}"
agent = subprocess.Popen(["sma", "--config", "/opt/t5/sma.toml"], env=env,
                         start_new_session=True, stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
workload = None


def stop(*_):
    for child in (workload, agent):
        if child is not None and child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)
try:
    sleep(1)
    if agent.poll() is not None:
        sys.exit("T5 credential provider failed to start.")
    workload = subprocess.Popen([
        "asm-exec", "--", "python3", __file__, "--resolved", *sys.argv[1:],
    ], env=env, start_new_session=True, stderr=subprocess.DEVNULL)
    code = workload.wait()
    if code:
        print("T5 workload exited unsuccessfully.", file=sys.stderr)
    sys.exit(code)
finally:
    stop()
    agent.wait()
