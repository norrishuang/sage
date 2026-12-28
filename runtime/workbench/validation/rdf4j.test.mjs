import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createShaclValidator, SHACL_RULES_SHA256 } from './rdf4j.mjs';
import { sha256 } from './sample.mjs';

const sc = 'https://example.org/ontology/replenishment#';
const sh = 'http://www.w3.org/ns/shacl#';
const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const target = 'https://example.org/data/qualification/QF-001';
const owlBytes = Buffer.from('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>');
const mapping = [
  '@prefix rr: <http://www.w3.org/ns/r2rml#> .',
  '@prefix sc: <' + sc + '> .',
  '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  '[] a rr:TriplesMap ; rr:logicalTable [ rr:tableName "sample.qualification" ] ;',
  '   rr:subjectMap [ rr:template "https://example.org/data/qualification/{qualification_id}" ; rr:class sc:SupplierQualification ] ;',
  '   rr:predicateObjectMap [ rr:predicate sc:validFrom ; rr:objectMap [ rr:column "valid_from" ; rr:datatype xsd:date ] ] ;',
  '   rr:predicateObjectMap [ rr:predicate sc:validTo ; rr:objectMap [ rr:column "valid_to" ; rr:datatype xsd:date ] ] .'
].join('\n');

function testInput(validTo = null, mappingTurtle = mapping) {
  const rows = [{ id: 'QF-001', validFrom: '2026-06-01', validTo }];
  return { owlBytes, owlSha256: sha256(owlBytes), mappingTurtle, mappingSha256: sha256(mappingTurtle),
    sample: { rows, evidence: { database: 'sample', table: 'qualification', sampleCount: 1,
      sampleSha256: sha256(JSON.stringify(rows)) } } };
}

function shaclReport(path, shape, rule) {
  const uri = value => [{ type: 'uri', value }];
  return {
    '_:report': { [rdfType]: uri(sh + 'ValidationReport'), [sh + 'conforms']: [{ type: 'literal', value: 'false' }],
      [sh + 'result']: [{ type: 'bnode', value: '_:result' }] },
    '_:result': { [rdfType]: uri(sh + 'ValidationResult'), [sh + 'focusNode']: uri(target),
      [sh + 'resultPath']: uri(sc + path), [sh + 'sourceShape']: uri(sc + shape), [sh + 'sourceConstraintComponent']: uri(sh + rule) }
  };
}

function rdf4jMock({ report, hasTargets = true, hasOntology = true, failAdd = false } = {}) {
  let shapes;
  let repository;
  const events = [];
  const sparql = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/sparql-results+json' } });
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(url.origin, 'http://rdf4j');
    const { pathname, searchParams } = url;
    const action = searchParams.get('action');
    const method = options.method ?? 'GET';
    events.push([method, pathname, action]);
    if (pathname.endsWith('/size')) return new Response(null, { status: 404 });
    assert.match(pathname, /^\/rdf4j-server\/repositories\/sage-t6-shacl-[a-f0-9-]{36}(?:\/|$)/);
    if (!repository) {
      repository = pathname;
      assert.equal(method, 'PUT');
      assert.match(options.body, /rdf4j:ShaclSail/);
      assert.match(options.body, /openrdf:MemoryStore/);
      return new Response(null, { status: 204 });
    }
    if (pathname === repository) {
      return method === 'GET' ? sparql({ boolean: hasOntology }) : new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/statements')) {
      const context = searchParams.get('context');
      if (context === '<urn:sage:t6:qualification-shapes>') {
        if (method === 'GET') return new Response(shapes, { headers: { 'content-type': 'text/turtle' } });
        shapes = options.body;
      } else {
        assert.equal(context, '<urn:sage:t6:sealed-ontology>');
        assert.equal(options.body, owlBytes);
      }
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/transactions')) {
      return new Response(null, { status: 201, headers: { Location: 'http://rdf4j' + pathname
        + '/8a4c64aa-a5ff-4acb-88f2-febaf7d020d8' } });
    }
    if (action === 'ADD') {
      assert.equal(searchParams.get('context'), '<urn:sage:t6:qualification-sample>');
      assert.match(options.body, /validFrom> "2026-06-01"\^\^<http:\/\/www.w3.org\/2001\/XMLSchema#date>/);
      if (report?.['_:result']?.[sh + 'resultPath'][0].value === sc + 'validTo') {
        assert.doesNotMatch(options.body, /validTo/);
      }
      return new Response(null, { status: failAdd ? 500 : 200 });
    }
    if (action === 'QUERY') {
      assert.match(searchParams.get('query'), /SELECT DISTINCT \?target WHERE/);
      return sparql({ results: { bindings: hasTargets ? [{ target: { type: 'uri', value: target } }] : [] } });
    }
    if (action === 'COMMIT') {
      if (!report) return new Response(null, { status: 200 });
      return new Response(JSON.stringify(report), { status: 409,
        headers: { 'content-type': 'application/shacl-validation-report+rdf+json' } });
    }
    assert.equal(method, 'DELETE');
    return new Response(null, { status: 204 });
  };
  return { validate: createShaclValidator({ env: { SAGE_T6_RDF4J_URL: 'http://rdf4j/rdf4j-server/' }, fetchImpl }), events };
}

