// Static checks for container layouts. The build machine may not have Docker, so these tests
// resolve every relative import from each image entry point against the files the Dockerfile copies.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  // Files deleted in the working tree but not yet staged are still listed by git.
  .split('\n').filter(file => file && !file.includes('node_modules/') && existsSync(root + file));
const trackedSet = new Set(tracked);
const excluded = file => /\.test\.mjs$|\/test-support\//.test(file);
const staticImport = /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function relativeImports(text) {
  return [...text.matchAll(staticImport)].map(match => match[1] ?? match[2]);
}

function glob(pattern) {
  const expression = new RegExp('^' + pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*') + '$');
  return tracked.filter(file => expression.test(file));
}

// Returns the instructions of a build stage, including the stages it is based on.
function stageLines(lines, target) {
  const stages = [];
  for (const line of lines) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line.trim());
    if (from) stages.push({ base: from[1], name: from[2], lines: [] });
    else stages.at(-1)?.lines.push(line);
  }
  const chain = [];
  for (let stage = target ? stages.find(item => item.name === target) : stages.at(-1); stage;
    stage = stages.find(item => item.name && item.name === stage.base)) chain.unshift(stage);
  assert.ok(chain.length, 'unknown build target ' + target);
  return chain.flatMap(stage => stage.lines);
}

// Returns a Map of image path -> repository path for the COPY instructions of the target stage.
function imageFiles(dockerfile, context = '', target) {
  const lines = stageLines(readFileSync(root + dockerfile, 'utf8').replace(/\\\n/g, ' ').split('\n'), target);
  const files = new Map();
  let workdir = '/';
  for (const line of lines) {
    const [instruction, ...args] = line.trim().split(/\s+/);
    if (/^WORKDIR$/i.test(instruction)) workdir = posix.resolve(workdir, args[0]);
    if (!/^COPY$/i.test(instruction) || args.some(arg => arg.startsWith('--from'))) continue;
    const parts = args.filter(arg => !arg.startsWith('--'));
    const destination = posix.resolve(workdir, parts.at(-1));
    const directoryTarget = parts.length > 2 || parts.at(-1).endsWith('/') || parts.at(-1) === '.';
    for (const source of parts.slice(0, -1)) {
      const base = posix.join(context, source).replace(/\/$/, '');
      const matches = source.includes('*') ? glob(base) : trackedSet.has(base) ? [base] : [];
      if (matches.length) {
        for (const file of matches) {
          files.set(directoryTarget ? posix.join(destination, posix.basename(file)) : destination, file);
        }
        continue;
      }
      const children = tracked.filter(file => file.startsWith(base + '/') || base === '');
      assert.ok(children.length, `${dockerfile} copies a missing path: ${source}`);
      for (const file of children) {
        if (!excluded(file)) files.set(posix.join(destination, file.slice(base ? base.length + 1 : 0)), file);
      }
    }
  }
  return files;
}

function assertClosure(dockerfile, files, entries) {
  const pending = [...entries];
  const seen = new Set();
  while (pending.length) {
    const imagePath = pending.pop();
    if (seen.has(imagePath)) continue;
    seen.add(imagePath);
    const source = files.get(imagePath);
    assert.ok(source, `${dockerfile} is missing ${imagePath}`);
    for (const specifier of relativeImports(readFileSync(root + source, 'utf8'))) {
      pending.push(posix.resolve(posix.dirname(imagePath), specifier));
    }
  }
  return seen;
}

test('every relative import in the repository resolves to a tracked file', () => {
  for (const file of tracked.filter(file => /\.(mjs|cjs)$/.test(file))) {
    for (const specifier of relativeImports(readFileSync(root + file, 'utf8'))) {
      const target = posix.normalize(posix.join(posix.dirname(file), specifier));
      assert.ok(trackedSet.has(target), `${file} imports missing ${specifier}`);
    }
  }
});

test('the Workbench image contains the server, VocBench bootstrap and their imports', () => {
  const dockerfile = 'deploy/workbench-image/Dockerfile';
  const files = imageFiles(dockerfile);
  assertClosure(dockerfile, files, ['/app/server.mjs', '/app/extensions/vocbench/t5-bootstrap.mjs',
    // t5-bootstrap.mjs loads the client by URL so it also runs from the repository.
    '/app/ontology/vocbench-client.mjs']);
  for (const data of ['/app/catalog.json', '/app/manifest.schema.json', '/app/ui/index.html',
    '/app/manifests/artifact-fixtures.json', '/app/demo/semantic-model.json',
    '/app/demo/sop/expedited-replenishment.txt']) assert.ok(files.has(data), `${dockerfile} is missing ${data}`);
  assert.ok(![...files.values()].some(excluded), 'test files are excluded from the image');
});

test('the Ontop sidecar image contains its entry point and imports', () => {
  const dockerfile = 'runtime/workbench/ontop/Dockerfile';
  assertClosure(dockerfile, imageFiles(dockerfile), ['/app/runtime/workbench/ontop/server.mjs']);
});

test('the AgentCore image contains the Context agent and its imports', () => {
  const dockerfile = 'runtime/agent/Dockerfile.context';
  // agent.mjs loads both turn modules dynamically in Context MCP mode.
  assertClosure(dockerfile, imageFiles(dockerfile), ['/srv/agent/agent.mjs', '/srv/agent/context-agent.mjs',
    '/srv/agent/semantic-agent.mjs']);
});

test('the standalone agent image contains its entry point and imports', () => {
  const dockerfile = 'runtime/agent/Dockerfile';
  for (const target of ['runtime', 'web']) {
    assertClosure(dockerfile, imageFiles(dockerfile, 'runtime/agent', target), ['/srv/agent.mjs']);
  }
});
