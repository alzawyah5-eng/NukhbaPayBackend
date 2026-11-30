BEGIN;

DO $guard$
BEGIN
  IF current_user <> 'nukhbapay_remittance_owner'
     OR current_database() !~ '^nukhbapay_remittance_(sandbox|test_[a-f0-9]{32})$'
     OR pg_is_in_recovery() THEN
    RAISE EXCEPTION 'Unapproved remittance schema target';
  END IF;
END $guard$;

CREATE SCHEMA nukhbapay_remittance;
REVOKE ALL ON SCHEMA nukhbapay_remittance FROM PUBLIC;

CREATE TABLE nukhbapay_remittance.customers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  identity_key text NOT NULL CHECK (identity_key ~ '^[a-f0-9]{64}$'),
  encrypted_identity text NOT NULL CHECK (length(encrypted_identity) BETWEEN 40 AND 4096),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, identity_key)
);

CREATE TABLE nukhbapay_remittance.sessions (
  tenant_id uuid NOT NULL,
  session_key text NOT NULL CHECK (session_key ~ '^[a-f0-9]{64}$'),
  attempt_id uuid NOT NULL,
  customer_id uuid,
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  closed_at timestamptz,
  PRIMARY KEY (tenant_id, session_key),
  UNIQUE (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES nukhbapay_remittance.customers (tenant_id, id)
);

CREATE TABLE nukhbapay_remittance.pricing_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('REMITTANCE','CATALOGUE')),
  scope varchar(64) NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  policy jsonb NOT NULL CHECK (policy->>'kind'=kind AND octet_length(policy::text)<=8192),
  proposed_by uuid NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by uuid CHECK (approved_by<>proposed_by),
  approved_at timestamptz,
  CHECK ((approved_at IS NULL)=(approved_by IS NULL)),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, kind, scope, version)
);

CREATE TABLE nukhbapay_remittance.quotes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  session_key text NOT NULL,
  corridor_id varchar(32) NOT NULL,
  provider_reference varchar(160) NOT NULL,
  pricing_policy_id uuid NOT NULL,
  supplier_rate numeric NOT NULL CHECK (supplier_rate>0 AND scale(supplier_rate)=12),
  customer_rate numeric NOT NULL CHECK (customer_rate>0 AND customer_rate<=supplier_rate AND scale(customer_rate)=12),
  gross_profit_aed numeric NOT NULL CHECK (scale(gross_profit_aed)=2),
  send_amount numeric NOT NULL CHECK (send_amount > 0 AND send_amount <= 1000000 AND scale(send_amount) = 2),
  send_currency text NOT NULL CHECK (send_currency ~ '^[A-Z]{3}$'),
  fee numeric NOT NULL CHECK (fee >= 0 AND fee <= 1000000 AND scale(fee) = 2),
  total_amount numeric NOT NULL CHECK (total_amount = send_amount + fee AND total_amount <= 1000000 AND scale(total_amount) = 2),
  receive_amount numeric NOT NULL CHECK (receive_amount > 0 AND receive_amount <= 1000000 AND scale(receive_amount) = 2),
  receive_currency text NOT NULL CHECK (receive_currency ~ '^[A-Z]{3}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider_reference),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES nukhbapay_remittance.customers (tenant_id, id),
  FOREIGN KEY (tenant_id, pricing_policy_id) REFERENCES nukhbapay_remittance.pricing_revisions (tenant_id, id),
  FOREIGN KEY (tenant_id, session_key) REFERENCES nukhbapay_remittance.sessions (tenant_id, session_key)
);

CREATE TABLE nukhbapay_remittance.transfers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  quote_id uuid NOT NULL,
  payment_method text NOT NULL CHECK (payment_method IN ('CASH', 'CARD', 'QR')),
  state text NOT NULL CHECK (state IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'SUBMITTING', 'PROCESSING', 'COMPLETED', 'FAILED', 'REVIEW_REQUIRED')),
  funding_reference varchar(160),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state NOT IN ('SUBMITTING','PROCESSING','COMPLETED','FAILED') OR funding_reference IS NOT NULL),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, quote_id),
  UNIQUE (tenant_id, funding_reference),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES nukhbapay_remittance.quotes (tenant_id, id)
);

