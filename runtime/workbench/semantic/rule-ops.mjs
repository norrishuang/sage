// Typed edits of business rules, applied with the ontology operations (ontology-ops.mjs) so they share its atomic
// changes, undo, redo and history on the draft. People write and confirm rules here; the result still goes through
// draft, review and approval like every other part of the model.
//   { op: "addRule", rule: { id, label, description?, kind, source?, columns?, params?, severity, status, documents? } }
//   { op: "updateRule", id, label?, description?, kind?, source?, columns?, params?, severity?, status?, documents? }
//                                               at least one change; null clears an optional field
//   { op: "deleteRule", id }
//   { op: "setRuleStatus", id, status }         pending, active or disabled
// The fields follow the rule of the semantic model; the model checker decides whether kind, columns and params fit.
// Every rule an operation touches gets origin "human", so a later scan or rule inference keeps it.
import { readFileSync } from 'node:fs';
import { SageError } from '../errors.mjs';
import { lexicalCheck } from '../mcp/sql-guard.mjs';

const { $defs } = JSON.parse(readFileSync(new URL('./model.schema.json', import.meta.url), 'utf8'));

// Operation schemas stand alone, for example in a prompt, so references to the model schema are copied in.
function inline(value) {
  if (Array.isArray(value)) return value.map(inline);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.$ref === 'string') return inline($defs[value.$ref.replace('#/$defs/', '')]);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inline(item)]));
}
const { origin: _, ...fields } = inline($defs.rule).properties;
const required = $defs.rule.required;
const optional = ['description', 'source', 'columns', 'params', 'documents'];
const closed = (properties, names = [], extra = {}) => ({ type: 'object', additionalProperties: false, properties, required: names, ...extra });
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const operation = (name, properties, names, extra) => closed({ op: { const: name }, ...properties }, ['op', ...names], extra);

export const ruleOperationSchemas = {
  addRule: operation('addRule', { rule: closed(fields, required) }, ['rule']),
  updateRule: operation('updateRule', Object.fromEntries(Object.entries(fields)
    .map(([name, schema]) => [name, optional.includes(name) ? nullable(schema) : schema])), ['id'], { minProperties: 3 }),
  deleteRule: operation('deleteRule', { id: fields.id }, ['id']),
  setRuleStatus: operation('setRuleStatus', { id: fields.id, status: fields.status }, ['id', 'status'])
};

const fieldNames = { label: '名称', description: '说明', kind: '类型', source: '数据表', columns: '列', params: '参数', severity: '严重程度',
  status: '状态', documents: '来源章节' };
const statusNames = { pending: '设为待定', active: '启用', disabled: '停用' };

// reject, assign and touch come from ontology-ops, so a failed rule edit reads like any other failed operation.
export function ruleOperations({ reject, assign, touch }) {
  const ruleOf = (model, id) => model.rules?.find(item => item.id === id) ?? reject(`rule ${id} does not exist`);
  // The model checker covers the structure of custom SQL. The lexical check of the executor runs here too, so a rule
  // that could never run is refused when it is written rather than when it is checked.
  const checkSql = rule => {
    if (rule.kind !== 'custom_sql' || typeof rule.params?.sql !== 'string') return;
    try {
      lexicalCheck(rule.params.sql);
    } catch (error) {
      if (!(error instanceof SageError)) throw error;
      reject(`rule ${rule.id} SQL is rejected: ${error.reason ?? error.code}${error.keyword ? ' ' + error.keyword : ''}`);
    }
  };
  return {
    addRule(model, { rule }) {
      if (model.rules?.some(item => item.id === rule.id)) reject(`rule ${rule.id} already exists`);
      const item = structuredClone(rule);
      if (!item.label.trim()) reject('label must not be blank');
      checkSql(item);
      touch(item);
      (model.rules ??= []).push(item);
      return `新增规则「${item.label}」（${item.id}）`;
    },
    updateRule(model, op) {
      const rule = ruleOf(model, op.id);
      assign(rule, op, Object.keys(fieldNames));
      checkSql(rule);
      touch(rule);
      return `修改规则 ${op.id} 的${Object.keys(op).filter(name => Object.hasOwn(fieldNames, name)).map(name => fieldNames[name]).join('、')}`;
    },
    deleteRule(model, { id }) {
      const rule = ruleOf(model, id);
      model.rules = model.rules.filter(item => item !== rule);
      if (!model.rules.length) delete model.rules;
      return `删除规则 ${id}`;
    },
    // Setting the status a rule already has still confirms it: a pending rule from a model becomes the person's.
    setRuleStatus(model, { id, status }) {
      const rule = ruleOf(model, id);
      rule.status = status;
      touch(rule);
      return `${statusNames[status]}规则 ${id}`;
    }
  };
}
