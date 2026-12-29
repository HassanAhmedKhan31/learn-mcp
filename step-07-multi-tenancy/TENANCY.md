# Multi-Tenancy Architecture Decision Record (`TENANCY.md`)

## 1. Context & Requirements

Stockroom's MCP sales server must serve two distinct customer segments from a single Cloudflare Workers deployment (`learn-mcp-step-07`):
- **Shared-tier distributors:** Many small and mid-sized companies on a standard plan that need strong logical isolation with minimal per-tenant infrastructure overhead.
- **Enterprise-tier retailers:** Large customers that contractually require dedicated database isolation, independent backup/restore lifecycles, and custom identity provider (SSO) integration.

A single cross-tenant leak would end Stockroom's business, and the server cannot rely on the LLM or tool inputs to supply or filter `org_id`.

---

## 2. Isolation Model Comparison

| Dimension | Shared Schema + Row-Level Security (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **Data Isolation** | Logical isolation via `org_id` columns + PostgreSQL RLS (`current_setting('app.tenant_id', true)`). Protected against missing `WHERE` clauses, but shares compute, memory, and catalog tables. | Namespace isolation (`org_<id>.orders`). Prevents accidental cross-schema table joins without explicit qualification, but shares one database engine, connection pool, and system catalogs. | Physical storage, WAL, and compute isolation per tenant (dedicated Neon database/branch/project and dedicated Hyperdrive config). |
| **Cost & Efficiency** | **Lowest.** Amortizes one database and one Hyperdrive pool across thousands of tenants; scales cleanly to zero when idle. | **Moderate.** One database, but PostgreSQL catalog bloat (`pg_class`, `pg_attribute`) and per-schema stats degrade performance past a few hundred tenants. | **Highest.** Dedicated database/branch and dedicated Hyperdrive binding per enterprise tenant. |
| **Schema Migrations** | **Simple.** Run numbered migrations once against the shared database. | **Complex.** Must loop migrations across $N$ schemas atomically; partial failures leave schemas out of sync. | **Manageable at low $N$.** Migration runner iterates over registered tenant database bindings (`npm run migrate:all`). |
| **Noisy Neighbours** | **Vulnerable.** Heavy queries or large bulk writes from one tenant share CPU/IOPS with others unless throttled at the app/KV layer. | **Vulnerable.** All schemas still contend for the same Neon compute CPU, RAM, and disk IOPS. | **Eliminated.** Enterprise workloads run on isolated database resources and their own Hyperdrive connection pool. |
| **Backups & Restores** | Point-in-time recovery restores the entire database; single-tenant restore requires custom logical export/import. | Per-schema `pg_dump` is possible, though PITR remains database-wide. | **Native.** Independent Neon branches, snapshots, and point-in-time restores per enterprise tenant. |
| **Compliance & Residency** | Suitable for standard B2B SaaS; harder to satisfy strict contractual "single-tenant database" clauses. | Often insufficient for enterprise procurement rules requiring separate databases or encryption boundaries. | **Meets strict enterprise requirements** (dedicated DB, isolated credentials, custom SSO). |

---

## 3. Architectural Decision

We adopt a **hybrid two-tier isolation model** behind a single `forTenant()` data-access router:

1. **Default (`shared` tier) — Shared Schema + PostgreSQL Row-Level Security (RLS):**
   - Used for all standard distributors.
   - All business tables (`categories`, `products`, `customers`, `orders`, `order_items`, `company_settings`) carry `org_id` with `FORCE ROW LEVEL SECURITY` and `tenant_isolation` policies comparing `org_id = current_setting('app.tenant_id', true)`.
   - Routed through the shared `HYPERDRIVE` binding using a transaction-local `SELECT set_config('app.tenant_id', $1, true)` inside `BEGIN ... COMMIT` so pooled connections never leak tenant state.
2. **Enterprise (`dedicated` tier) — Dedicated Neon Database per Tenant:**
   - Used for enterprise retailers that pay for or contractually require physical database isolation.
   - Registered in the central `tenants` registry (`org_id`, `tier = 'dedicated'`, `hyperdrive_binding`).
   - Routed through a dedicated Hyperdrive config (`HYPERDRIVE_ENTERPRISE`) pointing to that customer's isolated Neon database. Even in a dedicated database, we run the exact same migrations and RLS policies (defense in depth) and keep all tool handlers completely unaware of which tier they are querying.

---

## 4. Server Data-Touchpoint Audit & Tenant Context Propagation

Every incoming `/mcp` request resolves an immutable `TenantContext` (`{ orgId, userId, role, tier }`) once at the transport boundary from the verified Better Auth OAuth token **and** a live database check against `member` + `tenants`:

| Touchpoint | What Data It Touches | How `TenantContext` Is Enforced |
| :--- | :--- | :--- |
| **Auth & Session Boundary (`src/auth.ts`, `src/tenant.ts`)** | `session`, `user`, `organization`, `member`, `tenants` | `orgId` and `userId` are extracted solely from the verified Better Auth token (`activeOrganizationId`). Every request queries `member` for current membership and `role` (so removed members or demoted admins lose access immediately without waiting for token expiry) and resolves `tier` + DB binding from `tenants`. |
| **Read Tools (`describe_schema`, `get_sales_summary`, `list_orders`, `answer_business_question`)** | `categories`, `products`, `customers`, `orders`, `order_items` | Executed via `forTenant(env, ctx, fn)`. Router selects shared or dedicated Hyperdrive binding, opens a transaction, sets `app.tenant_id = ctx.orgId`, and enforces RLS. No tool accepts `org_id` or `user_id` as input. |
| **Write Tool (`create_order`)** | `customers`, `products`, `orders`, `order_items` | Executed atomically inside `forTenant(env, ctx, fn)`. Customer and product lookups are scoped by RLS to `ctx.orgId`, and inserted `orders`/`order_items` rows stamp `ctx.orgId`. |
| **Company & Admin Tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`)** | `member`, `organization`, `invitation`, `company_settings`, Workers KV | `list_my_companies` queries memberships for `ctx.userId` and instructs the user to reconnect to switch orgs. `update_company_settings`, `invite_member`, and `remove_member` require `ctx.role === 'owner' || ctx.role === 'admin'`, returning a 403/forbidden error for regular `member` roles. |
| **Workers KV Cache (`SETTINGS_KV`)** | Per-company settings (`currency`, `fiscalYearStart`, `salesThreshold`) | All keys are constructed exclusively via `tenantKey(ctx, "settings")` -> `org:${ctx.orgId}:settings`. `update_company_settings` writes to Postgres via `forTenant` and invalidates `tenantKey(ctx, "settings")`. |
| **MCP Resources & Prompts (if registered)** | Company summaries, schema prompts, order lookups | Receive `ctx` from the authenticated request scope; resource URI parameters (e.g., `orderId`) are always queried inside `forTenant(env, ctx, fn)` so guessed IDs from another tenant return not-found. |
| **Future Async Primitives (Durable Objects, Queues, Workflows, Logs)** | Background jobs, stateful objects, audit logs | Durable Object names use `tenantObjectName(ctx, name)` (`org:${ctx.orgId}:${name}`). Queue messages, Workflow payloads, and events require `TenantEnvelope` (`{ orgId, userId, requestId }`) and re-verify membership before execution. Structured logs tag `orgId` and `userId` without logging secrets or cross-tenant payloads. |

---

## 5. Cross-Tenant Isolation Test Results

*(To be populated after running `npm test` on `tests/tenancy/` in Prompt 7.)*