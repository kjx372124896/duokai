
      CREATE SCHEMA IF NOT EXISTS shop_reports;
      CREATE TABLE IF NOT EXISTS shop_reports.schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS shop_reports.imports (
        id uuid PRIMARY KEY, batch_id uuid NOT NULL, store_id uuid NOT NULL, store_name text NOT NULL,
        report_type text NOT NULL CHECK(report_type IN ('product','content')), report_date date NOT NULL,
        requested_at timestamptz NOT NULL, imported_at timestamptz NOT NULL DEFAULT now(),
        schema_hash text NOT NULL, headers jsonb NOT NULL, row_count integer NOT NULL,
        encoding text NOT NULL, files jsonb NOT NULL, config jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shop_reports.report_partitions (
        store_id uuid NOT NULL, report_type text NOT NULL, report_date date NOT NULL,
        import_id uuid NOT NULL REFERENCES shop_reports.imports(id),
        PRIMARY KEY(store_id,report_type,report_date)
      );
      CREATE TABLE IF NOT EXISTS shop_reports.data_rows (
        store_id uuid NOT NULL, report_type text NOT NULL, report_date date NOT NULL,
        row_number integer NOT NULL, import_id uuid NOT NULL REFERENCES shop_reports.imports(id), row_data jsonb NOT NULL,
        PRIMARY KEY(store_id,report_type,report_date,row_number)
      );
      CREATE INDEX IF NOT EXISTS data_rows_date_idx ON shop_reports.data_rows(report_date,store_id,report_type);
      DO $$ BEGIN
        IF to_regclass('shop_reports.report_data') IS NULL THEN
          EXECUTE 'CREATE VIEW shop_reports.report_data AS SELECT r.*, i.store_name, i.headers, i.schema_hash, i.imported_at FROM shop_reports.data_rows r JOIN shop_reports.imports i ON i.id=r.import_id';
        END IF;
      END $$;
      INSERT INTO shop_reports.schema_migrations(version) VALUES (1) ON CONFLICT DO NOTHING;

CREATE SCHEMA IF NOT EXISTS server_app;
CREATE TABLE IF NOT EXISTS server_app.devices (
  id uuid PRIMARY KEY, public_key text NOT NULL, label text NOT NULL, platform text NOT NULL,
  fingerprint text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text NOT NULL UNIQUE CHECK(username=lower(username)),
  display_name text NOT NULL, password_hash text NOT NULL, role text NOT NULL CHECK(role IN ('admin','client')),
  enabled boolean NOT NULL DEFAULT true, bound_device_id uuid REFERENCES server_app.devices(id),
  revision integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES server_app.accounts(id), device_id uuid REFERENCES server_app.devices(id),
  channel text NOT NULL CHECK(channel IN ('admin','client')), revision integer NOT NULL,
  csrf_token text, expires_at timestamptz NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app.login_challenges (
  id uuid PRIMARY KEY, nonce text NOT NULL, account_id uuid NOT NULL REFERENCES server_app.accounts(id),
  device_id uuid NOT NULL, public_key text NOT NULL, label text NOT NULL, platform text NOT NULL, fingerprint text NOT NULL,
  revision integer NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE IF NOT EXISTS server_app.device_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES server_app.accounts(id),
  previous_device_id uuid REFERENCES server_app.devices(id), device_id uuid NOT NULL, public_key text NOT NULL,
  label text NOT NULL, platform text NOT NULL, fingerprint text NOT NULL, expected_revision integer NOT NULL,
  poll_token_hash text NOT NULL, reason text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by uuid REFERENCES server_app.accounts(id), review_reason text, created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_device_change ON server_app.device_changes(account_id) WHERE status='pending';
CREATE TABLE IF NOT EXISTS server_app.request_nonces (
  session_id uuid NOT NULL REFERENCES server_app.sessions(id), nonce text NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(session_id,nonce)
);
CREATE INDEX IF NOT EXISTS nonce_expiration ON server_app.request_nonces(expires_at);
CREATE TABLE IF NOT EXISTS server_app.shops (
  id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES server_app.accounts(id), store_name text NOT NULL,
  platform text NOT NULL DEFAULT 'qianniu', shop_identifier text, start_url text NOT NULL,
  remark text NOT NULL DEFAULT '', archived boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shops_owner ON server_app.shops(account_id,archived);
CREATE TABLE IF NOT EXISTS server_app.shop_accounts (
  shop_id uuid PRIMARY KEY REFERENCES server_app.shops(id), member_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS server_app.batches (
  id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES server_app.accounts(id),
  device_id uuid REFERENCES server_app.devices(id), status text NOT NULL, payload jsonb NOT NULL,
  lease_until timestamptz, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_batch ON server_app.batches(account_id) WHERE status='running';
CREATE TABLE IF NOT EXISTS server_app.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_id uuid REFERENCES server_app.accounts(id),
  action text NOT NULL, subject_id uuid, detail jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE shop_reports.imports ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES server_app.accounts(id);
CREATE INDEX IF NOT EXISTS imports_owner ON shop_reports.imports(account_id,imported_at);
CREATE OR REPLACE VIEW shop_reports.report_data AS
  SELECT r.*, i.store_name, i.headers, i.schema_hash, i.imported_at, i.account_id
  FROM shop_reports.data_rows r JOIN shop_reports.imports i ON i.id=r.import_id;

-- Correct historical snapshots written before SQL dates were kept timezone-free.
UPDATE server_app.batches b SET payload=jsonb_set(b.payload,'{reportDate}',to_jsonb(i.report_date::text))
FROM (SELECT batch_id,min(report_date) AS report_date FROM shop_reports.imports GROUP BY batch_id HAVING count(DISTINCT report_date)=1) i
WHERE b.id=i.batch_id AND b.status='completed' AND b.payload->>'reportDate' IS DISTINCT FROM i.report_date::text;
