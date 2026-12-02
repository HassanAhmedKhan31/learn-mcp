import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const MCP_URL = new URL("http://127.0.0.1:8787/mcp");

describe("notes toolset", () => {
  it(
    "creates, lists, gets, and deletes a note, and returns recoverable error on missing ID",
    async () => {
      const client = new Client({ name: "test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(MCP_URL);
      await client.connect(transport);

      // 1. Create note
      const created = await client.callTool({
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          title: "Friday price list",
          body: "Called Ali at Karachi Foods; wants updated wholesale price list on Friday.",
          tag: "pricing",
        },
      });
      const createdText = (created.content as Array<{ text: string }>)[0].text;
      expect(createdText).toContain("Karachi Foods");

      const idMatch = createdText.match(/note_\d+_[a-z0-9]+/);
      expect(idMatch).not.toBeNull();
      const noteId = idMatch![0];

      // 2. List notes
      const listed = await client.callTool({
        name: "list_notes",
        arguments: { account: "Karachi" },
      });
      const listedText = (listed.content as Array<{ text: string }>)[0].text;
      expect(listedText).toContain(noteId);

      // 3. Get note
      const fetched = await client.callTool({
        name: "get_note",
        arguments: { id: noteId },
      });
      const fetchedText = (fetched.content as Array<{ text: string }>)[0].text;
      expect(fetchedText).toContain("Called Ali at Karachi Foods");

      // 4. Delete note
      const deleted = await client.callTool({
        name: "delete_note",
        arguments: { id: noteId },
      });
      const deletedText = (deleted.content as Array<{ text: string }>)[0].text;
      expect(deletedText).toContain(noteId);

      // 5. Missing ID returns recoverable error
      const missing = await client.callTool({
        name: "get_note",
        arguments: { id: noteId },
      });
      expect(missing.isError).toBe(true);
      const missingText = (missing.content as Array<{ text: string }>)[0].text;
      expect(missingText).toContain("Call list_notes");

      await transport.close();
    },
    15000
  );
});