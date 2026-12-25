CREATE TABLE IF NOT EXISTS pppoe_profiles (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  rate_limit TEXT,
  local_address TEXT,
  remote_address TEXT,
  session_timeout TEXT,
  idle_timeout TEXT,
  only_one BOOLEAN DEFAULT FALSE,
  change_tcp_mss TEXT DEFAULT 'default',
  comment TEXT,
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  router_id TEXT,
  raw_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RouterOS change-tcp-mss is a tri-state string (yes/no/default), not a boolean.
-- Convert legacy cache columns safely so a single profile cannot abort the full PPPoE sync.
DO $faz_schema$
DECLARE current_type TEXT;
BEGIN
  SELECT data_type INTO current_type
  FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND table_name = 'pppoe_profiles'
    AND column_name = 'change_tcp_mss';

  IF current_type = 'boolean' THEN
    ALTER TABLE pppoe_profiles
      ALTER COLUMN change_tcp_mss TYPE TEXT
      USING CASE WHEN change_tcp_mss THEN 'yes' ELSE 'default' END;
  END IF;
END;
$faz_schema$;
ALTER TABLE pppoe_profiles ALTER COLUMN change_tcp_mss SET DEFAULT 'default';


-- Latest push-based PPPoE active-session snapshot from MikroTik.
-- This is operational telemetry only; it does not alter canonical customer or billing records.
CREATE TABLE IF NOT EXISTS pppoe_live_sessions (
  username VARCHAR(100) PRIMARY KEY,
  address VARCHAR(64),
  uptime VARCHAR(80),
  service VARCHAR(40) NOT NULL DEFAULT 'pppoe',
  bytes_in BIGINT NOT NULL DEFAULT 0 CHECK (bytes_in >= 0),
  bytes_out BIGINT NOT NULL DEFAULT 0 CHECK (bytes_out >= 0),
  caller_id VARCHAR(100),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pppoe_live_sessions_received_at ON pppoe_live_sessions(received_at DESC);

CREATE TABLE IF NOT EXISTS pppoe_users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password TEXT,
  profile TEXT,
  service TEXT DEFAULT 'pppoe',
  caller_id TEXT,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  comment TEXT,
  phone TEXT,
  local_address TEXT,
  remote_address TEXT,
  router_id TEXT,
  raw_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL DEFAULT 'active',
  expiry_date DATE
);

CREATE TABLE IF NOT EXISTS customers (
  id BIGSERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone VARCHAR(40) NOT NULL UNIQUE,
  connection_date DATE NOT NULL,
  username VARCHAR(100) NOT NULL UNIQUE,
  password TEXT NOT NULL,
  package_name VARCHAR(100) NOT NULL,
  profile VARCHAR(100) NOT NULL,
  monthly_bill NUMERIC(12,2) NOT NULL CHECK (monthly_bill >= 0),
  nid VARCHAR(100),
  photo_url TEXT NULL,
  nid_front_url TEXT NULL,
  nid_back_url TEXT NULL,
  phone_verified_at TIMESTAMPTZ NULL,
  email_verified_at TIMESTAMPTZ NULL,
  installation_address TEXT,
  fiber_box VARCHAR(150),
  onu_mac VARCHAR(100),
  remarks TEXT,
  provisioning_status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (provisioning_status IN ('pending','provisioned','failed')),
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','left')),
  router_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Customer identity media (profile photo + NID front/back) lives in
-- PostgreSQL as bytea so it survives Render redeploys/restarts: the
-- panel filesystem is ephemeral and disk files under public/uploads/
-- were wiped on redeploy while the DB URL stayed. The customers row
-- keeps only the stable serving URL /api/customers/<id>/media/<slot>.
CREATE TABLE IF NOT EXISTS public.customer_identity_media (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  slot VARCHAR(20) NOT NULL CHECK (slot IN ('photo', 'nid_front', 'nid_back')),
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(customer_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_customer_identity_media_customer ON public.customer_identity_media(customer_id);

-- Customer contact channels are optional and independent from sender configuration.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email VARCHAR(254);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS whatsapp_phone VARCHAR(40);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS telegram_link VARCHAR(255);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS facebook_link VARCHAR(500);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS location_url TEXT NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS wallet_auto_renew BOOLEAN NOT NULL DEFAULT FALSE;

-- General application settings (non-customer configuration).
CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(150) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fixed billing policy: same-date monthly cycle, quarantine-only expiry.
-- Existing production values are never overwritten by this seed; legacy
-- values are normalized by db/migrations/20261121_single_billing_cycle_quarantine.sql.
INSERT INTO app_settings(key,value) VALUES
 ('billing_cycle_type','same_date_monthly'),
 ('expiry_action','quarantine')
ON CONFLICT(key) DO NOTHING;

-- Ensure dynamic MFS and webhook configuration keys exist without overwriting production values.
INSERT INTO app_settings(key,value) VALUES
 ('mfs_bkash_number',''),
 ('mfs_nagad_number',''),
 ('mfs_rocket_number',''),
 ('mfs_upay_number',''),
 ('personal_payment_webhook_secret',''),
 ('personal_payment_webhook_enabled','false')
ON CONFLICT(key) DO NOTHING;

-- Universal Notification Hub defaults. Existing administrator values are preserved.
INSERT INTO app_settings(key,value) VALUES
 ('sms_provider_preset','custom'),
 ('sms_api_method','POST_JSON'),
 ('sms_http_param_mapping','{"to":"{to}","message":"{message}","token":"{token}","sender_id":"{sender_id}"}'),
 ('sms_device_http_method','POST_JSON'),
 ('sms_device_param_mapping','{"to":"{to}","message":"{message}","token":"{token}"}'),
 ('notification_channel_sms_enabled','true'),
 ('notification_channel_whatsapp_enabled','false'),
 ('notification_channel_email_enabled','false'),
 ('smtp_host',''),
 ('smtp_port','587'),
 ('smtp_secure','false'),
 ('smtp_username',''),
 ('smtp_password',''),
 ('email_from_name','FAZ NETWORK Billing'),
 ('email_from_address',''),
 ('whatsapp_enabled','false'),
 ('sms_event_welcome','true'),
 ('sms_template_welcome','Welcome to FAZ NETWORK, {name}. Your internet account {username} is ready. Helpline: {support_phone}'),
 ('notification_rule_hotspot_payment_sms_enabled','true'),
 ('notification_rule_hotspot_payment_whatsapp_enabled','false'),
 ('notification_rule_hotspot_recharge_sms_enabled','true'),
 ('notification_rule_hotspot_recharge_whatsapp_enabled','false'),
 ('notification_rule_hotspot_renewal_sms_enabled','true'),
 ('notification_rule_hotspot_renewal_whatsapp_enabled','false'),
 ('notification_rule_hotspot_welcome_sms_enabled','true'),
 ('notification_rule_hotspot_welcome_whatsapp_enabled','false'),
 ('notification_rule_hotspot_expiry_warning_sms_enabled','false'),
 ('notification_rule_hotspot_expiry_warning_whatsapp_enabled','false'),
 ('notification_rule_hotspot_expired_sms_enabled','false'),
 ('notification_rule_hotspot_expired_whatsapp_enabled','false'),
 ('notification_rule_pppoe_payment_sms_enabled','true'),
 ('notification_rule_pppoe_payment_whatsapp_enabled','false'),
 ('notification_rule_pppoe_recharge_sms_enabled','false'),
 ('notification_rule_pppoe_recharge_whatsapp_enabled','false'),
 ('notification_rule_pppoe_renewal_sms_enabled','true'),
 ('notification_rule_pppoe_renewal_whatsapp_enabled','false'),
 ('notification_rule_pppoe_welcome_sms_enabled','false'),
 ('notification_rule_pppoe_welcome_whatsapp_enabled','false'),
 ('notification_rule_pppoe_expiry_warning_sms_enabled','true'),
 ('notification_rule_pppoe_expiry_warning_whatsapp_enabled','false'),
 ('notification_rule_pppoe_expired_sms_enabled','true'),
 ('notification_rule_pppoe_expired_whatsapp_enabled','false')
ON CONFLICT(key) DO NOTHING;

-- Idempotency ledger for outbound SMS events; contains no payment transaction data.
CREATE TABLE IF NOT EXISTS sms_notification_log (
  event_key TEXT PRIMARY KEY,
  event_type VARCHAR(40) NOT NULL,
  username VARCHAR(100) NOT NULL,
  phone VARCHAR(40) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  sms_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  whatsapp_status VARCHAR(20) NOT NULL DEFAULT 'pending'
);
ALTER TABLE sms_notification_log
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sms_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS whatsapp_status VARCHAR(20) NOT NULL DEFAULT 'pending';
CREATE INDEX IF NOT EXISTS idx_sms_notification_log_retry
  ON sms_notification_log(status,next_attempt_at,lease_until)
  WHERE status='pending';

CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  channel VARCHAR(20) NOT NULL CHECK (channel IN ('bkash','nagad','rocket','upay')),
  trx_id VARCHAR(100) NOT NULL UNIQUE,
  sender_phone VARCHAR(40),
  amount NUMERIC(12,2) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('processed','PAID','processing')),
  matched_username VARCHAR(100),
  raw_sms TEXT,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Untrusted webhook messages are retained for review, outside payment tables
-- used by automatic TrxID verification and provisioning.
CREATE TABLE IF NOT EXISTS payment_webhook_quarantine (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(20) NOT NULL DEFAULT 'unmatched' CHECK (status = 'unmatched'),
  rejection_code VARCHAR(80) NOT NULL,
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_quarantine_received
  ON payment_webhook_quarantine(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_quarantine_tenant_id
  ON payment_webhook_quarantine (tenant_id);

-- Internal raw-SMS inbox: every incoming MFS SMS is recorded here first.
-- It is the ONLY place an unverified payment lives — a `transactions` row
-- is created only when a payment is claimed and verified (Hotspot
-- 'processed', PPPoE/wallet 'PAID', via the 'processing' intermediate).
-- No UI lists this table, no revenue reads it, no customer payment history
-- reads it. `claimed_at` is the claim flag (NULL = claimable); `transaction_id`
-- links a claimed SMS to its verified transactions row. Rows older than 60
-- days are pruned by jobs/rawSmsInboxCleanup.js (unclaimed rows, and claimed
-- rows linked to a verified transaction; claimed-but-unlinked rows are kept).
CREATE TABLE IF NOT EXISTS mfs_sms_inbox (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  trx_id VARCHAR(100) NOT NULL UNIQUE,
  channel VARCHAR(20),
  sender_phone VARCHAR(40),
  amount NUMERIC(12,2) NOT NULL,
  reference_user VARCHAR(100),
  service_type VARCHAR(20),
  raw_sms TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  claimed_by VARCHAR(100),
  claim_flow VARCHAR(40),
  transaction_id BIGINT REFERENCES transactions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_phone_lookup
  ON mfs_sms_inbox(channel, sender_phone, amount, received_at);
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_tenant_id
  ON mfs_sms_inbox (tenant_id);
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_claimed
  ON mfs_sms_inbox(claimed_at) WHERE claimed_at IS NULL;

CREATE TABLE IF NOT EXISTS hotspot_vouchers (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(100) NOT NULL UNIQUE,
  password VARCHAR(100) NOT NULL,
  profile VARCHAR(100) NOT NULL,
  validity VARCHAR(50) NOT NULL,
  price NUMERIC(12,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'unused' CHECK (status IN ('unused','active','expired')),
  comment VARCHAR(500),
  transaction_id BIGINT REFERENCES transactions(id) ON DELETE SET NULL,
  renewal_stacked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE pppoe_profiles ADD COLUMN IF NOT EXISTS price NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE pppoe_users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE pppoe_users ADD COLUMN IF NOT EXISTS billing_status TEXT NOT NULL DEFAULT 'unpaid';
ALTER TABLE pppoe_users ADD COLUMN IF NOT EXISTS last_paid_at TIMESTAMPTZ;
ALTER TABLE pppoe_users ADD COLUMN IF NOT EXISTS paid_until DATE;
ALTER TABLE pppoe_users ADD COLUMN IF NOT EXISTS expiry_date DATE;
-- Expiration is a calendar date in Bangladesh; migrate legacy timestamptz values once.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'pppoe_users'
      AND column_name = 'expiry_date'
      AND data_type = 'timestamp with time zone'
  ) THEN
    ALTER TABLE pppoe_users
      ALTER COLUMN expiry_date TYPE DATE
      USING (expiry_date AT TIME ZONE 'UTC')::date;
  END IF;
END $$;
-- Additive metadata for safe service isolation and SMS Reference matching.
-- Existing transaction rows are intentionally not guessed into a service type.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS service_type VARCHAR(20);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reference_user VARCHAR(100);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS matched_username VARCHAR(100);
CREATE INDEX IF NOT EXISTS idx_transactions_service_type_status
  ON transactions(service_type, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_reference_user
  ON transactions(LOWER(reference_user)) WHERE reference_user IS NOT NULL;

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS claimed_by VARCHAR(100);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS claim_flow VARCHAR(20);

-- Preserve explicit service tags. Classify new cash and voucher payments
-- by their known claim flow, without guessing from usernames or rewriting history.
CREATE OR REPLACE FUNCTION classify_payment_service() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.service_type := CASE NEW.claim_flow
    WHEN 'pppoe' THEN 'pppoe'
    WHEN 'manual_hotspot' THEN 'hotspot'
  END;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER classify_payment_before_insert
  BEFORE INSERT ON transactions FOR EACH ROW
  WHEN (NEW.service_type IS NULL AND NEW.claim_flow IN ('pppoe','manual_hotspot'))
  EXECUTE FUNCTION classify_payment_service();
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS needs_reconciliation BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_transactions_processing_claimed_at
  ON transactions(claimed_at) WHERE status='processing';
CREATE INDEX IF NOT EXISTS idx_transactions_reconciliation
  ON transactions(needs_reconciliation, claimed_at) WHERE needs_reconciliation=true;
CREATE TABLE IF NOT EXISTS payment_reconciliation_audit (
  id BIGSERIAL PRIMARY KEY,
  transaction_id BIGINT NOT NULL REFERENCES transactions(id) ON DELETE RESTRICT,
  flow VARCHAR(20) NOT NULL CHECK (flow IN ('hotspot','pppoe','webhook','recovery')),
  account_identifier VARCHAR(100),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_audit_transaction
  ON payment_reconciliation_audit(transaction_id, created_at DESC);
-- A stale claim is flagged for reconciliation, never automatically released: RouterOS may already have provisioned service.
UPDATE transactions
SET needs_reconciliation=true
WHERE status='processing' AND used=true AND claimed_at < NOW() - INTERVAL '5 minutes'
  AND needs_reconciliation=false;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS phone VARCHAR(40);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS customer_name VARCHAR(160);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS server VARCHAR(100) DEFAULT 'all';
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS time_limit VARCHAR(50);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS data_limit VARCHAR(50);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS first_login_at TIMESTAMPTZ;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS expired_at TIMESTAMPTZ;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS last_known_mac VARCHAR(32);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS mac_audit_history JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS cleanup_status VARCHAR(20) NOT NULL DEFAULT 'not_required';
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS cleanup_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS cleanup_error TEXT;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS router_removed_at TIMESTAMPTZ;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS profile_id VARCHAR(100);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS mac_address VARCHAR(17);
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS transaction_id BIGINT;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS renewal_stacked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS pre_expiry_notified BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_pre_expiry_due ON hotspot_vouchers (expires_at, id) WHERE status='active' AND pre_expiry_notified=FALSE;
DO $hotspot_fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hotspot_vouchers_transaction_id_fkey') THEN
    ALTER TABLE hotspot_vouchers ADD CONSTRAINT hotspot_vouchers_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL;
  END IF;
END $hotspot_fk$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_vouchers_transaction_id ON hotspot_vouchers(transaction_id) WHERE transaction_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS hotspot_voucher_payments (
  transaction_id BIGINT PRIMARY KEY REFERENCES transactions(id) ON DELETE RESTRICT,
  voucher_id BIGINT REFERENCES hotspot_vouchers(id) ON DELETE SET NULL,
  phone VARCHAR(40) NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS hotspot_renewal_operations (
  id UUID PRIMARY KEY,
  voucher_id BIGINT NOT NULL REFERENCES hotspot_vouchers(id) ON DELETE RESTRICT,
  payload JSONB NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed')),
  router_applied BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
ALTER TABLE hotspot_renewal_operations DROP CONSTRAINT IF EXISTS hotspot_renewal_operations_status_check;
ALTER TABLE hotspot_renewal_operations ADD CONSTRAINT hotspot_renewal_operations_status_check CHECK (status IN ('pending','completed','failed'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_renewal_pending_voucher
  ON hotspot_renewal_operations(voucher_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_hotspot_renewal_pending
  ON hotspot_renewal_operations(created_at,id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_hotspot_voucher_payments_voucher ON hotspot_voucher_payments(voucher_id, created_at DESC);
-- Backfill historical payment-to-voucher associations using the stable phone key.
INSERT INTO hotspot_voucher_payments(transaction_id,voucher_id,phone,amount,created_at)
SELECT t.id,v.id,COALESCE(NULLIF(v.phone,''),t.matched_username),t.amount,t.created_at
FROM transactions t
JOIN LATERAL (
  SELECT hv.id,hv.phone FROM hotspot_vouchers hv
  WHERE LOWER(BTRIM(COALESCE(hv.phone,''))) = LOWER(BTRIM(COALESCE(t.matched_username,'')))
     OR LOWER(BTRIM(hv.username)) = LOWER(BTRIM(COALESCE(t.matched_username,'')))
  ORDER BY CASE WHEN LOWER(BTRIM(COALESCE(hv.phone,''))) = LOWER(BTRIM(COALESCE(t.matched_username,''))) THEN 0 ELSE 1 END, hv.id DESC
  LIMIT 1
) v ON TRUE
WHERE t.claim_flow IN ('hotspot','manual_hotspot') AND t.status IN ('processed','PAID')
  AND NULLIF(BTRIM(t.matched_username),'') IS NOT NULL
ON CONFLICT(transaction_id) DO NOTHING;
ALTER TABLE hotspot_vouchers DROP CONSTRAINT IF EXISTS hotspot_vouchers_status_check;
ALTER TABLE hotspot_vouchers ADD CONSTRAINT hotspot_vouchers_status_check CHECK (status IN ('pending_claim','unused','active','expired','disabled','assigned','archived','deleted'));
-- Permit repeat purchases after expiry while preventing simultaneous live vouchers for one phone.
ALTER TABLE hotspot_vouchers DROP CONSTRAINT IF EXISTS hotspot_vouchers_username_key;
DROP INDEX IF EXISTS uq_hotspot_vouchers_live_username_ci;
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_vouchers_live_username_ci ON hotspot_vouchers (LOWER(username)) WHERE status IN ('pending_claim','unused','active');
DROP INDEX IF EXISTS uq_hotspot_vouchers_mac_address_ci;
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_vouchers_active_mac_ci ON hotspot_vouchers (LOWER(mac_address)) WHERE status = 'active' AND mac_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_profile_id ON hotspot_vouchers(profile_id);
CREATE TABLE IF NOT EXISTS hotspot_voucher_sales_archive (
  transaction_id BIGINT PRIMARY KEY,
  channel VARCHAR(40),
  trx_id VARCHAR(150),
  sender_phone VARCHAR(40),
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL,
  matched_username VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL,
  voucher_count INTEGER CHECK (voucher_count IS NULL OR voucher_count >= 0),
  sale_type VARCHAR(24),
  subscriber_type VARCHAR(32)
);
ALTER TABLE hotspot_voucher_sales_archive ADD COLUMN IF NOT EXISTS voucher_count INTEGER CHECK (voucher_count IS NULL OR voucher_count >= 0);
ALTER TABLE hotspot_voucher_sales_archive ADD COLUMN IF NOT EXISTS sale_type VARCHAR(24);
ALTER TABLE hotspot_voucher_sales_archive ADD COLUMN IF NOT EXISTS subscriber_type VARCHAR(32);
CREATE INDEX IF NOT EXISTS idx_hotspot_voucher_sales_archive_created_at ON hotspot_voucher_sales_archive(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_cleanup ON hotspot_vouchers(status,cleanup_status,id);

CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_created_at ON hotspot_vouchers(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_phone ON hotspot_vouchers(phone);


CREATE INDEX IF NOT EXISTS idx_pppoe_users_profile ON pppoe_users(profile);
CREATE INDEX IF NOT EXISTS idx_pppoe_users_disabled ON pppoe_users(disabled);
CREATE INDEX IF NOT EXISTS idx_pppoe_users_synced_at ON pppoe_users(synced_at);
CREATE INDEX IF NOT EXISTS idx_pppoe_profiles_synced_at ON pppoe_profiles(synced_at);
CREATE INDEX IF NOT EXISTS idx_transactions_channel_created ON transactions(channel, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_used ON transactions(used);

CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_customers_profile ON customers(profile);
CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status);

-- Customer networking fields: keep legacy/customer-management queries schema-safe.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS remote_address VARCHAR(50);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS ip_pool VARCHAR(100);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS expiration_date DATE;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_status TEXT NOT NULL DEFAULT 'unpaid';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_paid_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS paid_until DATE;
CREATE INDEX IF NOT EXISTS idx_customers_expiration_date ON customers(expiration_date);

CREATE TABLE IF NOT EXISTS ip_pools (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  ranges TEXT NOT NULL,
  subnet TEXT,
  local_address TEXT,
  device_name TEXT NOT NULL,
  next_pool TEXT NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (device_name, name)
);

CREATE INDEX IF NOT EXISTS idx_ip_pools_device_name ON ip_pools(device_name);
ALTER TABLE ip_pools ADD COLUMN IF NOT EXISTS auto_assign_static_ip BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS packages (id BIGSERIAL PRIMARY KEY,plan_name VARCHAR(120) NOT NULL UNIQUE,pool_name VARCHAR(100) NOT NULL,profile_name VARCHAR(120) NOT NULL,rate_limit VARCHAR(100),price NUMERIC(12,2) NOT NULL CHECK(price>0),duration_months INTEGER NOT NULL DEFAULT 1 CHECK(duration_months>=1),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS idx_packages_pool_name ON packages(pool_name);
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_status_check;
ALTER TABLE customers ADD CONSTRAINT customers_status_check CHECK(status IN ('active','inactive','left','expired','suspended'));

ALTER TABLE packages ALTER COLUMN rate_limit DROP NOT NULL;

-- Plan & Packages: full MikroTik PPP profile fields and safe sync support.
ALTER TABLE packages ADD COLUMN IF NOT EXISTS local_address VARCHAR(255);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS remote_address VARCHAR(255);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS dns_server VARCHAR(255);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS change_tcp_mss VARCHAR(20) NOT NULL DEFAULT 'default';
ALTER TABLE packages ALTER COLUMN pool_name DROP NOT NULL;
ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_price_check;
ALTER TABLE packages ADD CONSTRAINT packages_price_check CHECK(price >= 0);
ALTER TABLE packages ALTER COLUMN rate_limit DROP NOT NULL;

-- 360-degree customer management hub fields.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_mac VARCHAR(32);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS static_ip VARCHAR(45);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS pop_id BIGINT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS alternative_phone VARCHAR(40);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS olt_pon_port VARCHAR(120);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS distribution_box VARCHAR(150);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS onu_serial VARCHAR(150);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fiber_drop_core VARCHAR(80);
CREATE INDEX IF NOT EXISTS idx_transactions_matched_username_created ON transactions(matched_username, created_at DESC);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS area_zone VARCHAR(150);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_disconnect_reason VARCHAR(255);
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_status_check;
ALTER TABLE customers ADD CONSTRAINT customers_status_check CHECK(status IN ('active','inactive','left','expired','suspended'));
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_channel_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_channel_check CHECK(channel IN ('bkash','nagad','rocket','upay','cash','sslcommerz','aamarpay'));
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
-- Hotspot verification claims a transaction before calling RouterOS; keep this state durable on ambiguous failures.
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check CHECK(status IN ('processed','PAID','processing'));
CREATE INDEX IF NOT EXISTS idx_customers_area_zone ON customers(area_zone);
CREATE INDEX IF NOT EXISTS idx_customers_username_lower ON customers(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_customers_onu_mac ON customers(LOWER(onu_mac)) WHERE onu_mac IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_router_mac ON customers(LOWER(router_mac)) WHERE router_mac IS NOT NULL;

CREATE TABLE IF NOT EXISTS rate_limits (
  key VARCHAR(255) PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_count INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at ON rate_limits(expires_at);

CREATE TABLE IF NOT EXISTS ipdr_session_logs (
  id BIGSERIAL PRIMARY KEY,
  service_type VARCHAR(20) NOT NULL CHECK (service_type IN ('pppoe', 'hotspot')),
  username VARCHAR(120) NOT NULL,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  router_device_id BIGINT REFERENCES router_devices(id) ON DELETE SET NULL,
  nas_ip VARCHAR(64),
  framed_ip VARCHAR(64),
  calling_station_id VARCHAR(64),
  router_session_id VARCHAR(100),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  rx_bytes BIGINT NOT NULL DEFAULT 0 CHECK (rx_bytes >= 0),
  tx_bytes BIGINT NOT NULL DEFAULT 0 CHECK (tx_bytes >= 0),
  total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ipdr_username_started ON ipdr_session_logs (LOWER(username), started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ipdr_framed_ip_started ON ipdr_session_logs (framed_ip, started_at DESC) WHERE framed_ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ipdr_calling_station_started ON ipdr_session_logs (calling_station_id, started_at DESC) WHERE calling_station_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ipdr_status_last_seen ON ipdr_session_logs (status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_ipdr_started_at ON ipdr_session_logs (started_at DESC);

CREATE TABLE IF NOT EXISTS router_config_backups (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  router_device_id BIGINT NOT NULL REFERENCES router_devices(id) ON DELETE CASCADE,
  router_name VARCHAR(160) NOT NULL,
  backup_type VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (backup_type IN ('scheduled', 'manual')),
  format VARCHAR(20) NOT NULL DEFAULT 'rsc',
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256_hash VARCHAR(64),
  encrypted_content TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'failed')),
  error_message TEXT,
  created_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_router_config_backups_device_created
  ON router_config_backups (router_device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_router_config_backups_tenant_id
  ON router_config_backups (tenant_id);

CREATE TABLE IF NOT EXISTS staff_cash_handovers (
  id BIGSERIAL PRIMARY KEY,
  staff_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
  staff_name VARCHAR(160) NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  handover_date DATE NOT NULL DEFAULT CURRENT_DATE,
  payment_method VARCHAR(20) NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'bank', 'mfs')),
  reference_note TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified')),
  verified_by VARCHAR(120),
  verified_at TIMESTAMPTZ,
  created_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_staff_cash_handovers_staff_date
  ON staff_cash_handovers (staff_user_id, handover_date DESC);
CREATE INDEX IF NOT EXISTS idx_staff_cash_handovers_status_created
  ON staff_cash_handovers (status, created_at DESC);

CREATE TABLE IF NOT EXISTS inventory_items (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  category VARCHAR(30) NOT NULL DEFAULT 'accessory' CHECK (category IN ('onu', 'router', 'splitter', 'cable', 'accessory')),
  sku_or_model VARCHAR(120),
  unit VARCHAR(20) NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'meters', 'boxes')),
  quantity_in_stock NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (quantity_in_stock >= 0),
  low_stock_threshold NUMERIC(12,2) NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
  unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inventory_items_category ON inventory_items (category);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  movement_type VARCHAR(30) NOT NULL CHECK (movement_type IN ('stock_in', 'assign_customer', 'issue_tech', 'return', 'damaged')),
  quantity NUMERIC(12,2) NOT NULL CHECK (quantity > 0),
  serial_or_mac VARCHAR(120),
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  technician_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
  ownership_type VARCHAR(30) NOT NULL DEFAULT 'internal' CHECK (ownership_type IN ('sold', 'company_asset', 'internal')),
  note TEXT,
  created_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_created ON inventory_movements (item_id, created_at DESC);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS referral_code VARCHAR(32);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS referred_by_customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_referral_code ON customers (UPPER(referral_code)) WHERE referral_code IS NOT NULL;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS referral_code_used VARCHAR(32);

CREATE TABLE IF NOT EXISTS customer_referrals (
  id BIGSERIAL PRIMARY KEY,
  referrer_customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  referred_customer_id BIGINT NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
  referral_code VARCHAR(32) NOT NULL,
  bonus_amount NUMERIC(12,2) NOT NULL DEFAULT 200 CHECK (bonus_amount >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'cancelled')),
  credited_transaction_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  credited_at TIMESTAMPTZ,
  CHECK (referrer_customer_id <> referred_customer_id)
);
CREATE INDEX IF NOT EXISTS idx_customer_referrals_referrer ON customer_referrals (referrer_customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pgw_checkout_sessions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  tran_id VARCHAR(100) NOT NULL UNIQUE,
  provider VARCHAR(32) NOT NULL CHECK (provider IN ('bkash_tokenized', 'sslcommerz', 'aamarpay')),
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('bill_payment', 'wallet_topup', 'hotspot_voucher')),
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  package_id VARCHAR(120),
  mac_address VARCHAR(80),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'BDT',
  status VARCHAR(20) NOT NULL DEFAULT 'initiated' CHECK (status IN ('initiated', 'pending', 'completed', 'failed', 'cancelled')),
  gateway_payment_id VARCHAR(160),
  gateway_trx_id VARCHAR(160),
  gateway_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  credited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_status_created ON pgw_checkout_sessions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_customer ON pgw_checkout_sessions (customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_tenant_id
  ON pgw_checkout_sessions (tenant_id);


-- Enterprise customer 360 audit trail.
CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  admin_id VARCHAR(100) NOT NULL DEFAULT 'admin',
  action VARCHAR(50) NOT NULL,
  details TEXT NOT NULL,
  ip_address VARCHAR(50),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_customer ON audit_logs(customer_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_customer_created ON audit_logs(customer_id, created_at DESC);

-- Prevent deleted customer usernames from being resurrected by RouterOS auto-sync.
CREATE TABLE IF NOT EXISTS customer_deletion_tombstones (
  username VARCHAR(100) PRIMARY KEY,
  customer_id BIGINT,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customer_deletion_tombstones_deleted_at
  ON customer_deletion_tombstones(deleted_at DESC);


-- Customer billing-cycle and migration-safe manual expiry override.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_cycle TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_duration_days INTEGER;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_expiry_override BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_billing_cycle_check;
ALTER TABLE customers ADD CONSTRAINT customers_billing_cycle_check CHECK (billing_cycle IN ('monthly','15_days','30_days','custom_days'));
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_billing_duration_days_check;
ALTER TABLE customers ADD CONSTRAINT customers_billing_duration_days_check CHECK (billing_duration_days IS NULL OR billing_duration_days BETWEEN 1 AND 3650);


-- Customer usage records: daily deltas collected from MikroTik PPPoE interface counters.
CREATE TABLE IF NOT EXISTS customer_usage_daily (
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  download_bytes BIGINT NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
  upload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (customer_id, usage_date)
);
CREATE INDEX IF NOT EXISTS idx_customer_usage_daily_date ON customer_usage_daily(usage_date DESC);
CREATE TABLE IF NOT EXISTS customer_usage_counters (
  customer_id BIGINT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  username VARCHAR(100) NOT NULL,
  interface_name VARCHAR(150),
  download_bytes BIGINT NOT NULL DEFAULT 0,
  upload_bytes BIGINT NOT NULL DEFAULT 0,
  session_id VARCHAR(80),
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Hotspot usage records: daily deltas collected from MikroTik /ip/hotspot/user and /ip/hotspot/active counters.
CREATE TABLE IF NOT EXISTS hotspot_usage_daily (
  voucher_id BIGINT NOT NULL REFERENCES hotspot_vouchers(id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  download_bytes BIGINT NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
  upload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (voucher_id, usage_date)
);
CREATE INDEX IF NOT EXISTS idx_hotspot_usage_daily_date ON hotspot_usage_daily(usage_date DESC);
CREATE TABLE IF NOT EXISTS hotspot_usage_counters (
  voucher_id BIGINT PRIMARY KEY REFERENCES hotspot_vouchers(id) ON DELETE CASCADE,
  username VARCHAR(100) NOT NULL,
  download_bytes BIGINT NOT NULL DEFAULT 0,
  upload_bytes BIGINT NOT NULL DEFAULT 0,
  active_session_id VARCHAR(80),
  active_download_bytes BIGINT NOT NULL DEFAULT 0,
  active_upload_bytes BIGINT NOT NULL DEFAULT 0,
  uptime VARCHAR(80),
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Multi-tenant MikroTik CHR SSTP VPN Hub & Port Forwarding.
CREATE TABLE IF NOT EXISTS vpn_chr_config (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL DEFAULT 'Primary CHR Hub',
  public_host VARCHAR(255),
  api_port INTEGER NOT NULL DEFAULT 8728 CHECK (api_port BETWEEN 1 AND 65535),
  api_username VARCHAR(120),
  encrypted_api_password TEXT,
  use_tls BOOLEAN NOT NULL DEFAULT FALSE,
  sstp_port INTEGER NOT NULL DEFAULT 443 CHECK (sstp_port BETWEEN 1 AND 65535),
  ip_pool_name VARCHAR(100) NOT NULL DEFAULT 'vpn-sstp-pool',
  ip_pool_cidr VARCHAR(64) NOT NULL DEFAULT '10.99.0.0/24',
  pool_start_ip VARCHAR(45) NOT NULL DEFAULT '10.99.0.10',
  pool_end_ip VARCHAR(45) NOT NULL DEFAULT '10.99.0.250',
  local_address VARCHAR(45) NOT NULL DEFAULT '10.99.0.1',
  ppp_profile_name VARCHAR(100) NOT NULL DEFAULT 'vpn-sstp-profile',
  certificate_name VARCHAR(120) NOT NULL DEFAULT 'sstp-server-cert',
  port_forward_start INTEGER NOT NULL DEFAULT 10000 CHECK (port_forward_start BETWEEN 1024 AND 65000),
  status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
    CHECK (status IN ('not_configured', 'pending_chr', 'ready', 'connected', 'error')),
  last_checked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vpn_clients (
  id BIGSERIAL PRIMARY KEY,
  chr_config_id BIGINT NOT NULL REFERENCES vpn_chr_config(id) ON DELETE CASCADE,
  tenant_id BIGINT,
  reseller_id BIGINT,
  label VARCHAR(160) NOT NULL,
  sstp_username VARCHAR(100) NOT NULL,
  encrypted_sstp_password TEXT NOT NULL,
  static_ip VARCHAR(45) NOT NULL,
  validity_days INTEGER NOT NULL DEFAULT 30 CHECK (validity_days BETWEEN 1 AND 3650),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  auto_suspend BOOLEAN NOT NULL DEFAULT TRUE,
  status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
    CHECK (status IN ('pending_chr', 'provisioned', 'online', 'offline', 'expired', 'suspended')),
  chr_secret_id VARCHAR(80),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chr_config_id, sstp_username),
  UNIQUE (chr_config_id, static_ip)
);
CREATE INDEX IF NOT EXISTS idx_vpn_clients_chr_status ON vpn_clients(chr_config_id, status);
CREATE INDEX IF NOT EXISTS idx_vpn_clients_expires_at ON vpn_clients(expires_at) WHERE auto_suspend = TRUE;

CREATE TABLE IF NOT EXISTS vpn_port_forwards (
  id BIGSERIAL PRIMARY KEY,
  chr_config_id BIGINT NOT NULL REFERENCES vpn_chr_config(id) ON DELETE CASCADE,
  vpn_client_id BIGINT NOT NULL REFERENCES vpn_clients(id) ON DELETE CASCADE,
  purpose VARCHAR(30) NOT NULL DEFAULT 'custom'
    CHECK (purpose IN ('api', 'olt', 'winbox', 'custom')),
  public_port INTEGER NOT NULL CHECK (public_port BETWEEN 1 AND 65535),
  target_ip VARCHAR(45) NOT NULL,
  target_port INTEGER NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
  protocol VARCHAR(10) NOT NULL DEFAULT 'tcp' CHECK (protocol IN ('tcp', 'udp')),
  comment VARCHAR(255),
  chr_nat_rule_id VARCHAR(80),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
    CHECK (status IN ('pending_chr', 'provisioned', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chr_config_id, public_port, protocol)
);
CREATE INDEX IF NOT EXISTS idx_vpn_port_forwards_client ON vpn_port_forwards(vpn_client_id);
-- BEGIN hybrid VPN migration
-- Backfill existing rows as CHR in the same transaction before changing the default.
ALTER TABLE vpn_clients
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'chr',
  ADD COLUMN IF NOT EXISTS protocol text NOT NULL DEFAULT 'sstp',
  ADD COLUMN IF NOT EXISTS wg_public_key text,
  ADD COLUMN IF NOT EXISTS virtual_olt_ip inet,
  ADD COLUMN IF NOT EXISTS real_olt_ip inet,
  ADD COLUMN IF NOT EXISTS sync_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS delete_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sync_failed boolean NOT NULL DEFAULT false,
  ALTER COLUMN chr_config_id DROP NOT NULL,
  ALTER COLUMN encrypted_sstp_password DROP NOT NULL;
ALTER TABLE vpn_clients ALTER COLUMN provider SET DEFAULT 'linux_hybrid';
ALTER TABLE vpn_port_forwards ALTER COLUMN chr_config_id DROP NOT NULL;
DO $vpn$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vpn_clients'::regclass AND conname='vpn_client_provider_check') THEN
  ALTER TABLE vpn_clients ADD CONSTRAINT vpn_client_provider_check CHECK (
    (provider='chr' AND chr_config_id IS NOT NULL AND protocol='sstp' AND encrypted_sstp_password IS NOT NULL)
    OR (provider='linux_hybrid' AND chr_config_id IS NULL AND tenant_id IS NOT NULL
        AND static_ip::inet << inet '10.190.0.0/16' AND static_ip=host(static_ip::inet)
        AND static_ip NOT IN ('10.190.0.0','10.190.0.1','10.190.0.11','10.190.255.255')
        AND ((protocol='sstp' AND encrypted_sstp_password IS NOT NULL AND wg_public_key IS NULL)
          OR (protocol='wireguard' AND wg_public_key IS NOT NULL AND encrypted_sstp_password IS NULL))
        AND (virtual_olt_ip IS NULL)=(real_olt_ip IS NULL))
  );
 END IF;
END $vpn$;
CREATE UNIQUE INDEX IF NOT EXISTS vpn_linux_ip ON vpn_clients(static_ip) WHERE provider='linux_hybrid';
CREATE UNIQUE INDEX IF NOT EXISTS vpn_linux_user ON vpn_clients(lower(sstp_username)) WHERE provider='linux_hybrid';
CREATE UNIQUE INDEX IF NOT EXISTS vpn_linux_key ON vpn_clients(wg_public_key) WHERE wg_public_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS vpn_linux_olt ON vpn_clients(virtual_olt_ip) WHERE virtual_olt_ip IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS vpn_linux_port ON vpn_port_forwards(public_port,protocol) WHERE chr_config_id IS NULL;
-- END hybrid VPN migration


-- Reporting suite: expense tracking.
CREATE TABLE IF NOT EXISTS expenses (
  id BIGSERIAL PRIMARY KEY,
  title VARCHAR(160) NOT NULL,
  category VARCHAR(80) NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  date DATE NOT NULL,
  notes TEXT,
  created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_category_date ON expenses(category,date DESC);


-- HR records are isolated from customer subscriptions, billing, and payment ledgers.
CREATE TABLE IF NOT EXISTS hr_departments (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(500),
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_departments_name_ci ON hr_departments (LOWER(name));
CREATE INDEX IF NOT EXISTS idx_hr_departments_status_name ON hr_departments(status, name);

CREATE TABLE IF NOT EXISTS hr_employees (
  id BIGSERIAL PRIMARY KEY,
  employee_code VARCHAR(40),
  full_name VARCHAR(160) NOT NULL,
  phone VARCHAR(40),
  email VARCHAR(254),
  department_id BIGINT REFERENCES hr_departments(id) ON DELETE SET NULL,
  designation VARCHAR(120),
  joining_date DATE,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  notes VARCHAR(2000),
  created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_employees_code ON hr_employees (LOWER(employee_code)) WHERE employee_code IS NOT NULL AND employee_code <> '';
CREATE INDEX IF NOT EXISTS idx_hr_employees_department_status ON hr_employees(department_id,status);
CREATE INDEX IF NOT EXISTS idx_hr_employees_created_at ON hr_employees(created_at DESC);
ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS is_technician BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_hr_employees_tenant_tech ON hr_employees(tenant_id,is_technician);

-- Isolated staff/admin identities for role-based access; does not modify customer or billing tables.
CREATE TABLE IF NOT EXISTS admin_users (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(60) NOT NULL,
  email VARCHAR(254) NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('super_admin','tenant_admin','admin','staff')),
  is_first_login BOOLEAN NOT NULL DEFAULT TRUE,
  otp_code_hash CHAR(64),
  otp_expires_at TIMESTAMPTZ,
  otp_attempts INTEGER NOT NULL DEFAULT 0 CHECK (otp_attempts BETWEEN 0 AND 5),
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_username_ci ON admin_users (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_email_ci ON admin_users (lower(email));
CREATE INDEX IF NOT EXISTS idx_admin_users_role_status ON admin_users(role,status);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
  actor_username VARCHAR(100) NOT NULL,
  actor_role VARCHAR(20) NOT NULL,
  action VARCHAR(100) NOT NULL,
  target_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);



-- Support ticket assignments are separate from customer and billing data.
CREATE TABLE IF NOT EXISTS support_tickets (
  id BIGSERIAL PRIMARY KEY,
  title VARCHAR(180) NOT NULL,
  description TEXT NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT 'general' CHECK (category IN ('general','software','website','red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other')),
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  priority VARCHAR(20) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  customer_username VARCHAR(100),
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  admin_note TEXT,
  assigned_to_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
  created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Safe upgrade for databases where support_tickets already existed before category-based views.
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS category VARCHAR(40) NOT NULL DEFAULT 'general' CHECK (category IN ('general','software','website'));
-- Customer-facing tickets: link to the customer row + an admin resolution note.
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS admin_note TEXT;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS assigned_staff_name VARCHAR(160);
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS dispatch_status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending', 'assigned', 'on_the_way', 'completed'));
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS completion_note TEXT;
-- Widen the category CHECK to the customer-facing categories (idempotent).
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'support_tickets'::regclass
      AND c.contype = 'c'
      AND a.attname = 'category'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%red_light_los%'
  LOOP
    EXECUTE 'ALTER TABLE support_tickets DROP CONSTRAINT ' || quote_ident(r.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'support_tickets'::regclass
      AND conname = 'support_tickets_category_check'
      AND pg_get_constraintdef(oid) LIKE '%red_light_los%'
  ) THEN
    ALTER TABLE support_tickets ADD CONSTRAINT support_tickets_category_check
      CHECK (category IN ('general','software','website','red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_support_tickets_category_status ON support_tickets(category,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_assigned_status ON support_tickets(assigned_to_user_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_customer_created ON support_tickets(customer_id, created_at DESC);

-- Package change requests (manual admin approval ONLY). Submitting one
-- never changes the customer's package, profile, monthly bill, or
-- MikroTik state; an admin approves it (running the existing
-- package-change sequence) or rejects it with a reason.
CREATE TABLE IF NOT EXISTS package_change_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  current_package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  requested_package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  note TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  admin_note TEXT,
  reviewed_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
-- One pending package change request per customer (DB-level duplicate prevention).
CREATE UNIQUE INDEX IF NOT EXISTS idx_package_change_requests_pending_unique
  ON package_change_requests(customer_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_package_change_requests_customer_created
  ON package_change_requests(customer_id, created_at DESC);

-- MAC reset / router change requests (Self-Care, WhatsApp OTP verified).
-- An admin approve clears the locked caller-id / MAC lock with the
-- existing MAC-unlock sequence; a reject records the reason.
CREATE TABLE IF NOT EXISTS mac_reset_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  note TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  admin_note TEXT,
  reviewed_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
-- One pending MAC reset request per customer (same duplicate prevention).
CREATE UNIQUE INDEX IF NOT EXISTS idx_mac_reset_requests_pending_unique
  ON mac_reset_requests(customer_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_mac_reset_requests_customer_created
  ON mac_reset_requests(customer_id, created_at DESC);

-- New Connection Request leads (public /new-connection form).
-- Idempotent: safe to re-run on an existing database.
CREATE TABLE IF NOT EXISTS connection_requests (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  address TEXT NOT NULL,
  area VARCHAR(150) NOT NULL,
  package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  package_name VARCHAR(120) NOT NULL,
  package_speed VARCHAR(100),
  package_price NUMERIC(12,2),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','contacted','installed','cancelled')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_connection_requests_status_created ON connection_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_connection_requests_phone ON connection_requests(phone);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS assigned_to_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS assigned_staff_name VARCHAR(160);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS dispatch_status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (dispatch_status IN ('pending', 'assigned', 'on_the_way', 'completed'));
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS completion_note TEXT;


-- Email invitations are separate from accounts until OTP verification and password setup succeed.
CREATE TABLE IF NOT EXISTS admin_invitations (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(60),
  email VARCHAR(254) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('super_admin','tenant_admin','admin','staff')),
  target_user_id BIGINT REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash CHAR(64) UNIQUE,
  otp_code_hash CHAR(64),
  otp_expires_at TIMESTAMPTZ,
  otp_attempts INTEGER NOT NULL DEFAULT 0 CHECK (otp_attempts BETWEEN 0 AND 5),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','cancelled','expired','failed')),
  created_by VARCHAR(100) NOT NULL DEFAULT 'owner',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_invitations_status_created ON admin_invitations(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_invitations_pending_username_ci ON admin_invitations(lower(username)) WHERE status='pending';
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_invitations_pending_email_ci ON admin_invitations(lower(email)) WHERE status='pending';
-- Invitation usernames are chosen only during acceptance; older deployments may have NOT NULL.
ALTER TABLE admin_invitations ALTER COLUMN username DROP NOT NULL;


-- Extensible inventory for network infrastructure. Credentials are intentionally not stored here.
CREATE TABLE IF NOT EXISTS network_devices (
  id BIGSERIAL PRIMARY KEY,
  device_type VARCHAR(24) NOT NULL CHECK (device_type IN ('mikrotik','olt','onu','ont','access_point','cpe','other')),
  name VARCHAR(120) NOT NULL,
  vendor VARCHAR(120),
  model VARCHAR(120),
  management_ip INET,
  mac_address MACADDR,
  serial_number VARCHAR(160),
  location VARCHAR(240),
  parent_device_id BIGINT REFERENCES network_devices(id) ON DELETE SET NULL,
  router_id BIGINT,
  pop_id BIGINT NULL,
  zone_id INTEGER,
  notes TEXT,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_network_devices_type_name ON network_devices(device_type, lower(name));
CREATE INDEX IF NOT EXISTS idx_network_devices_management_ip ON network_devices(management_ip);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS pop_id BIGINT NULL;
CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_router ON network_devices(tenant_id, router_id);
CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_pop ON network_devices(tenant_id, pop_id);


-- Optional OLT management endpoint credentials; passwords are encrypted by the application.
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS management_port INTEGER CHECK (management_port IS NULL OR management_port BETWEEN 1 AND 65535);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS management_username VARCHAR(160);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS encrypted_management_password TEXT;

-- OLT multi-vendor management + auto-match + Customer 360 live telemetry
-- (2026-12-07). Mirrors migrations/20261207_olt_multivendor_automatch.sql.
-- This intentionally does NOT recreate the retired olt_telemetry table.
CREATE TABLE IF NOT EXISTS olt_onu_inventory (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  olt_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  onu_id VARCHAR(160) NOT NULL,
  pon_port VARCHAR(100),
  onu_mac MACADDR,
  onu_serial VARCHAR(150),
  status VARCHAR(20) NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('online', 'offline', 'los', 'power_off', 'unknown')),
  rx_power_dbm NUMERIC(6,2),
  tx_power_dbm NUMERIC(6,2),
  learned_macs JSONB NOT NULL DEFAULT '[]'::jsonb,
  observed_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (olt_device_id, onu_id)
);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_device_observed
  ON olt_onu_inventory (olt_device_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_onu_mac
  ON olt_onu_inventory (onu_mac);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_device_pon
  ON olt_onu_inventory (olt_device_id, pon_port);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_tenant_id
  ON olt_onu_inventory (tenant_id);
-- When RX/TX power and the downstream learned MACs were last actually
-- measured. SNMP pushes that carry no power (V-SOL V1600D4 answers RX for
-- only a few ONUs) must not wipe a recent Web UI OPM Diag reading.
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS optical_observed_at TIMESTAMPTZ;
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS learned_macs_observed_at TIMESTAMPTZ;
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS splitter_label VARCHAR(120);
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS offline_reason VARCHAR(32);
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS vlan_id INTEGER;

CREATE TABLE IF NOT EXISTS olt_onu_signal_history (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  onu_id VARCHAR(160) NOT NULL,
  rx_dbm NUMERIC(6,2),
  tx_dbm NUMERIC(6,2),
  status VARCHAR(24) NOT NULL DEFAULT 'unknown',
  offline_reason VARCHAR(32),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_olt_signal_history_lookup
  ON olt_onu_signal_history (tenant_id, device_id, onu_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS olt_outage_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  olt_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  scope_type VARCHAR(20) NOT NULL CHECK (scope_type IN ('pon', 'splitter')),
  scope_key VARCHAR(160) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  offline_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 0,
  affected_customers_summary TEXT,
  last_alerted_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_olt_outage_events_active
  ON olt_outage_events (olt_device_id, scope_type, scope_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_olt_outage_events_created
  ON olt_outage_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_olt_outage_events_tenant_id
  ON olt_outage_events (tenant_id);

ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS connection_mode VARCHAR(20) NOT NULL DEFAULT 'direct'
  CHECK (connection_mode IN ('direct', 'via_mikrotik'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS protocol VARCHAR(20) NOT NULL DEFAULT 'snmp'
  CHECK (protocol IN ('snmp', 'telnet', 'ssh', 'web-https', 'web-http'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_version VARCHAR(10) NOT NULL DEFAULT 'v2c'
  CHECK (snmp_version IN ('v2c', 'v3'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_port INTEGER
  CHECK (snmp_port IS NULL OR snmp_port BETWEEN 1 AND 65535);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_community_encrypted TEXT;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS technology VARCHAR(10)
  CHECK (technology IN ('epon', 'gpon'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS oid_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_at TIMESTAMPTZ;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(40);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_message TEXT;


-- Universal network mapping foundation: append-only observations and explicit relationships.
-- Additive only: existing customer, billing, and device records are not rewritten.
CREATE TABLE IF NOT EXISTS network_discovery_sources (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  source_key VARCHAR(120) NOT NULL,
  protocol VARCHAR(40) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_attempt_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_status VARCHAR(24) NOT NULL DEFAULT 'not_configured'
    CHECK (last_status IN ('not_configured','pending','connected','partial','failed','disabled')),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(device_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_network_discovery_sources_enabled
  ON network_discovery_sources(enabled, protocol);
CREATE INDEX IF NOT EXISTS idx_network_discovery_sources_tenant_id
  ON network_discovery_sources (tenant_id);

CREATE TABLE IF NOT EXISTS network_discovery_runs (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  source_id BIGINT REFERENCES network_discovery_sources(id) ON DELETE SET NULL,
  device_id BIGINT REFERENCES network_devices(id) ON DELETE SET NULL,
  run_type VARCHAR(40) NOT NULL DEFAULT 'scheduled',
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','succeeded','partial','failed','cancelled')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  discovered_count INTEGER NOT NULL DEFAULT 0 CHECK (discovered_count >= 0),
  matched_count INTEGER NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
  unmatched_count INTEGER NOT NULL DEFAULT 0 CHECK (unmatched_count >= 0),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_network_discovery_runs_device_started
  ON network_discovery_runs(device_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_discovery_runs_tenant_id
  ON network_discovery_runs (tenant_id);

-- Observations preserve their source and evidence; ambiguous identities remain unmatched.
CREATE TABLE IF NOT EXISTS network_observations (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  discovery_run_id BIGINT REFERENCES network_discovery_runs(id) ON DELETE SET NULL,
  source_device_id BIGINT REFERENCES network_devices(id) ON DELETE SET NULL,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  observation_type VARCHAR(48) NOT NULL,
  identity_type VARCHAR(48),
  identity_value VARCHAR(255),
  observed_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  match_status VARCHAR(24) NOT NULL DEFAULT 'unmatched'
    CHECK (match_status IN ('matched','unmatched','ambiguous','unverified')),
  match_confidence NUMERIC(5,4) CHECK (match_confidence IS NULL OR (match_confidence >= 0 AND match_confidence <= 1)),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_network_observations_customer_recent
  ON network_observations(customer_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_observations_identity_recent
  ON network_observations(identity_type, lower(identity_value), observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_observations_unmatched_recent
  ON network_observations(match_status, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_observations_tenant_id
  ON network_observations (tenant_id);

-- Explicit topology edges allow ONU->PON->OLT and router/session links without conflating MAC types.
CREATE TABLE IF NOT EXISTS network_topology_links (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  from_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  to_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  relationship VARCHAR(48) NOT NULL,
  source_observation_id BIGINT REFERENCES network_observations(id) ON DELETE SET NULL,
  match_status VARCHAR(24) NOT NULL DEFAULT 'unverified'
    CHECK (match_status IN ('verified','unverified','stale','disputed')),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(from_device_id, to_device_id, relationship)
);
CREATE INDEX IF NOT EXISTS idx_network_topology_links_from ON network_topology_links(from_device_id);
CREATE INDEX IF NOT EXISTS idx_network_topology_links_to ON network_topology_links(to_device_id);
CREATE INDEX IF NOT EXISTS idx_network_topology_links_tenant_id
  ON network_topology_links (tenant_id);



-- Automated ONU optical telemetry cache. Values are written only by a verified OLT collector.
-- NULL means the OLT has not supplied a valid reading; no manual input is used.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS onu_rx_power_dbm NUMERIC(6,2)
  CHECK (onu_rx_power_dbm IS NULL OR (onu_rx_power_dbm >= -50 AND onu_rx_power_dbm <= 10));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS onu_rx_power_observed_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS onu_rx_power_source_device_id BIGINT
  REFERENCES network_devices(id) ON DELETE SET NULL;


-- Legacy OLT telemetry schema upgrades are retired; do not recreate or query this table at startup.

-- Dedicated RouterOS connection records for MikroTik Management > Add Device.
-- Separate from network_devices inventory and completely independent of customer/billing tables.
CREATE TABLE IF NOT EXISTS router_devices (
  id BIGSERIAL PRIMARY KEY,
  router_name VARCHAR(120) NOT NULL,
  host VARCHAR(253) NOT NULL,
  api_type VARCHAR(20) NOT NULL CHECK (api_type IN ('native_api','rest_api')),
  api_port INTEGER NOT NULL CHECK (api_port BETWEEN 1 AND 65535),
  username VARCHAR(160) NOT NULL,
  password_encrypted TEXT NOT NULL,
  use_ssl BOOLEAN NOT NULL DEFAULT FALSE,
  timeout_ms INTEGER NOT NULL DEFAULT 8000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(20) NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','auth_failed')),
  last_synced TIMESTAMPTZ,
  board_model VARCHAR(160),
  ros_version VARCHAR(120),
  cpu_load SMALLINT CHECK (cpu_load IS NULL OR cpu_load BETWEEN 0 AND 100),
  identity VARCHAR(160),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS resource_cache_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS resource_cached_at TIMESTAMPTZ NULL;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS telemetry_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS telemetry_cached_at TIMESTAMPTZ NULL;
CREATE INDEX IF NOT EXISTS idx_router_devices_status ON router_devices(status);
CREATE INDEX IF NOT EXISTS idx_router_devices_host ON router_devices(lower(host));
CREATE INDEX IF NOT EXISTS idx_router_devices_active_native ON router_devices(id) WHERE is_active=TRUE AND api_type='native_api';
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
DROP INDEX IF EXISTS uq_router_devices_name;
DROP INDEX IF EXISTS uq_router_devices_host_api;
CREATE UNIQUE INDEX IF NOT EXISTS uq_router_devices_tenant_name ON router_devices(tenant_id, lower(router_name));
CREATE UNIQUE INDEX IF NOT EXISTS uq_router_devices_tenant_host_api ON router_devices(tenant_id, lower(host), api_type);


-- Baileys auth credentials and Signal keys must survive ephemeral Render restarts.
-- Per-tenant WhatsApp: every tenant owns its own rows. The primary key is
-- (tenant_id, key) so tenant 2's "creds" never collides with tenant 1's.
CREATE TABLE IF NOT EXISTS whatsapp_sessions (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  key VARCHAR(255) NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, key)
);
-- Upgrade existing installations that still have the old single-tenant
-- shape (key VARCHAR PRIMARY KEY, no tenant_id).
ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
DO $faz_wa_sessions_pk$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'whatsapp_sessions'::regclass
      AND contype = 'p'
      AND pg_get_constraintdef(oid) NOT LIKE '%tenant_id%'
  ) THEN
    ALTER TABLE whatsapp_sessions DROP CONSTRAINT whatsapp_sessions_pkey;
    ALTER TABLE whatsapp_sessions ADD PRIMARY KEY (tenant_id, key);
  END IF;
END;
$faz_wa_sessions_pk$;
CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_tenant ON whatsapp_sessions (tenant_id);

-- Per-tenant WhatsApp connection diagnostics: every connect/disconnect lands
-- here with the tenant it belongs to, so "why did it disconnect" stays
-- answerable per workspace. (The service also creates this table
-- defensively; this is the canonical definition.)
CREATE TABLE IF NOT EXISTS whatsapp_connection_events (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  event TEXT NOT NULL,
  reason TEXT,
  status_code INTEGER,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE whatsapp_connection_events ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_whatsapp_connection_events_tenant ON whatsapp_connection_events (tenant_id, created_at DESC);

-- Per-tenant Baileys socket lease: exactly one application instance may hold
-- a live socket per tenant. The primary key is (tenant_id, lock_key) so
-- each tenant's lease is independent. (The service also creates this table
-- defensively; this is the canonical definition.)
CREATE TABLE IF NOT EXISTS whatsapp_socket_lease (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  lock_key BIGINT NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_token TEXT,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, lock_key)
);
-- Upgrade existing installations that still have the old single-tenant
-- shape (lock_key BIGINT PRIMARY KEY, no tenant_id).
ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS owner_token TEXT;
DO $faz_wa_lease_pk$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'whatsapp_socket_lease'::regclass
      AND contype = 'p'
      AND pg_get_constraintdef(oid) NOT LIKE '%tenant_id%'
  ) THEN
    ALTER TABLE whatsapp_socket_lease DROP CONSTRAINT whatsapp_socket_lease_pkey;
    ALTER TABLE whatsapp_socket_lease ADD PRIMARY KEY (tenant_id, lock_key);
  END IF;
END;
$faz_wa_lease_pk$;
CREATE INDEX IF NOT EXISTS idx_whatsapp_socket_lease_tenant ON whatsapp_socket_lease (tenant_id);

-- Supavisor-safe cross-instance background job leases (TTL-backed atomic rows;
-- never session-level advisory locks which orphan on transaction poolers).
CREATE TABLE IF NOT EXISTS job_leases (
  lock_key BIGINT PRIMARY KEY,
  job_name TEXT,
  owner_pid INTEGER NOT NULL,
  owner_token TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS job_name TEXT;


-- Custom channel-specific notification templates. Empty/inactive rows do not override defaults.
CREATE TABLE IF NOT EXISTS notification_templates (
  id BIGSERIAL PRIMARY KEY,
  event_key VARCHAR(80) NOT NULL,
  channel VARCHAR(20) NOT NULL CHECK (channel IN ('whatsapp','sms','email')),
  template_body TEXT NOT NULL,
  email_subject TEXT,
  email_body TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(event_key, channel)
);
-- Upgrade existing installations as well as creating fresh schemas.
ALTER TABLE notification_templates ADD COLUMN IF NOT EXISTS email_subject TEXT;
ALTER TABLE notification_templates ADD COLUMN IF NOT EXISTS email_body TEXT;
DO $faz_email_template_channel$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'notification_templates'::regclass
      AND conname = 'notification_templates_channel_check'
      AND pg_get_constraintdef(oid) NOT LIKE '%email%'
  ) THEN
    ALTER TABLE notification_templates DROP CONSTRAINT notification_templates_channel_check;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'notification_templates'::regclass
      AND conname = 'notification_templates_channel_check'
  ) THEN
    ALTER TABLE notification_templates
      ADD CONSTRAINT notification_templates_channel_check
      CHECK (channel IN ('whatsapp','sms','email'));
  END IF;
END;
$faz_email_template_channel$;
CREATE INDEX IF NOT EXISTS idx_notification_templates_active
  ON notification_templates(event_key, channel) WHERE is_active = TRUE;

-- Durable broadcast jobs and per-recipient delivery records support progress, audit, and restart recovery.
CREATE TABLE IF NOT EXISTS broadcast_logs (
  id BIGSERIAL PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  channel VARCHAR(40) NOT NULL,
  audience VARCHAR(40) NOT NULL,
  message TEXT NOT NULL,
  total_recipients INTEGER NOT NULL DEFAULT 0 CHECK (total_recipients >= 0),
  success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','failed','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  worker_token TEXT,
  worker_lease_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE broadcast_logs ADD COLUMN IF NOT EXISTS worker_token TEXT;
ALTER TABLE broadcast_logs ADD COLUMN IF NOT EXISTS worker_lease_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_broadcast_logs_created_at ON broadcast_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS broadcast_recipients (
  id BIGSERIAL PRIMARY KEY,
  broadcast_id BIGINT NOT NULL REFERENCES broadcast_logs(id) ON DELETE CASCADE,
  user_type VARCHAR(20) NOT NULL,
  recipient_name VARCHAR(200),
  username VARCHAR(120),
  phone VARCHAR(24) NOT NULL,
  package_name VARCHAR(160),
  expiry_date VARCHAR(40),
  amount NUMERIC(12,2),
  status VARCHAR(20) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','sending','sent','failed')),
  results JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(broadcast_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_queue
  ON broadcast_recipients(broadcast_id, status, id);

-- SMTP is the canonical email provider; legacy Apps Script settings are retained only for backward-compatible stored data.
INSERT INTO app_settings(key,value) VALUES
 ('email_provider_mode','smtp'),
 ('email_apps_script_url',''),
 ('email_apps_script_token','')
ON CONFLICT(key) DO NOTHING;

ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS mac_lock BOOLEAN NOT NULL DEFAULT TRUE;
-- Keep deployed Hotspot voucher identity columns compatible with MACs, synthetic usernames, and customer names.
ALTER TABLE hotspot_vouchers
  ALTER COLUMN username TYPE VARCHAR(160),
  ALTER COLUMN password TYPE VARCHAR(160),
  ALTER COLUMN mac_address TYPE VARCHAR(32),
  ALTER COLUMN status TYPE VARCHAR(32),
  ALTER COLUMN cleanup_status TYPE VARCHAR(32);
DO $faz_hotspot_voucher_customer_name_length$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'hotspot_vouchers'
      AND column_name = 'customer_name'
  ) THEN
    ALTER TABLE hotspot_vouchers ALTER COLUMN customer_name TYPE VARCHAR(200);
  END IF;
END;
$faz_hotspot_voucher_customer_name_length$;


-- Captive portal branding and login-method settings.
CREATE TABLE IF NOT EXISTS hotspot_portal_settings (id SERIAL PRIMARY KEY,display_mode VARCHAR(32) NOT NULL DEFAULT 'default',banner_url VARCHAR(500),custom_html TEXT,notice_text TEXT,brand_title VARCHAR(120) NOT NULL DEFAULT 'FAZ NETWORK',brand_subtitle VARCHAR(255) NOT NULL DEFAULT 'স্বয়ংক্রিয় হাই-স্পিড হটস্পট জোন',helpline_number VARCHAR(32) NOT NULL DEFAULT '01339932887',redirect_url VARCHAR(500),enable_online_payment BOOLEAN NOT NULL DEFAULT true,enable_voucher_pin BOOLEAN NOT NULL DEFAULT true,enable_qr_scan BOOLEAN NOT NULL DEFAULT true,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),CONSTRAINT hotspot_portal_settings_display_mode_check CHECK(display_mode IN ('default','banner','custom_code')));
ALTER TABLE hotspot_portal_settings ADD COLUMN IF NOT EXISTS portal_logo_url VARCHAR(500);
ALTER TABLE hotspot_portal_settings ADD COLUMN IF NOT EXISTS mobile_banner_url VARCHAR(500);
ALTER TABLE hotspot_portal_settings ADD COLUMN IF NOT EXISTS default_user_profile VARCHAR(128) NOT NULL DEFAULT '';
INSERT INTO hotspot_portal_settings(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('hotspot_portal_settings','id'),GREATEST((SELECT COALESCE(MAX(id),1) FROM hotspot_portal_settings),1));


-- Hotspot sale-origin audit metadata. Historical sales stay on transactions even when
-- an expired subscriber/voucher row is hard-deleted after successful router cleanup.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS sale_type VARCHAR(24);
UPDATE transactions
SET sale_type = CASE
  WHEN claim_flow IN ('hotspot','manual_hotspot') THEN 'online_mfs'
  WHEN channel = 'cash' THEN 'scratch_card'
  WHEN claim_flow = 'pppoe' THEN 'online_mfs'
  ELSE 'other'
END
WHERE sale_type IS NULL OR BTRIM(sale_type) = '';
ALTER TABLE transactions ALTER COLUMN sale_type SET DEFAULT 'other';
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_sale_type_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_sale_type_check
  CHECK (sale_type IN ('online_mfs','scratch_card','manual','other'));
CREATE INDEX IF NOT EXISTS idx_transactions_sales_type_created
  ON transactions(sale_type, created_at DESC) WHERE status IN ('processed','PAID');

ALTER TABLE hotspot_voucher_payments ADD COLUMN IF NOT EXISTS profile VARCHAR(100);
ALTER TABLE hotspot_voucher_payments ADD COLUMN IF NOT EXISTS sale_type VARCHAR(24);
UPDATE hotspot_voucher_payments hp
SET profile = COALESCE(hp.profile, (SELECT v.profile FROM hotspot_vouchers v WHERE v.id=hp.voucher_id)),
    sale_type = COALESCE(hp.sale_type, (SELECT t.sale_type FROM transactions t WHERE t.id=hp.transaction_id), 'other')
WHERE hp.profile IS NULL OR hp.sale_type IS NULL;
UPDATE hotspot_voucher_payments SET sale_type='other' WHERE sale_type IS NULL;
ALTER TABLE hotspot_voucher_payments ALTER COLUMN sale_type SET DEFAULT 'other';
ALTER TABLE hotspot_voucher_payments DROP CONSTRAINT IF EXISTS hotspot_voucher_payments_sale_type_check;
ALTER TABLE hotspot_voucher_payments ADD CONSTRAINT hotspot_voucher_payments_sale_type_check
  CHECK (sale_type IN ('online_mfs','scratch_card','manual','other'));
CREATE INDEX IF NOT EXISTS idx_hotspot_voucher_payments_sales_type_created
  ON hotspot_voucher_payments(sale_type, created_at DESC);


-- Explicitly distinguish admin-created direct subscribers from legacy/scratch vouchers.
-- Existing rows remain 'legacy' to avoid falsely reclassifying historical voucher inventory.
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS subscriber_type VARCHAR(24) NOT NULL DEFAULT 'legacy';
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS batch_id VARCHAR(36);
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_batch_status ON hotspot_vouchers(batch_id,status) WHERE batch_id IS NOT NULL;
-- Backfill pre-existing unused scratch cards into stable legacy groups so they can be reprinted.
UPDATE hotspot_vouchers
SET batch_id = (
  substr(md5(date_trunc('minute',created_at)::text || '|' || COALESCE(profile,'') || '|' || COALESCE(price::text,'0')),1,8) || '-' ||
  substr(md5(date_trunc('minute',created_at)::text || '|' || COALESCE(profile,'') || '|' || COALESCE(price::text,'0')),9,4) || '-' ||
  substr(md5(date_trunc('minute',created_at)::text || '|' || COALESCE(profile,'') || '|' || COALESCE(price::text,'0')),13,4) || '-' ||
  substr(md5(date_trunc('minute',created_at)::text || '|' || COALESCE(profile,'') || '|' || COALESCE(price::text,'0')),17,4) || '-' ||
  substr(md5(date_trunc('minute',created_at)::text || '|' || COALESCE(profile,'') || '|' || COALESCE(price::text,'0')),21,12)
)
WHERE subscriber_type='scratch_voucher' AND status='unused' AND batch_id IS NULL;

ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS activation_type VARCHAR(24) NOT NULL DEFAULT 'legacy';
ALTER TABLE hotspot_vouchers DROP CONSTRAINT IF EXISTS hotspot_vouchers_subscriber_type_check;
ALTER TABLE hotspot_vouchers ADD CONSTRAINT hotspot_vouchers_subscriber_type_check
  CHECK (subscriber_type IN ('direct_subscriber', 'scratch_voucher', 'admin_voucher', 'mfs', 'legacy', 'reseller_voucher'));
ALTER TABLE hotspot_vouchers DROP CONSTRAINT IF EXISTS hotspot_vouchers_activation_type_check;
ALTER TABLE hotspot_vouchers ADD CONSTRAINT hotspot_vouchers_activation_type_check
  CHECK (activation_type IN ('preassigned','first_login','legacy'));
CREATE INDEX IF NOT EXISTS idx_hotspot_direct_subscriber_phone
  ON hotspot_vouchers (REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]','','g'), id DESC)
  WHERE subscriber_type='direct_subscriber' AND status IN ('pending_claim','unused','active','expired');
CREATE INDEX IF NOT EXISTS idx_hotspot_direct_subscriber_mac
  ON hotspot_vouchers (LOWER(mac_address), id DESC)
  WHERE subscriber_type='direct_subscriber' AND mac_address IS NOT NULL;


-- Short-lived server-authoritative sessions for public PPPoE bill payments.
CREATE TABLE IF NOT EXISTS public_payment_sessions (
  session_id VARCHAR(128) PRIMARY KEY,
  username VARCHAR(100) NOT NULL,
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('bkash','nagad','rocket','upay')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_public_payment_sessions_expires_at
  ON public_payment_sessions(expires_at);


-- Durable audit trail for outbound SMS attempts. Gateway acceptance is not handset delivery confirmation.
CREATE TABLE IF NOT EXISTS sms_delivery_logs (
  id BIGSERIAL PRIMARY KEY,
  recipient_phone VARCHAR(40) NOT NULL DEFAULT '',
  recipient_address VARCHAR(254),
  channel VARCHAR(20) NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms','whatsapp','email')),
  message TEXT NOT NULL,
  event_key VARCHAR(80) NOT NULL DEFAULT 'manual',
  status VARCHAR(20) NOT NULL CHECK (status IN ('sent','failed','skipped')),
  gateway_mode VARCHAR(40),
  http_method VARCHAR(20),
  http_status INTEGER,
  error TEXT,
  provider_message_id VARCHAR(255),
  user_type VARCHAR(20) CHECK (user_type IS NULL OR user_type IN ('hotspot','pppoe')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE sms_delivery_logs ADD COLUMN IF NOT EXISTS user_type VARCHAR(20);
ALTER TABLE sms_delivery_logs ADD COLUMN IF NOT EXISTS recipient_address VARCHAR(254);
ALTER TABLE sms_delivery_logs ADD COLUMN IF NOT EXISTS channel VARCHAR(20) NOT NULL DEFAULT 'sms';
ALTER TABLE sms_delivery_logs ADD COLUMN IF NOT EXISTS provider_message_id VARCHAR(255);
UPDATE sms_delivery_logs SET recipient_address = recipient_phone WHERE recipient_address IS NULL;
CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_channel_created ON sms_delivery_logs(channel, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_user_type_created ON sms_delivery_logs(user_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_created_at ON sms_delivery_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_phone_created ON sms_delivery_logs(recipient_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_status_created ON sms_delivery_logs(status, created_at DESC);


-- Native email outbox. Existing business and financial tables are not altered.
CREATE TABLE IF NOT EXISTS email_outbox (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key VARCHAR(200) NOT NULL UNIQUE,
  event_key VARCHAR(100) NOT NULL DEFAULT 'manual',
  recipient_address VARCHAR(254) NOT NULL,
  payload_ciphertext TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_until TIMESTAMPTZ,
  provider_message_id VARCHAR(255),
  last_error_code VARCHAR(80),
  last_error_message VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_pending
  ON email_outbox (available_at, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_email_outbox_expired_lease
  ON email_outbox (lease_until, id) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_email_outbox_event_created
  ON email_outbox (event_key, created_at DESC);

-- Durable DTMF responses for outbound automated calls (1=confirmed, 2=cancelled).
CREATE TABLE IF NOT EXISTS automation_call_requests (
  request_id UUID PRIMARY KEY,
  phone VARCHAR(20) NOT NULL,
  voice_text TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','calling','active','confirmed','cancelled','no_response','failed')),
  dtmf_digit CHAR(1) CHECK (dtmf_digit IS NULL OR dtmf_digit IN ('1','2')),
  dtmf_result VARCHAR(16) CHECK (dtmf_result IS NULL OR dtmf_result IN ('confirmed','cancelled','no_input')),
  reference_type VARCHAR(40),
  reference_id VARCHAR(120),
  device_id VARCHAR(100),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  call_active_at TIMESTAMPTZ,
  responded_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_automation_call_requests_status_created
  ON automation_call_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_call_requests_reference
  ON automation_call_requests(reference_type, reference_id) WHERE reference_id IS NOT NULL;
ALTER TABLE automation_call_requests ADD COLUMN IF NOT EXISTS dtmf_result VARCHAR(16);
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='automation_call_requests_dtmf_result_check'
  ) THEN
    ALTER TABLE automation_call_requests ADD CONSTRAINT automation_call_requests_dtmf_result_check
      CHECK (dtmf_result IS NULL OR dtmf_result IN ('confirmed','cancelled','no_input'));
  END IF;
END $$;

-- Multi-tenant Commercial White-Label SaaS schema (Phase 4B)
CREATE TABLE IF NOT EXISTS tenants (
  id SERIAL PRIMARY KEY,
  slug VARCHAR(80) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  owner_email VARCHAR(254) NOT NULL,
  subdomain VARCHAR(120) UNIQUE,
  custom_domain VARCHAR(255) UNIQUE,
  is_root BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(24) NOT NULL DEFAULT 'pending_invite'
    CHECK (status IN ('pending_invite', 'active', 'trial', 'suspended')),
  plan_name VARCHAR(80) NOT NULL DEFAULT 'Standard',
  monthly_fee NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (monthly_fee >= 0),
  max_customers INTEGER NOT NULL DEFAULT 500 CHECK (max_customers >= 1),
  max_routers INTEGER NOT NULL DEFAULT 5 CHECK (max_routers >= 1),
  vpn_client_id BIGINT REFERENCES vpn_clients(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  expiry_warned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenants_status_expires ON tenants (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_tenants_subdomain_lower ON tenants (LOWER(subdomain)) WHERE subdomain IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tenants_custom_domain_lower ON tenants (LOWER(custom_domain)) WHERE custom_domain IS NOT NULL;

INSERT INTO tenants (id, slug, name, owner_email, subdomain, is_root, status, plan_name, monthly_fee, max_customers, max_routers, expires_at)
VALUES (1, 'default', 'FAZ NETWORK', 'admin@faznetwork.local', NULL, TRUE, 'active', 'Root Enterprise', 0, 1000000, 1000, '2099-12-31T23:59:59Z')
ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('tenants', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM tenants), 1), TRUE);

CREATE TABLE IF NOT EXISTS tenant_invitations (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email VARCHAR(254) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenant_invitations_tenant ON tenant_invitations (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tenant_subscription_payments (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  days_added INTEGER NOT NULL DEFAULT 30 CHECK (days_added >= 1),
  note TEXT,
  created_by_user_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenant_sub_payments_tenant ON tenant_subscription_payments (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tenant_settings (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key VARCHAR(150) NOT NULL,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'network_devices' AND column_name = 'tenant_id') THEN
    ALTER TABLE network_devices ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1;
  END IF;
END $$;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE resellers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE resellers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE pops ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS division VARCHAR(100);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS district VARCHAR(100);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS upazila VARCHAR(100);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS union_name VARCHAR(100);
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ipdr_session_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE pgw_checkout_sessions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE staff_cash_handovers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE hotspot_portal_settings ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_admin_users_tenant_id ON admin_users (tenant_id);
CREATE INDEX IF NOT EXISTS idx_customers_tenant_id ON customers (tenant_id);
CREATE INDEX IF NOT EXISTS idx_packages_tenant_id ON packages (tenant_id);
CREATE INDEX IF NOT EXISTS idx_router_devices_tenant_id ON router_devices (tenant_id);
CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_id ON network_devices (tenant_id);
CREATE INDEX IF NOT EXISTS idx_transactions_tenant_id ON transactions (tenant_id);
CREATE INDEX IF NOT EXISTS idx_resellers_tenant_id ON resellers (tenant_id);
CREATE INDEX IF NOT EXISTS idx_resellers_deleted_at ON resellers (deleted_at);
CREATE INDEX IF NOT EXISTS idx_pops_tenant_id ON pops (tenant_id);
CREATE INDEX IF NOT EXISTS idx_connection_requests_tenant_id ON connection_requests (tenant_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_tenant_id ON support_tickets (tenant_id);
CREATE INDEX IF NOT EXISTS idx_inventory_items_tenant_id ON inventory_items (tenant_id);
CREATE INDEX IF NOT EXISTS idx_ipdr_session_logs_tenant_id ON ipdr_session_logs (tenant_id);
CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_tenant_id ON pgw_checkout_sessions (tenant_id);
CREATE INDEX IF NOT EXISTS idx_staff_cash_handovers_tenant_id ON staff_cash_handovers (tenant_id);
CREATE INDEX IF NOT EXISTS idx_hotspot_portal_settings_tenant_id ON hotspot_portal_settings (tenant_id);

-- Hot-path indexes (PR2 egress audit): tenant-scoped lookups that previously
-- fell back to sequential scans / unusable plain-column indexes.
ALTER TABLE pppoe_live_sessions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_pppoe_live_sessions_tenant_username_lower
  ON pppoe_live_sessions (tenant_id, LOWER(username));
CREATE INDEX IF NOT EXISTS idx_customers_tenant_status_expiration
  ON customers (tenant_id, status, expiration_date);
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_tenant_status_expires
  ON hotspot_vouchers (tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_transactions_tenant_status_created
  ON transactions (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_trx_id_upper_trim
  ON transactions (UPPER(TRIM(trx_id)));
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_trx_id_upper_trim
  ON mfs_sms_inbox (UPPER(TRIM(trx_id)));

-- Dynamic Customer-Based SaaS Plans & ISP Trial/Signup Requests (2026-12-10)
CREATE TABLE IF NOT EXISTS saas_plans (
  id SERIAL PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  name_bn VARCHAR(120),
  min_customers INTEGER NOT NULL DEFAULT 0 CHECK (min_customers >= 0),
  max_customers INTEGER CHECK (max_customers IS NULL OR max_customers >= 1),
  max_routers INTEGER NOT NULL DEFAULT 5 CHECK (max_routers >= 1),
  monthly_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (monthly_price >= 0),
  validity_days INTEGER NOT NULL DEFAULT 30 CHECK (validity_days >= 1),
  is_trial BOOLEAN NOT NULL DEFAULT FALSE,
  is_custom BOOLEAN NOT NULL DEFAULT FALSE,
  features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_saas_plans_active_sort ON saas_plans (is_active, sort_order ASC, id ASC);

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tenants_plan_id ON tenants (plan_id);

CREATE TABLE IF NOT EXISTS saas_signup_requests (
  id BIGSERIAL PRIMARY KEY,
  isp_name VARCHAR(160) NOT NULL,
  desired_slug VARCHAR(64) NOT NULL,
  owner_name VARCHAR(160) NOT NULL,
  owner_email VARCHAR(254) NOT NULL,
  owner_phone VARCHAR(40),
  plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  notes TEXT,
  tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
  reviewed_by_user_id BIGINT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_saas_signup_requests_status_created ON saas_signup_requests (status, created_at DESC);

-- Reseller self-service & admin-initiated password/username recovery tokens
CREATE TABLE IF NOT EXISTS reseller_password_resets (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  reseller_id BIGINT NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_reseller_pwd_resets_tenant ON reseller_password_resets (tenant_id, reseller_id, created_at DESC);

-- Admin/tenant-user forgot username/password recovery tokens
CREATE TABLE IF NOT EXISTS admin_password_resets (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  admin_user_id BIGINT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_pwd_resets_tenant ON admin_password_resets (tenant_id, admin_user_id, created_at DESC);

-- P0-5 Daily Owner Digest subscriptions (per tenant + admin user)
CREATE TABLE IF NOT EXISTS report_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id BIGINT REFERENCES admin_users(id) ON DELETE CASCADE,
  channel VARCHAR(20) NOT NULL DEFAULT 'both' CHECK (channel IN ('whatsapp','email','both')),
  send_time TIME NOT NULL DEFAULT '08:00',
  sections JSONB NOT NULL DEFAULT '{"collection":true,"expiriesDue":true,"offlineOnus":true,"lowStock":true}'::jsonb,
  whatsapp_number VARCHAR(20),
  email VARCHAR(254),
  language VARCHAR(5) NOT NULL DEFAULT 'bn' CHECK (language IN ('bn','en')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  last_sent_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_subscriptions_tenant_user
  ON report_subscriptions (tenant_id, COALESCE(user_id, 0));
CREATE INDEX IF NOT EXISTS idx_report_subscriptions_due
  ON report_subscriptions (tenant_id, enabled, send_time);

-- P0-6 TOTP 2FA + universal audit trail (2026-12-13)
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_backup_code_hashes JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS resource_type VARCHAR(60);
ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS resource_id VARCHAR(100);
ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS before_json JSONB;
ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS after_json JSONB;
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_tenant_created ON admin_audit_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_actor ON admin_audit_logs(actor_username, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_resource ON admin_audit_logs(resource_type, resource_id, created_at DESC);

-- P0-7 Router config history/diff + backup run status
CREATE TABLE IF NOT EXISTS router_config_history (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  device_id BIGINT NOT NULL REFERENCES router_devices(id) ON DELETE CASCADE,
  backup_id BIGINT REFERENCES router_config_backups(id) ON DELETE SET NULL,
  hash VARCHAR(64) NOT NULL,
  prev_hash VARCHAR(64),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  added_lines INTEGER NOT NULL DEFAULT 0,
  removed_lines INTEGER NOT NULL DEFAULT 0,
  diff_encrypted TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_router_config_history_device
  ON router_config_history (tenant_id, device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS system_backup_runs (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  kind VARCHAR(20) NOT NULL DEFAULT 'router' CHECK (kind IN ('router','database')),
  status VARCHAR(20) NOT NULL DEFAULT 'success' CHECK (status IN ('success','failed')),
  size_bytes BIGINT NOT NULL DEFAULT 0,
  detail VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_system_backup_runs_tenant
  ON system_backup_runs (tenant_id, kind, created_at DESC);

-- Area #4 IPAM registry (subnets + address history)
CREATE TABLE IF NOT EXISTS ipam_subnets (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  cidr INET NOT NULL,
  vlan_id INTEGER CHECK (vlan_id IS NULL OR (vlan_id >= 1 AND vlan_id <= 4094)),
  vrf VARCHAR(60),
  gateway INET,
  purpose VARCHAR(120),
  pop_id BIGINT,
  notes VARCHAR(500),
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ipam_subnets_tenant_vrf ON ipam_subnets (tenant_id, COALESCE(vrf,''));
CREATE INDEX IF NOT EXISTS idx_ipam_subnets_cidr_gist ON ipam_subnets USING GIST (cidr inet_ops);
CREATE TABLE IF NOT EXISTS ipam_address_history (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  subnet_id BIGINT REFERENCES ipam_subnets(id) ON DELETE SET NULL,
  ip_address INET NOT NULL,
  customer_id BIGINT,
  status VARCHAR(20) NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','reserved','released')),
  assigned_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ipam_addr_tenant_ip ON ipam_address_history (tenant_id, ip_address, created_at DESC);

-- Area #4 PR1: churn / retention / win-back (2026-12-13)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_reason VARCHAR(20)
  CHECK (left_reason IS NULL OR left_reason IN ('price','service','moved','competitor','other'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_note VARCHAR(500);
CREATE INDEX IF NOT EXISTS idx_customers_tenant_left_at ON customers (tenant_id, left_at DESC) WHERE left_at IS NOT NULL;

-- Append-only status transitions. customer_id has NO foreign key on purpose:
-- history (incl. the delete transition) must survive hard customer deletion.
CREATE TABLE IF NOT EXISTS customer_status_history (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  customer_id BIGINT,
  username VARCHAR(100),
  old_status VARCHAR(20),
  new_status VARCHAR(20) NOT NULL
    CHECK (new_status IN ('active','inactive','left','expired','suspended','deleted')),
  reason VARCHAR(40),
  note VARCHAR(500),
  changed_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cust_status_hist_tenant_created
  ON customer_status_history (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cust_status_hist_customer
  ON customer_status_history (tenant_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cust_status_hist_left
  ON customer_status_history (tenant_id, new_status, created_at DESC);

-- Daily aggregate snapshot (counts only, egress-cheap). package_name is kept
-- alongside package_id because customers reference packages by name.
CREATE TABLE IF NOT EXISTS customer_status_daily (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  snapshot_date DATE NOT NULL,
  status VARCHAR(20) NOT NULL,
  package_id BIGINT,
  package_name VARCHAR(120),
  pop_id BIGINT,
  reseller_id BIGINT,
  customer_count INTEGER NOT NULL DEFAULT 0 CHECK (customer_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_status_daily
  ON customer_status_daily (tenant_id, snapshot_date, status,
                            COALESCE(package_id,0), COALESCE(pop_id,0), COALESCE(reseller_id,0));
CREATE INDEX IF NOT EXISTS idx_customer_status_daily_date
  ON customer_status_daily (tenant_id, snapshot_date DESC);

-- Win-back tracking on broadcast recipients.
ALTER TABLE broadcast_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS customer_id BIGINT;
ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_customer
  ON broadcast_recipients (tenant_id, customer_id, created_at DESC) WHERE customer_id IS NOT NULL;

-- Area #4 PR2: PPPoE FUP v1 (data cap + auto-throttle profile swap).
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_cap_bytes BIGINT CHECK (fup_cap_bytes IS NULL OR fup_cap_bytes > 0);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_rate_limit VARCHAR(100);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_throttle_profile VARCHAR(120);
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_reset_mode VARCHAR(20) NOT NULL DEFAULT 'cycle';
ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_fup_reset_mode_check;
ALTER TABLE packages ADD CONSTRAINT packages_fup_reset_mode_check CHECK (fup_reset_mode IN ('cycle','monthly_1st','daily'));
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_warn_percent INTEGER NOT NULL DEFAULT 80;
ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_fup_warn_percent_check;
ALTER TABLE packages ADD CONSTRAINT packages_fup_warn_percent_check CHECK (fup_warn_percent BETWEEN 1 AND 99);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_throttled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_throttled_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_warned_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_cycle_bytes BIGINT NOT NULL DEFAULT 0 CHECK (fup_cycle_bytes >= 0);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_cycle_start DATE;
CREATE INDEX IF NOT EXISTS idx_customers_tenant_fup_throttled
  ON customers (tenant_id) WHERE fup_throttled = TRUE;

-- PR1: per-customer FUP override (inherit package / custom / exempt).
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_override_mode VARCHAR(20) NOT NULL DEFAULT 'inherit';
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_fup_override_mode_check;
ALTER TABLE customers ADD CONSTRAINT customers_fup_override_mode_check CHECK (fup_override_mode IN ('inherit','custom','exempt'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_cap_bytes BIGINT CHECK (fup_custom_cap_bytes IS NULL OR fup_custom_cap_bytes > 0);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_rate_limit VARCHAR(100);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_throttle_profile VARCHAR(120);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_reset_mode VARCHAR(20);
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_fup_custom_reset_mode_check;
ALTER TABLE customers ADD CONSTRAINT customers_fup_custom_reset_mode_check CHECK (fup_custom_reset_mode IS NULL OR fup_custom_reset_mode IN ('cycle','monthly_1st','daily'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_manual_forced BOOLEAN NOT NULL DEFAULT FALSE;

-- FUP warn-only: polite upgrade request, cap stays internal/hidden.
ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_action_mode VARCHAR(20) NOT NULL DEFAULT 'throttle';
ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_fup_action_mode_check;
ALTER TABLE packages ADD CONSTRAINT packages_fup_action_mode_check CHECK (fup_action_mode IN ('throttle','warn_only'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_action_mode VARCHAR(20);
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_fup_custom_action_mode_check;
ALTER TABLE customers ADD CONSTRAINT customers_fup_custom_action_mode_check CHECK (fup_custom_action_mode IS NULL OR fup_custom_action_mode IN ('throttle','warn_only'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_warn_only_sent_at TIMESTAMPTZ;
-- Daily FUP anti-spam: last polite upgrade notice. Daily period rollover
-- never clears this; only renewal/package change does.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_notice_sent_at TIMESTAMPTZ;
-- Exact RouterOS profile name currently applied by FUP. Stored so every
-- panel/router sync can preserve an active throttle without recomputing it.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_active_profile VARCHAR(120);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_cycle_start DATE;

-- PR1: Customer 360 router remote access (direct open + temp public forward).
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_port INTEGER
  CHECK (router_remote_port IS NULL OR (router_remote_port >= 1 AND router_remote_port <= 65535));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_protocol VARCHAR(10) NOT NULL DEFAULT 'http';
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_router_remote_protocol_check;
ALTER TABLE customers ADD CONSTRAINT customers_router_remote_protocol_check
  CHECK (router_remote_protocol IN ('http','https'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_brand VARCHAR(80);
-- Auto-detected management endpoint (manual router_remote_port always wins;
-- detection never overwrites the manual value).
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_port INTEGER
  CHECK (router_remote_detected_port IS NULL OR (router_remote_detected_port >= 1 AND router_remote_detected_port <= 65535));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_protocol VARCHAR(10);
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_router_remote_detected_protocol_check;
ALTER TABLE customers ADD CONSTRAINT customers_router_remote_detected_protocol_check
  CHECK (router_remote_detected_protocol IS NULL OR router_remote_detected_protocol IN ('http','https'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_at TIMESTAMPTZ;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS vpn_client_id BIGINT;
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS public_access_host VARCHAR(253);
ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS temp_forward_port_range VARCHAR(20);
CREATE TABLE IF NOT EXISTS router_temp_forwards (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  router_device_id BIGINT REFERENCES router_devices(id) ON DELETE SET NULL,
  public_host VARCHAR(253) NOT NULL,
  public_port INTEGER NOT NULL CHECK (public_port >= 1 AND public_port <= 65535),
  target_ip VARCHAR(45) NOT NULL,
  target_port INTEGER NOT NULL CHECK (target_port >= 1 AND target_port <= 65535),
  protocol VARCHAR(10) NOT NULL DEFAULT 'http' CHECK (protocol IN ('http','https')),
  mikrotik_rule_id VARCHAR(40),
  comment_token VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','expired')),
  created_by VARCHAR(120),
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_router_temp_forwards_tenant_status_expiry
  ON router_temp_forwards (tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_router_temp_forwards_customer
  ON router_temp_forwards (tenant_id, customer_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_router_temp_forwards_active_port
  ON router_temp_forwards (tenant_id, router_device_id, public_port) WHERE status = 'active';

-- PR2: persistent invoices + VAT rates/ledger.
CREATE TABLE IF NOT EXISTS tax_rates (
  id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
  name VARCHAR(80) NOT NULL DEFAULT 'VAT', rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (rate_bp >= 0 AND rate_bp <= 5000),
  is_inclusive BOOLEAN NOT NULL DEFAULT TRUE, effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS idx_tax_rates_tenant_default ON tax_rates (tenant_id, is_default DESC, effective_from DESC);
CREATE TABLE IF NOT EXISTS invoices (
  id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  invoice_number VARCHAR(40) NOT NULL, seq BIGINT NOT NULL,
  source_type VARCHAR(40) NOT NULL DEFAULT 'renewal', source_id VARCHAR(120),
  subtotal_cents BIGINT NOT NULL DEFAULT 0, tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  vat_cents BIGINT NOT NULL DEFAULT 0, total_cents BIGINT NOT NULL DEFAULT 0, paid_cents BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','paid','partially_paid','void')),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), due_at DATE, snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_tenant_number ON invoices (tenant_id, invoice_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_tenant_seq ON invoices (tenant_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_source ON invoices (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_customer ON invoices (tenant_id, customer_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_issued ON invoices (tenant_id, issued_at DESC);
CREATE TABLE IF NOT EXISTS invoice_lines (
  id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  description VARCHAR(255) NOT NULL, quantity NUMERIC(10,2) NOT NULL DEFAULT 1,
  unit_cents BIGINT NOT NULL DEFAULT 0, subtotal_cents BIGINT NOT NULL DEFAULT 0,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0, vat_cents BIGINT NOT NULL DEFAULT 0, total_cents BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS idx_invoice_lines_invoice ON invoice_lines (tenant_id, invoice_id);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS vat_amount_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS channel VARCHAR(20) NOT NULL DEFAULT 'cash';

-- PR2: double-entry accounting core (GL). Amounts integer cents, entries
-- balanced + idempotent on (tenant, source_type, source_id).
CREATE TABLE IF NOT EXISTS gl_accounts (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  code VARCHAR(20) NOT NULL,
  name VARCHAR(160) NOT NULL,
  type VARCHAR(20) NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  parent_id BIGINT REFERENCES gl_accounts(id) ON DELETE SET NULL,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_accounts_tenant_code ON gl_accounts (tenant_id, code);
CREATE TABLE IF NOT EXISTS gl_journal_entries (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  source_type VARCHAR(40) NOT NULL DEFAULT 'manual',
  source_id VARCHAR(120),
  memo VARCHAR(500),
  posted_by VARCHAR(120),
  period_key VARCHAR(7) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_entries_source
  ON gl_journal_entries (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_entries_tenant_date ON gl_journal_entries (tenant_id, entry_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gl_entries_tenant_period ON gl_journal_entries (tenant_id, period_key);
CREATE TABLE IF NOT EXISTS gl_journal_lines (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  entry_id BIGINT NOT NULL REFERENCES gl_journal_entries(id) ON DELETE CASCADE,
  account_id BIGINT NOT NULL REFERENCES gl_accounts(id),
  debit_cents BIGINT NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents BIGINT NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  CHECK (debit_cents = 0 OR credit_cents = 0),
  CHECK (debit_cents + credit_cents > 0)
);
CREATE INDEX IF NOT EXISTS idx_gl_lines_entry ON gl_journal_lines (tenant_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_gl_lines_account ON gl_journal_lines (tenant_id, account_id);
CREATE TABLE IF NOT EXISTS gl_closed_periods (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  period_key VARCHAR(7) NOT NULL CHECK (period_key ~ '^[0-9]{4}-[0-9]{2}$'),
  closed_by VARCHAR(120),
  closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_closed_periods ON gl_closed_periods (tenant_id, period_key);

-- PR3: SaaS self-service billing. Root-scoped platform tables (tenant_id =
-- subject tenant); deliberately NOT tenantSqlScope-registered, same as
-- tenant_subscription_payments. Queries bind tenant_id explicitly.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS owner_phone VARCHAR(40);
CREATE TABLE IF NOT EXISTS tenant_usage_snapshots (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  snapshot_date DATE NOT NULL,
  active_subscribers INTEGER NOT NULL DEFAULT 0,
  total_customers INTEGER NOT NULL DEFAULT 0,
  routers INTEGER NOT NULL DEFAULT 0,
  plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
  monthly_fee_cents BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_usage_snapshot_day ON tenant_usage_snapshots (tenant_id, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_tenant_usage_snapshot_date ON tenant_usage_snapshots (snapshot_date DESC);
CREATE TABLE IF NOT EXISTS tenant_invoices (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_number VARCHAR(40) UNIQUE,
  plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
  plan_name VARCHAR(120),
  kind VARCHAR(20) NOT NULL DEFAULT 'renew' CHECK (kind IN ('renew','upgrade','downgrade')),
  period_start TIMESTAMPTZ, period_end TIMESTAMPTZ,
  days INTEGER NOT NULL DEFAULT 30 CHECK (days >= 1),
  subtotal_cents BIGINT NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  proration_credit_cents BIGINT NOT NULL DEFAULT 0 CHECK (proration_credit_cents >= 0),
  total_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  paid_cents BIGINT NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','void')),
  payment_method VARCHAR(40), payment_ref VARCHAR(120),
  due_at TIMESTAMPTZ, paid_at TIMESTAMPTZ,
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenant_invoices_tenant ON tenant_invoices (tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_tenant_invoices_status_due ON tenant_invoices (status, due_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_invoices_payment_ref
  ON tenant_invoices (payment_method, payment_ref) WHERE payment_ref IS NOT NULL AND status = 'paid';
CREATE TABLE IF NOT EXISTS tenant_billing_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_id BIGINT REFERENCES tenant_invoices(id) ON DELETE SET NULL,
  event_type VARCHAR(40) NOT NULL,
  stage VARCHAR(40), channel VARCHAR(20), period_key VARCHAR(40),
  message TEXT, meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_billing_event_stage
  ON tenant_billing_events (tenant_id, event_type, stage, channel, period_key)
  WHERE stage IS NOT NULL AND period_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tenant_billing_events_tenant ON tenant_billing_events (tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS remote_router_sessions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  customer_id BIGINT,
  code_6digit VARCHAR(6) NOT NULL,
  app_secret_hash VARCHAR(128),
  session_token VARCHAR(128),
  gateway_ip VARCHAR(45), wifi_ssid VARCHAR(100), device_name VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','stopped','expired')),
  pair_expires_at TIMESTAMPTZ, expires_at TIMESTAMPTZ,
  created_by VARCHAR(100), stopped_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), connected_at TIMESTAMPTZ, ended_at TIMESTAMPTZ
);
-- Global (no-customer) codes: customer_id is optional. Idempotent on
-- installs where the table was created with customer_id NOT NULL.
ALTER TABLE remote_router_sessions ALTER COLUMN customer_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_router_code_live ON remote_router_sessions(code_6digit) WHERE status IN ('pending','active');
CREATE INDEX IF NOT EXISTS idx_remote_router_tenant_customer ON remote_router_sessions(tenant_id,customer_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_remote_router_expiry ON remote_router_sessions(status,expires_at);

CREATE TABLE IF NOT EXISTS hotspot_server_profiles (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name VARCHAR(100) NOT NULL,
  router_id VARCHAR(100),
  hotspot_address VARCHAR(64) NOT NULL DEFAULT '',
  dns_name VARCHAR(255) NOT NULL DEFAULT '',
  html_directory VARCHAR(255) NOT NULL DEFAULT '',
  html_directory_override VARCHAR(255) NOT NULL DEFAULT '',
  login_by TEXT NOT NULL DEFAULT 'mac,http-pap,http-chap,cookie',
  http_cookie_lifetime VARCHAR(64) NOT NULL DEFAULT '3d',
  http_proxy VARCHAR(64) NOT NULL DEFAULT '',
  smtp_server VARCHAR(64) NOT NULL DEFAULT '',
  mac_auth_password VARCHAR(255) NOT NULL DEFAULT '',
  ssl_certificate VARCHAR(255) NOT NULL DEFAULT 'none',
  trial_uptime_limit VARCHAR(64) NOT NULL DEFAULT '',
  trial_uptime_reset VARCHAR(64) NOT NULL DEFAULT '',
  trial_user_profile VARCHAR(100) NOT NULL DEFAULT '',
  split_user_domain BOOLEAN NOT NULL DEFAULT FALSE,
  use_radius BOOLEAN NOT NULL DEFAULT FALSE,
  radius_accounting BOOLEAN NOT NULL DEFAULT FALSE,
  radius_default_domain VARCHAR(255) NOT NULL DEFAULT '',
  radius_location_id VARCHAR(255) NOT NULL DEFAULT '',
  radius_location_name VARCHAR(255) NOT NULL DEFAULT '',
  radius_mac_format VARCHAR(64) NOT NULL DEFAULT '',
  radius_interim_update VARCHAR(64) NOT NULL DEFAULT 'received',
  nas_port_type VARCHAR(64) NOT NULL DEFAULT '',
  rate_limit VARCHAR(128) NOT NULL DEFAULT '',
  sync_status VARCHAR(24) NOT NULL DEFAULT 'synced',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_server_profiles_tenant_name ON hotspot_server_profiles (tenant_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_hotspot_server_profiles_tenant ON hotspot_server_profiles (tenant_id, id ASC);

CREATE TABLE IF NOT EXISTS zones (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  pop_id INTEGER NULL,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(32) NULL,
  notes TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE zones ADD COLUMN IF NOT EXISTS sub_zone TEXT NULL;
ALTER TABLE zones ADD COLUMN IF NOT EXISTS fiber_box TEXT NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS sub_zone TEXT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_zones_tenant_lower_name ON zones (tenant_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_zones_tenant_pop ON zones (tenant_id, pop_id);
CREATE INDEX IF NOT EXISTS idx_zones_tenant_active ON zones (tenant_id, is_active, name);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES zones(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_customers_tenant_zone ON customers (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sub_zones (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_zones_tenant_zone_lower_name ON sub_zones (tenant_id, zone_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_sub_zones_tenant_zone ON sub_zones (tenant_id, zone_id);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS sub_zone_id INTEGER NULL REFERENCES sub_zones(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_customers_tenant_sub_zone ON customers (tenant_id, sub_zone_id) WHERE sub_zone_id IS NOT NULL;

ALTER TABLE hotspot_vouchers ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES zones(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_tenant_zone ON hotspot_vouchers (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES zones(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_connection_requests_tenant_zone ON connection_requests (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='pops') THEN
    ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pop_type VARCHAR(20) NOT NULL DEFAULT 'own';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pops_pop_type_check' AND conrelid = 'public.pops'::regclass) THEN
      ALTER TABLE public.pops ADD CONSTRAINT pops_pop_type_check CHECK (pop_type IN ('own', 'reseller'));
    END IF;
    ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS olt_id BIGINT NULL;
    ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS router_id BIGINT NULL;
    UPDATE public.pops SET pop_type = 'reseller' WHERE reseller_id IS NOT NULL AND pop_type <> 'reseller';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'zones_pop_id_fkey' AND conrelid = 'public.zones'::regclass) THEN
      ALTER TABLE public.zones ADD CONSTRAINT zones_pop_id_fkey FOREIGN KEY (pop_id) REFERENCES public.pops(id) ON DELETE SET NULL;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='pop_hotspot_bindings') THEN
    ALTER TABLE public.pop_hotspot_bindings ALTER COLUMN ip_pool DROP NOT NULL;
    ALTER TABLE public.pop_hotspot_bindings ALTER COLUMN hotspot_server SET DEFAULT 'all';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS reseller_allowed_packages (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  reseller_id INTEGER NOT NULL,
  service_type VARCHAR(16) NOT NULL CHECK (service_type IN ('pppoe', 'hotspot')),
  package_key VARCHAR(120) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  wholesale_price NUMERIC(14,2) NULL CHECK (wholesale_price IS NULL OR wholesale_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_allowed_packages_key
  ON reseller_allowed_packages (tenant_id, reseller_id, service_type, LOWER(package_key));
CREATE INDEX IF NOT EXISTS idx_reseller_allowed_packages_lookup
  ON reseller_allowed_packages (tenant_id, reseller_id, service_type, is_enabled);

CREATE TABLE IF NOT EXISTS reseller_topup_requests (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  reseller_id INTEGER NOT NULL,
  request_type VARCHAR(24) NOT NULL DEFAULT 'wallet_topup' CHECK (request_type IN ('wallet_topup', 'receivable_settlement')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payment_method VARCHAR(60) NOT NULL,
  reference_code VARCHAR(120) NULL,
  notes TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  admin_note TEXT NULL,
  reviewed_by VARCHAR(100) NULL,
  reviewed_at TIMESTAMPTZ NULL,
  ledger_entry_id BIGINT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_tenant_status
  ON reseller_topup_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_reseller
  ON reseller_topup_requests (tenant_id, reseller_id, created_at DESC);
