import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { calculateCatalogueSellingPrice, calculateRemittancePricing, RemittanceService } from '../../packages/application/dist/application/src/index.js';
import { createPostgresRemittanceStore, createRemittanceIdentityVault } from '../../packages/database/dist/database/src/remittance-store.js';
import { createUaePassStagingVerifier } from '../../apps/admin-web/dist/uae-pass-staging.js';
import { setupRemittancePostgres } from '../setup-remittance-postgres.mjs';

const { Client, Pool } = createRequire(new URL('../../packages/database/package.json',import.meta.url))('pg');
const corridor = { id:'AE-IN-TEST',destinationCountry:'IN',sendCurrency:'AED',receiveCurrency:'INR',payoutMethod:'BANK_ACCOUNT' };
const policy = { kind:'REMITTANCE',margin:{kind:'FIXED_RATE',amount:'1.20'},serviceFeeAed:'0.00',operatingCostAed:'0.50' };
const catalogue = { kind:'CATALOGUE',margin:{kind:'PERCENTAGE',basisPoints:1000},serviceFeeAed:'1.00',operatingCostAed:'0.25' };

test('independent exact remittance and catalogue pricing', () => {
  assert.deepEqual(calculateRemittancePricing('100.00','25.20',policy), {
    sendAed:'100.00',feeAed:'0.00',totalAed:'100.00',supplierRate:'25.200000000000',customerRate:'24.000000000000',
    payout:'2400.00',grossProfitAed:'4.76',estimatedProfitAed:'4.26',
  });
  const tiers={...policy,margin:{kind:'AMOUNT_TIERS',bands:[{fromAed:'0.00',amount:'1.20'},{fromAed:'200.00',amount:'0.80'}]}};
  assert.equal(calculateRemittancePricing('199.99','25.20',tiers).customerRate,'24.000000000000');
  assert.equal(calculateRemittancePricing('200.00','25.20',tiers).payout,'4880.00');
  assert.equal(calculateRemittancePricing('100.00','20',{...policy,margin:{kind:'PERCENTAGE',basisPoints:100}}).payout,'1980.00');
  assert.throws(()=>calculateRemittancePricing('100.00','1.20',policy));
  assert.deepEqual(calculateCatalogueSellingPrice('10.00499999999999999999',catalogue), {
    convertedAed:'10.00499999999999999999',sellingPriceAed:'12.01',estimatedProfitAed:'1.76',
  });
});

test('UAE PASS uses staged OAuth and only accepts verified Emirates IDs', async () => {
  let assurance='SOP1';
  const config={clientId:'sandbox-fixture',clientSecret:'synthetic-credential',
    callbackUrl:'https://staging.nukhbapay.com/kiosk-api/remittance/verify',
    transport:async(url,init)=>{
      assert.equal(url.origin,'https://stg-id.uaepass.ae');
      assert.equal(init.redirect,'error');
      if (url.pathname==='/idshub/token') {
        assert.equal(init.method,'POST');
        return Response.json({token_type:'Bearer',access_token:'synthetic_bearer_token',scope:'urn:uae:digitalid:profile:general'});
      }
      assert.equal(url.pathname,'/idshub/userinfo');
      return Response.json({userType:assurance,idn:'784000000000001',uuid:'test-subject-synthetic',fullnameEN:'Synthetic Customer'});
    }};
  const verifier=createUaePassStagingVerifier(config);
  assert.equal(new URL(verifier.authorizationUrl('example-state')).searchParams.get('state'),'example-state');
  assert.equal(await verifier.exchange('synthetic-code'),null);
  assurance='SOP3';
  assert.equal((await verifier.exchange('synthetic-code')).assurance,'SOP3');
  assert.throws(()=>createUaePassStagingVerifier({...config,callbackUrl:'https://foreign.test/kiosk-api/remittance/verify'}));
});

