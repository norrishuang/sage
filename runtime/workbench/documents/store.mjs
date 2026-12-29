// Governed documents of a domain (SOPs, glossaries, policies): immutable text revisions in the Workbench state bucket
// and deterministic sections that semantic scans add to the draft model.
//
// S3 layout under documents/<domainId>/:
//   index.json                 current documents, revision list and operation replay records (conditional writes)
//   <documentId>/<sha256>.txt  revision text, written once (content addressed)
import { createHash } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { fail } from '../errors.mjs';
import { createS3Document, fingerprintOf } from '../admin/catalog-store.mjs';

export const maxDocumentBytes = 256 * 1024;
const maxDocuments = 64;
const maxRevisions = 200;
const maxOperations = 200;
const maxSections = 256;
const summaryChars = 300;
const domainPattern = /^[a-z][a-z0-9-]{0,63}$/;
const documentPattern = /^[a-z][a-z0-9-]{0,63}$/;
const operationPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const kinds = ['sop', 'glossary', 'policy'];

const chars = text => [...text];
const capChars = (text, length) => chars(text).slice(0, length).join('');
const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// Chinese numerals up to 9999 (第十二章, 一百零五条) and Arabic digits.
export function chineseNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  let total = 0;
  let current = 0;
  for (const char of text) {
    if (Object.hasOwn(digits, char)) current = digits[char];
    else {
      const unit = { 十: 10, 百: 100, 千: 1000 }[char];
      if (!unit) return null;
      total += (current || 1) * unit;
      current = 0;
    }
  }
  return total + current;
}

