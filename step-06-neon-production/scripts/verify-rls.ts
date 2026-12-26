import { Client } from "pg";

const DATABASE_URL = process.env.DATABASE_URL!;
const ADMIN_DATABASE_URL = process.env.ADMIN_DATABASE_URL!;

async function withTenant<T>(
  url: string,
  orgId: string | null,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (orgId !== null) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    }
    const res = await fn(client);
    await client.query("COMMIT");
    return res;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

async function seedFixtures(tenantA: string, tenantB: string) {
  await withTenant(ADMIN_DATABASE_URL, null, async (db) => {
    for (const [orgId, label] of [
      [tenantA, "Alpha"],
      [tenantB, "Beta"],
    ] as const) {
      await db.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'CUST-TEST-1', $2, $3, 'Karachi')
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [orgId, `${label} Customer`, `${label.toLowerCase()}@test.local`]
      );
      await db.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, 'ORD-TEST-1', 'CUST-TEST-1', CURRENT_DATE, 'completed')
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [orgId]
      );
    }
  });
}

async function cleanupFixtures(tenantA: string, tenantB: string) {
  await withTenant(ADMIN_DATABASE_URL, null, async (db) => {
    await db.query(
      `DELETE FROM orders WHERE org_id = ANY($1::text[]) AND order_id = 'ORD-TEST-1'`,
      [[tenantA, tenantB]]
    );
    await db.query(
      `DELETE FROM customers WHERE org_id = ANY($1::text[]) AND customer_id = 'CUST-TEST-1'`,
      [[tenantA, tenantB]]
    );
  });
}

async function main() {
  if (!DATABASE_URL || !ADMIN_DATABASE_URL) {
    throw new Error("Missing DATABASE_URL or ADMIN_DATABASE_URL in .dev.vars");
  }

  // Discover existing orgs or fall back to two isolated test orgs
  const existing = await withTenant(ADMIN_DATABASE_URL, null, async (db) => {
    const res = await db.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM customers ORDER BY org_id LIMIT 2"
    );
    return res.rows.map((r) => r.org_id);
  });

  const seededTemporarily = existing.length < 2;
  const tenantA = existing[0] ?? "org_rls_verify_a";
  const tenantB = existing[1] ?? "org_rls_verify_b";

  if (seededTemporarily) {
    await seedFixtures(tenantA, tenantB);
  }

  try {
    console.log(`Testing RLS matrix with Tenant A = ${tenantA}, Tenant B = ${tenantB}\n`);

    // Case 1: Tenant A sees only Tenant A rows
    const rowsA = await withTenant(DATABASE_URL, tenantA, async (db) => {
      const res = await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders");
      return res.rows.map((r) => r.org_id);
    });
    if (rowsA.length === 0 || !rowsA.every((id) => id === tenantA)) {
      throw new Error(`FAIL Case 1: Tenant A saw unexpected orgs: ${JSON.stringify(rowsA)}`);
    }
    console.log("PASS [1/4] Tenant A sees only Tenant A rows");

    // Case 2: Tenant B sees only Tenant B rows
    const rowsB = await withTenant(DATABASE_URL, tenantB, async (db) => {
      const res = await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders");
      return res.rows.map((r) => r.org_id);
    });
    if (rowsB.length === 0 || !rowsB.every((id) => id === tenantB)) {
      throw new Error(`FAIL Case 2: Tenant B saw unexpected orgs: ${JSON.stringify(rowsB)}`);
    }
    console.log("PASS [2/4] Tenant B sees only Tenant B rows");

    // Case 3: Unset / empty app.tenant_id returns 0 rows and blocks INSERT
    const unsetCount = await withTenant(DATABASE_URL, "", async (db) => {
      const res = await db.query<{ cnt: number }>("SELECT COUNT(*)::int AS cnt FROM orders");
      return res.rows[0].cnt;
    });
    if (unsetCount !== 0) {
      throw new Error(`FAIL Case 3: Unset tenant saw ${unsetCount} rows`);
    }

    let unsetInsertBlocked = false;
    try {
      await withTenant(DATABASE_URL, "", async (db) => {
        await db.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ORD-RLS-FAIL', 'CUST-TEST-1', CURRENT_DATE, 'pending')`,
          [tenantA]
        );
      });
    } catch {
      unsetInsertBlocked = true;
    }
    if (!unsetInsertBlocked) {
      throw new Error("FAIL Case 3: Insert succeeded with empty app.tenant_id");
    }
    console.log("PASS [3/4] Unset/empty app.tenant_id returns 0 rows and blocks INSERT");

    // Case 4: Cross-tenant write attempt (Tenant A session inserting row for Tenant B) is rejected
    let crossTenantBlocked = false;
    try {
      await withTenant(DATABASE_URL, tenantA, async (db) => {
        await db.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ORD-CROSS-FAIL', 'CUST-TEST-1', CURRENT_DATE, 'pending')`,
          [tenantB]
        );
      });
    } catch {
      crossTenantBlocked = true;
    }
    if (!crossTenantBlocked) {
      throw new Error("FAIL Case 4: Tenant A inserted row owned by Tenant B");
    }
    console.log("PASS [4/4] Cross-tenant write attempt rejected by WITH CHECK policy\n");

    console.log("All 4 RLS matrix checks passed!");
  } finally {
    if (seededTemporarily) {
      await cleanupFixtures(tenantA, tenantB);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});