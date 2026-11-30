import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installLocalCatalogueMigrations,loadLocalCatalogueMigrations } from '../local-catalogue-setup.mjs';
import { installStagingCatalogueJobs } from '../setup-staging-catalogue-jobs.mjs';
import { stagingCatalogueJobStore } from '../staging-catalogue-jobs.mjs';
import { createStagingCatalogueOperations,openStagingFinxplorCheckpoint } from '../staging-catalogue-operations.mjs';
import { encodeIpayXmlText } from '../../packages/provider-adapters/src/ipay-soap.ts';

const { Client,Pool }=createRequire(new URL('../../packages/database/package.json',import.meta.url))('pg');

test('staging catalogue migration, queue, provider checkpoints and exact Layer 1 writes on PostgreSQL',async()=>{
  const root=realpathSync(tmpdir()),work=mkdtempSync(path.join(root,'nukhbapay-staging-jobs-'));
  const data=path.join(work,'pgdata'), database='nukhbapay_catalogue', tenant=randomUUID(), other=randomUUID(),
    account={tenantId:tenant,providerAccountId:randomUUID()}, ipayId=randomUUID(), staff=randomUUID();
  const bin=process.env.NUKHBAPAY_TEST_PG_BIN ?? path.join(process.env.ProgramFiles ?? '','PostgreSQL','18','bin');
  const pgEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('PG')));
  const run=(name,args)=>execFileSync(path.join(bin,name+(process.platform==='win32'?'.exe':'')),args,
    {env:pgEnv,stdio:'ignore',windowsHide:true,timeout:120000});
  const listener=createServer();
  await new Promise((resolve,reject)=>listener.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  assert.notEqual(port,5432);
  const adminPassword=randomBytes(32).toString('hex'), runtimePassword=randomBytes(32).toString('hex');
  const config={host:'127.0.0.1',port,connectionTimeoutMillis:5000,options:'-c search_path=pg_catalog'};
  let started=false, admin, pool;
  try {
    const pwfile=path.join(work,'initial-password');
    writeFileSync(pwfile,adminPassword+'\n',{flag:'wx',mode:0o600});
    try {run('initdb',['-D',data,'-U','postgres','--locale=C','--encoding=UTF8','--no-sync','-A','scram-sha-256','--pwfile='+pwfile]);}
    finally {rmSync(pwfile);}
    run('pg_ctl',['-D',data,'-l',path.join(work,'postgres.log'),'-o','-p '+port+' -h 127.0.0.1','-w','start']);
    started=true;
    const credentials={...config,user:'postgres',password:adminPassword};
    admin=new Client({...credentials,database:'postgres'});
    await admin.connect();
    const {rows:[pin]}=await admin.query("SELECT inet_server_port() AS port,current_setting('data_directory') AS dir");
    assert.equal(pin.port,port);assert.equal(realpathSync(pin.dir),realpathSync(data));
    await admin.query(`CREATE ROLE nukhbapay_catalogue_migrator NOLOGIN NOINHERIT;
      CREATE ROLE nukhbapay_catalogue_reader NOLOGIN NOINHERIT;
      CREATE ROLE nukhbapay_catalogue_runtime LOGIN NOINHERIT PASSWORD '${runtimePassword}'`);
    await admin.query('CREATE DATABASE '+database+' OWNER nukhbapay_catalogue_migrator');
    await admin.end();
    admin=new Client({...credentials,database});await admin.connect();
    await admin.query('SET ROLE nukhbapay_catalogue_migrator');
    const baseline=await loadLocalCatalogueMigrations();
    assert.equal((await installLocalCatalogueMigrations(admin,baseline,{initialise:true})).length,baseline.length);
    await admin.query('BEGIN');
    assert.equal(await installStagingCatalogueJobs(admin),'installed');
    assert.equal(await installStagingCatalogueJobs(admin),'verified');
    await admin.query('COMMIT');
    await admin.query('RESET ROLE');
    for (const id of [tenant,other]) await admin.query('INSERT INTO nukhabapay.tenants(id,tenant_key) VALUES($1,$2)',[id,id]);
    await admin.query(`INSERT INTO nukhabapay.provider_accounts(id,tenant_id,provider_code,external_account_key,status)
      VALUES($1,$2,'FINXPLOR','sandbox-registration:1','DISABLED'),($3,$2,'IPAY','terminal:fixture','DISABLED')`,
    [account.providerAccountId,tenant,ipayId]);
    pool=new Pool({...config,database,user:'nukhbapay_catalogue_runtime',password:runtimePassword,max:4});
    const verify=async client=>assert.equal((await client.query('SELECT current_user AS role')).rows[0].role,'nukhbapay_catalogue_runtime');
    const store=stagingCatalogueJobStore(pool,tenant,verify);
    const foreign=stagingCatalogueJobStore(pool,other,verify);
    const urls=[];
    const row={productId:'fixture-a',productName:'Fixture A',brand:'Brand',countryCode:'ARE',currency:'USD',
      category:'Gift Card',deliveryMethod:'email',denominations:['8.00'],minAmount:'8.00',maxAmount:'8.00'};
    const namespace='https://ipay.fixture.invalid/soap';
    const transport=async (url,init)=>{
      const destination=new URL(url);
      urls.push(destination.hostname);
      if (destination.hostname==='currencyapi.net') return Response.json({valid:true,base:'USD',updated:Math.floor(Date.now()/1000),rates:{AED:'3.6725'}});
      if (destination.hostname==='uae.q3cloud.me') {
        assert.equal(destination.href,'https://uae.q3cloud.me:545/ecsoap');
        assert.match(init.body,/&lt;Type&gt;FileDownload&lt;\/Type&gt;/);
        const document='<ProductFile><GroupNumber>003</GroupNumber><ProductVersion>0009</ProductVersion><NumberOfCategories>1</NumberOfCategories>'+
          '<Category Name="Fixture" Products="1"><Product ProductCode="IPAY01" Name="Fixture PIN" StoreGUI="EP" CurrencyCode="AED" Amounts="1">'+
          '<Amount Value="25.0100" Display="AED 30"/></Product></Category></ProductFile>';
        const payload='<ResponseXml><StatusCode>0</StatusCode><ProductVer>0030009</ProductVer><FileData>'+
          encodeIpayXmlText(document)+'</FileData></ResponseXml>';
        return new Response(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><ProcessResponse xmlns="${namespace}">`+
          `<ProcessResult>${encodeIpayXmlText(payload)}</ProcessResult></ProcessResponse></s:Body></s:Envelope>`,
          {headers:{'content-type':'text/xml'}});
      }
      assert.equal(destination.origin,'https://sandbox.finxplorconnect.com');
      const page=Number(destination.searchParams.get('page')), data=page===1?[row]:[];
      return Response.json({success:true,data,pagination:{page,limit:100,total:data.length,totalPages:Number(data.length>0),hasNextPage:false}});
    };
    const operations=createStagingCatalogueOperations(tenant,{finxplor:{accountId:account.providerAccountId,
      credentialReference:'finxplor/sandbox/registration-1',apiKey:'synthetic-provider-key'},currencyApiKey:'k'.repeat(36),
      ipay:{accountId:ipayId,terminalId:'fixture',password:'synthetic-ipay-password',groupNumber:'003',namespace,
        action:namespace+'/Process',requestElementNamespace:'',resultElement:'ProcessResult',resultElementNamespace:namespace}},transport);
    const pending=await Promise.all([store.enqueue('FINXPLOR',staff),store.enqueue('FINXPLOR',staff)]);
    assert.equal(pending[0],pending[1]);assert.equal(await foreign.read(pending[0]),null);
    assert.equal((await store.read(pending[0])).status,'QUEUED');
    const signal=new AbortController().signal;
    await Promise.all([store.process(operations,signal),store.process(operations,signal)]);
    const finished=await store.read(pending[0]);
    assert.deepEqual(finished,{status:'COMPLETED',result:{products:1,inserted:1,unchanged:0,persisted:true,
      nextPage:1,verificationPending:true,verificationMismatch:false,layer1:{amounts:1,pendingFx:0}}});
    assert.deepEqual((await admin.query(`SELECT converted_aed::text,acquisition_cost_aed FROM nukhabapay.finxplor_layer1_customer_prices`)).rows,
      [{converted_aed:'29.38000000000000',acquisition_cost_aed:null}]);
    const continuation=await store.enqueue('FINXPLOR',staff);
    assert.notEqual(continuation,pending[0]);
    await store.process(operations,signal);await store.process(operations,signal);
    assert.deepEqual(await store.read(continuation),{status:'COMPLETED',result:{products:1,inserted:0,unchanged:1,
      persisted:true,layer1:{amounts:1,pendingFx:0}}});
    assert.equal(urls.filter(host=>host==='sandbox.finxplorconnect.com').length,4);
    assert.equal((await admin.query(`SELECT count(*)::int AS count FROM nukhabapay.staging_catalogue_jobs WHERE kind='FX_SCHEDULED' AND status='COMPLETED'`)).rows[0].count,1);
    const client=await pool.connect();
    try {
      await client.query("SELECT set_config('nukhabapay.tenant_id',$1,false)",[tenant]);
      const checkpoint=await openStagingFinxplorCheckpoint(client,account);
      const ordered={z:'first',a:'second'};
      await checkpoint.savePage(1,[ordered]);
      const reopened=await openStagingFinxplorCheckpoint(client,account);
      assert.equal(JSON.stringify(reopened.pages),JSON.stringify([[ordered]]));
      await reopened.finish();
    } finally {client.release();}
    const ipay=await store.enqueue('IPAY',staff);
    await store.process(operations,signal);
    assert.deepEqual(await store.read(ipay),{status:'COMPLETED',result:{products:1,inserted:1,unchanged:0,sourceVersion:'0030009',persisted:true}});
    const failed=await store.enqueue('FX_MANUAL',staff);
    await store.process({...operations,FX_MANUAL:async()=>{throw new Error('Synthetic provider error');}},signal);
    assert.deepEqual(await store.read(failed),{status:'FAILED',result:null});
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM nukhabapay.catalogue_discoveries')).rows[0].count,2);
  } finally {
    await Promise.allSettled([pool?.end(),admin?.end()]);
    if(started || existsSync(path.join(data,'postmaster.pid')))run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
    const target=realpathSync(work);
    assert.equal(path.dirname(target),root);
    assert.match(path.basename(target),/^nukhbapay-staging-jobs-[a-zA-Z0-9]+$/);
    rmSync(target,{recursive:true,force:true});
  }
});
