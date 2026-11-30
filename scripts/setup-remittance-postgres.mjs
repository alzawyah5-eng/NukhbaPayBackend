import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scram } from './local-catalogue-setup.mjs';

const { Client } = createRequire(new URL('../packages/database/package.json', import.meta.url))('pg');
const database = 'nukhbapay_remittance_sandbox';
const owner = 'nukhbapay_remittance_owner';
const runtime = 'nukhbapay_remittance_runtime';
const schema = 'nukhbapay_remittance';
const history = `${schema}.schema_migrations`;
const marker = 'NukhbaPay persistent local remittance sandbox';
const tables = ['customers', 'pricing_revisions', 'provider_responses', 'quotes', 'sessions',
  'staff_access', 'transfer_audit', 'transfers'];
const migration = {
  version: 1,
  file: 'remittance-sandbox.sql',
  sha256: '50e999144eb507e87af2d58e6b07f74a25b03eeec32aadf5c7d428e32563d5ba',
};

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

async function useClient(port, databaseName, user, password, work) {
  const client = new Client({ host: '127.0.0.1', port, database: databaseName, user, password,
    ssl: false, connectionTimeoutMillis: 5000, query_timeout: 75000,
    options: '-c search_path=pg_catalog -c statement_timeout=65000 -c lock_timeout=5000',
    application_name: 'nukhbapay-remittance-postgres-setup' });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
}

