#!/usr/bin/env python3
"""Exercise Semantic Turkey 15.2.0 through a dedicated isolation tunnel."""

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
from http.cookiejar import CookieJar
from io import BytesIO
import json
import re
import secrets
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from t1_check import SERVICE_ROOT, NoRedirect


BASE_IRI = "https://example.invalid/sage/t1/vocbench/ontology"
PROJECT = "sage-t1-vocbench"
VERSION = "t1-review-1"
OWL = "http://www.w3.org/2002/07/owl"
RDFS = "http://www.w3.org/2000/01/rdf-schema"
VERSION_SETTINGS = "it.uniroma2.art.semanticturkey.settings.version.VersionDumpSettingsManager"
NATIVE_CONFIGURATION = (
    "it.uniroma2.art.semanticturkey.extension.impl.repositoryimplconfigurer.predefined."
    "RDF4JNativeSailConfiguration"
)
PROJECT_CONTEXT = {"ctx_project": PROJECT}
ACCESS = {
    "consumer": "SYSTEM",
    "projectName": PROJECT,
    "requestedAccessLevel": "RW",
    "requestedLockLevel": "NO",
}


def iri(value):
    return f"<{value}>"


def record(**fields):
    print(json.dumps(fields, ensure_ascii=False), flush=True)


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class Client:
    def __init__(self, port, role):
        self.endpoint = f"http://127.0.0.1:{port}" + SERVICE_ROOT
        self.opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPCookieProcessor(CookieJar()))
        self.role = role
        self.email = f"sage-t1-{role}@example.invalid"
        self.user = None

    def call(self, operation, params=None, *, post=False, expected=200, binary=False, context=None):
        root = self.endpoint
        if operation.startswith("MetadataRegistry/"):
            root = root.removesuffix("st-core-services") + "st-metadata-registry-services"
        url = f"{root}/{operation}"
        if context:
            url += "?" + urlencode(context)
        data = urlencode(params or {}).encode("ascii")
        if not post and data:
            url += ("&" if context else "?") + data.decode("ascii")
        req = Request(url, data=data if post else None)
        try:
            with self.opener.open(req, timeout=60) as response:
                status, body = response.status, response.read()
        except HTTPError as error:
            with error:
                status, body = error.code, error.read()
        record(actor=self.role, request=operation, status=status)
        if binary and status == expected and body.lstrip().startswith(b"<"):
            return body
        try:
            payload = json.loads(body)
        except ValueError:
            payload = {}
        service_response = payload.get("stresponse", {})
        kind = service_response.get("exception", payload.get("exception", ""))
        if status != expected or (
            expected == 200 and (kind or service_response.get("type") in {"error", "exception"})
        ):
            if operation.startswith(("Auth/", "Users/")):
                raise RuntimeError(f"{operation} failed")
            if not isinstance(kind, str) or not re.fullmatch(r"[\w.$]+", kind):
                kind = ""
            raise RuntimeError(f"{operation} failed ({status} {kind})")
        if binary:
            raise RuntimeError(f"{operation} did not return RDF/XML")
        return payload.get("result")

    def project(self, operation, params=None, **kwargs):
        return self.call(operation, params, context=PROJECT_CONTEXT, **kwargs)

    def sign_in(self, password, *, admin=False):
        self.call("Auth/login", {"email": self.email, "password": password}, post=True)
        self.user = self.call("Users/getUser")["user"]
        require(self.user["email"] == self.email, "Authenticated email differs from test actor")
        require(self.user["admin"] is admin, "Unexpected application administrator flag")
        record(actor=self.role, userIri=self.user["iri"], admin=admin)


def user_fields(client, password):
    return {
        "email": client.email,
        "password": password,
        "givenName": "SAGE T1",
        "familyName": client.role,
        "customProperties": "{}",
    }


def bootstrap(admin, editor, reviewer):
    require(admin.call("Users/getUser") == {}, "Expected a fresh isolated instance")
    password = secrets.token_urlsafe(32)
    admin.call(
        "Users/registerUser",
        {**user_fields(admin, password), "clientHostAddress": "http://127.0.0.1"},
        post=True,
    )
    admin.sign_in(password, admin=True)
    for actor in (editor, reviewer):
        password = secrets.token_urlsafe(32)
        admin.call("Users/createUser", user_fields(actor, password), post=True)
        actor.sign_in(password)
    require(len({actor.user["iri"] for actor in (admin, editor, reviewer)}) == 3, "Duplicate user IRIs")