CREATE INDEX remittance_transfers_recent ON nukhbapay_remittance.transfers (tenant_id, updated_at DESC, id DESC);

CREATE TABLE nukhbapay_remittance.transfer_audit (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL,
  previous_state text,
  next_state text NOT NULL,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, transfer_id) REFERENCES nukhbapay_remittance.transfers (tenant_id, id)
);

CREATE FUNCTION nukhbapay_remittance.audit_transfer() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $audit$
BEGIN
  IF TG_OP='INSERT' OR OLD.state<>NEW.state THEN
    INSERT INTO nukhbapay_remittance.transfer_audit(tenant_id,transfer_id,previous_state,next_state,occurred_at)
    VALUES(NEW.tenant_id,NEW.id,CASE WHEN TG_OP='UPDATE' THEN OLD.state END,NEW.state,NEW.updated_at);
  END IF;
  RETURN NEW;
END
$audit$;
REVOKE ALL ON FUNCTION nukhbapay_remittance.audit_transfer() FROM PUBLIC;
CREATE TRIGGER remittance_audit AFTER INSERT OR UPDATE OF state ON nukhbapay_remittance.transfers
FOR EACH ROW EXECUTE FUNCTION nukhbapay_remittance.audit_transfer();

CREATE TABLE nukhbapay_remittance.staff_access (
  tenant_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  propose_pricing boolean NOT NULL DEFAULT false,
  approve_pricing boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  CHECK (NOT (propose_pricing AND approve_pricing)),
  PRIMARY KEY (tenant_id, staff_id)
);

CREATE TABLE nukhbapay_remittance.provider_responses (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('QUOTE','PAYOUT_ROUTES','TRANSFER_STATUS','LIST_TRANSFERS')),
  http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  ciphertext text NOT NULL CHECK (length(ciphertext) BETWEEN 40 AND 2800000),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE nukhbapay_remittance.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.customers FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.quotes FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.transfers FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.staff_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.staff_access FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.pricing_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.pricing_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.transfer_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.transfer_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.provider_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE nukhbapay_remittance.provider_responses FORCE ROW LEVEL SECURITY;

DO $policies$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['customers','sessions','quotes','transfers','staff_access','pricing_revisions','transfer_audit','provider_responses'] LOOP
    EXECUTE format(
      'CREATE POLICY tenant_scope ON nukhbapay_remittance.%I USING
        (tenant_id = nullif(current_setting(''nukhabapay.tenant_id'', true), '''')::uuid)
        WITH CHECK (tenant_id = nullif(current_setting(''nukhabapay.tenant_id'', true), '''')::uuid)',
      table_name
    );
  END LOOP;
END $policies$;

REVOKE ALL ON ALL TABLES IN SCHEMA nukhbapay_remittance FROM PUBLIC;
GRANT USAGE ON SCHEMA nukhbapay_remittance TO nukhbapay_remittance_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA nukhbapay_remittance TO nukhbapay_remittance_runtime;
REVOKE SELECT ON nukhbapay_remittance.provider_responses FROM nukhbapay_remittance_runtime;
GRANT INSERT (tenant_id,id,operation,http_status,ciphertext) ON nukhbapay_remittance.provider_responses TO nukhbapay_remittance_runtime;
GRANT INSERT ON nukhbapay_remittance.customers, nukhbapay_remittance.sessions, nukhbapay_remittance.quotes,
  nukhbapay_remittance.transfers, nukhbapay_remittance.transfer_audit TO nukhbapay_remittance_runtime;
GRANT INSERT (tenant_id,id,kind,scope,version,policy,proposed_by) ON nukhbapay_remittance.pricing_revisions TO nukhbapay_remittance_runtime;
GRANT UPDATE (approved_by,approved_at) ON nukhbapay_remittance.pricing_revisions TO nukhbapay_remittance_runtime;
GRANT UPDATE (encrypted_identity, verified_at) ON nukhbapay_remittance.customers TO nukhbapay_remittance_runtime;
GRANT UPDATE (customer_id, claimed_at, closed_at) ON nukhbapay_remittance.sessions TO nukhbapay_remittance_runtime;
GRANT UPDATE (state, funding_reference, updated_at) ON nukhbapay_remittance.transfers TO nukhbapay_remittance_runtime;
COMMIT;
