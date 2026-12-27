import base64
import csv
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
import io
import json
import os
import re

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


s3 = boto3.client("s3", config=Config(max_pool_connections=16, connect_timeout=5, read_timeout=20))
account = os.environ["ACCOUNT"]
sources = json.loads(os.environ["SOURCES"])
prefixes = json.loads(os.environ["PREFIXES"])
backup = os.environ["BACKUP"]
recovery = os.environ["RECOVERY"]
pointer = "t8/replenishment/domain/state.json"
max_bytes = 8 * 1024 * 1024
max_versions = 2000


def utcnow():
    return datetime.now(timezone.utc)


def digest(data):
    return sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def content_hash(manifest):
    fields = ("schemaVersion", "domainId", "scope", "snapshot", "sources", "ontology",
              "mapping", "sops", "shacl", "cubeModel", "toolContract", "tools")
    ordered = json.dumps({name: manifest[name] for name in fields}, sort_keys=True,
                         ensure_ascii=False, separators=(",", ":"))
    return digest(ordered.encode())


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(bucket, key, version=None):
    options = {"VersionId": version} if version is not None else {}
    result = s3.get_object(Bucket=bucket, Key=key, ExpectedBucketOwner=account, **options)
    with result["Body"] as stream:
        data = stream.read(max_bytes + 1)
    require(len(data) <= max_bytes, "Object exceeds the scoped drill size limit")
    return data, result.get("ContentType", "application/octet-stream")


def put(bucket, key, data, content_type):
    checksum = sha256(data).digest()
    try:
        response = s3.put_object(
            Bucket=bucket, Key=key, Body=data, ContentType=content_type, ExpectedBucketOwner=account,
            ChecksumSHA256=base64.b64encode(checksum).decode(), IfNoneMatch="*",
        )
        return response["VersionId"]
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        existing, existing_type = read(bucket, key)
        require(digest(existing) == checksum.hex() and existing_type == content_type,
                "A previous attempt wrote different recovery data, use a new run")
        return s3.head_object(Bucket=bucket, Key=key, ExpectedBucketOwner=account)["VersionId"]


def archive_key(run, row):
    identifier = digest(encode([row["alias"], row["key"], row["sourceVersion"]]))
    return f"{run}/versions/{identifier}"


def recovery_key(run, row):
    return f'{run}/{row["alias"]}/{row["key"]}'


def inventory(alias, cutoff):
    items = []
    for prefix in prefixes[alias]:
        pages = s3.get_paginator("list_object_versions").paginate(
            Bucket=sources[alias], Prefix=prefix, ExpectedBucketOwner=account,
        )
        for page in pages:
            for field in ("Versions", "DeleteMarkers"):
                for obj in page.get(field, []):
                    if obj["LastModified"] <= cutoff:
                        items.append({
                            "alias": alias, "key": obj["Key"], "sourceVersion": obj["VersionId"],
                            "modified": obj["LastModified"].isoformat(), "deleted": field == "DeleteMarkers",
                            "size": obj.get("Size"), "latestAtList": obj["IsLatest"],
                        })
    # The API returns versions of each key newest first within each result array.
    # A historical tie between a delete and a put is ambiguous without an explicit pin.
    return sorted(items, key=lambda entry: (entry["key"], entry["modified"], entry["latestAtList"]), reverse=True)


def select_inventory(cutoff, pinned_version):
    with ThreadPoolExecutor(max_workers=8) as executor:
        rows = [row for result in executor.map(lambda alias: inventory(alias, cutoff), sources) for row in result]
    require(0 < len(rows) <= max_versions, "Version count outside the scoped drill limits")
    selected = {}
    for row in rows:
        key = row["alias"], row["key"]
        previous = selected.setdefault(key, row)
        if previous["modified"] == row["modified"] and previous["deleted"] != row["deleted"]:
            require(previous["latestAtList"], "Ambiguous historical delete and put in same S3 timestamp")
    pointer_key = ("t8", pointer)
    pinned = next((row for row in rows if (row["alias"], row["key"]) == pointer_key
                   and row["sourceVersion"] == pinned_version and not row["deleted"]), None)
    require(pinned is not None, "Pinned release pointer is absent from the requested point")
    require(selected[pointer_key] == pinned, "Pinned T8 pointer is not active at the requested point")
    for row in rows:
        row["selected"] = selected[(row["alias"], row["key"])] == row and not row["deleted"]
        row.pop("latestAtList")
    return rows


