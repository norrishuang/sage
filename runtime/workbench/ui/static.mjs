import { readFileSync } from 'node:fs';
import { parseRoute } from './routes.mjs';

function asset(name, type) {
  return { type, body: readFileSync(new URL(name, import.meta.url)) };
}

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
  ['/sage-ui/admin.mjs', asset('admin.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/documents.mjs', asset('documents.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/writer.mjs', asset('writer.mjs', 'text/javascript; charset=utf-8')],
  ['/sage-ui/routes.mjs', asset('routes.mjs', 'text/javascript; charset=utf-8')]
]);

export function serveUi(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const file = assets.get(pathname) ?? (parseRoute(pathname) && shell);
  if (!file) return false;
  res.writeHead(200, {
    'content-type': file.type,
    'content-length': file.body.length,
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer'
  });
  res.end(req.method === 'HEAD' ? undefined : file.body);
  return true;
}
