import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { requireMcpAuth } from "@better-auth/mcp";
import { neon } from "@neondatabase/serverless";
import { z } from "zod";
import { createAuth, type Env } from "./auth";

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  orgId: string;
  orgName: string;
  role: string;
}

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

export function createServer(env: Env, authCtx: AuthContext): McpServer {
  const sql = neon(env.DATABASE_URL);
  const server = new McpServer({
    name: "stockroom-sales-server",
    version: "1.0.0",
  });

  // 1. Tool: describe_schema
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Normalized Sales Schema",
      description:
        "Inspect the tables, columns, primary keys, foreign keys, and normalization rules (1NF, 2NF, 3NF) of the sales database so you can explain the relational design.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        includeStaging: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include the unnormalized staging.flat_sales table for comparison"),
      },
    },
    async ({ includeStaging }) => {
      const tables = await sql`
        SELECT table_schema, table_name, column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'public'
           OR (${includeStaging} AND table_schema = 'staging')
        ORDER BY table_schema, table_name, ordinal_position
      `;

      const constraints = await sql`
        SELECT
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
        ORDER BY tc.table_schema, tc.table_name, tc.constraint_type, kcu.ordinal_position
      `;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
                normalizationDesign: {
                  firstNormalForm:
                    "Atomic values in every cell; multi-product comma-separated strings in staging.flat_sales split into individual order_items rows.",
                  secondNormalForm:
                    "Every non-key column depends on the entire composite key (org_id, order_id, product_id); order_date/customer_id moved to orders, product name/category moved to products.",
                  thirdNormalForm:
                    "No transitive dependencies; customer name/email/city isolated in customers, category name isolated in categories.",
                  deliberateCopyOnPurpose:
                    "order_items.unit_price stores the historical price at checkout so catalog price updates in products never rewrite past invoices.",
                  tenantIsolation:
                    "Every table includes org_id in its PRIMARY KEY and composite FOREIGN KEYs so one company can never reference another company's rows.",
                },
                columns: tables,
                keysAndConstraints: constraints,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 2. Tool: answer_business_question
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
      const orgId = authCtx.orgId;
      let rows: Record<string, unknown>[] = [];
      let explanation = "";

      switch (question as BusinessQuestion) {
        case "monthly_revenue":
          explanation = "Total completed order revenue grouped by calendar month.";
          rows = await sql`
            SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                   COUNT(DISTINCT o.order_id)::int AS order_count,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
            FROM orders o
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = ${orgId} AND o.status = 'completed'
            GROUP BY 1
            ORDER BY 1
          `;
          break;

        case "top_products":
          explanation = "Products ranked by total units sold and revenue.";
          rows = await sql`
            SELECT p.product_id, p.name AS product_name, c.name AS category,
                   SUM(oi.quantity)::int AS units_sold,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS total_revenue
            FROM order_items oi
            JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
            WHERE oi.org_id = ${orgId}
            GROUP BY p.product_id, p.name, c.name
            ORDER BY total_revenue DESC
          `;
          break;

        case "best_customers":
          explanation = "Customers ranked by lifetime spend and order count.";
          rows = await sql`
            SELECT cu.customer_id, cu.name, cu.email, cu.city,
                   COUNT(DISTINCT o.order_id)::int AS orders_placed,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS total_spent
            FROM customers cu
            JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE cu.org_id = ${orgId}
            GROUP BY cu.customer_id, cu.name, cu.email, cu.city
            ORDER BY total_spent DESC
          `;
          break;

        case "revenue_by_category":
          explanation = "Sales breakdown across normalized product categories.";
          rows = await sql`
            SELECT c.category_id, c.name AS category_name,
                   SUM(oi.quantity)::int AS units_sold,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
            FROM categories c
            JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
            JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
            WHERE c.org_id = ${orgId}
            GROUP BY c.category_id, c.name
            ORDER BY revenue DESC
          `;
          break;

        case "revenue_by_city":
          explanation = "Customer revenue aggregated by single authoritative customer city in 3NF.";
          rows = await sql`
            SELECT cu.city,
                   COUNT(DISTINCT cu.customer_id)::int AS customer_count,
                   COUNT(DISTINCT o.order_id)::int AS order_count,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
            FROM customers cu
            JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE cu.org_id = ${orgId}
            GROUP BY cu.city
            ORDER BY revenue DESC
          `;
          break;

        case "average_order_value":
          explanation = "Average order total across all completed orders.";
          rows = await sql`
            WITH order_totals AS (
              SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
              FROM orders o
              JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              WHERE o.org_id = ${orgId}
              GROUP BY o.order_id
            )
            SELECT COUNT(*)::int AS total_orders,
                   ROUND(AVG(order_total), 2)::numeric(10,2) AS avg_order_value,
                   MIN(order_total)::numeric(10,2) AS min_order_value,
                   MAX(order_total)::numeric(10,2) AS max_order_value
            FROM order_totals
          `;
          break;

        case "price_history_variance":
          explanation =
            "Shows historical order_items.unit_price vs current products.catalog_price (demonstrating our intentional copy-on-purpose).";
          rows = await sql`
            SELECT o.order_id, o.order_date, p.product_id, p.name AS product_name,
                   oi.unit_price AS sold_unit_price,
                   p.catalog_price AS current_catalog_price,
                   (p.catalog_price - oi.unit_price)::numeric(10,2) AS price_diff
            FROM order_items oi
            JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE oi.org_id = ${orgId} AND oi.unit_price <> p.catalog_price
            ORDER BY o.order_date
          `;
          break;

        case "multi_item_orders":
          explanation = "Orders containing multiple distinct line items (1NF decomposition).";
          rows = await sql`
            SELECT o.order_id, o.order_date, cu.name AS customer_name,
                   COUNT(oi.product_id)::int AS line_item_count,
                   SUM(oi.quantity)::int AS total_units,
                   SUM(oi.quantity * oi.unit_price)::numeric(10,2) AS order_total
            FROM orders o
            JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = ${orgId}
            GROUP BY o.order_id, o.order_date, cu.name
            HAVING COUNT(oi.product_id) > 1
            ORDER BY o.order_id
          `;
          break;

        case "repeat_customers":
          explanation = "Customers with more than one order.";
          rows = await sql`
            SELECT cu.customer_id, cu.name, cu.city,
                   COUNT(o.order_id)::int AS order_count
            FROM customers cu
            JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            WHERE cu.org_id = ${orgId}
            GROUP BY cu.customer_id, cu.name, cu.city
            HAVING COUNT(o.order_id) > 1
            ORDER BY order_count DESC
          `;
          break;

        case "order_summary_stats":
          explanation = "High-level KPI summary for the signed-in company.";
          rows = await sql`
            SELECT
              (SELECT COUNT(*)::int FROM customers WHERE org_id = ${orgId}) AS total_customers,
              (SELECT COUNT(*)::int FROM products WHERE org_id = ${orgId}) AS total_products,
              (SELECT COUNT(*)::int FROM orders WHERE org_id = ${orgId}) AS total_orders,
              (SELECT COALESCE(SUM(quantity * unit_price), 0)::numeric(10,2) FROM order_items WHERE org_id = ${orgId}) AS gross_revenue
          `;
          break;
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                company: { orgId: authCtx.orgId, orgName: authCtx.orgName },
                question,
                explanation,
                rowCount: rows.length,
                results: rows,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 3. Tool: compare_designs
  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Run the same analytical check against the unnormalized staging.flat_sales table and the normalized 3NF tables to expose update, insert, and delete anomalies.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        focus: z
          .enum(["customer_city_anomaly", "multi_product_1nf_anomaly", "category_drift_anomaly"])
          .default("customer_city_anomaly")
          .describe("Which normalization anomaly to demonstrate side-by-side"),
      },
    },
    async ({ focus }) => {
      const orgId = authCtx.orgId;

      if (focus === "customer_city_anomaly") {
        const flatRows = await sql`
          SELECT customer_id, customer_name,
                 ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_in_spreadsheet,
                 COUNT(*)::int AS order_rows
          FROM staging.flat_sales
          GROUP BY customer_id, customer_name
          HAVING COUNT(DISTINCT customer_city) > 1
        `;

        const normalizedRows = await sql`
          SELECT customer_id, name, city AS single_authoritative_city
          FROM customers
          WHERE org_id = ${orgId} AND customer_id = 'CUST-03'
        `;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  anomalyType: "3NF Update Anomaly (Transitive Dependency)",
                  whyItHappens:
                    "In staging.flat_sales, customer_city depends on customer_id rather than order_id. Updating Sara Malik's city on ORD-1006 left ORD-1003 saying Islamabad, giving one customer two cities.",
                  flatSpreadsheetResult: flatRows,
                  normalized3nfResult: normalizedRows,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (focus === "multi_product_1nf_anomaly") {
        const flatMulti = await sql`
          SELECT order_id, product_codes, product_names, unit_prices, quantities
          FROM staging.flat_sales
          WHERE product_codes LIKE '%,%'
          ORDER BY order_id
        `;

        const normalizedItems = await sql`
          SELECT oi.order_id, oi.product_id, p.name AS product_name, oi.quantity, oi.unit_price,
                 (oi.quantity * oi.unit_price)::numeric(10,2) AS line_total
          FROM order_items oi
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = ${orgId} AND oi.order_id IN ('ORD-1002', 'ORD-1005', 'ORD-1012')
          ORDER BY oi.order_id, oi.product_id
        `;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  anomalyType: "1NF Repeating Groups Violation",
                  whyItHappens:
                    "staging.flat_sales packs comma-separated product_codes, unit_prices, and quantities into single text cells, breaking SQL SUM() and JOIN operations.",
                  flatSpreadsheetResult: flatMulti,
                  normalized3nfResult: normalizedItems,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const flatCategories = await sql`
        SELECT order_id, product_codes, product_names, category_name
        FROM staging.flat_sales
        WHERE product_codes LIKE '%SKU-105%'
        ORDER BY order_id
      `;

      const normalizedCategories = await sql`
        SELECT p.product_id, p.name AS product_name, c.name AS single_authoritative_category
        FROM products p
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE p.org_id = ${orgId} AND p.product_id = 'SKU-105'
      `;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                anomalyType: "2NF / 3NF Partial & Transitive Dependency Anomaly",
                whyItHappens:
                  "Repeating category_name on every order line caused multi-item orders (like ORD-1012) to mislabel SKU-106 under Audio instead of Peripherals.",
                flatSpreadsheetResult: flatCategories,
                normalized3nfResult: normalizedCategories,
              },
              null,
              2
            ),
          },
        ],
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
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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

    return new Response("Stockroom Sales MCP Server — Step 05", {
      status: 200,
      headers: corsHeaders(origin),
    });
  },
};