import { createServer } from 'node:http';
import { loadKioskAssets } from '../apps/admin-web/dist/kiosk-assets.js';
import { prepareUaePassPoc } from './uae-pass-poc-runtime.mjs';

if (process.env.NUKHBAPAY_ENVIRONMENT !== 'aws-staging' || process.env.NODE_ENV !== 'production') {
  throw new Error('Expected the AWS staging kiosk runtime');
}

const assets = loadKioskAssets('/app/kiosk/');
const customerIdentityPoc = prepareUaePassPoc();
const server = createServer((request, response) => { void (async()=>{
  if (request.method === 'GET' && request.url === '/health/ready') {
    response.writeHead(200).end();
    return;
  }
  if (request.headersDistinct.host?.length !== 1 || request.headers.host !== 'staging.nukhbapay.com' ||
      request.headersDistinct['x-forwarded-proto']?.length !== 1 || request.headers['x-forwarded-proto'] !== 'https') {
    response.writeHead(403).end();
    return;
  }
  const pathname = new URL(request.url ?? '/', 'https://staging.nukhbapay.com').pathname;
  const path = pathname === '/kiosk/' ? '/kiosk' : pathname;
  if (customerIdentityPoc && await customerIdentityPoc.handle(request,response)) return;
  const asset = (request.method === 'GET' || request.method === 'HEAD') && path ? assets.get(path) : undefined;
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'Cache-Control': 'no-store',
    'Content-Length': asset.body.length,
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Content-Type': asset.type,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  }).end(request.method === 'HEAD' ? undefined : asset.body);
})().catch(()=>{ if (!response.headersSent) response.writeHead(503); response.end(); }); });
server.listen(8080, '0.0.0.0', () => console.info('AWS staging kiosk is ready'));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { customerIdentityPoc?.close(); server.close(); });
