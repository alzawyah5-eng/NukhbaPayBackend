import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { verifyAwsStagingConnection } from '../packages/database/dist/database/src/aws-staging-target.js';
import { priceSlot } from './refresh-finxplor-customer-prices.mjs';
import { createStagingCatalogueOperations } from './staging-catalogue-operations.mjs';

const { Pool } = createRequire(new URL('../packages/database/package.json',import.meta.url))('pg');
const table = 'nukhabapay.staging_catalogue_jobs';
const catalogueRole = 'nukhbapay_catalogue_runtime';
const catalogueDatabase = 'nukhbapay_catalogue';

export function stagingCatalogueJobStore(pool, tenantId, verify) {
  const scope = [tenantId];
  async function withClient(work) {
    const client = await pool.connect();
    let discard = false;
    try {
      await verify(client);
      await client.query("SELECT set_config('nukhabapay.tenant_id',$1,false)",scope);
      return await work(client);
    } catch (error) {
      discard = true;
      throw error;
    } finally { client.release(discard); }
  }

  async function enqueue(client, kind, staffId, slot) {
    const { rows: [job] } = await client.query(`INSERT INTO ${table}(tenant_id,id,kind,requested_by,slot_at)
      SELECT $1::uuid,$2::uuid,$3,$4::uuid,$5::timestamptz
      WHERE $4::uuid IS NULL OR NOT EXISTS (SELECT FROM ${table} WHERE tenant_id=$1 AND kind=$3
        AND created_at>clock_timestamp()-interval '30 seconds' AND status<>'FAILED'
        AND NOT (status='COMPLETED' AND result ? 'nextPage'))
      ON CONFLICT DO NOTHING RETURNING id`, [tenantId,randomUUID(),kind,staffId,slot]);
    if (job || staffId === null) return job?.id;
    const { rows: [existing] } = await client.query(`SELECT id FROM ${table} WHERE tenant_id=$1 AND kind=$2
      ORDER BY (status IN ('QUEUED','RUNNING')) DESC,created_at DESC,id DESC LIMIT 1`, [tenantId,kind]);
    if (!existing) throw new Error('Catalogue job was not queued');
    return existing.id;
  }

  async function process(operations, signal) {
    return await withClient(async client => {
      const key = 'staging-catalogue-jobs:' + tenantId;
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',[key]);
      if (!lock?.held) return;
      try {
        await client.query(`UPDATE ${table} SET status=CASE WHEN attempts<2 THEN 'QUEUED' ELSE 'FAILED' END,
          finished_at=CASE WHEN attempts>=2 THEN clock_timestamp() END WHERE tenant_id=$1 AND status='RUNNING'`,scope);
        if (operations.FX_SCHEDULED) {
          const slot = priceSlot(Date.now());
          await client.query(`UPDATE ${table} SET status='FAILED',finished_at=clock_timestamp()
            WHERE tenant_id=$1 AND kind='FX_SCHEDULED' AND status='QUEUED' AND slot_at<$2`,[...scope,slot]);
          await enqueue(client,'FX_SCHEDULED',null,slot);
        }
        if (signal.aborted) return;
        const { rows: [job] } = await client.query(`UPDATE ${table} SET status='RUNNING',attempts=attempts+1
          WHERE tenant_id=$1 AND id=(SELECT id FROM ${table} WHERE tenant_id=$1 AND status='QUEUED'
            ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,kind,attempts`,scope);
        if (!job) return;
        let result;
        try {
          const operation = operations[job.kind];
          if (!operation) throw new Error('Catalogue operation disabled');
          result = await operation(client, job.id, signal);
        } catch (error) {
          if (signal.aborted) return;
          const code = /^[A-Z0-9]{5}$/.test(error?.code ?? '') ? error.code : 'UNAVAILABLE';
          console.warn(`Staging catalogue ${job.kind} job failed (${code})`);
        }
        if (signal.aborted) return;
        const saved = await client.query(`UPDATE ${table} SET status=$3,result=$4::jsonb,finished_at=clock_timestamp()
          WHERE tenant_id=$1 AND id=$2 AND status='RUNNING' AND attempts=$5`,
        [tenantId,job.id,result ? 'COMPLETED' : 'FAILED',result ? JSON.stringify(result) : null,job.attempts]);
        if (saved.rowCount!==1) throw new Error('Catalogue job could not settle');
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]);
      }
    });
  }

  return {
    check: () => withClient(client => client.query(`SELECT id FROM ${table} WHERE false`)),
    enqueue: (kind, staffId) => withClient(client => enqueue(client, kind, staffId, null)),
    process,
    read: id => withClient(async client => {
      const { rows: [row] } = await client.query(`SELECT status,result FROM ${table} WHERE tenant_id=$1 AND id=$2`,[tenantId,id]);
      return row ?? null;
    }),
  };
}

