import { Client } from "pg";
import type { Env } from "./auth";

export type TenantTier = "shared" | "dedicated";
export type OrgRole = "owner" | "admin" | "member";

export interface TenantContext {
  orgId: string;
  orgName: string;
  userId: string;
  email: string;
  name: string;
  role: OrgRole;
  tier: TenantTier;
  hyperdriveBinding: string;
}

export interface TenantEnvelope<T = unknown> {
  orgId: string;
  userId: string;
  requestId: string;
  payload: T;
}

export type MultiTenantEnv = Env & {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  SETTINGS_KV?: KVNamespace;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
};

/**
 * Tenant-scoped Workers KV key builder: org:<orgId>:<part1>:<part2>...
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  if (!ctx.orgId || !ctx.orgId.trim()) {
    throw new Error("Cannot build tenantKey without orgId.");
  }
  const cleanParts = parts
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.includes(":"));
  if (cleanParts.length === 0) {
    throw new Error("tenantKey requires at least one non-empty key segment.");
  }
  return `org:${ctx.orgId}:${cleanParts.join(":")}`;
}

/**
 * Tenant-scoped Durable Object name builder: org:<orgId>:<name>
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId">,
  name = "default"
): string {
  if (!ctx.orgId || !ctx.orgId.trim()) {
    throw new Error("Cannot build tenantObjectName without orgId.");
  }
  return `org:${ctx.orgId}:${name.trim() || "default"}`;
}

/**
 * Wraps background queue messages, Workflow params, tasks, or events with verified tenant identity.
 */
export function createTenantEnvelope<T>(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  payload: T,
  requestId: string = crypto.randomUUID()
): TenantEnvelope<T> {
  if (!ctx.orgId || !ctx.userId) {
    throw new Error("TenantEnvelope requires both orgId and userId.");
  }
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
    payload,
  };
}

/**
 * Asserts that the caller holds an admin or owner role in the active company.
 */
export function requireAdmin(ctx: TenantContext): void {
  if (ctx.role !== "owner" && ctx.role !== "admin") {
    throw new TenantAccessError(
      403,
      `Forbidden: '${ctx.role}' role cannot perform administrative actions in ${ctx.orgName}.`
    );
  }
}

export class TenantAccessError extends Error {
  constructor(
    public readonly status: 401 | 403,
    message: string
  ) {
    super(message);
    this.name = "TenantAccessError";
  }
}

/**
 * Resolves TenantContext once per request from the verified token's userId + bound orgId.
 * Re-queries the live `member` and `tenants` tables on every call so removed members or
 * demoted admins lose access immediately without waiting for JWT expiration.
 */
export async function resolveTenantContext(
  env: MultiTenantEnv,
  claims: { sub?: string; activeOrganizationId?: string; org_id?: string }
): Promise<TenantContext> {
  const userId = claims.sub;
  if (!userId) {
    throw new TenantAccessError(401, "Unauthorized: missing user subject in token.");
  }

  // Company comes strictly from token claims (chosen at connect time), never tool input.
  const boundOrgId = claims.activeOrganizationId ?? claims.org_id ?? null;

  const query = boundOrgId
    ? env.DB.prepare(
        `SELECT
           u.id AS userId,
           u.email,
           u.name,
           m.organizationId AS orgId,
           m.role AS role,
           o.name AS orgName,
           COALESCE(t.tier, 'shared') AS tier,
           COALESCE(t.hyperdrive_binding, 'HYPERDRIVE') AS hyperdriveBinding
         FROM member m
         JOIN user u ON u.id = m.userId
         JOIN organization o ON o.id = m.organizationId
         LEFT JOIN tenants t ON t.org_id = o.id
         WHERE m.userId = ? AND m.organizationId = ?
         LIMIT 1`
      ).bind(userId, boundOrgId)
    : env.DB.prepare(
        `SELECT
           u.id AS userId,
           u.email,
           u.name,
           m.organizationId AS orgId,
           m.role AS role,
           o.name AS orgName,
           COALESCE(t.tier, 'shared') AS tier,
           COALESCE(t.hyperdrive_binding, 'HYPERDRIVE') AS hyperdriveBinding
         FROM member m
         JOIN user u ON u.id = m.userId
         JOIN organization o ON o.id = m.organizationId
         LEFT JOIN tenants t ON t.org_id = o.id
         WHERE m.userId = ?
         ORDER BY m.createdAt ASC
         LIMIT 1`
      ).bind(userId);

  const row = await query.first<{
    userId: string;
    email: string;
    name: string;
    orgId: string;
    role: OrgRole;
    orgName: string;
    tier: TenantTier;
    hyperdriveBinding: string;
  }>();

  if (!row) {
    throw new TenantAccessError(
      403,
      "Forbidden: you are no longer an active member of this company."
    );
  }

  return row;
}

/**
 * Tenant router: connects to the shared Hyperdrive pool (for shared-tier tenants)
 * or the dedicated enterprise Hyperdrive pool (for enterprise-tier tenants),
 * and sets `app.tenant_id` transaction-locally for RLS enforcement.
 */
export async function forTenant<T>(
  env: MultiTenantEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "hyperdriveBinding">,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!ctx.orgId || !ctx.orgId.trim()) {
    throw new TenantAccessError(401, "Unauthorized: missing orgId in tenant context.");
  }

  let connectionString: string | undefined;

  if (ctx.tier === "dedicated") {
    const bindingName = ctx.hyperdriveBinding || "HYPERDRIVE_ENTERPRISE";
    const hd = (env as unknown as Record<string, unknown>)[bindingName] as Hyperdrive | undefined;
    connectionString = hd?.connectionString ?? env.ENTERPRISE_DATABASE_URL;
  } else {
    connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  }

  if (!connectionString) {
    throw new Error(
      `Database connection not configured for tenant tier '${ctx.tier}' (binding '${ctx.hyperdriveBinding}').`
    );
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      ctx.orgId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}