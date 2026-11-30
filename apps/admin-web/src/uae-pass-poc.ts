import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { VerificationProvider } from '@nukhbapay/application';

const base = '/kiosk-api/remittance';
const origin = 'https://staging.nukhbapay.com';
const cookie = '__Host-nukhbapay_customer_poc';
const opaque = /^[A-Za-z0-9_-]{43}$/;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const logoutUrl = 'https://stg-id.uaepass.ae/idshub/logout?' + new URLSearchParams({redirect_uri:origin+'/kiosk'});

/** Single-process, bounded, memory-only identity POC. Never retains a profile or bearer token. */
export function createUaePassPoc(verification: VerificationProvider, now = Date.now) {
  const sessions = new Map<string, { state?: string; verified: boolean; idle: number; hard: number }>();
  const codes = new Map<string, number>();
  function sweep() {
    for (const [key, value] of sessions) if (value.idle <= now() || value.hard <= now()) sessions.delete(key);
    for (const [key, expires] of codes) if (expires <= now()) codes.delete(key);
  }
  const timer = setInterval(sweep, 15_000);
  timer.unref();
  return {
    close() { clearInterval(timer); sessions.clear(); codes.clear(); },
    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? '/', origin);
      if (!url.pathname.startsWith(base+'/')) return false;
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      const send = (status: number, body: unknown) => { res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body)); };
      const clear = () => res.setHeader('Set-Cookie',cookie+'=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
      sweep();
      const headers = req.headersDistinct.cookie;
      const matches = headers?.length === 1 && headers[0]!.length <= 4096
        ? headers[0]!.split(';').map(v=>v.trim()).filter(v=>v.startsWith(cookie+'=')) : [];
      const secret = matches.length === 1 ? matches[0]!.slice(cookie.length+1) : '';
      const key = opaque.test(secret) ? digest(secret) : '';
      const session = sessions.get(key);
      const callback = req.method === 'GET' && url.pathname === base+'/verify';
      if (callback) {
        try {
          const state=url.searchParams.get('state'), code=url.searchParams.get('code');
          if (!session || !state || session.state !== state || !opaque.test(state)) throw new Error();
          delete session.state; // Consume synchronously, before the first network await.
          if ((req.url?.length ?? 0)>1200 || !code || !/^[!-~]{1,512}$/.test(code) ||
              [...url.searchParams].length!==2 || codes.has(digest(code)) || codes.size>=2000) throw new Error();
          codes.set(digest(code),now()+600_000);
          const profile=await verification.exchange(code);
          if (!profile || !['SOP2','SOP3'].includes(profile.assurance) || !/^784\d{12}$/.test(profile.emiratesId) ||
              sessions.get(key)!==session || session.idle<=now() || session.hard<=now()) throw new Error();
          session.verified=true; // Profile is deliberately discarded; authentication is not KYC approval.
          session.idle=now()+120_000;
          res.writeHead(303,{location:'/kiosk?transfer=1'}).end();
        } catch {
          sessions.delete(key); clear();
          res.writeHead(303,{location:'/kiosk?transfer=verification-failed'}).end();
        }
        return true;
      }
      if (req.method==='GET' && url.pathname===base+'/config') {
        send(200,{available:true,identityOnly:true,paymentMethods:[],corridors:[],executionEnabled:false}); return true;
      }
      if (req.method==='GET' && url.pathname===base+'/session') {
        if (!session) clear();
        send(200,{state:session?.verified?'VERIFIED':session?'AWAITING_VERIFICATION':'START',kycApproved:false,
          documentVerification:'PENDING',executionEnabled:false}); return true;
      }
      if (req.method!=='POST' || req.headersDistinct.origin?.length!==1 || req.headers.origin!==origin ||
          req.headersDistinct['content-type']?.length!==1 || req.headers['content-type']!=='application/json') {
        send(403,{code:'REQUEST_DENIED'}); return true;
      }
      let body='';
      for await (const chunk of req) { body+=String(chunk); if (body.length>32) break; }
      if (body.trim()!=='{}') { send(400,{code:'INVALID_REQUEST'}); return true; }
      if (url.pathname===base+'/verify') {
        sessions.delete(key);
        if (sessions.size>=1000) { send(503,{code:'POC_CAPACITY'}); return true; }
        const next=randomBytes(32).toString('base64url'), state=randomBytes(32).toString('base64url');
        sessions.set(digest(next),{state,verified:false,idle:now()+120_000,hard:now()+600_000});
        res.setHeader('Set-Cookie',cookie+'='+next+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600');
        send(200,{url:verification.authorizationUrl(state)});
      } else if (url.pathname===base+'/end') {
        sessions.delete(key); clear(); send(200,{logoutUrl});
      } else { send(403,{code:'EXECUTION_DISABLED'}); }
      return true;
    },
  };
}
