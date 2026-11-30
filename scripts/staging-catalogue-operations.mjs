import { randomUUID } from 'node:crypto';
import { FinxplorCatalogue, FinxplorCatalogueChanged } from '../packages/provider-adapters/src/finxplor-catalogue.ts';
import { IpaySdk, createIpaySoapProcess } from '../packages/provider-adapters/src/ipay-sdk.ts';
import { readCurrencyApiAedRates } from '../packages/provider-adapters/src/currency-api-aed-rates.ts';
import { requireFinxplorCatalogueAccount, storeFinxplorCatalogue } from './import-finxplor-pilot.mjs';
import { requireIpayCatalogueAccount, storeIpayCatalogue } from './import-ipay-catalogue.mjs';
import { refreshFinxplorPrices } from './refresh-finxplor-customer-prices.mjs';

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const checkpointLimit = 256 * 1024 * 1024;
const checkpointAge = 24 * 60 * 60 * 1000;

async function transaction(client, work, readOnly = false) {
  await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
  try {
    const result = await work();
    if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('Catalogue transaction unresolved');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function openStagingFinxplorCheckpoint(client, account) {
  const scope = [account.tenantId, account.providerAccountId];
  await client.query("SELECT set_config('nukhabapay.staging_finxplor_account',$1,false)", [scope[1]]);
  const predicate = 'tenant_id=$1 AND provider_account_id=$2';
  const table = 'nukhabapay.staging_finxplor_checkpoint';
  const finish = () => client.query(`DELETE FROM ${table} WHERE ${predicate}`, scope);
  const { rows: [summary] } = await client.query(`SELECT min(observed_at) AS first,max(observed_at) AS last,
    coalesce(sum(octet_length(evidence)),0)::text AS bytes FROM ${table} WHERE ${predicate}`, scope);
  let bytes = Number(summary.bytes);
  let saved = summary.first;
  if (saved && Date.now() - saved.getTime() > checkpointAge) {
    await finish();
    bytes = 0;
    saved = null;
  }
  if (bytes > checkpointLimit || saved && (saved.getTime() > Date.now() || saved.getTime() !== summary.last.getTime())) {
    throw new Error('Invalid stored Finxplor checkpoint');
  }
  const observedAt = (saved ?? new Date()).toISOString();
  const pages = [], confirmations = [], differences = new Map();
  if (saved) {
    const { rows } = await client.query(`SELECT phase,page,evidence FROM ${table} WHERE ${predicate} ORDER BY phase DESC,page`, scope);
    for (const row of rows) {
      const evidence = JSON.parse(row.evidence);
      if (row.phase === 'SCAN' && row.page === pages.length + 1 && Array.isArray(evidence.rows) &&
          evidence.rows.length <= 100 && pages.at(-1)?.length !== 0) {
        pages.push(evidence.rows);
      } else if (row.phase === 'CONFIRM' && row.page === confirmations.length + 1 && pages.at(-1)?.length === 0 &&
          Array.isArray(evidence.ids) && evidence.ids.length <= 100 && confirmations.at(-1)?.length !== 0) {
        confirmations.push(evidence.ids);
        for (const product of evidence.updates ?? []) {
          if (!evidence.ids.includes(product?.sourceId)) throw new Error('Invalid Finxplor checkpoint confirmation');
          differences.set(product.sourceId, product);
        }
      } else throw new Error('Invalid Finxplor checkpoint sequence');
    }
  }
  async function append(phase, page, data) {
    const json = JSON.stringify(data);
    const size = Buffer.byteLength(json);
    if (bytes + size > checkpointLimit) throw new Error('Finxplor checkpoint exceeds its storage bound');
    await client.query(`INSERT INTO ${table}(tenant_id,provider_account_id,observed_at,phase,page,evidence)
      VALUES ($1,$2,$3,$4,$5,$6)`, [...scope, observedAt, phase, page, json]);
    bytes += size;
  }
  return { observedAt, pages, confirmations, differences: [...differences.values()], finish,
    savePage: (page, rows) => append('SCAN', page, {rows}),
    saveConfirmation: (page, ids, updates = []) => append('CONFIRM', page, {ids,updates}) };
}

function accountBinding(tenantId, config) {
  if (!uuid.test(tenantId) || !uuid.test(config?.accountId)) throw new Error('Invalid staging provider account');
  return Object.freeze({ tenantId, providerAccountId: config.accountId });
}

export function createStagingCatalogueOperations(tenantId, settings, transport = fetch) {
  const operations = {};
  if (settings.finxplor) {
    const config = settings.finxplor;
    const account = accountBinding(tenantId, config);
    const reference = config.credentialReference;
    if (!/^finxplor\/sandbox\/registration-[0-9]{1,30}$/.test(reference ?? '') ||
        !/^[!-~]{16,512}$/.test(config.apiKey ?? '')) throw new Error('Invalid Finxplor sandbox settings');
    const adapter = new FinxplorCatalogue({ account, credentialReference: reference, transport,
      getApiKey: async (scope, ref) => {
        if (scope.tenantId !== tenantId || scope.providerAccountId !== account.providerAccountId || ref !== reference) {
          throw new Error('Finxplor credential binding mismatch');
        }
        return config.apiKey;
      } });
    const checkAccount = client => requireFinxplorCatalogueAccount(client, account, reference);
    const runFx = (client, manual) => refreshFinxplorPrices(client, account, settings.currencyApiKey, {
      manual, loadReviewed: async () => [], getRates:(currencies,key) => readCurrencyApiAedRates(currencies,key,transport),
    });
    operations.FINXPLOR = async (client, _jobId, signal) => {
      await transaction(client, () => checkAccount(client), true);
      const checkpoint = await openStagingFinxplorCheckpoint(client, account);
      let coverage;
      try { coverage = await adapter.globalCatalogue(account, signal, undefined, checkpoint); }
      catch (error) {
        if (error instanceof FinxplorCatalogueChanged) await checkpoint.finish();
        throw error;
      }
      if (signal.aborted || !coverage.rows.length) throw new Error('No catalogue observations to commit');
      const partial = coverage.scope === 'PARTIAL_ALL_COUNTRIES';
      const receipt = await transaction(client, async () => {
        await checkAccount(client);
        const saved = await storeFinxplorCatalogue(client, account, coverage.rows, coverage,
          {refreshRunId: randomUUID(), globalCatalogue: true});
        if (!partial || coverage.verificationMismatch) await checkpoint.finish();
        return saved;
      });
      const fx = await runFx(client, false).catch(() => null);
      return { products:receipt.products, inserted:receipt.inserted, unchanged:receipt.unchanged, persisted:true,
        ...(partial && {nextPage:coverage.nextPage,verificationPending:coverage.verificationPending,
          verificationMismatch:coverage.verificationMismatch}),
        layer1:fx?.result==='STORED' ? {amounts:fx.rows,pendingFx:fx.awaiting_fx} : null };
    };
    if (settings.currencyApiKey) {
      if (!/^[A-Za-z0-9_-]{36}$/.test(settings.currencyApiKey)) throw new Error('Invalid Currency API settings');
      const refresh = manual => async client => {
        await transaction(client, () => checkAccount(client), true);
        const fx = await runFx(client, manual);
        if (fx.result === 'ALREADY_RUNNING') return { status:'already-running' };
        if (fx.result !== 'STORED') throw new Error('FX result unconfirmed');
        return { status:'completed',ratesFetched:fx.rateRows,converted:fx.fx_converted,
          pending:fx.awaiting_fx,failedCurrencies:fx.failedCurrencies };
      };
      operations.FX_MANUAL = refresh(true);
      operations.FX_SCHEDULED = refresh(false);
    }
  }
  if (settings.ipay) {
    const config = settings.ipay;
    const account = accountBinding(tenantId, config);
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(config.terminalId ?? '') || !/^[!-~]{1,512}$/.test(config.password ?? '') ||
        !/^\d{1,19}$/.test(config.groupNumber ?? '')) throw new Error('Invalid iPay UAT settings');
    const adapter = new IpaySdk({ account, allowedOperations:['productFile'],
      productFile:{rootElement:'ProductFile',groupNumber:config.groupNumber,format:'qore3-product-file'},
      getCredentials:async () => ({terminalId:config.terminalId,password:config.password}),
      processXml:createIpaySoapProcess({ endpoint:'https://uae.q3cloud.me:545/ecsoap', namespace:config.namespace,
        action:config.action, requestElementNamespace:config.requestElementNamespace,
        resultElement:config.resultElement, resultElementNamespace:config.resultElementNamespace, transport }) });
    const check = client => requireIpayCatalogueAccount(client, tenantId, account.providerAccountId, config.terminalId);
    operations.IPAY = async (client, _jobId, signal) => {
      await transaction(client, () => check(client), true);
      const file = await adapter.execute(account, {operation:'productFile'}, signal);
      if (signal.aborted || file.outcome !== 'OBSERVED' || !file.catalogue) throw new Error('iPay product file unconfirmed');
      return transaction(client, async () => {
        await check(client);
        return { ...await storeIpayCatalogue(client, account, file.catalogue, 'ARE', new Date().toISOString()),persisted:true };
      });
    };
  }
  return Object.freeze(operations);
}
