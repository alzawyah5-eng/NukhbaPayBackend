import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FinxplorSandboxRemittanceReader, prepareFinxplorTransfer } from '../src/finxplor-remittance.ts';

const calls: URL[]=[];
const retained: string[]=[];
let invalidPagination=false;
const account={tenantId:'synthetic-tenant',providerAccountId:'synthetic-sandbox'};
const client=new FinxplorSandboxRemittanceReader({account,credentialReference:'sandbox/remittance',
  retainResponse:async evidence=>{retained.push(evidence.operation);},
  getApiKey:async(binding,reference)=>{
    assert.deepEqual(binding,account); assert.equal(reference,'sandbox/remittance'); return 'synthetic-only';
  },
  transport:async(input,init)=>{
    const url=new URL(String(input));
    calls.push(url);
    assert.equal(url.origin,'https://sandbox.finxplorconnect.com');
    assert.equal(init?.redirect,'error');
    if(url.pathname.endsWith('/quote')) {
      assert.equal(init?.method,'POST');
      assert.equal(init?.body,'{"currencyPair":"AED/INR","amount":100.01}');
      return Response.json({success:true,data:{currencyPair:'AED/INR',sourceAmount:100.01,sourceCurrency:'AED',
        destinationCurrency:'INR',quotes:[{deliveryMethod:'BankAccount',exchangeRate:25.20567,destinationAmount:2520.8190567}]}});
    }
    assert.equal(init?.method,'GET');
    if(url.pathname.endsWith('/payout-routes'))return Response.json({success:true,data:{
      payoutRoutes:[{country:'India',currency:'INR',payoutTypes:{BankAccount:[],'Mobile Wallet':[]}}]}});
    if(url.pathname.endsWith('/TXN-fixture'))return Response.json({success:true,data:{
      transaction:{transactionId:'TXN-fixture',status:'Processing',createdAt:'2026-01-01T00:00:00Z',sender:{private:true}}}});
    assert.equal(url.pathname,'/api/v1/transfers');
    return Response.json({success:true,data:[],pagination:{page:1,limit:50,total:invalidPagination?150:0,
      totalPages:invalidPagination?3:0,hasNextPage:invalidPagination,hasPrevPage:false}});
  },
});

test('read-only routes preserve decimals, project safe fields and validate independent pagination', async()=>{
  assert.equal((await client.quote('AED/INR','100.010')).quotes[0]?.destinationAmount,'2520.8190567');
  assert.deepEqual((await client.payoutRoutes({currency:'INR'}))[0]?.payoutTypes,['BankAccount','Mobile Wallet']);
  assert.equal((await client.transaction('TXN-fixture')).providerStatus,'Processing');
  assert.equal((await client.list()).count,0);
  invalidPagination=true;
  await assert.rejects(()=>client.list());
  await assert.rejects(()=>client.transaction('../transfers'));
  assert.equal(calls.length,5);
  assert.deepEqual(retained,['QUOTE','PAYOUT_ROUTES','TRANSFER_STATUS','LIST_TRANSFERS','LIST_TRANSFERS']);
});

test('prepare Create Transfer uses documented fields and never sends a request', ()=>{
  const address={address:'Synthetic Address',city:'Fixture City',country:'United Arab Emirates',countryCodeIso2:'AE',countryCodeIso3:'ARE'};
  const common={firstName:'Synthetic',lastName:'Example',phone:'000000000',phoneCode:'971',...address};
  const before=calls.length;
  const body=prepareFinxplorTransfer({currencyPair:'AED/INR',amount:'500.25',deliveryMethod:'BankAccount',remittancePurpose:'Family Support',
    idempotencyKey:'transfer-fixture',sender:{...common,email:'sender@example.invalid',dateOfBirth:'1990-01-01',state:'Fixture',
      postcode:'00000',idType:'fixture',idNumber:'00000',idIssueDate:'2025-01-01',idExpiryDate:'2030-01-01'},
    beneficiary:{...common,email:'beneficiary@example.invalid',accountNumber:'000000123',bankName:'Fixture Bank'}});
  assert.deepEqual(Object.keys(JSON.parse(body)),['currencyPair','amount','deliveryMethod','remittancePurpose','sender','beneficiary','idempotencyKey']);
  assert.match(body,/"amount":500\.25/);
  assert.equal(calls.length,before);
});
