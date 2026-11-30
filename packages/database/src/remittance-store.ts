import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  administrationUuid, type CustomerEvidence, type CustomerSession, type EmiratesIdentity,
  type PaymentMethod, type PayoutState, type PricingRevision, type ProviderResponseEvidence, type RemittanceStore, type StoredQuote, type StoredTransfer,
} from '@nukhbapay/application';

export function createRemittanceIdentityVault(tenantId: string, encryption: Buffer, lookup: Buffer) {
  if (!administrationUuid.test(tenantId) || encryption.length !== 32 || lookup.length !== 32 ||
      timingSafeEqual(encryption, lookup)) throw new Error('Invalid remittance vault configuration');
  const encryptionKey = Buffer.from(encryption), lookupKey = Buffer.from(lookup);
  const identityKey = (id: string) => createHmac('sha256', lookupKey).update(tenantId).update(':').update(id).digest('hex');
  const context = (key: string) => Buffer.from('remittance-identity-v1:' + tenantId + ':' + key);
  function seal(payload:string, associatedData:Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv).setAAD(associatedData);
    const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    return '1.' + Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
  }
  return {
    seal(identity: EmiratesIdentity) {
      const key = identityKey(identity.emiratesId);
      return { identityKey:key, encryptedIdentity:seal(JSON.stringify(identity),context(key)) };
    },
    open(record: CustomerEvidence): EmiratesIdentity {
      const [version, encoded, extra] = record.encryptedIdentity.split('.');
      if (version !== '1' || !encoded || extra !== undefined || !/^[A-Za-z0-9_-]{38,4000}$/.test(encoded)) {
        throw new Error('Invalid encrypted identity');
      }
      const data = Buffer.from(encoded, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, 12))
        .setAAD(context(record.identityKey)).setAuthTag(data.subarray(12, 28));
      const result = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as EmiratesIdentity;
      if (identityKey(result.emiratesId) !== record.identityKey) throw new Error('Identity binding mismatch');
      return result;
    },
    sealProviderResponse({ operation,httpStatus,payload }: Omit<ProviderResponseEvidence,'id'|'ciphertext'> & {payload:string}):ProviderResponseEvidence {
      if (Buffer.byteLength(payload,'utf8')>2*1024*1024) throw new Error('Remittance provider evidence too large');
      const id=randomUUID();
      const associated=Buffer.from('remittance-finxplor-response-v1:'+tenantId+':'+id+':'+operation+':'+httpStatus);
      return {id,operation,httpStatus,ciphertext:seal(payload,associated)};
    },
  };
}

const db = 'nukhbapay_remittance';
const activeSession = 's.expires_at > clock_timestamp() AND s.closed_at IS NULL';
const projection = 't.id,t.quote_id AS "quoteId",t.state,t.payment_method AS "paymentMethod",' +
  'q.send_amount::text AS "sendAmount",q.send_currency AS "sendCurrency",q.fee::text,q.total_amount::text AS "totalAmount",' +
  'q.receive_amount::text AS "receiveAmount",q.receive_currency AS "receiveCurrency",t.updated_at AS "updatedAt"';
const matchQuote = 'q.tenant_id=t.tenant_id AND q.id=t.quote_id';

type TransferRow = Omit<StoredTransfer, 'updatedAt'> & { updatedAt: Date };
function transferView(row: TransferRow) { return { ...row, updatedAt: row.updatedAt.toISOString() }; }