async function transaction(client, work) {
  await client.query('BEGIN');
  try {
    const result = await work();
    insist((await client.query('COMMIT')).command === 'COMMIT', 'The migration transaction did not commit.');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function verifyAdmin(client, name, systemIdentifier, port) {
  const { rows: [target] } = await client.query(`SELECT current_database()=$1 AND current_user='postgres'
    AND session_user='postgres' AND system_user='scram-sha-256:postgres'
    AND host(inet_server_addr())='127.0.0.1' AND inet_server_port()=$3
    AND NOT pg_is_in_recovery() AND current_setting('server_version_num')::int / 10000=18
    AND (SELECT system_identifier::text FROM pg_control_system())=$2 AS verified`, [name, systemIdentifier, port]);
  insist(target?.verified, 'The installed Windows PostgreSQL server did not match the verified local target.');
}

async function provisionRoles(client, runtimePassword) {
  await transaction(client, async () => {
    const { rows } = await client.query(`SELECT rolname, rolcanlogin, shobj_description(oid,'pg_authid') AS marker,
      NOT (rolsuper OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) AS isolated
      FROM pg_roles r WHERE rolname=ANY($1::text[])`, [[owner, runtime]]);
    for (const role of [owner, runtime]) {
      const existing = rows.find(row => row.rolname === role);
      if (existing) {
        insist(existing.marker === marker && existing.isolated && existing.rolcanlogin === (role === runtime),
          'An existing role conflicts with the remittance setup.');
        continue;
      }
      const login = role === runtime ? `LOGIN PASSWORD '${scram(runtimePassword)}'` : 'NOLOGIN';
      await client.query(`CREATE ROLE ${role} ${login} NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      await client.query(`COMMENT ON ROLE ${role} IS '${marker}'`);
    }
  });
}

async function provisionDatabase(client) {
  const { rows: [existing] } = await client.query(`SELECT pg_get_userbyid(datdba) AS owner,
    shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=$1`, [database]);
  insist(!existing || (existing.owner === owner && existing.marker === marker),
    'An existing database conflicts with the remittance setup.');
  if (!existing) {
    await client.query(`CREATE DATABASE ${database} OWNER ${owner} TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false`);
    await client.query(`COMMENT ON DATABASE ${database} IS '${marker}'`);
  }
  await transaction(client, async () => {
    await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${runtime}`);
    await client.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS true`);
    const { rows: [acl] } = await client.query(`SELECT NOT EXISTS (SELECT FROM aclexplode(datacl)
      WHERE grantee NOT IN ($2::regrole, $3::regrole) OR (grantee=$3::regrole AND (privilege_type<>'CONNECT' OR is_grantable)))
      AS private FROM pg_database WHERE datname=$1`, [database, owner, runtime]);
    insist(acl?.private, 'The remittance database CONNECT ACL is unexpected.');
  });
}

function migrationSQL() {
  const sql = readFileSync(new URL(`../packages/database/pending-migrations/${migration.file}`, import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n');
  insist(createHash('sha256').update(sql).digest('hex') === migration.sha256 &&
    sql.startsWith('BEGIN;\n') && sql.trimEnd().endsWith('\nCOMMIT;'), 'Remittance migration source integrity check failed.');
  return sql.trimEnd().slice('BEGIN;'.length, -'COMMIT;'.length);
}

async function installSchema(client, sql) {
  return transaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${owner}`);
    const { rows: [target] } = await client.query('SELECT to_regnamespace($1) IS NOT NULL AS present', [schema]);
    if (!target.present) {
      await client.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
      await client.query(sql);
      await client.query(`CREATE TABLE ${history} (version integer PRIMARY KEY, source_file text NOT NULL,
        source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT transaction_timestamp())`);
      await client.query(`REVOKE ALL ON TABLE ${history} FROM PUBLIC, ${runtime}`);
      await client.query(`INSERT INTO ${history}(version,source_file,source_sha256) VALUES ($1,$2,$3)`,
        [migration.version, migration.file, migration.sha256]);
    }
    const { rows } = await client.query(`SELECT version, source_file, source_sha256, applied_at FROM ${history} ORDER BY version`);
    insist(rows.length === 1 && rows[0].version === migration.version && rows[0].source_file === migration.file &&
      rows[0].source_sha256 === migration.sha256, 'Existing remittance migration history does not match the supported migration.');
    const { rows: actual } = await client.query(`SELECT relname, relrowsecurity AND relforcerowsecurity AS protected,
      pg_get_userbyid(relowner)=$2 AS owned FROM pg_class JOIN pg_namespace n ON n.oid=relnamespace
      WHERE n.nspname=$1 AND relkind='r' ORDER BY relname`, [schema, owner]);
    const businessTables = actual.filter(row => row.relname !== 'schema_migrations');
    insist(actual.length === tables.length + 1 && actual.every(row => row.owned) &&
      businessTables.every((row, i) => row.relname === tables[i] && row.protected), 'Unexpected remittance table layout or RLS.');
    return { status: target.present ? 'verified' : 'installed', appliedAt: rows[0].applied_at, tables };
  });
}

async function verifyRuntime(client) {
  const { rows: [row] } = await client.query(`SELECT current_database()=$1 AND current_user=$2 AND session_user=$2
    AND system_user='scram-sha-256:'||$2 AND NOT has_database_privilege(current_user,current_database(),'CREATE,TEMPORARY')
    AND NOT has_schema_privilege(current_user,$3,'CREATE') AND has_schema_privilege(current_user,$3,'USAGE')
    AND has_table_privilege(current_user,$3||'.transfer_audit','SELECT')
    AND has_table_privilege(current_user,$3||'.transfer_audit','INSERT')
    AND NOT has_table_privilege(current_user,$3||'.transfer_audit','UPDATE,DELETE,TRUNCATE')
    AND has_column_privilege(current_user,$3||'.provider_responses','ciphertext','INSERT')
    AND NOT has_column_privilege(current_user,$3||'.provider_responses','ciphertext','SELECT')
    AND NOT has_table_privilege(current_user,$4,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    AND NOT EXISTS (SELECT FROM nukhbapay_remittance.customers) AS verified`, [database, runtime, schema, history]);
  insist(row?.verified, 'The restricted remittance runtime permissions did not verify.');
}

export async function setupRemittancePostgres({ adminPassword, runtimePassword, systemIdentifier, port = 5432 }) {
  insist(adminPassword && /^[a-f0-9]{64}$/.test(runtimePassword) && /^[1-9][0-9]{15,19}$/.test(systemIdentifier),
    'The protected local PostgreSQL settings are incomplete.');
  insist(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid local PostgreSQL port.');
  const sql = migrationSQL();
  return useClient(port, 'postgres', 'postgres', adminPassword, async admin => {
    await verifyAdmin(admin, 'postgres', systemIdentifier, port);
    await admin.query('SELECT pg_advisory_lock(5243682284231229::bigint)');
    await provisionRoles(admin, runtimePassword);
    await provisionDatabase(admin);
    const result = await useClient(port, database, 'postgres', adminPassword, async client => {
      await verifyAdmin(client, database, systemIdentifier, port);
      return installSchema(client, sql);
    });
    await useClient(port, database, runtime, runtimePassword, verifyRuntime);
    return { database, schema, postgresMajor: 18, ...result, migration, runtimeVerified: true };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await setupRemittancePostgres({ adminPassword: process.env.NUKHBAPAY_REMITTANCE_SETUP_ADMIN,
      runtimePassword: process.env.NUKHBAPAY_REMITTANCE_SETUP_RUNTIME,
      systemIdentifier: process.env.NUKHBAPAY_REMITTANCE_SETUP_CLUSTER });
    console.log(JSON.stringify(result));
  } catch (error) {
    // Driver errors can carry credentials or query contents. Report only the SQLSTATE or safe setup message.
    console.error(error.code ? `PostgreSQL setup failed (${/^[A-Z0-9]{5}$/.test(error.code) ? error.code : 'connection error'}).` : error.message);
    process.exitCode = 1;
  }
}