test('validates a nonempty target set and returns localized violations from actual RDF/JSON terms', async () => {
  const good = rdf4jMock();
  const passed = await good.validate(testInput('2026-06-30'));
  assert.equal(passed.conforms, true);
  assert.equal(passed.targetCount, 1);
  assert.equal(passed.rulesSha256, SHACL_RULES_SHA256);
  assert.deepEqual(passed.issues, []);

  const report = shaclReport('validTo', 'QualificationValidToShape', 'MinCountConstraintComponent');
  const bad = rdf4jMock({ report });
  const failed = await bad.validate(testInput());
  assert.equal(failed.conforms, false);
  assert.equal(failed.targetCount, 1);
  assert.equal(failed.rulesSha256, SHACL_RULES_SHA256);
  assert.deepEqual(failed.issues, [{ object: target, path: sc + 'validTo',
    rule: sh + 'MinCountConstraintComponent', sourceField: 'valid_to' }]);
  const deleted = bad.events.filter(([method]) => method === 'DELETE');
  assert.match(deleted[0][1], /\/transactions\/[a-f0-9-]{36}$/);
  assert.equal(deleted[1][1] + '/size', bad.events.at(-1)[1]);
});

test('invalid mapping, unrelated ontology and technical errors cannot yield positive evidence', async () => {
  const unmapped = rdf4jMock();
  await assert.rejects(unmapped.validate(testInput(null, mapping.replace('rr:column "valid_to"', 'rr:column "ended"'))),
    { code: 'T6_ARTIFACT_INVALID' });
  await assert.rejects(unmapped.validate({ ...testInput(), owlSha256: 'x' }), { code: 'T6_ARTIFACT_INVALID' });
  assert.equal(unmapped.events.length, 0);

  for (const [options, code] of [
    [{ hasOntology: false }, 'T6_ARTIFACT_INVALID'],
    [{ hasTargets: false }, 'T6_NO_TARGETS'],
    [{ failAdd: true }, 'T6_RDF4J_FAILED'],
    [{ report: shaclReport('validTo', 'UnrecognizedShape', 'MinCountConstraintComponent') }, 'T6_RDF4J_FAILED']
  ]) {
    const { validate, events } = rdf4jMock(options);
    await assert.rejects(validate(testInput()), { code });
    assert.equal(events.at(-2)[0], 'DELETE');
    assert.equal(events.at(-2)[1] + '/size', events.at(-1)[1]);
  }
});

test('validates the qualification target from an exact multi-source sealed mapping', async () => {
  const { inventoryExample } = await import('../release/inventory.mjs');
  const { mapping: inventory } = inventoryExample('sample_inventory', 'inventory');
  const combined = mapping + '\n' + inventory;
  const good = rdf4jMock();
  const result = await good.validate(testInput('2026-06-30', combined));
  assert.equal(result.conforms, true);
  const malformed = combined.replace('rr:column "valid_from"', 'rr:column "valid_to"');
  await assert.rejects(() => rdf4jMock().validate(testInput('2026-06-30', malformed)), { code: 'T6_ARTIFACT_INVALID' });
});