def checkpoint(event, run):
    cutoff = datetime.fromisoformat(event["cutoff"].replace("Z", "+00:00"))
    require(cutoff.utcoffset() is not None and cutoff < utcnow(), "Expected an earlier UTC point")
    started = utcnow().isoformat()
    rows = select_inventory(cutoff, event["pointerVersionId"])

    def copy(row):
        if row["deleted"]:
            return
        data, content_type = read(sources[row["alias"]], row["key"], row["sourceVersion"])
        require(len(data) == row["size"], "Version size differs from source inventory")
        row["sha256"] = digest(data)
        row["backupVersion"] = put(backup, archive_key(run, row), data, content_type)

    with ThreadPoolExecutor(max_workers=12) as executor:
        list(executor.map(copy, rows))
    index = encode({"schema": 1, "cutoff": cutoff.isoformat(), "rows": rows})
    index_version = put(backup, f"{run}/inventory.json", index, "application/json")
    return {"indexVersion": index_version, "indexSha256": digest(index), "point": cutoff.isoformat(),
            "versions": len(rows), "selected": sum(row["selected"] for row in rows), "backupStarted": started}


def restore(event, run):
    started = utcnow()
    data, _ = read(backup, f"{run}/inventory.json", event["indexVersion"])
    require(digest(data) == event["indexSha256"], "Backup inventory checksum mismatch")
    index = json.loads(data)
    require(index["schema"] == 1, "Unsupported backup format")
    selected = [row for row in index["rows"] if row["selected"]]

    def copy(row):
        data, media_type = read(backup, archive_key(run, row), row["backupVersion"])
        require(digest(data) == row["sha256"], "Backup version checksum mismatch")
        row["recoveryVersion"] = put(recovery, recovery_key(run, row), data, media_type)
        restored, _ = read(recovery, recovery_key(run, row), row["recoveryVersion"])
        require(digest(restored) == row["sha256"], "Recovery version checksum mismatch")

    with ThreadPoolExecutor(max_workers=12) as executor:
        # Materialize release pointers last. A ready receipt is written only after validation.
        def is_pointer(row):
            return (row["alias"], row["key"]) in {("t8", pointer), ("context", "workspace/published.json")}
        list(executor.map(copy, (row for row in selected if not is_pointer(row))))
        list(executor.map(copy, (row for row in selected if is_pointer(row))))

    evidence = verify_release(run, selected)
    ready = {"sourceIndexVersion": event["indexVersion"], "sourceIndexSha256": digest(data),
             "point": index["cutoff"], "objects": selected, **evidence}
    put(recovery, f"{run}/ready.json", encode(ready), "application/json")
    finished = utcnow()
    return {"point": index["cutoff"], "objects": len(selected), **evidence,
            "restoreStarted": started.isoformat(), "restoreFinished": finished.isoformat(),
            "restoreSeconds": round((finished - started).total_seconds(), 3)}


def verify_release(run, rows):
    objects = {(row["alias"], row["key"]): row for row in rows}

    def load(alias, key, checksum=None):
        row = objects.get((alias, key))
        require(row is not None, "Required recovery object missing: " + alias + "/" + key)
        data, _ = read(recovery, recovery_key(run, row), row["recoveryVersion"])
        require(digest(data) == (checksum or row["sha256"]), "Published artifact checksum mismatch: " + alias)
        return data

    state = json.loads(load("t8", pointer))
    record_id = state["releases"][state["activeReleaseId"]]
    record = json.loads(load("t8", "t8/replenishment/domain/records/" + record_id + ".json", record_id))
    manifest = record["response"]["manifest"]
    require(manifest["releaseId"] == state["activeReleaseId"] and manifest["state"] == "effective",
            "Active record does not resolve to the published manifest")
    require(content_hash(manifest) == manifest["contentSha256"], "Published manifest content checksum mismatch")
    approval = manifest["governance"]["approvals"]
    require(bool(approval) and all(row["submittedRevisionDigest"] == manifest["contentSha256"] for row in approval),
            "Publication does not point to the approved manifest")
    evidence = record["prepared"]["evidence"]
    proof_hash = manifest["governance"]["regression"]["report"]["sha256"]
    require(digest(encode(evidence)) == proof_hash, "Publication regression proof checksum mismatch")
    head = state["history"][0]
    history = json.loads(load("t8", "t8/replenishment/domain/records/" + head + ".json", head))["response"]["event"]
    require(history["pointerVersion"] == state["pointerVersion"] and history["releaseId"] == manifest["releaseId"],
            "Recovered audit head does not agree with the active pointer")

    def artifact_hash_present(alias, kind, checksum):
        matches = [row for row in rows if row["alias"] == alias and "/" + kind + "/" in row["key"]
                   and row["sha256"] == checksum]
        require(bool(matches), "Published immutable artifact missing: " + kind)
        load(alias, matches[0]["key"], checksum)

    artifact_hash_present("t5", "owl", manifest["ontology"]["sha256"])
    artifact_hash_present("t5", "mapping", manifest["mapping"]["sha256"])
    for source in manifest["sources"]:
        artifact_hash_present("t4", "sources", source["binding"]["sha256"])
    for sop in manifest["sops"]:
        artifact_hash_present("t4", "text", sop["artifact"]["sha256"])
    validation = manifest["governance"]["validation"]["report"]["sha256"]
    artifact_hash_present("t6", "reports", validation)
    context = json.loads(load("context", "workspace/published.json"))
    load("context", "workspace/versions/" + context["id"] + ".json")
    answer = inventory_answer(manifest["scope"], load("t7", "fixture/replenishment/inventory/t7-v1/snapshots.csv"))
    supply = supply_answer(manifest["scope"], load("t9", "fixture/replenishment/east/supply/v1/records.csv"),
                           evidence["regression"]["supply"]["dataSha256"])
    return {"releaseId": manifest["releaseId"], "pointerRevision": state["pointerVersion"],
            "pointerVersionId": objects[("t8", pointer)]["sourceVersion"], "releaseRecordSha256": record_id,
            "contentSha256": manifest["contentSha256"], "proofSha256": proof_hash,
            "releaseEvent": {key: history[key] for key in ("action", "eventId", "previousReleaseId", "at")},
            "sealedShard": manifest["t1References"]["vocbench"]["sealedShard"],
            "owlSha256": manifest["ontology"]["sha256"], "mappingSha256": manifest["mapping"]["sha256"],
            "sopSha256": [sop["artifact"]["sha256"] for sop in manifest["sops"]],
            "validationSha256": validation, "contextVersion": context["id"],
            "inventoryAnswer": answer, "supplyAnswer": supply}


