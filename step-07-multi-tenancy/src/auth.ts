import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

export interface Env {
  DB: D1Database;
  DATABASE_URL: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export function createAuth(env: Env, ctx?: ExecutionContext) {
  const resourceUrl = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;

  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
      ...(ctx ? { backgroundTasks: { handler: ctx.waitUntil.bind(ctx) } } : {}),
    },
    plugins: [
      organization(),
      jwt({
        jwt: {
          definePayload: async ({ user, session }) => {
            const activeOrgId = (session as Record<string, unknown>)?.activeOrganizationId as
              | string
              | undefined;
            return {
              sub: user.id,
              email: user.email,
              name: user.name,
              ...(activeOrgId ? { activeOrganizationId: activeOrgId } : {}),
            };
          },
        },
      }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: resourceUrl,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            const orgId = `org_${crypto.randomUUID().replace(/-/g, "")}`;
            const memberId = `mem_${crypto.randomUUID().replace(/-/g, "")}`;
            const slug = `company-${user.id.slice(0, 8)}-${Date.now()}`;
            const now = new Date().toISOString();

            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
              ).bind(orgId, `${user.name || "Personal"}'s Company`, slug, now),
              env.DB.prepare(
                `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
              ).bind(memberId, orgId, user.id, "owner", now),
              env.DB.prepare(
                `INSERT INTO tenants (org_id, tier, hyperdrive_binding, created_at) VALUES (?, 'shared', 'HYPERDRIVE', ?)`
              ).bind(orgId, now),
            ]);
          },
        },
      },
    },
  });
}