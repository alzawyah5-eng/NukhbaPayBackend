import assert from 'node:assert/strict';
import { request } from 'node:https';

// Fixed staging target. Uses only synthetic OAuth attempts; never signs in a customer.
const origin='https://staging.nukhbapay.com';
const base=origin+'/kiosk-api/remittance';
const cookieName='__Host-nukhbapay_customer_poc';
async function call(path,options={}) {
  return fetch(base+path,{redirect:'manual',signal:AbortSignal.timeout(15000),...options});
}
const post=(body='{}',extra={})=>({method:'POST',body,headers:{origin,'content-type':'application/json',...extra}});
const config=await call('/config');
assert.equal(config.status,200);
assert.equal(config.headers.get('cache-control'),'no-store');
const capabilities=await config.json();
assert.equal(capabilities.identityOnly,true);
assert.equal(capabilities.executionEnabled,false);
assert.deepEqual(capabilities.paymentMethods,[]);
console.info('PASS: identity-only configuration; financial execution disabled');

const started=await call('/verify',post());
assert.equal(started.status,200);
const cookies=started.headers.getSetCookie();
assert.equal(cookies.length,1);
assert.ok(cookies[0].startsWith(cookieName+'='));
assert.match(cookies[0],/; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
const cookie=cookies[0].split(';')[0];
const authorization=new URL((await started.json()).url);
assert.equal(authorization.origin,'https://stg-id.uaepass.ae');
assert.equal(authorization.pathname,'/idshub/authorize');
assert.equal(authorization.searchParams.get('redirect_uri'),base+'/verify');
assert.equal(authorization.searchParams.get('client_id'),'sandbox_stage');
assert.equal(authorization.searchParams.get('scope'),'urn:uae:digitalid:profile:general');
const state=authorization.searchParams.get('state');
assert.match(state,/^[A-Za-z0-9_-]{43}$/);
console.info('PASS: browser-bound customer cookie and exact UAE PASS authorization configuration');

const pending=await call('/session',{headers:{cookie}});
const session=await pending.json();
assert.equal(session.state,'AWAITING_VERIFICATION');
assert.equal(session.kycApproved,false);
assert.equal(session.executionEnabled,false);
assert.equal((await call('/verify',post('{}',{origin:'https://invalid.example'}))).status,403);
for (const route of ['/quote','/pay','/track']) {
  const result=await call(route,post('{}',{cookie}));
  assert.equal(result.status,403);
  assert.equal((await result.json()).code,'EXECUTION_DISABLED');
}
console.info('PASS: KYC pending, cross-origin requests rejected, quote/payment/transfer requests blocked');

// Node fetch forces Sec-Fetch-Mode: cors. Use HTTPS directly to model browser navigation faithfully.
const cancelled=await new Promise((resolve,reject)=>{
  const req=request(base+'/verify?'+new URLSearchParams({state,error:'access_denied'}),{
    headers:{cookie,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document'},
  },res=>{
    res.resume();
    res.on('end',()=>resolve({status:res.statusCode,headers:{get:name=>{
      const value=res.headers[name];return Array.isArray(value)?value.join('; '):value;
    }}}));
  });
  req.setTimeout(15000,()=>req.destroy(new Error('Staging callback request timeout')));
  req.on('error',reject);
  req.end();
});
assert.equal(cancelled.status,303);
assert.equal(cancelled.headers.get('location'),'/kiosk?transfer=verification-failed');
assert.match(cancelled.headers.get('set-cookie'),/Max-Age=0/);
assert.equal((await (await call('/session',{headers:{cookie}})).json()).state,'START');
const ended=await call('/end',post('{}',{cookie}));
assert.equal(ended.status,200);
const logout=new URL((await ended.json()).logoutUrl);
assert.equal(logout.origin,'https://stg-id.uaepass.ae');
assert.equal(logout.pathname,'/idshub/logout');
assert.equal(logout.searchParams.get('redirect_uri'),origin+'/kiosk');
assert.match(ended.headers.get('set-cookie'),/Max-Age=0/);
console.info('PASS: callback cancellation clears customer session; logout uses documented UAE PASS endpoint');

for(const path of ['/kiosk','/management','/health/ready']) {
  const response=await fetch(origin+path,{redirect:'manual',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200);
  await response.body?.cancel();
}
const staff=await fetch(origin+'/staff-api/remittance/transfers',{signal:AbortSignal.timeout(15000)});
assert.equal(staff.status,401);
await staff.body?.cancel();
console.info('PASS: kiosk, management and health routes available; staff API requires staff authentication');
