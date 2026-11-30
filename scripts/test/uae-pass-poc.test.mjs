import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { createUaePassPoc } from '../../apps/admin-web/src/uae-pass-poc.ts';
import { createUaePassStagingVerifier } from '../../apps/admin-web/src/uae-pass-staging.ts';
import { pendingCustomerDocumentVerification } from '../../apps/admin-web/src/customer-document-verification.ts';

const origin='https://staging.nukhbapay.com', base='/kiosk-api/remittance';
async function request(poc,path,{method='GET',cookie,body='{}',requestOrigin=origin}={}) {
  const req=Readable.from(method==='POST'?[body]:[]);
  Object.assign(req,{url:base+path,method,headers:{origin:requestOrigin,'content-type':'application/json'},headersDistinct:{
    ...(cookie?{cookie:[cookie]}:{}),origin:[requestOrigin],'content-type':['application/json'],
  }});
  const res={headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v;},
    writeHead(status,headers={}){this.status=status;Object.assign(this.headers,headers);return this;},end(body){this.body=body;}};
  assert.equal(await poc.handle(req,res),true);
  return {...res,json:res.body?JSON.parse(res.body):undefined};
}
const identity={assurance:'SOP3',emiratesId:'784000000000001',legalName:'Synthetic Customer',subject:'synthetic-subject'};
async function begin(poc){
  const res=await request(poc,'/verify',{method:'POST'});
  assert.equal(res.status,200);
  assert.match(res.headers['set-cookie'],/Secure; HttpOnly; SameSite=Lax/);
  return {cookie:res.headers['set-cookie'].split(';')[0],state:new URL(res.json.url).searchParams.get('state')};
}
test('browser-bound state, single-use concurrent callback, no identity exposure, disabled execution and logout',async()=>{
  let calls=0, release;
  const poc=createUaePassPoc({authorizationUrl:state=>origin+'/?state='+state,
    exchange:async()=>{calls++;await new Promise(r=>release=r);return identity;}});
  try {
    const a=await begin(poc), b=await begin(poc);
    await request(poc,'/verify?state='+a.state+'&code=synthetic-code',{cookie:b.cookie});
    assert.equal(calls,0);
    const pending=request(poc,'/verify?state='+a.state+'&code=synthetic-code',{cookie:a.cookie});
    await Promise.resolve();
    const replay=await request(poc,'/verify?state='+a.state+'&code=synthetic-code',{cookie:a.cookie});
    assert.equal(replay.headers.location,'/kiosk?transfer=verification-failed');
    release();await pending;
    assert.equal(calls,1);
    assert.equal((await request(poc,'/session',{cookie:a.cookie})).json.state,'START');
    const end=await request(poc,'/end',{method:'POST',cookie:a.cookie});
    assert.match(end.json.logoutUrl,/stg-id.uaepass.ae\/idshub\/logout/);
    for(const path of ['/quote','/pay','/track']) assert.equal((await request(poc,path,{method:'POST'})).json.code,'EXECUTION_DISABLED');
    assert.equal((await request(poc,'/verify',{method:'POST',requestOrigin:'https://foreign.test'})).status,403);
  } finally {poc.close();}
});
test('verified status is not KYC; completion and idle expiry remove session; code replay across sessions blocked',async()=>{
  let now=1000,calls=0;
  const poc=createUaePassPoc({authorizationUrl:state=>origin+'/?state='+state,exchange:async()=>{calls++;return identity;}},()=>now);
  try {
    const a=await begin(poc);
    await request(poc,'/verify?state='+a.state+'&code=synthetic-code',{cookie:a.cookie});
    const status=await request(poc,'/session',{cookie:a.cookie});
    assert.equal(status.json.state,'VERIFIED');assert.equal(status.json.kycApproved,false);
    assert.equal(status.body.includes(identity.emiratesId),false);
    const b=await begin(poc);
    await request(poc,'/verify?state='+b.state+'&code=synthetic-code',{cookie:b.cookie});
    assert.equal(calls,1);
    now+=120001;
    assert.equal((await request(poc,'/session',{cookie:a.cookie})).json.state,'START');
    assert.deepEqual(Object.values(pendingCustomerDocumentVerification()).slice(1,5),[null,null,null,null]);
  } finally {poc.close();}
});
test('official server-side exchange, scope, verified profiles and optional fields',async()=>{
  let assurance='SOP1';
  const verifier=createUaePassStagingVerifier({clientId:'sandbox_stage',clientSecret:'sandbox_stage',
    callbackUrl:origin+base+'/verify',transport:async(url,init)=>{
      assert.equal(url.origin,'https://stg-id.uaepass.ae');assert.equal(init.redirect,'error');
      if(url.pathname==='/idshub/token'){
        assert.equal(init.method,'POST');assert.equal(url.searchParams.get('redirect_uri'),origin+base+'/verify');
        assert.equal(init.headers.authorization,'Basic '+Buffer.from('sandbox_stage:sandbox_stage').toString('base64'));
        return Response.json({access_token:'synthetic-token-value-12345',token_type:'Bearer',scope:'urn:uae:digitalid:profile:general'});
      }
      return Response.json({userType:assurance,idn:identity.emiratesId,uuid:identity.subject,fullnameEN:identity.legalName,
        email:'synthetic@example.test',mobile:'971500000000',nationalityEN:'ARE',birthDate:'must-not-map'});
    }});
  assert.equal(await verifier.exchange('synthetic-code'),null);
  for(const level of ['SOP2','SOP3']){
    assurance=level;const result=await verifier.exchange('synthetic-code');
    assert.equal(result.assurance,level);assert.equal(result.email,'synthetic@example.test');assert.equal(result.dateOfBirth,undefined);
  }
  assurance='UNKNOWN';assert.equal(await verifier.exchange('synthetic-code'),null);
});

test('provider failure, cancellation, duplicate query and expired state fail closed',async()=>{
  let now=0,calls=0;
  const poc=createUaePassPoc({authorizationUrl:state=>origin+'/?state='+state,
    exchange:async()=>{calls++;throw new Error('synthetic provider failure');}},()=>now);
  try {
    for(const query of [state=>'state='+state+'&error=access_denied',
      state=>'state='+state+'&state='+state+'&code=synthetic-code',state=>'state='+state+'&code=synthetic-failure']) {
      const a=await begin(poc);
      const result=await request(poc,'/verify?'+query(a.state),{cookie:a.cookie});
      assert.equal(result.headers.location,'/kiosk?transfer=verification-failed');
      assert.equal((await request(poc,'/session',{cookie:a.cookie})).json.state,'START');
    }
    assert.equal(calls,1);
    const a=await begin(poc);now=120001;
    await request(poc,'/verify?state='+a.state+'&code=expired-synthetic',{cookie:a.cookie});
    assert.equal(calls,1);
    const config=(await request(poc,'/config')).json;
    assert.equal(config.identityOnly,true);assert.deepEqual(config.paymentMethods,[]);
  } finally {poc.close();}
});

test('wrong scope and oversized or non-JSON provider responses are rejected',async()=>{
  for(const response of [Response.json({token_type:'Bearer',access_token:'synthetic-token-value-12345',scope:'wrong'}),
    new Response('not JSON'),new Response('x'.repeat(8193),{headers:{'content-type':'application/json'}})]) {
    const verifier=createUaePassStagingVerifier({clientId:'sandbox_stage',clientSecret:'sandbox_stage',
      callbackUrl:origin+base+'/verify',transport:async()=>response});
    await assert.rejects(verifier.exchange('synthetic-code'),{message:'UAE PASS staging unavailable'});
  }
});
