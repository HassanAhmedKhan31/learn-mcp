import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { requireMcpAuth } from "@better-auth/mcp";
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

interface Note {
  id: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

function notePrefix(auth: AuthContext): string {
  return `org:${auth.orgId}:user:${auth.userId}:note:`;
}

function noteKey(auth: AuthContext, noteId: string): string {
  return `${notePrefix(auth)}${noteId}`;
}

export function createServer(env: Env, authCtx: AuthContext): McpServer {
  const server = new McpServer({
    name: "notes-server",
    version: "1.0.0",
  });

  // 1. Tool: save_note (tenant + user isolated)
  server.registerTool(
    "save_note",
    {
      title: "Save Note",
      description: "Create or update a personal note scoped to your company account.",
      inputSchema: {
        id: z.string().optional().describe("Optional note ID to update an existing note"),
        title: z.string().min(1).describe("Note title"),
        content: z.string().min(1).describe("Note body text"),
        tags: z.array(z.string()).optional().default([]).describe("Optional tags"),
      },
    },
    async ({ id, title, content, tags }) => {
      const now = new Date().toISOString();
      const noteId = id ?? crypto.randomUUID();
      const existingRaw = await env.NOTES.get(noteKey(authCtx, noteId));
      const existing = existingRaw ? (JSON.parse(existingRaw) as Note) : null;

      const note: Note = {
        id: noteId,
        title,
        content,
        tags: tags ?? [],
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      await env.NOTES.put(noteKey(authCtx, noteId), JSON.stringify(note));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                saved: true,
                company: authCtx.orgName,
                owner: authCtx.email,
                note,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 2. Tool: list_notes (only current user's prefix inside their company)
  server.registerTool(
    "list_notes",
    {
      title: "List Notes",
      description: "List all notes belonging to the signed-in user in their active company.",
      inputSchema: {
        tag: z.string().optional().describe("Optional tag filter"),
      },
    },
    async ({ tag }) => {
      const prefix = notePrefix(authCtx);
      const list = await env.NOTES.list({ prefix });
      const notes: Note[] = [];

      for (const key of list.keys) {
        const raw = await env.NOTES.get(key.name);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Note;
        if (!tag || parsed.tags.includes(tag)) {
          notes.push(parsed);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                companyId: authCtx.orgId,
                userId: authCtx.userId,
                count: notes.length,
                notes,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 3. Tool: get_note
  server.registerTool(
    "get_note",
    {
      title: "Get Note",
      description: "Retrieve one of your notes by its ID.",
      inputSchema: {
        id: z.string().min(1).describe("Note ID"),
      },
    },
    async ({ id }) => {
      const raw = await env.NOTES.get(noteKey(authCtx, id));
      if (!raw) {
        return {
          isError: true,
          content: [{ type: "text", text: `Note '${id}' not found in your workspace.` }],
        };
      }
      return {
        content: [{ type: "text", text: raw }],
      };
    }
  );

  // 4. Tool: delete_note
  server.registerTool(
    "delete_note",
    {
      title: "Delete Note",
      description: "Delete one of your notes by ID.",
      inputSchema: {
        id: z.string().min(1).describe("Note ID"),
      },
    },
    async ({ id }) => {
      const key = noteKey(authCtx, id);
      const existing = await env.NOTES.get(key);
      if (!existing) {
        return {
          isError: true,
          content: [{ type: "text", text: `Note '${id}' not found.` }],
        };
      }
      await env.NOTES.delete(key);
      return {
        content: [{ type: "text", text: JSON.stringify({ deleted: true, id }) }],
      };
    }
  );

  // 5. Admin-Only Tool: list_company_members (enforces role check)
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description: "Admin-only tool that lists all staff members and roles in your company.",
      inputSchema: {},
    },
    async () => {
      if (authCtx.role !== "admin" && authCtx.role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: Role '${authCtx.role}' cannot list company members. Admin access required.`,
            },
          ],
        };
      }

      const result = await env.DB.prepare(
        `SELECT m.userId, m.role, m.createdAt, u.name, u.email
         FROM member m
         JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?`
      )
        .bind(authCtx.orgId)
        .all();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                companyId: authCtx.orgId,
                companyName: authCtx.orgName,
                members: result.results ?? [],
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 6. Resource: note://{id}
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const list = await env.NOTES.list({ prefix: notePrefix(authCtx) });
        const resources = [];
        for (const key of list.keys) {
          const raw = await env.NOTES.get(key.name);
          if (!raw) continue;
          const note = JSON.parse(raw) as Note;
          resources.push({
            uri: `note://${note.id}`,
            name: note.title,
            mimeType: "application/json",
            description: `Note updated ${note.updatedAt}`,
          });
        }
        return { resources };
      },
    }),
    {
      title: "User Note",
      description: "Read a tenant-isolated user note by ID",
      mimeType: "application/json",
    },
    async (uri, { id }) => {
      const noteId = Array.isArray(id) ? id[0] : id;
      const raw = await env.NOTES.get(noteKey(authCtx, noteId));
      if (!raw) {
        throw new Error(`Note '${noteId}' not found`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: raw,
          },
        ],
      };
    }
  );

  // 7. Prompt: summarize_notes
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize My Notes",
      description: "Summarize your personal notes in your company workspace.",
      argsSchema: {
        tag: z.string().optional().describe("Optional tag to filter notes"),
      },
    },
    async ({ tag }) => {
      const list = await env.NOTES.list({ prefix: notePrefix(authCtx) });
      const notes: Note[] = [];
      for (const key of list.keys) {
        const raw = await env.NOTES.get(key.name);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Note;
        if (!tag || parsed.tags.includes(tag)) notes.push(parsed);
      }

      const formatted =
        notes.length === 0
          ? "No notes found."
          : notes.map((n) => `### ${n.title} (${n.id})\n${n.content}`).join("\n\n");

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Summarize these notes for ${authCtx.name} (${authCtx.orgName}):\n\n${formatted}`,
            },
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
  <title>Sign In — Stockroom MCP Server</title>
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
    <h1>Connect to Stockroom Notes</h1>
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

    // 1. Protected Resource Metadata (RFC 9728 / MCP 2026-07-28)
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

    // 2. Authorization Server Metadata discovery (RFC 8414 path-insertion & root)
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

    // 3. Sign-in / Sign-up UI for OAuth authorization
    if (url.pathname === "/sign-in") {
      return new Response(renderSignInPage(url.search), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 3b. Auto-approve OAuth consent once authenticated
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

    // 4. Better Auth routes (/api/auth/*)
    if (url.pathname.startsWith("/api/auth")) {
      let authRequest = request;

      // RFC 7591 uses application_type: "native" for loopback http://127.0.0.1 clients (MCP Inspector)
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

    // 5. Protected MCP endpoint (/mcp) verified via @better-auth/mcp requireMcpAuth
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

    return new Response("Stockroom Auth MCP Server — Step 04", {
      status: 200,
      headers: corsHeaders(origin),
    });
  },
};