def setup_project(admin, editor, reviewer):
    dataset = admin.call(
        "MetadataRegistry/createDatasetAbstraction",
        {
            "shortName": "sage-t1-vocbench",
            "uriSpace": BASE_IRI + "#",
            "title": '"SAGE T1 synthetic ontology"@en',
            "description": '"Disposable T1 acceptance project"@en',
        },
        post=True,
    )
    dataset_iri = dataset["@id"]
    record(datasetAbstraction=dataset_iri)
    admin.call(
        "Projects/createProject",
        {
            "consumer": "SYSTEM",
            "projectName": PROJECT,
            "baseURI": BASE_IRI,
            "model": iri(OWL),
            "lexicalizationModel": iri(RDFS),
            "historyEnabled": "true",
            "validationEnabled": "true",
            "blacklistingEnabled": "false",
            "undoEnabled": "false",
            "repositoryAccess": json.dumps({"@type": "CreateLocal"}),
            "coreBackendType": "openrdf:NativeStore",
            "supportBackendType": "openrdf:NativeStore",
            "visibility": "AUTHORIZED",
            "openAtStartup": "false",
            "mdrRegistration": json.dumps({
                "datasetAbstraction": dataset_iri,
                "version": "1.0.0-SNAPSHOT",
            }),
        },
        post=True,
    )
    for actor, role in ((editor, "ontologist"), (reviewer, "validator")):
        binding = {"projectName": PROJECT, "email": actor.email}
        admin.call("Administration/addRolesToUser", {**binding, "roles": role}, post=True)
        assigned = admin.call("Administration/getProjectUserBindingForAdministration", binding)
        require(assigned["roles"] == [role], f"Unexpected project roles for {actor.role}")
        record(actor=actor.role, assignedRole=role)
    admin.call("Projects/accessProject", ACCESS, post=True)
    for actor in (admin, editor, reviewer):
        project = actor.call("Projects/getProjectInfo", ACCESS)
        require(
            project["name"] == PROJECT and project["baseURI"] == BASE_IRI and project["model"] == OWL
            and project["accessible"]["affirmative"] and project["open"]
            and project["historyEnabled"] and project["validationEnabled"],
            f"Unexpected project identity or settings for {actor.role}",
        )
        record(actor=actor.role, project=PROJECT, baseIri=BASE_IRI)
    return dataset_iri


def pending(reviewer):
    upper = datetime.now(timezone.utc) + timedelta(minutes=2)
    return reviewer.project("Validation/getCommits", {
        "page": 0,
        "limit": 20,
        "timeUpperBound": upper.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    })


def class_parameters(local_name):
    return {"newClass": iri(BASE_IRI + "#" + local_name), "superClass": iri(OWL + "#Thing")}


def submit(editor, reviewer, local_name):
    params = class_parameters(local_name)
    editor.project("Classes/createClass", params, post=True)
    commits = pending(reviewer)
    require(len(commits) == 1, "Expected exactly one staged commit")
    commit = commits[0]
    require(commit["user"]["@id"] == editor.user["iri"], "Unexpected staged author")
    require(
        any(item["name"] == "newClass" and item["value"] == params["newClass"]
            for item in commit["operationParameters"]),
        "Staged commit does not create the requested OWL class",
    )
    delta = reviewer.project("History/getCommitDelta", {"commit": iri(commit["commit"])})
    require(
        any(item["subject"]["@id"] == BASE_IRI + "#" + local_name for item in delta["additions"]),
        "Staged delta does not contain the requested class",
    )
    record(
        event="submitted", actor=editor.role, commit=commit["commit"], className=local_name,
        submittedAt=commit["endTime"], additions=len(delta["additions"]),
    )
    return commit


def decide(reviewer, staged, decision):
    params = {"validatableCommit": iri(staged["commit"])}
    if decision == "reject":
        params["comment"] = "Use the approved synthetic class name."
    reviewer.project("Validation/" + decision, params, post=True)
    require(pending(reviewer) == [], "A reviewed change is still staged")
    record(
        event=decision, actor=reviewer.role, userIri=reviewer.user["iri"],
        stagedCommit=staged["commit"], observedAt=datetime.now(timezone.utc).isoformat(),
        commentAllowed=staged["commentAllowed"],
    )


def verify_history(editor, reviewer, staged):
    filters = {
        "performerFilter": iri(editor.user["iri"]),
        "validatorFilter": iri(reviewer.user["iri"]),
    }
    summary = reviewer.project("History/getCommitSummary", {**filters, "limit": 20})
    commits = reviewer.project(
        "History/getCommits", {**filters, "tipRevisionNumber": summary["tipRevisionNumber"], "page": 0, "limit": 20}
    )
    matches = [commit for commit in commits if commit["operationParameters"] == staged["operationParameters"]]
    require(len(matches) == 1, "No unique history record matches the staged change and reviewer")
    commit = matches[0]
    record(event="history", approvedCommit=commit["commit"], approvedAt=commit["endTime"],
           stagedCommit=staged["commit"], reviewerIri=reviewer.user["iri"])
    return commit["commit"]


