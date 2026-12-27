import json
import os

import boto3
from botocore.exceptions import ClientError


def handler(event, context):
    task = os.environ["TASK"]
    cluster = os.environ["CLUSTER"]
    logs = boto3.client("logs")
    ecs = boto3.client("ecs")
    try:
        found, = ecs.describe_tasks(cluster=cluster, tasks=[task])["tasks"]
        probe, = found["containers"]
        result = {"ok": True, "state": found["lastStatus"], "exitCode": probe.get("exitCode"),
                  "stopCode": found.get("stopCode"), "imageDigest": probe.get("imageDigest"), "evidence": None}
        if found.get("stoppedAt") is not None:
            result["stoppedAt"] = found["stoppedAt"].isoformat()
        if probe.get("exitCode") is None:
            return result
        stream = "t10/Probe/" + task.rsplit("/", 1)[-1]
        try:
            entries = logs.get_log_events(logGroupName=os.environ["LOG_GROUP"], logStreamName=stream, limit=20)["events"]
        except logs.exceptions.ResourceNotFoundException:
            return result
        prefix = "SAGE_T10_EVIDENCE "
        reports = [entry["message"][len(prefix):] for entry in entries if entry["message"].startswith(prefix)]
        result["evidence"] = json.loads(reports[-1]) if reports else None
        return result
    except ClientError as error:
        return {"ok": False, "awsOperation": error.operation_name, "awsCode": error.response["Error"]["Code"]}
