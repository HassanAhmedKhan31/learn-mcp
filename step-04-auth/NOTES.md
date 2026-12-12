https://learn-mcp-step-03.hassanahmedkhan95.workers.dev/mcp

## The Three MCP Primitives & Control Model

- **Tools (`list_notes`, `get_note`, `create_note`, `delete_note`)**: Controlled by **the model**. The LLM autonomously decides when to call a tool based on user intent and tool descriptions.
- **Resources (`note://{id}` via `resources/list` and `resources/read`)**: Controlled by **the user or host application**. Sales reps explicitly pick an account note from the connector's resource menu and attach it to the conversation context.
- **Prompts (`summarize_notes` via `prompts/list` and `prompts/get`)**: Controlled by **the user**. Managers pick the ready-made prompt template (optionally passing a `tag`) to kick off a structured summary workflow.

## Why List-Changed Notifications Only Reach Active Streams

When `create_note` or `delete_note` runs, the server invokes `server.sendResourceListChanged()`. Because this server runs on stateless Cloudflare Workers (`createMcpHandler`), each HTTP `POST /mcp` request executes inside an isolate for the duration of that RPC call. A `notifications/resources/list_changed` server-to-client notification can only be delivered to clients that currently hold an open `GET /mcp` SSE stream attached to that exact handler/isolate instance. For stateless HTTP clients without an active stream, the call is safely ignored and clients simply see the updated notes the next time they call `resources/list`, which is completely fine for this step.

## Why Prompts Are Rarely Used Today vs. Skills Over MCP (Step 10)

- **Who picks it**: Prompts require the **user** to know a slash command/template exists and select it manually. Skills (`skill://` resources in Step 10) are discovered and invoked automatically by **the model** whenever a user's request matches the skill's domain.
- **When it loads**: Prompts inject a static message block up front at the moment the user triggers them. Skills load progressively on demand (`resources/read`), keeping the context window clean until specialized instructions are needed.
- **Cross-client support**: Client support for MCP prompts is uneven—Claude supports them in its prompt/attachment menu, whereas ChatGPT's custom MCP connector currently focuses on tools and does not surface a prompt picker UI. Shipping reusable procedures as MCP skills works reliably across agentic clients.

## Primitive Classification Review

| Feature | Primitive | Why It Belongs Here | Migration / Design Note |
| :--- | :--- | :--- | :--- |
| `create_note` | **Tool** | Mutates KV storage; requires model parameter extraction (`account`, `title`, `body`, `tag`). | Keep as a Tool. |
| `delete_note` | **Tool** | Destructive state mutation (`destructiveHint: true`) requiring explicit user confirmation. | Keep as a Tool. |
| `list_notes` | **Tool** | Enables the model to dynamically search/filter notes mid-conversation without prior user attachment. | Keep as a Tool alongside Resources. |
| `get_note` | **Tool** | Allows the model to fetch a full note by ID after discovering it via `list_notes`. | Keep as a Tool for clients that only use tools. |
| `note://{id}` | **Resource** | Read-only reference data with a stable URI that reps explicitly attach to ground a chat. | Ideal fit for Resources. |
| `summarize_notes` | **Prompt** | Repeatable weekly digest workflow triggered manually by a manager. | Candidate to migrate to an MCP **Skill** (`skill://`) in Step 10 for automatic model activation and broader client support. |

## Client Behavior Notes

- **Claude (`claude.ai`)**: Displays `note://{id}` items under the connector's resource/attachment menu and exposes `summarize_notes` as a selectable prompt template with the optional `tag` input.
- **ChatGPT**: Connects to the `/mcp` endpoint and executes all notes tools (`create_note`, `list_notes`, `get_note`, `delete_note`), while resources and prompts are verified via Claude and the MCP Inspector.