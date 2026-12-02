import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const NOTE_TAGS = ["follow-up", "pricing", "support", "general"] as const;
type NoteTag = (typeof NOTE_TAGS)[number];

interface AccountNote {
  id: string;
  account: string;
  title: string;
  body: string;
  tag: NoteTag;
  createdAt: string;
}

const NoteOutputSchema = z.object({
  id: z.string(),
  account: z.string(),
  title: z.string(),
  body: z.string(),
  tag: z.enum(NOTE_TAGS),
  createdAt: z.string(),
});

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function createServer(env: Env): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-02", version: "0.2.0" },
    {
      instructions:
        "Manage Stockroom customer account notes. Use list_notes to search or find note IDs, get_note to read a specific note by ID, create_note to record a new note, and delete_note only when explicitly asked to remove a note.",
    }
  );

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List saved sales account notes, optionally filtered by customer account name or category tag. Call this first when searching for notes or when you need a note ID before calling get_note or delete_note.",
      inputSchema: {
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional customer account name filter (case-insensitive substring, e.g. 'Karachi Foods')."),
        tag: z
          .enum(NOTE_TAGS)
          .optional()
          .describe("Optional category filter: 'follow-up', 'pricing', 'support', or 'general'."),
      },
      outputSchema: {
        notes: z.array(NoteOutputSchema),
        count: z.number(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ account, tag }) => {
      const listResult = await env.NOTES.list({ prefix: "note:" });
      const rawValues = await Promise.all(
        listResult.keys.map((key) => env.NOTES.get<AccountNote>(key.name, "json"))
      );

      let notes = rawValues.filter((n): n is AccountNote => n !== null);

      if (account) {
        const query = account.toLowerCase();
        notes = notes.filter((n) => n.account.toLowerCase().includes(query));
      }
      if (tag) {
        notes = notes.filter((n) => n.tag === tag);
      }

      notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const summary =
        notes.length === 0
          ? "No matching account notes found."
          : `Found ${notes.length} note(s):\n` +
            notes.map((n) => `- [${n.id}] ${n.account} (${n.tag}): ${n.title}`).join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          notes,
          count: notes.length,
        },
      };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Retrieve the full details and body of a single account note using its exact note ID. If you do not have the exact ID, call list_notes first.",
      inputSchema: {
        id: z
          .string()
          .trim()
          .min(1, "Note ID is required.")
          .max(64)
          .describe("The exact unique ID of the note (e.g. 'note_1733100000_ab12')."),
      },
      outputSchema: {
        note: NoteOutputSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const cleanId = id.startsWith("note:") ? id.slice(5) : id;
      const note = await env.NOTES.get<AccountNote>(`note:${cleanId}`, "json");

      if (!note) {
        return toolError(
          `Note '${cleanId}' was not found. Call list_notes to see valid note IDs and verify the note still exists.`
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `[${note.id}] ${note.account} — ${note.title} (${note.tag})\nCreated: ${note.createdAt}\n\n${note.body}`,
          },
        ],
        structuredContent: { note },
      };
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new sales account note for a customer (for example, recording a call summary, pricing request, or follow-up reminder). Do not use this to search or read existing notes.",
      inputSchema: {
        account: z
          .string()
          .trim()
          .min(1, "Customer account name cannot be empty.")
          .max(100, "Account name must be 100 characters or fewer.")
          .describe("Customer or company name (e.g. 'Karachi Foods')."),
        title: z
          .string()
          .trim()
          .min(1, "Note title cannot be empty.")
          .max(120, "Title must be 120 characters or fewer.")
          .describe("Short summary headline for the note (e.g. 'Send Friday price list')."),
        body: z
          .string()
          .trim()
          .min(1, "Note body cannot be empty.")
          .max(2000, "Body must be 2000 characters or fewer.")
          .describe("Full details of the interaction, contact person, and action items."),
        tag: z
          .enum(NOTE_TAGS)
          .default("general")
          .describe("Category tag: 'follow-up', 'pricing', 'support', or 'general'."),
      },
      outputSchema: {
        note: NoteOutputSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, body, tag }) => {
      const id = `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const note: AccountNote = {
        id,
        account,
        title,
        body,
        tag,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(`note:${id}`, JSON.stringify(note));

      return {
        content: [
          {
            type: "text",
            text: `Saved note '${note.title}' for ${note.account} (ID: ${note.id}, tag: ${note.tag}).`,
          },
        ],
        structuredContent: { note },
      };
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a specific account note by its exact ID. Only call this when the user explicitly asks to remove or delete a note.",
      inputSchema: {
        id: z
          .string()
          .trim()
          .min(1, "Note ID is required.")
          .max(64)
          .describe("The exact unique ID of the note to delete. If unknown, call list_notes first."),
      },
      outputSchema: {
        deletedId: z.string(),
        deleted: z.boolean(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const cleanId = id.startsWith("note:") ? id.slice(5) : id;
      const existing = await env.NOTES.get<AccountNote>(`note:${cleanId}`, "json");

      if (!existing) {
        return toolError(
          `Cannot delete note '${cleanId}' because it does not exist. Call list_notes first to confirm the exact note ID.`
        );
      }

      await env.NOTES.delete(`note:${cleanId}`);

      return {
        content: [
          {
            type: "text",
            text: `Deleted note '${existing.title}' (${cleanId}) for ${existing.account}.`,
          },
        ],
        structuredContent: {
          deletedId: cleanId,
          deleted: true,
        },
      };
    }
  );

  return server;
}
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return createMcpHandler(() => createServer(env), { route: "/mcp" })(
      request,
      env,
      ctx
    );
  },
};