import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Build a fresh MCP server for one request.
 *
 * The handler calls this factory for every incoming request, so nothing
 * about a request is ever kept in module scope. That is what makes the
 * server stateless: any copy of the Worker can answer any request.
 */
function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "0.1.0" },
    { instructions: "Prefer greet for welcoming someone and get_time for the current date and time." },
  );

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description: "Return a friendly greeting for a person's name.",
      inputSchema: {
        name: z.string().min(1).describe("The name of the person to greet"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to the Stockroom sandbox.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Time",
      description: "Return the current date and time, optionally in a given IANA timezone.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone name, e.g. 'America/New_York'. Defaults to UTC."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ timezone }) => {
      const now = new Date().toLocaleString("en-US", {
        timeZone: timezone ?? "UTC",
        dateStyle: "full",
        timeStyle: "long",
      });
      return {
        content: [
          { type: "text", text: `Current time in ${timezone ?? "UTC"}: ${now}` },
        ],
      };
    },
  );

  return server;
}

/**
 * The MCP handler is created once, when the Worker starts. It is given a
 * factory (not a server instance) so each request gets its own server.
 */
export default {
  fetch: createMcpHandler(createServer, { route: "/mcp" }),
};
