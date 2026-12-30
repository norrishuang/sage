import { readFileSync } from 'node:fs';
import { parseRoute } from './routes.mjs';
import { helpPage } from './help.mjs';

function asset(name, type) {
  return { type, body: readFileSync(new URL(name, import.meta.url)) };
}

// Browser routes from before the Context pages. They have no redirect: the shell says the page does not exist.
const retired = /^\/(?:semantic|admin|sources|ontologies|metrics|validation|releases)(?:\/|$)/;
const shell = asset('index.html', 'text/html; charset=utf-8');
const assets = new Map([
  ['/sage-ui/style.css', asset('style.css', 'text/css; charset=utf-8')],
  ['/sage-ui/app.mjs', asset('app.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/views.mjs', asset('views.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/sources.mjs', asset('sources.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/ontologies.mjs', asset('ontologies.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/semantic.mjs', asset('semantic.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/validation.mjs', asset('validation.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/metrics.mjs', asset('metrics.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/releases.mjs', asset('releases.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/contexts.mjs', asset('contexts.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-sources.mjs', asset('context-sources.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-access.mjs', asset('context-access.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-overview.mjs', asset('context-overview.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-releases.mjs', asset('context-releases.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-model.mjs', asset('context-model.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-trial.mjs', asset('context-trial.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-evaluations.mjs', asset('context-evaluations.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-metric-form.mjs', asset('context-metric-form.mjs', 'text/javascript; charset=utf-8')],
  // The metric rules the server validates with. The UI imports them as ../semantic/, so they are served there.
  ['/semantic/metric-definition.mjs', asset('../semantic/metric-definition.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology.mjs', asset('context-ontology.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-graph.mjs', asset('context-ontology-graph.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-import.mjs', asset('context-ontology-import.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/help-links.mjs', asset('help-links.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-sheet.mjs', asset('context-sheet.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-suggest.mjs', asset('context-ontology-suggest.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-coverage.mjs', asset('context-ontology-coverage.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-editor.mjs', asset('context-ontology-editor.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-ontology-inspector.mjs', asset('context-ontology-inspector.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-quality.mjs', asset('context-quality.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-rules.mjs', asset('context-rules.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/context-gate.mjs', asset('context-gate.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/settings.mjs', asset('settings.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/parts.mjs', asset('parts.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/documents.mjs', asset('documents.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/writer.mjs', asset('writer.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/routes.mjs', asset('routes.mjs', 'text/javascript; charset=utf-8')]
]);

const helpRoute = /^\/help(?:\/([a-z][a-z0-9-]{0,40}))?\/?$/;

export function serveUi(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  // The user guide: static product documentation, rendered once per request from the bundled Markdown.
  const help = helpRoute.exec(pathname);
  const guide = help && helpPage(help[1]);
  const file = (guide && { type: 'text/html; charset=utf-8', body: Buffer.from(guide) })
    ?? assets.get(pathname) ?? ((parseRoute(pathname) || retired.test(pathname)) && shell);
  if (!file) return false;
  res.writeHead(file === shell && !parseRoute(pathname) ? 404 : 200, {
    'content-type': file.type,
    'content-length': file.body.length,
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer'
  });
  res.end(req.method === 'HEAD' ? undefined : file.body);
  return true;
}
