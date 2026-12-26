import { Parser as TurtleParser, Store } from 'n3';
import SparqlJS from 'sparqljs';

export class InputError extends Error {}

const rr = 'http://www.w3.org/ns/r2rml#';
const owl = 'http://www.w3.org/2002/07/owl#';

function parseTurtle(source, name) {
  if (typeof source !== 'string' || !source.trim()) throw new InputError(`请上传 ${name} 文件。`);
  try {
    return new Store(new TurtleParser({ format: 'Turtle', baseIRI: 'https://example.org/sage/' + name }).parse(source));
  } catch {
    throw new InputError(`${name} 无法解析，请使用有效的 Turtle 文件。`);
  }
}

export function validateArtifacts(ontology, mapping, database, tables) {
  const ont = parseTurtle(ontology, 'OWL');
  if (ont.countQuads(null, owl + 'imports', null, null)) {
    throw new InputError('首版仅加载当前上传的本体。请先合并 owl:imports 所引用的本体。');
  }
  const map = parseTurtle(mapping, 'R2RML');
  if (['sqlQuery', 'parentTriplesMap', 'joinCondition'].some(term => map.countQuads(null, rr + term, null, null))) {
    throw new InputError('首版映射支持 rr:tableName。请将 SQL 和联接预先定义为经授权的表或视图。');
  }
  const tableColumns = new Map(tables.map(({ name, columns }) => [name, new Set(columns.map(column => column.name))]));
  const roots = map.getQuads(null, rr + 'logicalTable', null, null);
  if (!roots.length) throw new InputError('映射没有定义 rr:logicalTable。');
  const linked = new Set();
  for (const { subject, object } of roots) {
    const names = map.getObjects(object, rr + 'tableName', null);
    const sqlName = names[0]?.value;
    const name = sqlName?.startsWith(database + '.') ? sqlName.slice(database.length + 1) : sqlName;
    if (names.length !== 1 || names[0].termType !== 'Literal' || !tableColumns.has(name)) {
      throw new InputError(`映射引用了未选择的表：${String(sqlName ?? '').slice(0, 120)}。`);
    }
    linked.add(name);
    const columns = tableColumns.get(name);
    const stack = [subject];
    const seen = new Set();
    while (stack.length) {
      const node = stack.pop();
      const key = node.termType + ':' + node.value;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const triple of map.getQuads(node, null, null, null)) {
        const value = triple.object.value;
        const refs = triple.predicate.value === rr + 'column' ? [value] :
          triple.predicate.value === rr + 'template' ?
            [...value.matchAll(/(?<!\\)\{([^{}]+)\}/g)].map(match => match[1]) : [];
        for (const col of refs) {
          if (!columns.has(col)) throw new InputError(`映射引用了 ${name} 中不存在的列：${col.slice(0, 120)}。`);
        }
        if (triple.predicate.value.startsWith(rr) && triple.object.termType !== 'Literal') stack.push(triple.object);
      }
    }
  }
  return [...linked].sort();
}

export function prepareQuery(query) {
  if (typeof query !== 'string' || !query.trim() || query.length > 12_000) {
    throw new InputError('请输入 1 至 12000 字符的 SPARQL。');
  }
  let parsed;
  try {
    parsed = new SparqlJS.Parser().parse(query);
  } catch {
    throw new InputError('SPARQL 语法无效。');
  }
  if (parsed.type !== 'query' || !['SELECT', 'ASK'].includes(parsed.queryType)) {
    throw new InputError('Playground 只运行 SELECT 和 ASK 查询。');
  }
  const pending = [parsed];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'service' || node.from) {
      throw new InputError('Playground 查询只能访问当前版本绑定的数据源。');
    }
    pending.push(...Object.values(node));
  }
  if (parsed.queryType === 'SELECT') parsed.limit = Math.min(parsed.limit ?? 100, 100);
  return new SparqlJS.Generator().stringify(parsed);
}
