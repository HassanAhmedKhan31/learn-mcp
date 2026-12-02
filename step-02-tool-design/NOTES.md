echo https://learn-mcp-step-02.hassanahmedkhan95.workers.dev/mcp> NOTES.md
echo.>> NOTES.md
echo ## Step 02 Tool Design Notes>> NOTES.md
echo - Split list_notes and get_note so listing stays compact while full note bodies load on demand.>> NOTES.md
echo - Used strict Zod schemas with enum tags (follow-up, pricing, support, general) to prevent invalid categories.>> NOTES.md
echo - Added readOnlyHint and destructiveHint annotations so MCP clients prompt before delete_note.>> NOTES.md
echo - Returned isError: true with actionable recovery instructions when a note ID is missing.>> NOTES.md