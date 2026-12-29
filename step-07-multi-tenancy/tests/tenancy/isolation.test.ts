import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const SHARED_APP_URL = process.env.DATABASE_URL;
const SHARED_ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const ENTERPRISE_URL = process.env.ENTERPRISE_DATABASE_URL;

if (!SHARED_APP_URL || !SHARED_ADMIN_URL || !ENTERPRISE_URL) {
  throw new Error(
    "Missing DATABASE_URL, ADMIN_DATABASE_URL, or ENTERPRISE_DATABASE_URL in environment."
  );
}

const TENANT_A = `org_test_alpha_${Date.now()}`;
const TENANT_B = `org_test_beta_${Date.now()}`;
const TENANT_ENT = `org_test_enterprise_${Date.now()}`;

const ORDER_A = `ORD-TEST-A-${Date.now()}`;
const ORDER_B = `ORD-TEST-B-${Date.now()}`;
const ORDER_ENT = `ORD-TEST-ENT-${Date.now()}`;

const CUST_A = `CUST-A-${Date.now()}`;
const CUST_B = `CUST-B-${Date.now()}`;
const CUST_ENT = `CUST-ENT-${Date.now()}`;

describe("Multi-Tenant Isolation (Shared RLS + Enterprise Silo)", () => {
  let appPool: Pool;
  let adminPool: Pool;
  let enterprisePool: Pool;

  before(async () => {
    appPool = new Pool({ connectionString: SHARED_APP_URL });
    adminPool = new Pool({ connectionString: SHARED_ADMIN_URL });
    enterprisePool = new Pool({ connectionString: ENTERPRISE_URL });

    // Seed two isolated tenants in shared-db using admin connection
    await adminPool.query(
      `INSERT INTO customers (customer_id, org_id, name, email, city)
       VALUES ($1, $2, 'Alpha Customer', 'alpha@example.com', 'Karachi'),
              ($3, $4, 'Beta Customer', 'beta@example.com', 'Lahore')`,
      [CUST_A, TENANT_A, CUST_B, TENANT_B]
    );

    await adminPool.query(
      `INSERT INTO orders (order_id, org_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, NOW(), 'completed'),
              ($4, $5, $6, NOW(), 'pending')`,
      [ORDER_A, TENANT_A, CUST_A, ORDER_B, TENANT_B, CUST_B]
    );

    await adminPool.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold)
       VALUES ($1, 'PKR', 7, 5000.00),
              ($2, 'EUR', 1, 1200.00)`,
      [TENANT_A, TENANT_B]
    );

    // Seed dedicated enterprise silo tenant
    await enterprisePool.query(
      `INSERT INTO customers (customer_id, org_id, name, email, city)
       VALUES ($1, $2, 'Enterprise Customer', 'ent@example.com', 'Islamabad')`,
      [CUST_ENT, TENANT_ENT]
    );

    await enterprisePool.query(
      `INSERT INTO orders (order_id, org_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, NOW(), 'completed')`,
      [ORDER_ENT, TENANT_ENT, CUST_ENT]
    );
  });

  after(async () => {
    // Clean up test fixtures
    await adminPool.query(`DELETE FROM orders WHERE org_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    await adminPool.query(`DELETE FROM customers WHERE org_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    await adminPool.query(`DELETE FROM company_settings WHERE org_id IN ($1, $2)`, [TENANT_A, TENANT_B]);

    await enterprisePool.query(`DELETE FROM orders WHERE org_id = $1`, [TENANT_ENT]);
    await enterprisePool.query(`DELETE FROM customers WHERE org_id = $1`, [TENANT_ENT]);

    await appPool.end();
    await adminPool.end();
    await enterprisePool.end();
  });

  it("blocks cross-tenant order reads under shared RLS (Tenant A cannot see Tenant B)", async () => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);

      const res = await client.query<{ order_id: string }>(
        `SELECT order_id FROM orders WHERE order_id IN ($1, $2)`,
        [ORDER_A, ORDER_B]
      );

      await client.query("COMMIT");

      assert.equal(res.rows.length, 1);
      assert.equal(res.rows[0].order_id, ORDER_A);
    } finally {
      client.release();
    }
  });

  it("blocks cross-tenant company_settings reads and updates under RLS", async () => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_B]);

      const settingsRes = await client.query<{ org_id: string; currency: string }>(
        `SELECT org_id, currency FROM company_settings`
      );
      assert.equal(settingsRes.rows.length, 1);
      assert.equal(settingsRes.rows[0].org_id, TENANT_B);
      assert.equal(settingsRes.rows[0].currency, "EUR");

      // Attempt to mutate Tenant A's settings while scoped to Tenant B
      const updateRes = await client.query(
        `UPDATE company_settings SET currency = 'USD' WHERE org_id = $1`,
        [TENANT_A]
      );
      assert.equal(updateRes.rowCount, 0);

      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("returns zero rows when app.tenant_id is unset (fail-closed RLS)", async () => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(`SELECT order_id FROM orders WHERE order_id IN ($1, $2)`, [
        ORDER_A,
        ORDER_B,
      ]);
      await client.query("COMMIT");

      assert.equal(res.rows.length, 0);
    } finally {
      client.release();
    }
  });

  it("isolates dedicated enterprise silo from shared-db tenants", async () => {
    // Enterprise DB must not contain shared-db orders
    const entCheck = await enterprisePool.query(
      `SELECT order_id FROM orders WHERE order_id IN ($1, $2, $3)`,
      [ORDER_A, ORDER_B, ORDER_ENT]
    );
    assert.equal(entCheck.rows.length, 1);
    assert.equal(entCheck.rows[0].order_id, ORDER_ENT);

    // Shared DB must not contain enterprise silo orders
    const sharedCheck = await adminPool.query(
      `SELECT order_id FROM orders WHERE order_id = $1`,
      [ORDER_ENT]
    );
    assert.equal(sharedCheck.rows.length, 0);
  });
});
