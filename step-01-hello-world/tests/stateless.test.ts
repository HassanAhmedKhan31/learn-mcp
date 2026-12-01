import { describe, it, expect } from "vitest";

describe("statelessness", () => {
  it("20 concurrent greet calls each return their own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);
    const promises = names.map((name) =>
      fetch("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "greet", arguments: { name } },
        }),
      })
    );

    const responses = await Promise.all(promises);

    for (let i = 0; i < responses.length; i++) {
      const text = await responses[i].text();
      expect(responses[i].status).toBe(200);
      expect(text).toContain(`Hello, ${names[i]}!`);
    }
  });
});