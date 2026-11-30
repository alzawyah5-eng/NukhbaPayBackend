import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { awsStagingTarget } from '../packages/database/dist/database/src/aws-staging-target.js';
import { scram } from './local-catalogue-setup.mjs';

const { Client } = createRequire(new URL('../packages/database/package.json',import.meta.url))('pg');
const owner = 'nukhbapay_catalogue_migrator';
const runtime = 'nukhbapay_catalogue_runtime';
const database = 'nukhbapay_catalogue';
const admin = 'stagingadmin';
const history = 'nukhabapay.staging_catalogue_jobs_schema_history';
const sql = readFileSync(new URL('../packages/database/staging-catalogue/001_jobs.sql',import.meta.url),'utf8').replaceAll('\r\n','\n');
const fingerprint = createHash('sha256').update(sql).digest('hex');

export async function installStagingCatalogueJobs(client) {
  const { rows: [existing] } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present',[history]);
  if (!existing.present) {
    await client.query(sql);
    await client.query(`CREATE TABLE ${history} (version integer PRIMARY KEY CHECK (version=1),
      source_sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT clock_timestamp());
      REVOKE ALL ON ${history} FROM PUBLIC,nukhbapay_catalogue_reader,${runtime}`);
    await client.query(`INSERT INTO ${history}(version,source_sha256) VALUES (1,$1)`,[fingerprint]);
  }
  const { rows } = await client.query(`SELECT version,source_sha256 FROM ${history}`);
  if (rows.length!==1 || rows[0].version!==1 || rows[0].source_sha256!==fingerprint) throw new Error('Unexpected staging jobs migration history');
  const { rows: [schema] } = await client.query(`SELECT count(*)=2 AND bool_and(relrowsecurity AND relforcerowsecurity
    AND pg_get_userbyid(relowner)=$1) AS ready FROM pg_class WHERE oid IN
    ('nukhabapay.staging_catalogue_jobs'::regclass,'nukhabapay.staging_finxplor_checkpoint'::regclass)`,[owner]);
  if (!schema?.ready) throw new Error('Staging jobs schema verification failed');
  return existing.present ? 'verified' : 'installed';
}

async function main(env) {
  const setupId=env.NUKHBAPAY_STAGING_CATALOGUE_ID, password=env.NUKHBAPAY_STAGING_CATALOGUE_RUNTIME_PASSWORD;
  if (env.NUKHBAPAY_ENVIRONMENT!=='aws-staging' || env.NODE_ENV!=='production' || env.STAGING_DB_USERNAME!==admin ||
      !env.STAGING_DB_PASSWORD || !/^[a-f0-9]{32}$/.test(setupId ?? '') || !/^[a-f0-9]{64}$/.test(password ?? '')) {
    throw new Error('Invalid staging provisioning inputs');
  }
  const target=awsStagingTarget(env.NUKHBAPAY_STAGING_RDS_HOST,readFileSync('/app/rds-ca.pem','utf8'));
  const client=new Client({host:target.host,ssl:target.ssl,port:5432,user:admin,password:env.STAGING_DB_PASSWORD,database,
    connectionTimeoutMillis:5000,options:'-c search_path=pg_catalog -c lock_timeout=8000 -c statement_timeout=45000'});
  try {
    await client.connect();
    const marker='nukhbapay-catalogue-staging:'+setupId;
    const { rows:[approved] }=await client.query(`SELECT current_database()=$1 AND current_user=$2 AND session_user=$2
        AND system_user IN ('md5:'||$2,'scram-sha-256:'||$2) AND inet_server_port()=5432
        AND current_setting('server_version_num')::int/10000=18 AND NOT pg_is_in_recovery()
        AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid())
        AND pg_has_role(current_user,'rds_superuser','MEMBER') AND shobj_description(d.oid,'pg_database')=$3
        AND pg_get_userbyid(d.datdba)=$4 AND shobj_description(r.oid,'pg_authid')=$3
        AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR (m.roleid=r.oid AND NOT (
          m.member=$2::regrole AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option)))
      AS verified FROM pg_database d JOIN pg_roles r ON r.rolname=$5 WHERE d.datname=current_database()`,
    [database,admin,marker,owner,runtime]);
    if (!approved?.verified) throw new Error('Unexpected staging catalogue jobs deployment target');
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(8074652183940113::bigint)');
    await client.query(`SET LOCAL ROLE ${owner}`);
    const installed=await installStagingCatalogueJobs(client);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${runtime}`);
    await client.query('RESET ROLE');
    await client.query(`ALTER ROLE ${runtime} LOGIN PASSWORD '${scram(password)}'`);
    if ((await client.query('COMMIT')).command!=='COMMIT') throw new Error('Staging job setup was not committed');
    console.info(JSON.stringify({schema:installed,version:1}));
  } finally {await client.end();}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {await main(process.env);}
  catch(error) {
    const code=/^[A-Z0-9]{5}$/.test(error?.code ?? '') ? ` (${error.code})` : '';
    console.error('Staging catalogue job provisioning failed'+code);
    process.exitCode=1;
  }
}
