#!/usr/bin/env python3
import argparse
import hashlib
import io
import json
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener


SERVICE_ROOT = "/semanticturkey/it.uniroma2.art.semanticturkey/st-core-services"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe(args):
    opener = build_opener(ProxyHandler({}), NoRedirect())
    endpoint = f"http://127.0.0.1:{args.port}"
    evidence = {}
    for name, path, expected in (
        ("vocbench", "/vocbench3/", 200),
        ("getUser", SERVICE_ROOT + "/Users/getUser", 200),
        ("listProjects", SERVICE_ROOT + "/Projects/listProjects?consumer=SYSTEM", 401),
        ("listUsers", SERVICE_ROOT + "/Users/listUsers", 401),
    ):
        try:
            with opener.open(endpoint + path, timeout=10) as response:
                item = {"status": response.status}
                if name == "getUser":
                    item["emptyResult"] = json.load(response).get("result") == {}
        except HTTPError as error:
            item = {"status": error.code}
        evidence[name] = item
        item["matches"] = item["status"] == expected and item.get("emptyResult", True)
    print(json.dumps(evidence, indent=2))
    return 0 if all(item["matches"] for item in evidence.values()) else 1


def verify_export(args):
    from rdflib import Graph, OWL, RDF, URIRef

    data = args.artifact.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if args.expected_sha256 and digest != args.expected_sha256.lower():
        raise SystemExit("OWL artifact SHA-256 mismatch")

    graph = Graph()
    graph.parse(source=io.BytesIO(data), format="xml", publicID=args.base_iri)
    project = URIRef(args.base_iri)
    approved = URIRef(args.base_iri + "#SupplierQualification")
    rejected = URIRef(args.base_iri + "#SupplierQualificationDraft")
    if (project, RDF.type, OWL.Ontology) not in graph:
        raise SystemExit("OWL ontology IRI is missing")
    if (approved, RDF.type, OWL.Class) not in graph:
        raise SystemExit("Approved OWL class is missing")
    if any(graph.triples((rejected, None, None))) or any(graph.triples((None, None, rejected))):
        raise SystemExit("Rejected OWL class is present")

    print(json.dumps({"baseIri": args.base_iri, "sha256": digest, "triples": len(graph)}, indent=2))
    return 0


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_subparsers(dest="mode", required=True)
    connectivity = modes.add_parser("probe")
    connectivity.add_argument("port", type=int)
    connectivity.set_defaults(run=probe)

    export = modes.add_parser("verify-export")
    export.add_argument("artifact", type=Path)
    export.add_argument("--base-iri", required=True)
    export.add_argument("--expected-sha256")
    export.set_defaults(run=verify_export)
    args = parser.parse_args()
    return args.run(args)


if __name__ == "__main__":
    raise SystemExit(main())
