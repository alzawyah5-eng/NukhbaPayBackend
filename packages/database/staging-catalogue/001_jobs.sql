CREATE TABLE nukhabapay.staging_catalogue_jobs (
  tenant_id uuid NOT NULL REFERENCES nukhabapay.tenants(id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('FINXPLOR','IPAY','FX_MANUAL','FX_SCHEDULED')),
  slot_at timestamptz,
  requested_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  finished_at timestamptz,
  result jsonb CHECK (octet_length(result::text)<=2048),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,kind,slot_at),
  CHECK ((kind='FX_SCHEDULED')=(slot_at IS NOT NULL)),
  CHECK ((kind='FX_SCHEDULED')=(requested_by IS NULL)),
  CHECK ((status IN ('COMPLETED','FAILED'))=(finished_at IS NOT NULL)),
  CHECK ((status='COMPLETED')=(result IS NOT NULL))
);
CREATE UNIQUE INDEX staging_catalogue_jobs_active ON nukhabapay.staging_catalogue_jobs(tenant_id,kind)
  WHERE status IN ('QUEUED','RUNNING');
CREATE INDEX staging_catalogue_jobs_queue ON nukhabapay.staging_catalogue_jobs(tenant_id,created_at,id)
  WHERE status='QUEUED';

CREATE TABLE nukhabapay.staging_finxplor_checkpoint (
  tenant_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  phase text NOT NULL CHECK (phase IN ('SCAN','CONFIRM')),
  page smallint NOT NULL CHECK (page BETWEEN 1 AND 1000),
  evidence text NOT NULL CHECK (octet_length(evidence)<=2097152 AND jsonb_typeof(evidence::jsonb)='object'),
  PRIMARY KEY (tenant_id,provider_account_id,phase,page),
  FOREIGN KEY (tenant_id,provider_account_id) REFERENCES nukhabapay.provider_accounts(tenant_id,id)
);

ALTER TABLE nukhabapay.staging_catalogue_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhabapay.staging_catalogue_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhabapay.staging_finxplor_checkpoint ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhabapay.staging_finxplor_checkpoint FORCE ROW LEVEL SECURITY;
CREATE POLICY staging_catalogue_jobs_tenant ON nukhabapay.staging_catalogue_jobs TO nukhbapay_catalogue_runtime
  USING (tenant_id=nullif(current_setting('nukhabapay.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('nukhabapay.tenant_id',true),'')::uuid);
CREATE POLICY staging_finxplor_checkpoint_scope ON nukhabapay.staging_finxplor_checkpoint TO nukhbapay_catalogue_runtime
  USING (tenant_id=nullif(current_setting('nukhabapay.tenant_id',true),'')::uuid
    AND provider_account_id=nullif(current_setting('nukhabapay.staging_finxplor_account',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('nukhabapay.tenant_id',true),'')::uuid
    AND provider_account_id=nullif(current_setting('nukhabapay.staging_finxplor_account',true),'')::uuid);
REVOKE ALL ON nukhabapay.staging_catalogue_jobs,nukhabapay.staging_finxplor_checkpoint FROM PUBLIC,nukhbapay_catalogue_reader;
GRANT SELECT ON nukhabapay.staging_catalogue_jobs TO nukhbapay_catalogue_runtime;
GRANT INSERT (tenant_id,id,kind,slot_at,requested_by), UPDATE (status,attempts,finished_at,result)
  ON nukhabapay.staging_catalogue_jobs TO nukhbapay_catalogue_runtime;
GRANT SELECT,INSERT,DELETE ON nukhabapay.staging_finxplor_checkpoint TO nukhbapay_catalogue_runtime;