def inventory_answer(scope, data):
    # Checked against the source schema and T7 current-snapshot model.
    plant, = scope["plants"]
    totals = {"stock": 0, "demand": 0, "gap": 0, "shortComponents": 0}
    components = set()
    for row in csv.reader(io.StringIO(data.decode())):
        _, snapshot, site, component, at, stock, _, demand = row
        timestamp = datetime.fromisoformat(at).replace(tzinfo=timezone.utc)
        if (site, snapshot, timestamp) != (plant, scope["snapshotId"], datetime.fromisoformat(scope["dataAsOf"])):
            continue
        require(component not in components, "Duplicate component in the restored snapshot")
        components.add(component)
        balance = max(int(demand) - int(stock), 0)
        totals["stock"] += int(stock)
        totals["demand"] += int(demand)
        totals["gap"] += balance
        totals["shortComponents"] += int(balance > 0)
    require(bool(components), "No materialized inventory matches the published scope")
    return totals


def supply_answer(scope, data, expected):
    keys = ("plant_id", "snapshot_id", "snapshot_at_utc", "record_kind", "record_id",
            "component_id", "product_id", "product_name", "supplier_id", "supplier_name",
            "valid_from", "valid_to", "quote_version", "unit_price_cny")
    requested = [scope["plants"][0], scope["snapshotId"], scope["dataAsOf"]]
    scoped = [row for row in csv.reader(io.StringIO(data.decode())) if row[:3] == requested]
    rows = [dict(zip(keys, row, strict=True)) for row in sorted(scoped, key=lambda row: row[3:5])]
    require(digest(encode(rows)) == expected, "Materialized T9 supply does not match the published snapshot checksum")
    date = scope["dataAsOf"][:10]
    component = [row for row in rows if row["component_id"] == "A"]
    active = [row for row in component if row["valid_from"] <= date <= row["valid_to"]]
    qualified = {row["supplier_id"] for row in active if row["record_kind"] == "qualification"}
    return {"productIds": sorted({row["product_id"] for row in component if row["record_kind"] == "bom"}),
            "quotes": [{"id": row["record_id"], "revision": row["quote_version"], "priceCny": row["unit_price_cny"]}
                       for row in active if row["record_kind"] == "quote" and row["supplier_id"] in qualified],
            "dataSha256": expected}


def handler(event, context):
    require(backup != recovery and {backup, recovery}.isdisjoint(sources.values()), "Recovery isolation failed")
    run = event["run"]
    require(re.fullmatch(r"t10-[a-z0-9-]{1,50}", run), "Invalid recovery run identifier")
    operation = {"backup": checkpoint, "restore": restore}.get(event.get("action"))
    require(operation is not None, "Unsupported operation")
    try:
        return {"ok": True, "run": run, **operation(event, run)}
    except ClientError as error:
        return {"ok": False, "awsOperation": error.operation_name, "awsCode": error.response["Error"]["Code"]}
