import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth, type Env } from "./auth";
import { forTenant } from "./db";

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  orgId: string;
  orgName: string;
  role: string;
}

type WorkerEnv = Env & {
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
};

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "price_history_variance",
  "multi_item_orders",
  "repeat_customers",
  "order_summary_stats",
] as const;

type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export function createServer(env: WorkerEnv, authCtx: AuthContext): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-server",
    version: "2.0.0",
  });

  // 1. Tool: list_orders (Paginated tenant-isolated read via Hyperdrive + RLS)
  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "List paginated orders for the signed-in company with customer details, item counts, and order totals, optionally filtered by status.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe("Optional order status filter (e.g. 'completed', 'pending', 'cancelled')"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Number of orders per page (1-50)"),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Number of orders to skip for pagination"),
      },
    },
    async ({ status, limit, offset }) => {
      const data = await forTenant(env, authCtx, async (db) => {
        const countRes = await db.query<{ total: number }>(
          `SELECT COUNT(*)::int AS total
           FROM orders o
           WHERE ($1::text IS NULL OR o.status = $1)`,
          [status ?? null]
        );

        const ordersRes = await db.query(
          `SELECT
             o.order_id,
             o.order_date,
             o.status,
             cu.customer_id,
             cu.name AS customer_name,
             cu.email AS customer_email,
             cu.city AS customer_city,
             COUNT(oi.product_id)::int AS item_count,
             COALESCE(SUM(oi.quantity), 0)::int AS total_units,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(10,2) AS order_total
           FROM orders o
           JOIN customers cu
             ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           LEFT JOIN order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE ($1::text IS NULL OR o.status = $1)
           GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.email, cu.city
           ORDER BY o.order_date DESC, o.order_id DESC
           LIMIT $2 OFFSET $3`,
          [status ?? null, limit, offset]
        );

        const total = countRes.rows[0]?.total ?? 0;
        return {
          company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
          pagination: {
            total,
            limit,
            offset,
            hasMore: offset + ordersRes.rows.length < total,
          },
          orders: ordersRes.rows,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // 2. Tool: get_sales_summary (Tenant-isolated KPIs & product breakdown)
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Retrieve executive sales KPIs, status breakdown, and top-performing products for the signed-in company.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        topLimit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe("Number of top products to return"),
      },
    },
    async ({ topLimit }) => {
      const summary = await forTenant(env, authCtx, async (db) => {
        const kpiRes = await db.query(
          `SELECT
             (SELECT COUNT(*)::int FROM customers) AS total_customers,
             (SELECT COUNT(*)::int FROM products) AS total_products,
             (SELECT COUNT(*)::int FROM orders) AS total_orders,
             COALESCE(SUM(oi.quantity), 0)::int AS total_units_sold,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(10,2) AS gross_revenue
           FROM order_items oi`
        );

        const byStatusRes = await db.query(
          `SELECT
             o.status,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(10,2) AS revenue
           FROM orders o
           LEFT JOIN order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           GROUP BY o.status
           ORDER BY revenue DESC`
        );

        const topProductsRes = await db.query(
          `SELECT
             p.product_id,
             p.name AS product_name,
             c.name AS category_name,
             SUM(oi.quantity)::int AS units_sold,
             SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
           FROM order_items oi
           JOIN products p
             ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           JOIN categories c
             ON c.org_id = p.org_id AND c.category_id = p.category_id
           GROUP BY p.product_id, p.name, c.name
           ORDER BY revenue DESC
           LIMIT $1`,
          [topLimit]
        );

        return {
          company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
          kpis: kpiRes.rows[0],
          byStatus: byStatusRes.rows,
          topProducts: topProductsRes.rows,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
      };
    }
  );

  // 3. Tool: create_order (Atomic multi-table transactional write protected by RLS)
  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Atomically create a new sales order and its line items for a customer in the signed-in company, locking catalog unit prices at checkout.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        customerId: z.string().min(1).describe("Customer ID (e.g. 'CUST-01') belonging to your company"),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format")
          .optional()
          .describe("Order date in YYYY-MM-DD format (defaults to today)"),
        status: z
          .enum(["pending", "completed"])
          .default("completed")
          .describe("Initial order status"),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).describe("Product ID (e.g. 'SKU-101')"),
              quantity: z.number().int().min(1).max(1000).describe("Quantity ordered"),
            })
          )
          .min(1)
          .describe("One or more line items to include in the order"),
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const created = await forTenant(env, authCtx, async (db) => {
        // 1. Verify customer exists within the caller's tenant (RLS filters out other tenants)
        const custRes = await db.query<{ customer_id: string; name: string; city: string }>(
          `SELECT customer_id, name, city
           FROM customers
           WHERE customer_id = $1`,
          [customerId]
        );

        if (custRes.rowCount === 0) {
          throw new Error(
            `Customer '${customerId}' not found in your organization.`
          );
        }

        // 2. Deduplicate requested products and verify all belong to this tenant
        const qtyByProduct = new Map<string, number>();
        for (const item of items) {
          qtyByProduct.set(
            item.productId,
            (qtyByProduct.get(item.productId) ?? 0) + item.quantity
          );
        }
        const productIds = Array.from(qtyByProduct.keys());

        const prodRes = await db.query<{
          product_id: string;
          name: string;
          catalog_price: string;
        }>(
          `SELECT product_id, name, catalog_price::text
           FROM products
           WHERE product_id = ANY($1::text[])
           FOR UPDATE`,
          [productIds]
        );

        if (prodRes.rows.length !== productIds.length) {
          const found = new Set(prodRes.rows.map((r) => r.product_id));
          const missing = productIds.filter((id) => !found.has(id));
          throw new Error(
            `Product(s) not found in your organization: ${missing.join(", ")}`
          );
        }

        const productMap = new Map(prodRes.rows.map((p) => [p.product_id, p]));
        const orderId = `ORD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
        const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);

        // 3. Insert order header
        await db.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::date, $5)`,
          [authCtx.orgId, orderId, customerId, effectiveDate, status]
        );

        // 4. Insert line items with historical unit_price snapshot
        const lineItems: Array<{
          productId: string;
          productName: string;
          quantity: number;
          unitPrice: string;
          lineTotal: string;
        }> = [];
        let grandTotal = 0;

        for (const [productId, quantity] of qtyByProduct.entries()) {
          const prod = productMap.get(productId)!;
          const unitPriceNum = Number(prod.catalog_price);
          const lineTotalNum = unitPriceNum * quantity;
          grandTotal += lineTotalNum;

          await db.query(
            `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, $2, $3, $4, $5::numeric)`,
            [authCtx.orgId, orderId, productId, quantity, prod.catalog_price]
          );

          lineItems.push({
            productId,
            productName: prod.name,
            quantity,
            unitPrice: unitPriceNum.toFixed(2),
            lineTotal: lineTotalNum.toFixed(2),
          });
        }

        return {
          company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
          order: {
            orderId,
            orderDate: effectiveDate,
            status,
            customer: custRes.rows[0],
            items: lineItems,
            orderTotal: grandTotal.toFixed(2),
          },
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(created, null, 2) }],
      };
    }
  );

  // 4. Tool: describe_schema (Preserved from Step 05, executed via forTenant)
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Normalized Sales Schema",
      description:
        "Inspect the tables, columns, primary keys, foreign keys, and normalization rules (1NF, 2NF, 3NF) of the sales database.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        includeStaging: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include staging tables if accessible"),
      },
    },
    async ({ includeStaging }) => {
      const payload = await forTenant(env, authCtx, async (db) => {
        const tables = await db.query(
          `SELECT table_schema, table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
           WHERE table_schema = 'public'
              OR ($1::boolean AND table_schema = 'staging')
           ORDER BY table_schema, table_name, ordinal_position`,
          [includeStaging]
        );

        const constraints = await db.query(
          `SELECT
             tc.table_schema,
             tc.table_name,
             tc.constraint_name,
             tc.constraint_type,
             kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           WHERE tc.table_schema IN ('public', 'staging')
             AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
           ORDER BY tc.table_schema, tc.table_name, tc.constraint_type, kcu.ordinal_position`
        );

        return {
          company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
          columns: tables.rows,
          keysAndConstraints: constraints.rows,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    }
  );

  // 5. Tool: answer_business_question (Preserved from Step 05, executed via forTenant + RLS)
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Answer one of ten predefined sales analytics questions using fixed, parameterized SQL scoped strictly to the signed-in user's company.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe("Named business question to run against the normalized 3NF sales tables"),
      },
    },
    async ({ question }) => {
      const result = await forTenant(env, authCtx, async (db) => {
        let rows: Record<string, unknown>[] = [];
        let explanation = "";

        switch (question as BusinessQuestion) {
          case "monthly_revenue": {
            explanation = "Total completed order revenue grouped by calendar month.";
            const res = await db.query(
              `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                      COUNT(DISTINCT o.order_id)::int AS order_count,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
               FROM orders o
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.status = 'completed'
               GROUP BY 1
               ORDER BY 1`
            );
            rows = res.rows;
            break;
          }
          case "top_products": {
            explanation = "Products ranked by total units sold and revenue.";
            const res = await db.query(
              `SELECT p.product_id, p.name AS product_name, c.name AS category,
                      SUM(oi.quantity)::int AS units_sold,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS total_revenue
               FROM order_items oi
               JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
               GROUP BY p.product_id, p.name, c.name
               ORDER BY total_revenue DESC`
            );
            rows = res.rows;
            break;
          }
          case "best_customers": {
            explanation = "Customers ranked by lifetime spend and order count.";
            const res = await db.query(
              `SELECT cu.customer_id, cu.name, cu.email, cu.city,
                      COUNT(DISTINCT o.order_id)::int AS orders_placed,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS total_spent
               FROM customers cu
               JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               GROUP BY cu.customer_id, cu.name, cu.email, cu.city
               ORDER BY total_spent DESC`
            );
            rows = res.rows;
            break;
          }
          case "revenue_by_category": {
            explanation = "Sales breakdown across normalized product categories.";
            const res = await db.query(
              `SELECT c.category_id, c.name AS category_name,
                      SUM(oi.quantity)::int AS units_sold,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
               FROM categories c
               JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
               JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
               GROUP BY c.category_id, c.name
               ORDER BY revenue DESC`
            );
            rows = res.rows;
            break;
          }
          case "revenue_by_city": {
            explanation = "Customer revenue aggregated by single authoritative customer city in 3NF.";
            const res = await db.query(
              `SELECT cu.city,
                      COUNT(DISTINCT cu.customer_id)::int AS customer_count,
                      COUNT(DISTINCT o.order_id)::int AS order_count,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
               FROM customers cu
               JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               GROUP BY cu.city
               ORDER BY revenue DESC`
            );
            rows = res.rows;
            break;
          }
          case "average_order_value": {
            explanation = "Average order total across all orders.";
            const res = await db.query(
              `WITH order_totals AS (
                 SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
                 FROM orders o
                 JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                 GROUP BY o.order_id
               )
               SELECT COUNT(*)::int AS total_orders,
                      ROUND(AVG(order_total), 2)::numeric(10,2) AS avg_order_value,
                      MIN(order_total)::numeric(10,2) AS min_order_value,
                      MAX(order_total)::numeric(10,2) AS max_order_value
               FROM order_totals`
            );
            rows = res.rows;
            break;
          }
          case "price_history_variance": {
            explanation = "Historical order_items.unit_price vs current products.catalog_price.";
            const res = await db.query(
              `SELECT o.order_id, o.order_date, p.product_id, p.name AS product_name,
                      oi.unit_price AS sold_unit_price,
                      p.catalog_price AS current_catalog_price,
                      (p.catalog_price - oi.unit_price)::numeric(10,2) AS price_diff
               FROM order_items oi
               JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.unit_price <> p.catalog_price
               ORDER BY o.order_date`
            );
            rows = res.rows;
            break;
          }
          case "multi_item_orders": {
            explanation = "Orders containing multiple distinct line items.";
            const res = await db.query(
              `SELECT o.order_id, o.order_date, cu.name AS customer_name,
                      COUNT(oi.product_id)::int AS line_item_count,
                      SUM(oi.quantity)::int AS total_units,
                      SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS order_total
               FROM orders o
               JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               GROUP BY o.order_id, o.order_date, cu.name
               HAVING COUNT(oi.product_id) > 1
               ORDER BY o.order_id`
            );
            rows = res.rows;
            break;
          }
          case "repeat_customers": {
            explanation = "Customers with more than one order.";
            const res = await db.query(
              `SELECT cu.customer_id, cu.name, cu.city,
                      COUNT(o.order_id)::int AS order_count
               FROM customers cu
               JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
               GROUP BY cu.customer_id, cu.name, cu.city
               HAVING COUNT(o.order_id) > 1
               ORDER BY order_count DESC`
            );
            rows = res.rows;
            break;
          }
          case "order_summary_stats": {
            explanation = "High-level KPI summary for the signed-in company.";
            const res = await db.query(
              `SELECT
                 (SELECT COUNT(*)::int FROM customers) AS total_customers,
                 (SELECT COUNT(*)::int FROM products) AS total_products,
                 (SELECT COUNT(*)::int FROM orders) AS total_orders,
                 (SELECT COALESCE(SUM(quantity * unit_price), 0)::numeric(10,2) FROM order_items) AS gross_revenue`
            );
            rows = res.rows;
            break;
          }
        }

        return {
          company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
          question,
          explanation,
          rowCount: rows.length,
          results: rows,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  return server;
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, mcp-session-id, mcp-protocol-version",
    "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
  };
}

function renderSignInPage(queryString: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sign In — Stockroom Sales MCP Server</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; padding: 2rem; border-radius: 12px; width: 100%; max-width: 400px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    h1 { margin-top: 0; font-size: 1.4rem; }
    p { color: #94a3b8; font-size: 0.9rem; }
    label { display: block; margin-top: 1rem; font-size: 0.85rem; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; padding: 0.65rem; margin-top: 0.35rem; border-radius: 6px; border: 1px solid #334155; background: #0f172a; color: #fff; }
    button { width: 100%; margin-top: 1.25rem; padding: 0.75rem; border: none; border-radius: 6px; background: #3b82f6; color: white; font-weight: 600; cursor: pointer; }
    button.secondary { background: #334155; margin-top: 0.5rem; }
    #msg { margin-top: 1rem; font-size: 0.85rem; color: #f87171; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect to Stockroom Sales</h1>
    <p>Sign in or create an account to authorize Claude or ChatGPT.</p>
    <label>Name (for new accounts)<input id="name" type="text" placeholder="Hamza Khan" /></label>
    <label>Email<input id="email" type="email" placeholder="you@company.com" required /></label>
    <label>Password<input id="password" type="password" placeholder="Min 8 characters" required /></label>
    <button id="signin">Sign In & Authorize</button>
    <button id="signup" class="secondary">Create Account & Authorize</button>
    <div id="msg"></div>
  </div>
  <script>
    const qs = ${JSON.stringify(queryString)};
    const msg = document.getElementById('msg');

    async function completeOAuth() {
      if (!qs || !qs.includes('client_id=')) {
        msg.style.color = '#4ade80';
        msg.textContent = 'Signed in! You can now connect from Claude or ChatGPT.';
        return;
      }
      window.location.href = '/api/auth/oauth2/authorize' + qs;
    }

    document.getElementById('signin').onclick = async () => {
      msg.style.color = '#f87171';
      msg.textContent = 'Signing in...';
      const email = document.getElementById('email').value;
      const password = document.getElementById('password').value;
      const res = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (!res.ok) { msg.textContent = data.message || 'Sign-in failed'; return; }
      await completeOAuth();
    };

    document.getElementById('signup').onclick = async () => {
      msg.style.color = '#f87171';
      msg.textContent = 'Creating account & company...';
      const name = document.getElementById('name').value || 'User';
      const email = document.getElementById('email').value;
      const password = document.getElementById('password').value;
      const res = await fetch('/api/auth/sign-up/email', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password })
      });
      const data = await res.json();
      if (!res.ok) { msg.textContent = data.message || 'Sign-up failed'; return; }
      await completeOAuth();
    };
  </script>
</body>
</html>`;
}

export async function loadUserOrgContext(env: Env, userId: string): Promise<AuthContext | null> {
  const row = await env.DB.prepare(
    `SELECT u.id as userId, u.email, u.name, m.organizationId as orgId, m.role, o.name as orgName
     FROM user u
     JOIN member m ON m.userId = u.id
     JOIN organization o ON o.id = m.organizationId
     WHERE u.id = ?
     ORDER BY m.createdAt ASC
     LIMIT 1`
  )
    .bind(userId)
    .first<{
      userId: string;
      email: string;
      name: string;
      orgId: string;
      role: string;
      orgName: string;
    }>();

  return row ?? null;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return new Response(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [`${baseUrl}/api/auth`],
          bearer_methods_supported: ["header"],
        }),
        {
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin),
          },
        }
      );
    }

    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/oauth-authorization-server/api/auth" ||
      url.pathname === "/api/auth/.well-known/oauth-authorization-server"
    ) {
      const auth = createAuth(env, ctx);
      const discoveryRes = await auth.handler(
        new Request(`${baseUrl}/api/auth/.well-known/oauth-authorization-server`, request)
      );
      const headers = new Headers(discoveryRes.headers);
      Object.entries(corsHeaders(origin)).forEach(([k, v]) => headers.set(k, v));
      return new Response(discoveryRes.body, { status: discoveryRes.status, headers });
    }

    if (url.pathname === "/sign-in") {
      return new Response(renderSignInPage(url.search), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/consent") {
      return new Response(
        `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8" /><title>Authorizing...</title></head>
<body style="background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
  <p id="status">Completing authorization...</p>
  <script>
    (async () => {
      const oauthQuery = window.location.search.startsWith('?')
        ? window.location.search.slice(1)
        : window.location.search;
      const res = await fetch('/api/auth/oauth2/consent', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery })
      });
      const data = await res.json().catch(() => ({}));
      const target = data.redirectURI || data.redirect_uri || data.url;
      if (target) {
        window.location.href = target;
      } else if (res.redirected) {
        window.location.href = res.url;
      } else {
        document.getElementById('status').textContent =
          data.error_description || data.message || JSON.stringify(data) || 'Authorization failed.';
      }
    })();
  </script>
</body>
</html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    if (url.pathname.startsWith("/api/auth")) {
      let authRequest = request;

      if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        if (
          uris.some(
            (u) =>
              typeof u === "string" &&
              (u.startsWith("http://127.0.0.1") || u.startsWith("http://localhost"))
          )
        ) {
          body.application_type = "native";
          body.type = "native";
          body.token_endpoint_auth_method = body.token_endpoint_auth_method ?? "none";
        }
        authRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: JSON.stringify(body),
        });
      }

      const auth = createAuth(env, ctx);
      const authRes = await auth.handler(authRequest);
      const headers = new Headers(authRes.headers);
      Object.entries(corsHeaders(origin)).forEach(([k, v]) => headers.set(k, v));
      return new Response(authRes.body, { status: authRes.status, headers });
    }

    if (url.pathname === "/mcp") {
      const auth = createAuth(env, ctx);
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = claims.sub;
          if (!userId) {
            return new Response(
              JSON.stringify({ error: "unauthorized", message: "Missing user subject in token." }),
              { status: 401, headers: { "Content-Type": "application/json" } }
            );
          }

          const authCtx = await loadUserOrgContext(env, userId);
          if (!authCtx) {
            return new Response(
              JSON.stringify({ error: "forbidden", message: "User does not belong to any company." }),
              { status: 403, headers: { "Content-Type": "application/json" } }
            );
          }

          const server = createServer(env, authCtx);
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          await server.connect(transport);
          return transport.handleRequest(req);
        },
        {
          resource: `${baseUrl}/mcp`,
        }
      );

      const mcpRes = await protectedHandler(request);
      const headers = new Headers(mcpRes.headers);
      Object.entries(corsHeaders(origin)).forEach(([k, v]) => headers.set(k, v));
      return new Response(mcpRes.body, { status: mcpRes.status, headers });
    }

    return new Response("Stockroom Sales MCP Server — Step 06 (Hyperdrive + RLS)", {
      status: 200,
      headers: corsHeaders(origin),
    });
  },
};