const markdownHeading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const fence = /^ {0,3}(`{3,}|~{3,})/;
const numberedHeading = /^\s*(\d{1,3}(?:\.\d{1,3}){0,4})(?:[.、．)）]\s*|\s+)(\S.*)$/;
const chapterHeading = /^\s*第([一二三四五六七八九十百千零〇两\d]{1,8})(章|节|条|部分)\s*(.*)$/;
const listHeading = /^\s*([一二三四五六七八九十]{1,3})[、．.]\s*(\S.*)$/;
const chapterPrefix = { 章: 'ch', 节: 's', 条: 'art', 部分: 'p' };

// A numbered line is a heading when its title is short and reads like a title, not a sentence.
const titleLike = title => chars(title).length <= 40 && !/[。！？!?；;，,、:：]$/.test(title) && !title.includes('。');

function numbered(line) {
  const chapter = chapterHeading.exec(line);
  if (chapter) {
    const value = chineseNumber(chapter[1]);
    const title = chapter[3].trim();
    if (value !== null && (!title || titleLike(title))) {
      return { id: chapterPrefix[chapter[2]] + value, title: line.trim() };
    }
  }
  const list = listHeading.exec(line);
  if (list && titleLike(list[2].trim())) {
    const value = chineseNumber(list[1]);
    if (value !== null) return { id: String(value), title: line.trim() };
  }
  const match = numberedHeading.exec(line);
  if (match && titleLike(match[2].trim())) return { id: match[1], title: line.trim() };
  return null;
}

// Splits a document into sections. Markdown headings (outside code fences) win; without them, numbered headings such
// as "3.1 职责", "第二章 范围" or "一、目的"; without either, the whole text is one section. Text before the first heading
// becomes section 0. Summaries are the first 300 characters of the section body with whitespace collapsed.
export function extractSections(input, { title = '' } = {}) {
  const lines = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const markdown = [];
  let open = null;
  for (const [index, line] of lines.entries()) {
    const marker = fence.exec(line);
    if (marker) {
      if (!open) open = marker[1][0];
      else if (marker[1][0] === open) open = null;
      continue;
    }
    if (open) continue;
    const heading = markdownHeading.exec(line);
    if (heading) {
      const text = heading[2].trim();
      const number = numbered(text);
      markdown.push({ index, title: text, id: number?.id });
    }
  }
  let headings;
  if (markdown.length) {
    headings = markdown.map((heading, position) => ({ ...heading, id: heading.id ?? 'h' + (position + 1) }));
  } else {
    headings = lines.flatMap((line, index) => {
      const heading = numbered(line);
      return heading ? [{ index, ...heading }] : [];
    });
  }
  const body = (from, to) => lines.slice(from, to).join('\n').replace(/\s+/g, ' ').trim();
  const sections = [];
  const used = new Set();
  const add = (id, sectionTitle, text) => {
    let unique = id.slice(0, 32);
    for (let count = 2; used.has(unique); count++) unique = id.slice(0, 32 - String(count).length - 1) + '-' + count;
    used.add(unique);
    sections.push({ id: unique, title: capChars(sectionTitle, 200) || unique,
      ...(text ? { summary: capChars(text, summaryChars) } : {}) });
  };
  const fallbackTitle = title.trim() || '正文';
  if (!headings.length) {
    add('1', fallbackTitle, body(0, lines.length));
  } else {
    const preamble = body(0, headings[0].index);
    if (preamble) add('0', fallbackTitle, preamble);
    for (const [position, heading] of headings.entries()) {
      add(heading.id, heading.title, body(heading.index + 1, headings[position + 1]?.index ?? lines.length));
    }
  }
  return { sections: sections.slice(0, maxSections), truncated: sections.length > maxSections };
}

function slug(title, taken) {
  const base = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
    .replace(/-+$/, '');
  const root = /^[a-z]/.test(base) ? base : 'doc' + (base ? '-' + base : '');
  let id = root.slice(0, 60);
  for (let count = 2; taken.has(id); count++) id = root.slice(0, 60) + '-' + count;
  return id;
}

function readDocument(input) {
  const allowed = ['id', 'kind', 'title', 'version', 'text'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).every(key => allowed.includes(key))
    || (input.id !== undefined && (typeof input.id !== 'string' || !documentPattern.test(input.id)))
    || !kinds.includes(input.kind) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200
    || /\p{Cc}/u.test(input.title)
    || (input.version !== undefined && (typeof input.version !== 'string' || input.version.length > 32 || /\p{Cc}/u.test(input.version)))
    || typeof input.text !== 'string') fail('BAD_REQUEST');
  if (Buffer.byteLength(input.text, 'utf8') > maxDocumentBytes) fail('DOCUMENT_TOO_LARGE');
  // Text and Markdown only: no NUL or other control characters besides tab and line breaks.
  if (!input.text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)) fail('BAD_REQUEST');
  return { id: input.id, kind: input.kind, title: input.title.trim(), ...(input.version ? { version: input.version } : {}),
    text: input.text };
}

const initialIndex = () => ({ sequence: 0, documents: [], operations: {} });
const publicDocument = ({ id, kind, title, version, revision, sha256, sections, truncated, updatedBy, updatedAt, createdBy, createdAt }) =>
  ({ id, kind, title, ...(version ? { version } : {}), revision, sha256, sections, ...(truncated ? { truncated } : {}),
    updatedBy, updatedAt, createdBy, createdAt });

// objects: { index(domainId) -> { load, save }, putText(key, text), getText(key) }. createS3Objects builds them on S3.
export function createS3Objects({ bucket, client = new S3Client({ maxAttempts: 2 }) }) {
  const isConditionalFailure = error => [409, 412].includes(error?.$metadata?.httpStatusCode);
  return {
    index: domainId => createS3Document({ bucket, key: `documents/${domainId}/index.json`, client }),
    async putText(key, text) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: text, ContentType: 'text/plain; charset=utf-8',
          IfNoneMatch: '*' }), { abortSignal: AbortSignal.timeout(5000) });
      } catch (error) {
        // The key is the SHA-256 of the text, so an existing object has the same content.
        if (!isConditionalFailure(error)) throw error;
      }
    },
    async getText(key) {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(5000) });
        return await response.Body.transformToString();
      } catch (error) {
        if ([403, 404].includes(error?.$metadata?.httpStatusCode) || error?.name === 'NoSuchKey') return null;
        throw error;
      }
    }
  };
}

export function createDocumentStore({ objects, now = () => new Date() }) {
  const textKey = (domainId, documentId, sha256) => `documents/${domainId}/${documentId}/${sha256}.txt`;
  const check = domainId => { if (!domainPattern.test(domainId ?? '')) fail('BAD_REQUEST'); };

  async function load(domainId) {
    const { value, etag } = await objects.index(domainId).load();
    return { index: value ?? initialIndex(), etag };
  }

  async function list(domainId) {
    check(domainId);
    return (await load(domainId)).index.documents.map(publicDocument);
  }

  async function put({ domainId, actor, operationId, document: input }) {
    check(domainId);
    if (!operationPattern.test(operationId ?? '')) fail('BAD_REQUEST');
    const document = readDocument(input);
    const fingerprint = fingerprintOf(input);
    const sha256 = createHash('sha256').update(document.text, 'utf8').digest('hex');
    const { sections, truncated } = extractSections(document.text, { title: document.title });
    for (let attempt = 0; attempt < 5; attempt++) {
      const { index, etag } = await load(domainId);
      const previous = index.operations[operationId];
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail('OPERATION_CONFLICT');
        const current = index.documents.find(item => item.id === previous.documentId);
        const revision = current?.revisions.find(item => item.revision === previous.revision);
        return { document: { ...publicDocument(current), ...revisionFields(revision) }, replayed: true };
      }
      const taken = new Set(index.documents.map(({ id }) => id));
      const id = document.id ?? slug(document.title, taken);
      let current = index.documents.find(item => item.id === id);
      const same = current && current.sha256 === sha256 && current.kind === document.kind && current.title === document.title
        && (current.version ?? '') === (document.version ?? '');
      const at = now().toISOString();
      let changed = false;
      if (!same) {
        if (!current && index.documents.length >= maxDocuments) fail('LIMIT_EXCEEDED');
        await objects.putText(textKey(domainId, id, sha256), document.text);
        const revision = (current?.revision ?? 0) + 1;
        const entry = { revision, sha256, kind: document.kind, title: document.title,
          ...(document.version ? { version: document.version } : {}), updatedBy: actor, updatedAt: at };
        if (!current) {
          current = { id, createdBy: actor, createdAt: at, revisions: [] };
          index.documents.push(current);
        }
        delete current.version;
        delete current.truncated;
        Object.assign(current, entry, { sections, ...(truncated ? { truncated } : {}) });
        current.revisions = [...current.revisions, entry].slice(-maxRevisions);
        index.sequence += 1;
        changed = true;
      }
      index.operations[operationId] = { fingerprint, documentId: id, revision: current.revision };
      const keys = Object.keys(index.operations);
      for (const key of keys.slice(0, Math.max(0, keys.length - maxOperations))) delete index.operations[key];
      if (await objects.index(domainId).save(index, etag)) {
        return { document: publicDocument(current), ...(changed ? {} : { unchanged: true }) };
      }
    }
    fail('REVISION_CONFLICT');
  }

  const revisionFields = revision => revision ? { revision: revision.revision, sha256: revision.sha256, kind: revision.kind,
    title: revision.title, version: revision.version, updatedBy: revision.updatedBy, updatedAt: revision.updatedAt } : {};

  async function revision(domainId, documentId, number) {
    check(domainId);
    if (!documentPattern.test(documentId ?? '') || !Number.isInteger(number) || number < 1) fail('NOT_FOUND');
    const { index } = await load(domainId);
    const current = index.documents.find(item => item.id === documentId);
    const entry = current?.revisions.find(item => item.revision === number);
    if (!entry) fail('NOT_FOUND');
    const text = await objects.getText(textKey(domainId, documentId, entry.sha256));
    if (text === null || createHash('sha256').update(text, 'utf8').digest('hex') !== entry.sha256) fail('NOT_FOUND');
    const { sections, truncated } = extractSections(text, { title: entry.title });
    const { version, ...fields } = revisionFields(entry);
    return { document: { id: documentId, ...fields, ...(version ? { version } : {}), sections, ...(truncated ? { truncated } : {}) },
      text };
  }

  // Current documents in the semantic model format. Concepts stay empty until induction or a reviewer links them.
  async function modelDocuments(domainId) {
    check(domainId);
    const { index } = await load(domainId);
    return index.documents.slice(0, 128).map(({ id, kind, title, version, sections }) => ({ id, kind, title,
      ...(version ? { version } : {}), concepts: [], sections: sections.map(({ id: sectionId, title: sectionTitle, summary }) =>
        ({ id: sectionId, title: sectionTitle, ...(summary ? { summary } : {}) })) }));
  }

  return { list, put, revision, modelDocuments };
}
