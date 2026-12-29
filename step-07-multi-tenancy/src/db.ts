import { Client } from "pg";
import type { Env } from "./auth";

export interface TenantScope {
  orgId: string;
}

export async function forTenant<T>(
  env: Env & { HYPERDRIVE?: Hyperdrive; DATABASE_URL?: string },
  ctx: TenantScope,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!ctx.orgId || !ctx.orgId.trim()) {
    throw new Error("Unauthorized: missing orgId in tenant context.");
  }

  const connectionString =
    env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;

  if (!connectionString) {
    throw new Error("Database connection string is not configured.");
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