export function createPostgresRemittanceStore(pool: Pick<Pool, 'connect'>, tenantId: string): RemittanceStore {
  if (!administrationUuid.test(tenantId)) throw new Error('Invalid remittance tenant');

  async function transact<T>(query: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let discard = false;
    try {
      const {rows:[target]} = await client.query<{approved:boolean}>(`SELECT
        current_database() ~ '^nukhbapay_remittance_(sandbox|test_[a-f0-9]{32})$'
        AND current_user='nukhbapay_remittance_runtime' AND session_user=current_user
        AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication)
        AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=pg_roles.oid)
        AND (SELECT count(*)=8 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity)
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='nukhbapay_remittance' AND c.relkind='r' AND c.relname<>'schema_migrations') AS approved
        FROM pg_roles WHERE rolname=current_user`);
      if (!target?.approved) throw new Error('Unapproved remittance sandbox connection');
      await client.query('BEGIN');
      await client.query("SELECT set_config('nukhabapay.tenant_id',$1,true),set_config('statement_timeout','5s',true)", [tenantId]);
      const value = await query(client);
      if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('Remittance transaction incomplete');
      return value;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      const code = (error as { code?: unknown } | null)?.code;
      throw Object.assign(new Error('Remittance database operation unavailable'),
        typeof code==='string' && /^[A-Z0-9]{5}$/.test(code) ? {sqlState:code} : {});
    } finally { client.release(discard); }
  }

  async function session(client: PoolClient, key: string, lock = false) {
    const { rows: [row] } = await client.query<{ attemptId: string; customerId: string | null; expiresAt: Date }>(
      'SELECT attempt_id AS "attemptId",customer_id AS "customerId",expires_at AS "expiresAt" FROM ' + db +
      '.sessions s WHERE s.tenant_id=$1 AND s.session_key=$2 AND ' + activeSession + (lock ? ' FOR UPDATE' : ''), [tenantId,key]);
    return row ? { ...row, expiresAt: row.expiresAt.toISOString() } : null;
  }

  async function getTransfer(client: PoolClient, customer: string, transferId: string, lock = false) {
    const { rows: [row] } = await client.query<TransferRow>(
      'SELECT '+projection+' FROM '+db+'.transfers t JOIN '+db+'.quotes q ON '+matchQuote+
      ' WHERE t.tenant_id=$1 AND t.id=$2 AND q.customer_id=$3'+(lock?' FOR UPDATE OF t':''), [tenantId,transferId,customer]);
    return row ? transferView(row) : null;
  }

  async function staffCanRead(client: PoolClient, staffId: string) {
    const { rows: [row] } = await client.query<{ allowed: boolean }>(
      'SELECT EXISTS (SELECT FROM '+db+'.staff_access WHERE tenant_id=$1 AND staff_id=$2 AND revoked_at IS NULL) AS allowed', [tenantId,staffId]);
    return row?.allowed===true;
  }

  return {
    createSession: (key: string, value: CustomerSession) => transact(async client => {
      await client.query('INSERT INTO '+db+'.sessions(tenant_id,session_key,attempt_id,expires_at) VALUES($1,$2,$3,$4)',
        [tenantId,key,value.attemptId,value.expiresAt]);
    }),
    getSession: key => transact(client => session(client,key)),
    closeSession: key => transact(async client => {
      await client.query('UPDATE '+db+'.sessions SET closed_at=clock_timestamp() WHERE tenant_id=$1 AND session_key=$2 AND closed_at IS NULL', [tenantId,key]);
    }),
    claimVerification: (key, attemptId) => transact(async client =>
      (await client.query('UPDATE '+db+'.sessions s SET claimed_at=clock_timestamp() WHERE s.tenant_id=$1 AND s.session_key=$2 '+
        'AND s.attempt_id=$3 AND s.claimed_at IS NULL AND '+activeSession, [tenantId,key,attemptId])).rowCount===1),
    completeVerification: (key, evidence) => transact(async client => {
      const current = await session(client,key,true);
      if (!current || current.customerId) return false;
      const { rows: [claim] } = await client.query<{ claimed: boolean }>(
        'SELECT claimed_at IS NOT NULL AS claimed FROM '+db+'.sessions WHERE tenant_id=$1 AND session_key=$2', [tenantId,key]);
      if (!claim?.claimed) return false;
      const { rows: [customer] } = await client.query<{ id: string }>(
        'INSERT INTO '+db+'.customers(tenant_id,id,identity_key,encrypted_identity) VALUES($1,$2,$3,$4) '+
        'ON CONFLICT (tenant_id,identity_key) DO UPDATE SET encrypted_identity=excluded.encrypted_identity,verified_at=excluded.verified_at RETURNING id',
        [tenantId,evidence.customerId,evidence.identityKey,evidence.encryptedIdentity]);
      await client.query('UPDATE '+db+'.sessions SET customer_id=$3 WHERE tenant_id=$1 AND session_key=$2', [tenantId,key,customer!.id]);
      return true;
    }),
    getEvidence: key => transact(async client => {
      const { rows: [row] } = await client.query<CustomerEvidence>(
        'SELECT c.id AS "customerId",c.identity_key AS "identityKey",c.encrypted_identity AS "encryptedIdentity" FROM '+
        db+'.sessions s JOIN '+db+'.customers c ON (c.tenant_id,c.id)=(s.tenant_id,s.customer_id) '+
        'WHERE s.tenant_id=$1 AND s.session_key=$2 AND '+activeSession, [tenantId,key]);
      return row ?? null;
    }),
    saveQuote: (key: string, quote: StoredQuote) => transact(async client => {
      const current = await session(client,key,true);
      if (current?.customerId !== quote.customerId) return false;
      const inserted = await client.query('INSERT INTO '+db+'.quotes(tenant_id,id,customer_id,session_key,corridor_id,provider_reference,send_amount,'+
        'send_currency,fee,total_amount,receive_amount,receive_currency,expires_at,pricing_policy_id,supplier_rate,customer_rate,gross_profit_aed) '+
        'SELECT $1::uuid,$2::uuid,$3::uuid,$4::text,$5::varchar,$6::varchar,$7::numeric,$8::text,$9::numeric,$10::numeric,$11::numeric,$12::text,$13::timestamptz,'+
        '$14::uuid,$15::numeric,$16::numeric,$17::numeric '+
        'WHERE EXISTS (SELECT FROM '+db+'.pricing_revisions WHERE tenant_id=$1::uuid AND id=$14::uuid '+
        'AND kind=\'REMITTANCE\' AND scope=$5::varchar AND approved_at IS NOT NULL)',
        [tenantId,quote.id,quote.customerId,key,quote.corridorId,quote.reference,quote.sendAmount,quote.sendCurrency,quote.fee,
          quote.totalAmount,quote.receiveAmount,quote.receiveCurrency,quote.expiresAt,quote.pricingPolicyId,
          quote.supplierRate,quote.customerRate,quote.grossProfitAed]);
      return inserted.rowCount===1;
    }),
    reserveTransfer: (key, quoteId, method: PaymentMethod, transferId) => transact(async client => {
      const customer = (await session(client,key,true))?.customerId;
      if (!customer) return null;
      const { rows: [quote] } = await client.query<{ fresh: boolean }>(
        'SELECT clock_timestamp()<expires_at AS fresh FROM '+db+'.quotes WHERE tenant_id=$1 AND id=$2 AND customer_id=$3 AND session_key=$4',
        [tenantId,quoteId,customer,key]);
      if (!quote) return null;
      if (quote.fresh) await client.query(
        'INSERT INTO '+db+'.transfers(tenant_id,id,quote_id,payment_method,state) VALUES($1,$2,$3,$4,\'AWAITING_PAYMENT\') '+
        'ON CONFLICT (tenant_id,quote_id) DO NOTHING', [tenantId,transferId,quoteId,method]);
      const { rows: [row] } = await client.query<TransferRow>(
        'SELECT '+projection+' FROM '+db+'.transfers t JOIN '+db+'.quotes q ON '+matchQuote+' WHERE q.tenant_id=$1 AND q.id=$2',
        [tenantId,quoteId]);
      if (!row || row.paymentMethod!==method) return null;
      return { transfer: transferView(row), canStartPayment: quote.fresh && row.state==='AWAITING_PAYMENT' };
    }),
    findTransfer: (key, id) => transact(async client => {
      const customer = (await session(client,key))?.customerId;
      return customer ? getTransfer(client,customer,id) : null;
    }),
    recordFunding: (key,id,reference,executionAllowed) => transact(async client => {
      const customer = (await session(client,key,true))?.customerId;
      const existing = customer && await getTransfer(client,customer,id,true);
      if (!customer || !existing) return null;
      const {rows:[quote]} = await client.query<{ reference: string; fresh: boolean }>(
        'SELECT provider_reference AS reference,clock_timestamp()<expires_at AS fresh FROM '+db+'.quotes WHERE tenant_id=$1 AND id=$2',
        [tenantId,existing.quoteId]);
      if (!quote) throw new Error();
      if (existing.state!=='AWAITING_PAYMENT') return {transfer:existing,quoteReference:quote.reference,canSubmit:false};
      const canSubmit = quote.fresh && executionAllowed;
      const state = canSubmit ? 'SUBMITTING' : 'REVIEW_REQUIRED';
      await client.query('UPDATE '+db+'.transfers SET state=$3,funding_reference=$4,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2',
        [tenantId,id,state,reference]);
      return {transfer:(await getTransfer(client,customer,id))!,quoteReference:quote.reference,canSubmit};
    }),
    updateTransfer: (key,id,state: PayoutState | 'PAYMENT_FAILED' | 'REVIEW_REQUIRED') => transact(async client => {
      const customer = (await session(client,key,true))?.customerId;
      const current = customer && await getTransfer(client,customer,id,true);
      if (!customer || !current) return null;
      const allowed = state==='PAYMENT_FAILED' || state==='REVIEW_REQUIRED'
        ? current.state==='AWAITING_PAYMENT' : current.state==='SUBMITTING' || current.state==='PROCESSING';
      if (!allowed || state===current.state) return current;
      await client.query('UPDATE '+db+'.transfers SET state=$3,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [tenantId,id,state]);
      return getTransfer(client,customer,id);
    }),
    staffCanRead: staffId => transact(client => staffCanRead(client,staffId)),
    staffTransfers: staffId => transact(async client => {
      const { rows } = await client.query<TransferRow>(
        'SELECT '+projection+' FROM '+db+'.transfers t JOIN '+db+'.quotes q ON '+matchQuote+
        ' WHERE t.tenant_id=$1 AND EXISTS (SELECT FROM '+db+'.staff_access a WHERE a.tenant_id=t.tenant_id AND a.staff_id=$2 AND a.revoked_at IS NULL) '+
        'ORDER BY t.updated_at DESC,t.id DESC LIMIT 50', [tenantId,staffId]);
      return await staffCanRead(client,staffId) ? rows.map(transferView) : null;
    }),
    currentPricing: (kind,scope) => transact(async client => {
      const {rows:[policy]} = await client.query<PricingRevision>(
        'SELECT id,scope,version,policy,true AS approved FROM '+db+'.pricing_revisions WHERE tenant_id=$1 '+
        'AND kind=$2 AND scope=$3 AND approved_at IS NOT NULL ORDER BY version DESC LIMIT 1',[tenantId,kind,scope]);
      return policy ?? null;
    }),
    staffPricing: staffId => transact(async client => {
      const {rows:[access]} = await client.query<{canPropose:boolean;canApprove:boolean}>(
        'SELECT propose_pricing AS "canPropose",approve_pricing AS "canApprove" FROM '+db+
        '.staff_access WHERE tenant_id=$1 AND staff_id=$2 AND revoked_at IS NULL',[tenantId,staffId]);
      if (!access) return null;
      const {rows} = await client.query<PricingRevision>(
        'SELECT id,scope,version,policy,approved_at IS NOT NULL AS approved FROM '+db+'.pricing_revisions '+
        'WHERE tenant_id=$1 ORDER BY proposed_at DESC,id DESC LIMIT 50',[tenantId]);
      return await staffCanRead(client,staffId) ? {...access,revisions:rows} : null;
    }),
    proposePricing: (staffId,id,scope,policy) => transact(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(concat_ws(':',$1::text,$2::text,$3::text),0))",
        [tenantId,policy.kind,scope]);
      const {rows:[saved]} = await client.query<PricingRevision>(
        'INSERT INTO '+db+'.pricing_revisions(tenant_id,id,kind,scope,version,policy,proposed_by) '+
        'SELECT $1::uuid,$2::uuid,$3::text,$4::text,1+coalesce((SELECT max(version) FROM '+db+
        '.pricing_revisions WHERE tenant_id=$1 AND kind=$3 AND scope=$4),0),$5::jsonb,$6::uuid '+
        'WHERE EXISTS (SELECT FROM '+db+'.staff_access WHERE tenant_id=$1 AND staff_id=$6 AND propose_pricing AND revoked_at IS NULL) '+
        'RETURNING id,scope,version,policy,false AS approved',[tenantId,id,policy.kind,scope,policy,staffId]);
      return saved ?? null;
    }),
    approvePricing: (staffId,id) => transact(async client => {
      const {rows:[target]} = await client.query<{kind:string;scope:string}>(
        'SELECT kind,scope FROM '+db+'.pricing_revisions WHERE tenant_id=$1 AND id=$2',[tenantId,id]);
      if (!target) return false;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(concat_ws(':',$1::text,$2::text,$3::text),0))",
        [tenantId,target.kind,target.scope]);
      const updated = await client.query(
        'UPDATE '+db+'.pricing_revisions p SET approved_by=$3,approved_at=clock_timestamp() '+
        'WHERE p.tenant_id=$1 AND p.id=$2 AND p.approved_at IS NULL AND p.proposed_by<>$3 '+
        'AND EXISTS (SELECT FROM '+db+'.staff_access WHERE tenant_id=$1 AND staff_id=$3 AND approve_pricing AND revoked_at IS NULL) '+
        'AND NOT EXISTS (SELECT FROM '+db+'.pricing_revisions n WHERE (n.tenant_id,n.kind,n.scope)=(p.tenant_id,p.kind,p.scope) '+
        'AND n.version>p.version AND n.approved_at IS NOT NULL)',[tenantId,id,staffId]);
      return updated.rowCount===1;
    }),
    retainProviderResponse: evidence => transact(async client => {
      await client.query('INSERT INTO '+db+'.provider_responses(tenant_id,id,operation,http_status,ciphertext) VALUES($1,$2,$3,$4,$5)',
        [tenantId,evidence.id,evidence.operation,evidence.httpStatus,evidence.ciphertext]);
    }),
  };
}
