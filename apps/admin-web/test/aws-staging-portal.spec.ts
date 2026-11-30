import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createServer } from 'node:net';
import test from 'node:test';
import { createStaffPortal, staffCookie } from '../src/portal.js';
import { config, fixture } from './fixtures/auth0-fixture.js';

test('AWS staging serves management and kiosk through HTTPS forwarding and provides a load-balancer health check',async()=>{
  const listener=createServer();
  await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();
  assert.ok(address && typeof address!=='string');
  const {port}=address;
  await new Promise<void>(resolve=>listener.close(()=>resolve()));

  const origin='https://staging.nukhbapay.com';
  const f=await fixture(origin+'/auth/callback',{deployment:'aws-staging'});
  const reject=async()=>{throw new Error('Unexpected staff data access');};
  let ready=true;
  const app=await createStaffPortal({
    port,staging:{checkReadiness:async()=>ready},environment:{NODE_ENV:'production',NUKHBAPAY_ENVIRONMENT:'aws-staging'},
    login:f.login,sessions:f.sessions,staffCatalogue:{read:reject},
    staffWorkspace:{availableViews:reject,read:reject,command:reject},departmentAccess:{positions:async()=>[]},
    browserAssets:new Map([['/index.html',{body:Buffer.from('<html><head></head><body>staff fixture</body></html>'),type:'text/html'}]]),
    kioskAssets:new Map([['/kiosk',{body:Buffer.from('kiosk fixture'),type:'text/html'}]]),
  });
  const responsePolicies=new Map<string,string>();
  const call=(path:string,headers:Record<string,string>={})=>new Promise<{status:number;body:string}>((resolve,rejectRequest)=>{
    const req=request({hostname:'127.0.0.1',port,path,headers},res=>{
      let body='';
      responsePolicies.set(path,String(res.headers['content-security-policy'] ?? ''));
      res.setEncoding('utf8');
      res.on('data',text=>body+=text);
      res.on('end',()=>resolve({status:res.statusCode!,body}));
    });
    req.on('error',rejectRequest);
    req.end();
  });
  try {
    const forwarded={host:'staging.nukhbapay.com','x-forwarded-proto':'https'};
    assert.equal((await call('/health/ready')).status,200);
    ready=false;
    assert.equal((await call('/health/ready')).status,503);
    assert.equal((await call('/management')).status,403);
    assert.equal((await call('/management',{...forwarded,host:'nukhbapay.com'})).status,400);
    const management=await call('/management',forwarded);
    assert.equal(management.status,200);
    assert.match(management.body,/staff fixture/);
    assert.deepEqual(await call('/kiosk',forwarded),{status:200,body:'kiosk fixture'});
    assert.match(responsePolicies.get('/kiosk') ?? '',/connect-src 'self'/);
    assert.deepEqual(await call('/kiosk?preview=1&screen=mt_start',forwarded),{status:200,body:'kiosk fixture'});
    assert.deepEqual(await call('/kiosk/?preview=1&screen=mt_pass_signup',forwarded),{status:200,body:'kiosk fixture'});
    assert.deepEqual(await call('/kiosk?transfer=1',forwarded),{status:200,body:'kiosk fixture'});
    assert.equal((await call('/staff-api/catalogue/discoveries',forwarded)).status,401);
    assert.deepEqual(await call('/kiosk-api/remittance/config',forwarded),{status:200,body:'{"available":false}'});
    assert.equal((await call('/kiosk-api/remittance/verify?state=invalid&code=invalid',forwarded)).status,503);
    assert.equal((await call('/staff-api/remittance/transfers',forwarded)).status,401);
    assert.equal((await call('/staff-api/remittance/pricing',forwarded)).status,401);
  } finally {
    await app.close();
  }
});

test('AWS staging accepts catalogue jobs only from the selected manager and reads results in their tenant',async()=>{
  const listener=createServer();
  await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();
  assert.ok(address && typeof address!=='string');
  const {port}=address;
  await new Promise<void>(resolve=>listener.close(()=>resolve()));
  const origin='https://staging.nukhbapay.com';
  const f=await fixture(origin+'/auth/callback',{deployment:'aws-staging'});
  const grantId=randomUUID(),jobId=randomUUID();
  let active=true,enqueues=0;
  const deny=async()=>{throw new Error('Unexpected workspace operation');};
  const app=await createStaffPortal({
    port,staging:{checkReadiness:async()=>true},environment:{NODE_ENV:'production',NUKHBAPAY_ENVIRONMENT:'aws-staging'},
    login:f.login,sessions:f.sessions,staffCatalogue:{read:async()=>({revision:'fixture',items:[],next:null,previous:null,count:0})},
    staffWorkspace:{availableViews:async()=>[],read:deny,command:deny},
    departmentAccess:{positions:async()=>active?[{department:'central',role:'TENANT_STAFF_MANAGER',grantId}]:[]},
    browserAssets:new Map([['/index.html',{body:Buffer.from('<html><head></head></html>'),type:'text/html'}]]),
    catalogueJobs:{kinds:['FINXPLOR','IPAY','FX_MANUAL'],enqueue:async(tenant,_staff,kind)=>{
      assert.equal(tenant,config.tenantId);assert.equal(kind,'FINXPLOR');enqueues++;return jobId;
    },read:async(tenant,id)=>{
      assert.equal(tenant,config.tenantId);assert.equal(id,jobId);
      return {status:'COMPLETED',result:{persisted:true,products:1}};
    }},
  });
  const call=(path:string,method='GET',headers:Record<string,string>={},body?:string)=>
    new Promise<{status:number;body:string;cookie:string|undefined}>((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port,method,path,headers:{host:'staging.nukhbapay.com',
        'x-forwarded-proto':'https',...headers}},res=>{
        let data='';res.setEncoding('utf8');res.on('data',text=>data+=text);
        res.on('end',()=>resolve({status:res.statusCode!,body:data,cookie:res.headers['set-cookie']?.[0]}));
      });
      req.on('error',reject);req.end(body);
    });
  try {
    const statusPath='/staff-api/catalogue/jobs/'+jobId;
    assert.equal((await call(statusPath)).status,401);
    const start=f.begin();
    const cookie=staffCookie(await f.login.complete(start.callback,start.cookie)).split(';')[0]!;
    const profile=JSON.parse((await call('/auth/workspace','GET',{cookie})).body);
    const headers={origin,cookie,'content-type':'application/json','x-csrf-token':profile.csrfToken};
    const chosen=await call('/auth/position','POST',headers,JSON.stringify({department:'central',role:'TENANT_STAFF_MANAGER'}));
    assert.equal(chosen.status,204);
    const positioned={...headers,cookie:cookie+'; '+chosen.cookie!.split(';')[0]};
    const discovery=await call('/staff-api/catalogue/discovery-providers','GET',positioned);
    assert.equal(JSON.parse(discovery.body).canSyncFinxplorCatalogue,true);
    const sync='/staff-api/catalogue/sync';
    assert.equal((await call(sync,'POST',headers)).status,403);
    assert.equal((await call(sync,'POST',{...positioned,'x-csrf-token':'x'.repeat(43)})).status,403);
    const queued=await call(sync,'POST',positioned);
    assert.equal(queued.status,202);
    assert.deepEqual(JSON.parse(queued.body),{jobId});
    assert.equal(enqueues,1);
    const result=await call(statusPath,'GET',positioned);
    assert.equal(result.status,200);
    assert.deepEqual(JSON.parse(result.body),{status:'COMPLETED',result:{persisted:true,products:1}});
    active=false;
    assert.equal((await call(statusPath,'GET',positioned)).status,403);
  } finally {await app.close();}
});
