from datetime import datetime
import json
import os
import re

import boto3
from botocore.exceptions import ClientError


region = os.environ["AWS_REGION"]
source = json.loads(os.environ["SOURCE_FILE_SYSTEMS"])
vault = os.environ["VAULT"]
role = os.environ["SERVICE_ROLE"]
jobs = boto3.client("backup")
efs = boto3.client("efs")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def timestamps(response, *keys):
    return {key: response[key].isoformat() for key in keys if isinstance(response.get(key), datetime)}


def execute(event):
    action = event["action"]
    if action == "supported":
        return {"efs": "EFS" in jobs.get_supported_resource_types()["ResourceTypes"]}
    run = event["run"]
    require(re.fullmatch(r"t10-[a-z0-9-]{1,40}", run), "Invalid EFS recovery run")
    alias = event["source"]
    filesystem = source[alias]
    account = role.split(":")[4]
    arn = f"arn:aws-cn:elasticfilesystem:{region}:{account}:file-system/{filesystem}"

    if action == "backup":
        result = jobs.start_backup_job(
            BackupVaultName=vault, ResourceArn=arn, IamRoleArn=role,
            IdempotencyToken=f"{run}-{alias}", Lifecycle={"DeleteAfterDays": 7},
            RecoveryPointTags={"sage:t10-restore-run": run, "sage:t10-source-alias": alias},
        )
        return {"backupJob": result["BackupJobId"], **timestamps(result, "CreationDate")}
    status = jobs.describe_backup_job(BackupJobId=event["backupJob"])
    require(status["ResourceArn"] == arn and status["BackupVaultName"] == vault, "Unexpected backup source or vault")
    if action == "backup-status":
        return {"state": status["State"], "message": status.get("StatusMessage"),
                "recoveryPoint": status.get("RecoveryPointArn"),
                **timestamps(status, "CreationDate", "CompletionDate")}
    require(status["State"] == "COMPLETED", "Expected completed EFS backup")
    point = status["RecoveryPointArn"]
    attempt = event.get("attempt", 1)
    require(type(attempt) is int and 1 <= attempt <= 10, "Invalid EFS restore attempt")
    token = f"sage-{run}-{alias}-{attempt}"
    if action == "restore":
        original, = efs.describe_file_systems(FileSystemId=filesystem)["FileSystems"]
        require(original["Encrypted"] and original.get("KmsKeyId"), "Missing source EFS encryption key")
        result = jobs.start_restore_job(
            RecoveryPointArn=point, IamRoleArn=role, ResourceType="EFS", CopySourceTagsToRestoredResource=False,
            IdempotencyToken=token,
            Metadata={"file-system-id": filesystem, "newFileSystem": "true", "Encrypted": "true",
                      "KmsKeyId": original["KmsKeyId"], "PerformanceMode": "generalPurpose", "CreationToken": token},
        )
        return {"restoreJob": result["RestoreJobId"]}
    if action == "delete-backup":
        jobs.delete_recovery_point(BackupVaultName=vault, RecoveryPointArn=point)
        return {"deletedRecoveryPoint": point}
    if action == "backup-cleanup-status":
        try:
            jobs.get_recovery_point_restore_metadata(BackupVaultName=vault, RecoveryPointArn=point)
        except jobs.exceptions.ResourceNotFoundException:
            return {"recoveryPointAbsent": True}
        return {"recoveryPointAbsent": False}
    require(action in {"restore-status", "delete-restored", "restore-cleanup-status"}, "Unsupported EFS recovery action")
    restored = jobs.describe_restore_job(RestoreJobId=event["restoreJob"])
    require(restored["RecoveryPointArn"] == point and restored["IamRoleArn"] == role, "Unexpected restore job origin")
    resource = restored.get("CreatedResourceArn")
    evidence = {"state": restored["Status"], "message": restored.get("StatusMessage"),
                "restoredArn": resource, **timestamps(restored, "CreationDate", "CompletionDate")}
    if action == "restore-status" and restored["Status"] != "COMPLETED":
        return evidence
    require(restored["Status"] == "COMPLETED" and resource, "Expected a completed restore")
    identifier = resource.rsplit("/", 1)[-1]
    require(identifier not in source.values() and resource == arn.rsplit("/", 1)[0] + "/" + identifier,
            "Refusing deletion outside the isolated EFS import")
    try:
        info, = efs.describe_file_systems(FileSystemId=identifier)["FileSystems"]
    except efs.exceptions.FileSystemNotFound:
        if action == "restore-status":
            raise
        return {"filesystemAbsent": True}
    require(info["CreationToken"] == token and info["Encrypted"], "Restored file system does not belong to this run")
    if action == "restore-status":
        return {**evidence, "encrypted": True, "filesystemStatus": info["LifeCycleState"]}
    if action == "restore-cleanup-status":
        return {"filesystemAbsent": False, "filesystemStatus": info["LifeCycleState"]}
    efs.delete_file_system(FileSystemId=identifier)
    return {"deleteAccepted": identifier}


def handler(event, context):
    try:
        return {"ok": True, **execute(event)}
    except ClientError as error:
        return {"ok": False, "awsOperation": error.operation_name, "awsCode": error.response["Error"]["Code"]}
