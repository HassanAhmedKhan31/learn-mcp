import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { createAuth } from "./auth";
import {
  type MultiTenantEnv,
  type TenantContext,
  TenantAccessError,
  resolveTenantContext,
  forTenant,
  tenantKey,
  requireAdmin,
} from "./tenant";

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

interface CompanySettings {
  orgId: string;
  currency: string;
  fiscalYearStart: number;
  salesThreshold: string;
  updatedAt: string;
}

export function createServer(env: MultiTenantEnv, ctx: TenantContext): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-server",
    version: "3.0.0",
  });

  // 1. Tool: list_orders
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
        limit: z.number().int().min(1).max(50).default(10).describe("Number of orders per page (1-50)"),
        offset: z.number().int().min(0).default(0).describe("Number of orders to skip for pagination"),
      },
    },
    async ({ status, limit, offset }) => {
      const data = await forTenant(env, ctx, async (db) => {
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
          company: { orgId: ctx.orgId, orgName: ctx.orgName, tier: ctx.tier },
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

  // 2. Tool: get_sales_summary
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Retrieve executive sales KPIs, status breakdown, and top-performing products for the signed-in company.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        topLimit: z.number().int().min(1).max(20).default(5).describe("Number of top products to return"),
      },
    },
    async ({ topLimit }) => {
      const summary = await forTenant(env, ctx, async (db) => {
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
          company: { orgId: ctx.orgId, orgName: ctx.orgName, tier: ctx.tier },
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

  // 3. Tool: create_order
  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Atomically create a new sales order and its line items for a customer in the signed-in company, locking catalog unit prices at checkout.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        customerId: z.string().min(1).describe("Customer ID belonging to your company"),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format")
          .optional()
          .describe("Order date in YYYY-MM-DD format (defaults to today)"),
        status: z.enum(["pending", "completed"]).default("completed").describe("Initial order status"),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).describe("Product ID"),
              quantity: z.number().int().min(1).max(1000).describe("Quantity ordered"),
            })
          )
          .min(1)
          .describe("One or more line items to include in the order"),
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const created = await forTenant(env, ctx, async (db) => {
        const custRes = await db.query<{ customer_id: string; name: string; city: string }>(
          `SELECT customer_id, name, city FROM customers WHERE customer_id = $1`,
          [customerId]
        );

        if (custRes.rowCount === 0) {
          throw new Error(`Customer '${customerId}' not found in your organization.`);
        }

        const qtyByProduct = new Map<string, number>();
        for (const item of items) {
          qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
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
          throw new Error(`Product(s) not found in your organization: ${missing.join(", ")}`);
        }

        const productMap = new Map(prodRes.rows.map((p) => [p.product_id, p]));
        const orderId = `ORD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
        const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);

        await db.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::date, $5)`,
          [ctx.orgId, orderId, customerId, effectiveDate, status]
        );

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
            [ctx.orgId, orderId, productId, quantity, prod.catalog_price]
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
          company: { orgId: ctx.orgId, orgName: ctx.orgName, tier: ctx.tier },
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

  // 4. Tool: describe_schema
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Normalized Sales Schema",
      description:
        "Inspect the tables, columns, primary keys, foreign keys, and normalization rules (1NF, 2NF, 3NF) of the sales database.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        includeStaging: z.boolean().optional().default(false).describe("Include staging tables if accessible"),
      },
    },
    async ({ includeStaging }) => {
      const payload = await forTenant(env, ctx, async (db) => {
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
          company: { orgId: ctx.orgId, orgName: ctx.orgName, tier: ctx.tier },
          columns: tables.rows,
          keysAndConstraints: constraints.rows,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    }
  );

  // 5. Tool: answer_business_question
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
      const result = await forTenant(env, ctx, async (db) => {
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
          company: { orgId: ctx.orgId, orgName: ctx.orgName, tier: ctx.tier },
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

  // 6. Tool: list_my_companies
  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all companies the signed-in user belongs to, showing their role, tenancy tier, and which company is active for this session.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const rows = await env.DB.prepare(
        `SELECT
           o.id AS orgId,
           o.name AS orgName,
           o.slug AS slug,
           m.role AS role,
           COALESCE(t.tier, 'shared') AS tier
         FROM member m
         JOIN organization o ON o.id = m.organizationId
         LEFT JOIN tenants t ON t.org_id = o.id
         WHERE m.userId = ?
         ORDER BY m.createdAt ASC`
      )
        .bind(ctx.userId)
        .all<{
          orgId: string;
          orgName: string;
          slug: string;
          role: string;
          tier: string;
        }>();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                activeCompany: {
                  orgId: ctx.orgId,
                  orgName: ctx.orgName,
                  role: ctx.role,
                  tier: ctx.tier,
                },
                companies: rows.results ?? [],
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 7. Tool: get_company_settings (Reads tenant-scoped KV cache first, falls back to Postgres)
  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read company settings (currency, fiscal year start month, sales threshold) for the active company using tenant-scoped KV caching.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const cacheKey = tenantKey(ctx, "settings");

      if (env.SETTINGS_KV) {
        const cached = await env.SETTINGS_KV.get<CompanySettings>(cacheKey, "json");
        if (cached && cached.orgId === ctx.orgId) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { source: "kv_cache", company: ctx.orgName, settings: cached },
                  null,
                  2
                ),
              },
            ],
          };
        }
      }

      const settings = await forTenant(env, ctx, async (db) => {
        await db.query(
          `INSERT INTO company_settings (org_id)
           VALUES ($1)
           ON CONFLICT (org_id) DO NOTHING`,
          [ctx.orgId]
        );

        const res = await db.query<{
          org_id: string;
          currency: string;
          fiscal_year_start: number;
          sales_threshold: string;
          updated_at: string;
        }>(
          `SELECT org_id, currency, fiscal_year_start, sales_threshold::text, updated_at::text
           FROM company_settings
           WHERE org_id = $1`,
          [ctx.orgId]
        );

        const row = res.rows[0];
        return {
          orgId: row.org_id,
          currency: row.currency,
          fiscalYearStart: row.fiscal_year_start,
          salesThreshold: Number(row.sales_threshold).toFixed(2),
          updatedAt: row.updated_at,
        } satisfies CompanySettings;
      });

      if (env.SETTINGS_KV) {
        await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings), {
          expirationTtl: 3600,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { source: "database", company: ctx.orgName, settings },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 8. Tool: update_company_settings (Admin/Owner only; updates Postgres + refreshes KV cache)
  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Update currency, fiscal year start month (1-12), or high-value sales threshold for the active company. Requires admin or owner role.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        currency: z
          .string()
          .length(3)
          .transform((s) => s.toUpperCase())
          .optional()
          .describe("3-letter ISO currency code (e.g. 'USD', 'EUR', 'PKR')"),
        fiscalYearStart: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Fiscal year start month (1 = January .. 12 = December)"),
        salesThreshold: z
          .number()
          .nonnegative()
          .optional()
          .describe("High-value order threshold amount"),
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      requireAdmin(ctx);

      const updated = await forTenant(env, ctx, async (db) => {
        const res = await db.query<{
          org_id: string;
          currency: string;
          fiscal_year_start: number;
          sales_threshold: string;
          updated_at: string;
        }>(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
           VALUES (
             $1,
             COALESCE($2, 'USD'),
             COALESCE($3, 1),
             COALESCE($4::numeric, 1000.00),
             NOW()
           )
           ON CONFLICT (org_id) DO UPDATE SET
             currency = COALESCE($2, company_settings.currency),
             fiscal_year_start = COALESCE($3, company_settings.fiscal_year_start),
             sales_threshold = COALESCE($4::numeric, company_settings.sales_threshold),
             updated_at = NOW()
           RETURNING org_id, currency, fiscal_year_start, sales_threshold::text, updated_at::text`,
          [ctx.orgId, currency ?? null, fiscalYearStart ?? null, salesThreshold ?? null]
        );

        const row = res.rows[0];
        return {
          orgId: row.org_id,
          currency: row.currency,
          fiscalYearStart: row.fiscal_year_start,
          salesThreshold: Number(row.sales_threshold).toFixed(2),
          updatedAt: row.updated_at,
        } satisfies CompanySettings;
      });

      if (env.SETTINGS_KV) {
        const cacheKey = tenantKey(ctx, "settings");
        await env.SETTINGS_KV.put(cacheKey, JSON.stringify(updated), {
          expirationTtl: 3600,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                message: "Company settings updated.",
                company: ctx.orgName,
                settings: updated,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 9. Tool: invite_member (Admin/Owner only)
  server.registerTool(
    "invite_member",
    {
      title: "Invite Member to Company",
      description:
        "Add an existing registered user by email to the active company with 'member' or 'admin' role. Requires admin or owner role.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        email: z.string().email().describe("Email address of the user to add"),
        role: z.enum(["member", "admin"]).default("member").describe("Role to assign in this company"),
      },
    },
    async ({ email, role }) => {
      requireAdmin(ctx);

      const targetUser = await env.DB.prepare(
        `SELECT id, email, name FROM user WHERE LOWER(email) = LOWER(?) LIMIT 1`
      )
        .bind(email.trim())
        .first<{ id: string; email: string; name: string }>();

      if (!targetUser) {
        throw new Error(
          `No registered user found with email '${email}'. Ask them to create an account on /sign-in first.`
        );
      }

      const existing = await env.DB.prepare(
        `SELECT id, role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`
      )
        .bind(ctx.orgId, targetUser.id)
        .first<{ id: string; role: string }>();

      if (existing) {
        await env.DB.prepare(`UPDATE member SET role = ? WHERE id = ?`)
          .bind(role, existing.id)
          .run();

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  message: `Updated ${targetUser.email}'s role to '${role}' in ${ctx.orgName}.`,
                  member: { userId: targetUser.id, email: targetUser.email, role },
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const memberId = `mem_${crypto.randomUUID().replace(/-/g, "")}`;
      const now = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
      )
        .bind(memberId, ctx.orgId, targetUser.id, role, now)
        .run();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                message: `Added ${targetUser.email} to ${ctx.orgName} as '${role}'.`,
                member: { memberId, userId: targetUser.id, email: targetUser.email, role },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 10. Tool: remove_member (Admin/Owner only; takes effect immediately on next request)
  server.registerTool(
    "remove_member",
    {
      title: "Remove Member from Company",
      description:
        "Remove a user from the active company by email. Revokes their access on the very next request. Requires admin or owner role.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        email: z.string().email().describe("Email address of the member to remove"),
      },
    },
    async ({ email }) => {
      requireAdmin(ctx);

      const memberRow = await env.DB.prepare(
        `SELECT m.id AS memberId, m.userId, m.role, u.email, u.name
         FROM member m
         JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ? AND LOWER(u.email) = LOWER(?)
         LIMIT 1`
      )
        .bind(ctx.orgId, email.trim())
        .first<{
          memberId: string;
          userId: string;
          role: string;
          email: string;
          name: string;
        }>();

      if (!memberRow) {
        throw new Error(`User '${email}' is not a member of ${ctx.orgName}.`);
      }

      if (memberRow.role === "owner") {
        const ownerCount = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM member WHERE organizationId = ? AND role = 'owner'`
        )
          .bind(ctx.orgId)
          .first<{ cnt: number }>();

        if ((ownerCount?.cnt ?? 0) <= 1) {
          throw new Error(`Cannot remove the last owner of ${ctx.orgName}.`);
        }
      }

      await env.DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
        .bind(memberRow.memberId, ctx.orgId)
        .run();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                message: `Removed ${memberRow.email} from ${ctx.orgName}. Access is revoked immediately.`,
                removed: { userId: memberRow.userId, email: memberRow.email },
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
    .card { background: #1e293b; padding: 2rem; border-radius: 12px; width: 100%; max-width: 420px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    h1 { margin-top: 0; font-size: 1.4rem; }
    p { color: #94a3b8; font-size: 0.9rem; }
    label { display: block; margin-top: 1rem; font-size: 0.85rem; color: #cbd5e1; }
    input, select { width: 100%; box-sizing: border-box; padding: 0.65rem; margin-top: 0.35rem; border-radius: 6px; border: 1px solid #334155; background: #0f172a; color: #fff; }
    button { width: 100%; margin-top: 1.25rem; padding: 0.75rem; border: none; border-radius: 6px; background: #3b82f6; color: white; font-weight: 600; cursor: pointer; }
    button.secondary { background: #334155; margin-top: 0.5rem; }
    #org-picker { display: none; margin-top: 1rem; }
    #msg { margin-top: 1rem; font-size: 0.85rem; color: #f87171; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect to Stockroom Sales</h1>
    <p>Sign in or create an account to authorize Claude or ChatGPT.</p>
    <div id="auth-form">
      <label>Name (for new accounts)<input id="name" type="text" placeholder="Hamza Khan" /></label>
      <label>Email<input id="email" type="email" placeholder="you@company.com" required /></label>
      <label>Password<input id="password" type="password" placeholder="Min 8 characters" required /></label>
      <button id="signin">Sign In</button>
      <button id="signup" class="secondary">Create Account</button>
    </div>
    <div id="org-picker">
      <label>Select Company to Connect
        <select id="org-select"></select>
      </label>
      <button id="continue-org">Continue & Authorize</button>
    </div>
    <div id="msg"></div>
  </div>
  <script>
    const qs = ${JSON.stringify(queryString)};
    const msg = document.getElementById('msg');

    function finishOAuth() {
      if (!qs || !qs.includes('client_id=')) {
        msg.style.color = '#4ade80';
        msg.textContent = 'Company selected! You can now connect from Claude or ChatGPT.';
        return;
      }
      window.location.href = '/api/auth/oauth2/authorize' + qs;
    }

    async function chooseCompanyAndAuthorize() {
      const orgRes = await fetch('/api/auth/organization/list', { credentials: 'include' });
      const orgs = await orgRes.json().catch(() => []);
      if (!Array.isArray(orgs) || orgs.length <= 1) {
        if (Array.isArray(orgs) && orgs.length === 1) {
          await fetch('/api/auth/organization/set-active', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ organizationId: orgs[0].id })
          });
        }
        finishOAuth();
        return;
      }

      document.getElementById('auth-form').style.display = 'none';
      const picker = document.getElementById('org-picker');
      const select = document.getElementById('org-select');
      select.innerHTML = orgs.map(o => '<option value="' + o.id + '">' + o.name + '</option>').join('');
      picker.style.display = 'block';
      msg.style.color = '#94a3b8';
      msg.textContent = 'You belong to multiple companies. Choose which company this connection should access.';

      document.getElementById('continue-org').onclick = async () => {
        await fetch('/api/auth/organization/set-active', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ organizationId: select.value })
        });
        finishOAuth();
      };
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
      await chooseCompanyAndAuthorize();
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
      await chooseCompanyAndAuthorize();
    };
  </script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: MultiTenantEnv, ctx: ExecutionContext): Promise<Response> {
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
          try {
            const tenantCtx = await resolveTenantContext(env, claims);
            const server = createServer(env, tenantCtx);
            const transport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
            });
            await server.connect(transport);
            return transport.handleRequest(req);
          } catch (err) {
            if (err instanceof TenantAccessError) {
              return new Response(
                JSON.stringify({
                  error: err.status === 401 ? "unauthorized" : "forbidden",
                  message: err.message,
                }),
                { status: err.status, headers: { "Content-Type": "application/json" } }
              );
            }
            throw err;
          }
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

    return new Response("Stockroom Sales MCP Server — Step 07 (Multi-Tenancy)", {
      status: 200,
      headers: corsHeaders(origin),
    });
  },
};