test('real PostgreSQL sandbox enrolment, roles, funding and reconciliation', async () => {
  const root=realpathSync(tmpdir()), work=mkdtempSync(path.join(root,'nukhbapay-remittance-test-'));
  const data=path.join(work,'pgdata'), database='nukhbapay_remittance_sandbox';
  const pgBin=process.env.NUKHBAPAY_REMITTANCE_PG_BIN ??
    (process.platform==='win32'?path.join(process.env.ProgramFiles,'PostgreSQL','18','bin'):'');
  const pgEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('PG')));
  function run(command,args) {
    execFileSync(path.join(pgBin,command+(process.platform==='win32'?'.exe':'')),args,{
      env:pgEnv,stdio:'ignore',windowsHide:true,timeout:180000,
    });
  }
  let control, owner, pool, started=false;
  try {
    const listener=createServer();
    await new Promise((resolve,reject)=>listener.once('error',reject).listen(0,'127.0.0.1',resolve));
    const port=listener.address().port;
    await new Promise(resolve=>listener.close(resolve));
    assert.notEqual(port,5432);
    const adminPassword=randomBytes(32).toString('hex'), runtimePassword=randomBytes(32).toString('hex');
    const pwfile=path.join(work,'initial-password');
    writeFileSync(pwfile,adminPassword+'\n',{flag:'wx',mode:0o600});
    try { run('initdb',['-D',data,'-U','postgres','--locale=C','--encoding=UTF8','--no-sync','-A','scram-sha-256','--pwfile='+pwfile]); }
    finally { rmSync(pwfile); }
    const log=path.join(work,'postgres.log');
    try { run('pg_ctl',['-D',data,'-l',log,'-o','-p '+port+' -h 127.0.0.1','-w','start']); }
    catch (error) {
      const startupLog=readFileSync(log,{encoding:'utf8',flag:'a+'});
      throw new Error('Could not start the disposable PostgreSQL server. '+startupLog,{cause:error});
    }
    started=true;
    const connection={host:'127.0.0.1',port,connectionTimeoutMillis:5000,options:'-c search_path=pg_catalog'};
    const postgres={...connection,user:'postgres',password:adminPassword};
    control=new Client({...postgres,database:'postgres'});
    await control.connect();
    const pin=(await control.query(`SELECT inet_server_port() AS port,current_setting('data_directory') AS dir,
      (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
    assert.equal(pin.port,port);
    assert.equal(realpathSync(pin.dir),realpathSync(data));
    const setup={port,adminPassword,runtimePassword,systemIdentifier:pin.cluster};
    const installed=await setupRemittancePostgres(setup);
    assert.equal(installed.status,'installed');
    assert.equal(installed.tables.length,8);
    assert.equal(installed.runtimeVerified,true);
    const repeated=await setupRemittancePostgres(setup);
    assert.equal(repeated.status,'verified');
    assert.deepEqual(repeated.appliedAt,installed.appliedAt);
    owner=new Client({...postgres,database});
    await owner.connect();
    await owner.query('SET ROLE nukhbapay_remittance_owner');
    pool=new Pool({...connection,database,user:'nukhbapay_remittance_runtime',password:runtimePassword,max:6});

    const tenant=randomUUID(), foreign=randomUUID(), proposer=randomUUID(), approver=randomUUID();
    const store=createPostgresRemittanceStore(pool,tenant), foreignStore=createPostgresRemittanceStore(pool,foreign);
    const vault=createRemittanceIdentityVault(tenant,randomBytes(32),randomBytes(32));
    const providerPayload='{"transactionId":"fixture","privateDetail":"synthetic-recipient"}';
    const protectedResponse=vault.sealProviderResponse({operation:'TRANSFER_STATUS',httpStatus:200,payload:providerPayload});
    await store.retainProviderResponse(protectedResponse);
    assert.equal(protectedResponse.ciphertext.includes('synthetic-recipient'),false);
    await assert.rejects(()=>pool.query('SELECT ciphertext FROM nukhbapay_remittance.provider_responses'),{code:'42501'});
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('nukhabapay.tenant_id',$1,true)",[tenant]);
    await owner.query('INSERT INTO nukhbapay_remittance.staff_access(tenant_id,staff_id,propose_pricing,approve_pricing) VALUES ($1,$2,true,false),($1,$3,false,true)',
      [tenant,proposer,approver]);
    await owner.query('COMMIT');

    const verified={emiratesId:'784000000000001',legalName:'Synthetic Customer',subject:'fixture-sop3',assurance:'SOP3'};
    const paymentAttempts=new Map(), attested=new Map(), paidTransfers=new Map(), quotes=new Map();
    const wire={submissions:0,uncertain:false,executionAllowed:true};
    const paymentFor=method=>({
      origins:[],
      begin:async request=>{
        assert.equal(request.method,method);
        paymentAttempts.set(request.transferId,request);
        return {};
      },
      status:async request=>attested.get(request.transferId)??{state:'PENDING'},
    });
    const service=new RemittanceService({
      store,vault,corridors:[corridor],now:()=>new Date(),authorizeExecution:async()=>wire.executionAllowed,
      verification:{
        origins:['https://verify.example.invalid'],
        authorizationUrl:state=>'https://verify.example.invalid/?state='+state,
        exchange:async code=>code==='valid-fixture'?verified:null,
      },
      funding:{CASH:paymentFor('CASH'),CARD:paymentFor('CARD'),QR:paymentFor('QR')},
      provider:{
        supplierRate:async(identity,_corridor,_recipient,sendAmount)=>{
          assert.equal(identity.emiratesId,verified.emiratesId);
          const reference=randomUUID();
          quotes.set(reference,sendAmount);
          return {reference,rate:'25.20'};
        },
        quote:async(reference,receiveAmount,fee)=>({
          reference,sendAmount:quotes.get(reference),fee,sendCurrency:'AED',receiveAmount,receiveCurrency:'INR',
          expiresAt:new Date(Date.now()+60000).toISOString(),
        }),
        submit:async(_quote,id,fundingReference)=>{
          assert.equal(attested.get(id).reference,fundingReference);
          wire.submissions++;
          paidTransfers.set(id,'COMPLETED');
          if(wire.uncertain) throw new Error('Synthetic network failure after dispatch');
          return 'PROCESSING';
        },
        status:async id=>paidTransfers.get(id)??null,
      },
    });
    const recipient={name:'Synthetic Recipient',routingCode:'TEST0000000',accountNumber:'0000001234'};
    const start=await service.begin(undefined);
    const state=new URL(start.url).searchParams.get('state');
    await assert.rejects(()=>service.quote(start.secret,corridor.id,'100.00',recipient),{code:'VERIFICATION_REQUIRED'});
    await assert.rejects(()=>service.verifyCallback(start.secret,randomUUID(),'valid-fixture'),{code:'VERIFICATION_REJECTED'});
    await service.verifyCallback(start.secret,state,'valid-fixture');
    await assert.rejects(()=>service.verifyCallback(start.secret,state,'valid-fixture'),{code:'VERIFICATION_REJECTED'});
    const sessionKey=(await pool.query("SELECT current_setting('nukhabapay.tenant_id',true) AS scope")).rows[0].scope;
    assert.ok(sessionKey===null || sessionKey==='');
    assert.equal((await pool.query('SELECT FROM nukhbapay_remittance.customers')).rowCount,0);
    const next=await service.begin(undefined);
    await service.verifyCallback(next.secret,new URL(next.url).searchParams.get('state'),'valid-fixture');
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('nukhabapay.tenant_id',$1,true)",[tenant]);
    const { rows:customers }=await owner.query('SELECT encrypted_identity FROM nukhbapay_remittance.customers');
    await owner.query('COMMIT');
    assert.equal(customers.length,1,'Two verifications must reuse one account');
    assert.ok(customers[0].encrypted_identity.startsWith('1.') && !customers[0].encrypted_identity.includes(verified.emiratesId));
    await assert.rejects(()=>service.quote(start.secret,corridor.id,'100.00',recipient),{code:'PRICING_UNAVAILABLE'});
    const draft=await service.proposePricing(proposer,corridor.id,policy);
    assert.equal(await service.approvePricing(proposer,draft.id),false);
    assert.equal(await service.approvePricing(approver,draft.id),true);
    assert.equal(await service.approvePricing(approver,draft.id),false);
    assert.equal((await service.staffPricing(proposer)).canApprove,false);
    assert.equal(await foreignStore.staffPricing(proposer),null);
    const listing=await service.proposePricing(proposer,'sample-products',catalogue);
    assert.equal(await service.approvePricing(approver,listing.id),true);
    assert.equal((await service.priceCatalogue('sample-products',{basis:'CUSTOMER_PRICE',convertedAed:'10.00'})).sellingPriceAed,'12.00');

    for(const method of ['CASH','CARD','QR']) {
      const quote=await service.quote(start.secret,corridor.id,'100.00',recipient);
      assert.equal(quote.receiveAmount,'2400.00');
      assert.equal(quote.supplierRate,undefined);
      await assert.rejects(()=>service.startPayment(next.secret,quote.id,method),{code:'QUOTE_EXPIRED_OR_UNAVAILABLE'});
      wire.executionAllowed=false;
      await assert.rejects(()=>service.startPayment(start.secret,quote.id,method),{code:'EXECUTION_DISABLED'});
      wire.executionAllowed=true;
      const [a,b]=await Promise.all([service.startPayment(start.secret,quote.id,method),service.startPayment(start.secret,quote.id,method)]);
      assert.equal(a.id,b.id);
      assert.equal((await service.track(start.secret,a.id)).state,'AWAITING_PAYMENT');
      const countBefore=wire.submissions;
      attested.set(a.id,{state:'CONFIRMED',transferId:a.id,reference:randomUUID(),amount:'100.00',currency:'AED'});
      wire.uncertain=method==='QR';
      await Promise.all([service.track(start.secret,a.id),service.track(start.secret,a.id)]);
      assert.equal(wire.submissions,countBefore+1);
      assert.equal((await service.track(next.secret,a.id)).state,'COMPLETED','Verified returning customer can track a past transfer');
    }
    assert.equal(paymentAttempts.size,3);
    assert.equal((await service.staffTransfers(approver)).length,3);
    assert.equal(await service.staffTransfers(randomUUID()),null);
    assert.equal(await foreignStore.staffTransfers(approver),null);
    assert.equal(JSON.stringify(await service.staffTransfers(approver)).includes(verified.emiratesId),false);
    const lateQuote=await service.quote(start.secret,corridor.id,'100.00',recipient);
    const late=await service.startPayment(start.secret,lateQuote.id,'CASH');
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('nukhabapay.tenant_id',$1,true)",[tenant]);
    await owner.query("UPDATE nukhbapay_remittance.quotes SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[lateQuote.id]);
    await owner.query('COMMIT');
    attested.set(late.id,{state:'CONFIRMED',transferId:late.id,reference:randomUUID(),amount:'100.00',currency:'AED'});
    assert.equal((await service.track(start.secret,late.id)).state,'REVIEW_REQUIRED');
    assert.equal(wire.submissions,3);
    await assert.rejects(()=>pool.query('UPDATE nukhbapay_remittance.transfer_audit SET next_state=next_state'),{code:'42501'});
    await service.end(start.secret);
    await assert.rejects(()=>service.quote(start.secret,corridor.id,'100.00',recipient),{code:'VERIFICATION_REQUIRED'});
  } finally {
    await Promise.allSettled([pool?.end(),owner?.end(),control?.end()]);
    if (started) run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
    const dir=realpathSync(work);
    if (path.dirname(dir)===root && path.basename(dir).startsWith('nukhbapay-remittance-test-')) rmSync(dir,{recursive:true,force:true});
  }
});
