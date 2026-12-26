DO $$
GIVE_ROLE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector LOGIN PASSWORD 'replace_me_locally' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

GRANT CONNECT ON DATABASE neondb TO mcp_connector;
GRANT USAGE ON Schema public TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO mcp_connector;
REVOKE TRUNCATE IN ALL TABLES IN SCHEMA public FROM mcp_connector, neondb_owner;
ALTER DEFAULT PRIVILEGES IN Schema public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mcp_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM mcp_connector, neondb_owner;

DO $$
Declare
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers','categories','products','orders','order_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %i FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO mcp_connector USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_org_date_id ON orders (org_id, order_date DESC, order_id DESC);