export async function startStagingCatalogueJobs({ env, target, tenantId }) {
  const secret = env.NUKHBAPAY_STAGING_CATALOGUE_JOBS;
  if (!secret) return undefined;
  if (env.NUKHBAPAY_ENVIRONMENT !== 'aws-staging' || env.NODE_ENV !== 'production' ||
      env.NODE_TLS_REJECT_UNAUTHORIZED==='0' || secret.length>16384) throw new Error('Invalid staging jobs environment');
  const settings = JSON.parse(secret);
  const setupId = env.NUKHBAPAY_STAGING_CATALOGUE_ID;
  if (!/^[a-f0-9]{32}$/.test(setupId ?? '') || !/^[a-f0-9]{64}$/.test(settings.databasePassword ?? '')) {
    throw new Error('Invalid staging catalogue worker credential');
  }
  const operations = createStagingCatalogueOperations(tenantId, settings);
  const kinds = Object.keys(operations).filter(kind => kind!=='FX_SCHEDULED');
  if (!kinds.length) throw new Error('No staging catalogue operations configured');
  const pool = new Pool({ host:target.host,port:5432,database:catalogueDatabase,user:catalogueRole,
    password:settings.databasePassword,...target.poolOptions,max:3,connectionTimeoutMillis:5000,
    application_name:'nukhbapay-staging-catalogue-worker',
    options:'-c search_path=pg_catalog -c lock_timeout=5000 -c statement_timeout=75000' });
  pool.on('error', () => console.warn('Staging catalogue job connection unavailable'));
  const store = stagingCatalogueJobStore(pool, tenantId, async client => {
    await verifyAwsStagingConnection(client,catalogueDatabase,catalogueRole);
    const { rows: [row] } = await client.query(`SELECT shobj_description(oid,'pg_database')=$1
      AND pg_get_userbyid(datdba)='nukhbapay_catalogue_migrator'
      AND NOT has_database_privilege(current_user,'nukhbapay_staff','CONNECT')
      AND row_security_active('nukhabapay.catalogue_discoveries')
      AND row_security_active('nukhabapay.staging_catalogue_jobs')
      AND NOT has_table_privilege(current_user,'nukhabapay.catalogue_discoveries','UPDATE,DELETE,TRUNCATE') AS approved
      FROM pg_database WHERE datname=current_database()`,['nukhbapay-catalogue-staging:'+setupId]);
    if (!row?.approved) throw new Error('Unexpected staging catalogue worker access');
  });
  try { await store.check(); } catch (error) { await pool.end(); throw error; }
  const abort = new AbortController();
  let active;
  function poll() {
    if (!abort.signal.aborted && !active) active = store.process(operations,abort.signal)
      .catch(() => console.warn('Staging catalogue job poll unavailable')).finally(() => {active=undefined;});
  }
  const timer = setInterval(poll,4000);
  timer.unref();
  poll();
  return Object.freeze({ kinds,
    async enqueue(tenant,staffId,kind) {
      if (abort.signal.aborted || tenant!==tenantId || !kinds.includes(kind)) throw new Error('Catalogue operation unavailable');
      const id = await store.enqueue(kind,staffId);
      poll();
      return id;
    },
    read: (tenant,id) => tenant===tenantId ? store.read(id) : Promise.resolve(null),
    async close() {abort.abort();clearInterval(timer);await active;await pool.end();},
  });
}
