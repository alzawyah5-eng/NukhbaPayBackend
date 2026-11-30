import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemittanceService } from '../packages/application/dist/application/src/index.js';
import { createPostgresRemittanceStore, createRemittanceIdentityVault } from '../packages/database/dist/database/src/remittance-store.js';
import { loadKioskAssets } from '../apps/admin-web/dist/kiosk-assets.js';
import { startStaffAuth0Test } from './start-staff-auth0-test.mjs';

const { Pool } = createRequire(new URL('../packages/database/package.json',import.meta.url))('pg');
const origin='https://localhost:3001';

function key(value) {
  if (!/^[a-f0-9]{64}$/.test(value ?? '')) throw new Error('Remittance sandbox key missing');
  return Buffer.from(value,'hex');
}

export async function startRemittanceSandbox(env=process.env) {
  if (env.NUKHBAPAY_ENVIRONMENT!=='development' || env.NODE_ENV!=='development' ||
      env.NUKHBAPAY_REMITTANCE_MODE!=='synthetic') throw new Error('Synthetic remittance requires a local development process');
  const url=new URL(env.NUKHBAPAY_REMITTANCE_SANDBOX_DB_URL);
  if (!['postgresql:','postgres:'].includes(url.protocol) || url.hostname!=='127.0.0.1' ||
      url.username!=='nukhbapay_remittance_runtime' || url.pathname!=='/nukhbapay_remittance_sandbox' ||
      !url.password || url.search || url.hash) throw new Error('Remittance sandbox database target rejected');
  const config=JSON.parse(readFileSync(env.NUKHBAPAY_REMITTANCE_SANDBOX_CONFIG,'utf8'));
  const tenantId=env.NUKHBAPAY_STAFF_AUTH0_TENANT_ID;
  const vault=createRemittanceIdentityVault(tenantId,key(env.NUKHBAPAY_REMITTANCE_ENCRYPTION_KEY),key(env.NUKHBAPAY_REMITTANCE_LOOKUP_KEY));
  const pool=new Pool({connectionString:url.href,max:3,connectionTimeoutMillis:5000});
  try {
    const store=createPostgresRemittanceStore(pool,tenantId);
    // Prove the dedicated role and schema before opening the local listeners.
    await store.staffCanRead(randomUUID());
    const payments=new Map(), payouts=new Set(), quotes=new Map();
    const paymentFor=method=>({
      origins:[],
      begin:async request=>{ if (request.method!==method) throw new Error(); payments.set(request.transferId,request); return {}; },
      status:async request=>payments.has(request.transferId)
        ? {state:'CONFIRMED',transferId:request.transferId,reference:request.transferId,amount:request.amount,currency:request.currency}
        : {state:'PENDING'},
    });
    const service=new RemittanceService({
      store,vault,corridors:config.corridors,now:()=>new Date(),authorizeExecution:async()=>true,
      verification:{
        origins:[origin],
        authorizationUrl:state=>origin+'/kiosk-api/remittance/verify?'+new URLSearchParams({state,code:'synthetic-fixture'}),
        exchange:async code=>code==='synthetic-fixture'
          ? {emiratesId:'784000000000001',legalName:'Synthetic Customer',subject:'fixture-only',assurance:'SOP3'} : null,
      },
      provider:{
        supplierRate:async(_identity,corridor,_recipient,amount)=>{
          if (!Object.hasOwn(config.supplierRates,corridor.id)) throw new Error();
          const reference=randomUUID();
          quotes.set(reference,{corridor,amount});
          return {reference,rate:config.supplierRates[corridor.id]};
        },
        quote:async(reference,payout,fee)=>{
          const quote=quotes.get(reference);
          if (!quote) throw new Error();
          quotes.delete(reference);
          return {reference,sendAmount:quote.amount,sendCurrency:quote.corridor.sendCurrency,receiveAmount:payout,
            receiveCurrency:quote.corridor.receiveCurrency,fee,expiresAt:new Date(Date.now()+120000).toISOString()};
        },
        submit:async(_quote,transferId,fundingReference)=>{
          if (!payments.has(transferId) || transferId!==fundingReference) throw new Error();
          payouts.add(transferId);
          return 'COMPLETED';
        },
        status:async transferId=>payouts.has(transferId)?'COMPLETED':null,
      },
      funding:{CASH:paymentFor('CASH'),CARD:paymentFor('CARD'),QR:paymentFor('QR')},
    });
    const portal=await startStaffAuth0Test(env,{
      kioskAssets:loadKioskAssets(fileURLToPath(new URL('../../frontend/dist-kiosk/',import.meta.url))),
      remittance:{tenantId,service},
    });
    return {origin:portal.origin,async close(){try{await portal.close();}finally{await pool.end();}}};
  } catch {await pool.end();throw new Error('Remittance sandbox startup failed');}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const runtime=await startRemittanceSandbox();
    console.info('Synthetic remittance kiosk and staff portal ready at '+runtime.origin);
    const close=()=>{void runtime.close().catch(()=>{process.exitCode=1;});};
    process.once('SIGINT',close);
    process.once('SIGTERM',close);
  } catch {
    console.error('Synthetic remittance startup failed. Check the local sandbox database, staff test authentication and kiosk build.');
    process.exitCode=1;
  }
}
