import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const MCP_URL = new URL("http://127.0.0.1:8787/mcp");

describe("notes tools, resources, and prompts", () => {
  it(
    "supports tools CRUD, note://{id} resources, and summarize_notes prompt",
    async () => {
      const client = new Client({ name: "test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(MCP_URL);
      await client.connect(transport);

      // 1. Create note via tool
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

      // 2. List resources and verify note://{id} appears
      const resourceList = await client.listResources();
      const matchingResource = resourceList.resources.find(
        (r) => r.uri === `note://${noteId}`
      );
      expect(matchingResource).toBeDefined();
      expect(matchingResource?.name).toContain("Karachi Foods");

      // 3. Read note resource via resources/read
      const resourceContent = await client.readResource({
        uri: `note://${noteId}`,
      });
      const firstContent = resourceContent.contents[0];
      expect("text" in firstContent && firstContent.text).toContain(
        "Called Ali at Karachi Foods"
      );

      // 4. List and get summarize_notes prompt
      const promptList = await client.listPrompts();
      expect(
        promptList.prompts.some((p) => p.name === "summarize_notes")
      ).toBe(true);

      const promptResult = await client.getPrompt({
        name: "summarize_notes",
        arguments: { tag: "pricing" },
      });
      expect(promptResult.messages.length).toBeGreaterThan(0);
      const promptText = (
        promptResult.messages[0].content as { type: string; text: string }
      ).text;
      expect(promptText).toContain("pricing");

      // 5. List and get note via tools
      const listed = await client.callTool({
        name: "list_notes",
        arguments: { account: "Karachi" },
      });
      expect((listed.content as Array<{ text: string }>)[0].text).toContain(
        noteId
      );

      const fetched = await client.callTool({
        name: "get_note",
        arguments: { id: noteId },
      });
      expect((fetched.content as Array<{ text: string }>)[0].text).toContain(
        "Called Ali at Karachi Foods"
      );

      // 6. Delete note and verify recoverable error on missing ID
      const deleted = await client.callTool({
        name: "delete_note",
        arguments: { id: noteId },
      });
      expect((deleted.content as Array<{ text: string }>)[0].text).toContain(
        noteId
      );

      const missing = await client.callTool({
        name: "get_note",
        arguments: { id: noteId },
      });
      expect(missing.isError).toBe(true);

      await transport.close();
    },
    15000
  );
});