import type { IncomingMessage, ServerResponse } from 'node:http';
import { paymentMethods, RemittanceError, type PaymentMethod, type RemittanceService } from '@nukhbapay/application';
import type { PricingPolicy } from '@nukhbapay/application';

const cookieName = '__Host-nukhbapay_remittance';
const base = '/kiosk-api/remittance';
const opaque = /^[A-Za-z0-9_-]{43}$/;
const invalid = () => new RemittanceError(400,'INVALID_REQUEST');

function token(req: IncomingMessage) {
  const cookies = req.headersDistinct['cookie'];
  if (cookies?.length !== 1 || cookies[0]!.length > 4096) return undefined;
  const candidates = cookies[0]!.split(';').map(v=>v.trim()).filter(v=>v.startsWith(cookieName+'='));
  const value = candidates[0]?.slice(cookieName.length+1);
  return candidates.length===1 && value && opaque.test(value) ? value : undefined;
}

async function readBody(req: IncomingMessage, keys: readonly string[]): Promise<Record<string, string>> {
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-type'] !== 'application/json') throw invalid();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2048) throw invalid();
    chunks.push(Buffer.from(chunk));
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalid(); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length ||
      keys.some(key=>!Object.hasOwn(body,key) || typeof (body as Record<string, unknown>)[key] !== 'string')) throw invalid();
  return body as Record<string, string>;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function isRemittanceCallback(path: string | undefined) { return path?.startsWith(base+'/verify?') === true; }

function policyInput(json: string): PricingPolicy {
  let decoded: unknown;
  try { decoded=JSON.parse(json); } catch { throw invalid(); }
  const exact = (value: unknown, keys: readonly string[]) =>
    value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===keys.length &&
      keys.every(key=>Object.hasOwn(value,key));
  if (!exact(decoded,['kind','margin','serviceFeeAed','operatingCostAed'])) throw invalid();
  const policy = decoded as PricingPolicy, margin=policy.margin;
  if (!margin || typeof margin !== 'object') throw invalid();
  if (margin.kind==='AMOUNT_TIERS') {
    if (!exact(margin,['kind','bands']) || !Array.isArray(margin.bands) ||
      margin.bands.some(band=>!exact(band,['fromAed','amount']))) throw invalid();
  } else if (!exact(margin,margin.kind==='PERCENTAGE'?['kind','basisPoints']:['kind','amount'])) throw invalid();
  return policy;
}

export async function staffPricingCommand(req:IncomingMessage,service:RemittanceService,staffId:string) {
  if (req.url==='/staff-api/remittance/pricing/proposals') {
    const body=await readBody(req,['scope','policy']);
    return service.proposePricing(staffId,body['scope']!,policyInput(body['policy']!));
  }
  const body=await readBody(req,['id']);
  return service.approvePricing(staffId,body['id']!);
}

export async function handleKioskRemittance(
  req: IncomingMessage, res: ServerResponse, origin: string, service: RemittanceService | undefined,
) {
  const raw = req.url ?? '';
  if (raw !== base && !raw.startsWith(base+'/')) return false;
  res.setHeader('Cache-Control','no-store');
  if (req.method === 'GET' && raw === base+'/config') {
    send(res,200,service?.capabilities() ?? { available: false });
    return true;
  }
  if (!service) { send(res,503,{code:'REMITTANCE_UNAVAILABLE'}); return true; }
  const secret = token(req);
  if (req.method === 'GET' && isRemittanceCallback(raw)) {
    const params = new URL(raw,origin).searchParams;
    try {
      const state = params.get('state'), code = params.get('code');
      if (raw.length > 1200 || !state || !code || Array.from(params).length !== 2) throw invalid();
      await service.verifyCallback(secret,state,code);
      res.writeHead(303,{location:'/kiosk?transfer=1'}).end();
    } catch { res.writeHead(303,{location:'/kiosk?transfer=verification-failed'}).end(); }
    return true;
  }
  try {
    if (req.method === 'GET' && raw === base+'/session') {
      send(res,200,await service.session(secret));
      return true;
    }
    if (req.method !== 'POST' || req.headersDistinct['origin']?.length !== 1 || req.headers.origin !== origin) {
      throw new RemittanceError(403,'REQUEST_DENIED');
    }
    if (raw === base+'/verify') {
      await readBody(req,[]);
      const result = await service.begin(secret);
      res.setHeader('Set-Cookie',cookieName+'='+result.secret+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+result.expiresInSeconds);
      send(res,200,{ url:result.url });
    } else if (raw === base+'/quote') {
      const body = await readBody(req,['corridorId','amount','name','routingCode','accountNumber']);
      send(res,200,await service.quote(secret,body['corridorId']!,body['amount'],{
        name:body['name']!,routingCode:body['routingCode']!,accountNumber:body['accountNumber']!,
      }));
    } else if (raw === base+'/pay') {
      const body = await readBody(req,['quoteId','method']);
      const method = paymentMethods.find(value=>value===body['method']) as PaymentMethod | undefined;
      if (!method) throw invalid();
      send(res,200,await service.startPayment(secret,body['quoteId']!,method));
    } else if (raw === base+'/track') {
      const body = await readBody(req,['transferId']);
      send(res,200,await service.track(secret,body['transferId']!));
    } else if (raw === base+'/end') {
      await readBody(req,[]);
      await service.end(secret);
      res.setHeader('Set-Cookie',cookieName+'=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
      res.writeHead(204).end();
    } else send(res,404,{code:'NOT_FOUND'});
  } catch (error) {
    send(res,error instanceof RemittanceError ? error.status : 503,
      {code:error instanceof RemittanceError ? error.code : 'REMITTANCE_UNAVAILABLE'});
  }
  return true;
}