def seal(admin):
    reference = "proj:t1-native"
    admin.project("Versions/storeRepositoryConfiguration", {
        "relativeReference": reference,
        "configuration": json.dumps({"@type": NATIVE_CONFIGURATION}),
        "localizedTitle": '"T1 native"@en',
        "localizedDescription": '"Disposable acceptance repository"@en',
    }, post=True)
    admin.project("Settings/storeSettings", {
        "componentID": VERSION_SETTINGS,
        "scope": "PROJECT",
        "settings": json.dumps({
            "selectedRepositoryConfigurations": [reference],
            "defaultRepositoryConfiguration": reference,
            "selectedDeploymentConfigurations": [],
        }),
    }, post=True)
    return admin.project("Versions/createVersionDumpUsingRepository", {
        "relativeReference": reference, "arguments": "{}", "versionId": VERSION,
    }, post=True)


def export_graph(admin, shard):
    from rdflib import Graph

    context = {**PROJECT_CONTEXT, **({"ctx_shard": shard} if shard else {})}
    data = admin.call("Export/export", {
        "graphs": iri(BASE_IRI),
        "outputFormat": "RDF/XML",
        "includeInferred": "false",
    }, post=True, binary=True, context=context)
    graph = Graph().parse(source=BytesIO(data), format="xml", publicID=BASE_IRI)
    return data, graph


def verify_revision(admin, editor, reviewer, shard, approved_commit):
    from rdflib import OWL as owl, RDF, URIRef
    from rdflib.compare import isomorphic

    artifact, graph = export_graph(admin, shard)
    approved = URIRef(BASE_IRI + "#SupplierQualification")
    rejected = URIRef(BASE_IRI + "#SupplierQualificationDraft")
    later = URIRef(BASE_IRI + "#PostSealCheck")
    require((URIRef(BASE_IRI), RDF.type, owl.Ontology) in graph, "Missing OWL ontology declaration")
    require((approved, RDF.type, owl.Class) in graph, "Approved class is missing")
    require(not any(graph.triples((rejected, None, None))), "Rejected class is present")

    digest = hashlib.sha256(artifact).hexdigest()
    change = submit(editor, reviewer, "PostSealCheck")
    decide(reviewer, change, "accept")
    _, main_graph = export_graph(admin, None)
    require((later, RDF.type, owl.Class) in main_graph, "Main graph did not advance after sealing")

    replay, replay_graph = export_graph(admin, shard)
    require((later, RDF.type, owl.Class) not in replay_graph and isomorphic(graph, replay_graph),
            "Sealed graph changed when the main graph advanced")
    require(hashlib.sha256(replay).hexdigest() == digest, "Byte digest of repeated sealed export differs")
    record(event="verifiedExport", project=PROJECT, baseIri=BASE_IRI,
           version=VERSION, shard=shard, approvalCommit=approved_commit,
           sha256=digest, bytes=len(artifact), triples=len(graph), repeatMatches=True)


def review_changes(editor, reviewer):
    draft = submit(editor, reviewer, "SupplierQualificationDraft")
    editor.project("Validation/accept", {"validatableCommit": iri(draft["commit"])}, post=True, expected=403)
    decide(reviewer, draft, "reject")
    revised = submit(editor, reviewer, "SupplierQualification")
    require(revised["commit"] != draft["commit"], "Resubmission reused the rejected commit")
    decide(reviewer, revised, "accept")
    return verify_history(editor, reviewer, revised)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--isolated-port", required=True, type=int)
    parser.add_argument("--isolation-stack", required=True)
    args = parser.parse_args()
    if not args.isolation_stack.startswith("SageT1VocBench-"):
        parser.error("Use the dedicated SageT1VocBench isolation stack")
    if not 1024 <= args.isolated_port <= 65535 or args.isolated_port in {1979, 21979}:
        parser.error("Use the dedicated isolation tunnel port")
    admin, editor, reviewer = (Client(args.isolated_port, role) for role in ("admin", "editor", "reviewer"))
    bootstrap(admin, editor, reviewer)
    setup_project(admin, editor, reviewer)
    approved_commit = review_changes(editor, reviewer)
    sealed = seal(admin)
    shard = sealed["shardName"]
    require(sealed["editable"] is False and sealed["repositories"]["core"] == shard,
            "The returned shard is not the sealed local repository")
    record(event="sealed", version=VERSION, shard=shard, sealedAt=sealed["dateTime"])
    verify_revision(admin, editor, reviewer, shard, approved_commit)
    for actor in (admin, editor, reviewer):
        actor.call("Auth/logout")


if __name__ == "__main__":
    main()
