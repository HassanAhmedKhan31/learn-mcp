# Step 00 Readiness Check Results

**Date:** 2026-11-29
**Fork:** https://github.com/HassanAhmedKhan31/learn-mcp

## Tool Versions

| Tool | Version |
|------|---------|
| Node.js | v26.13.1 |
| npm | 11.20.0 |
| Git | 2.56.1.windows.1 |
| Wrangler | 4.169.0 |

## Check Results

| Check | Passed? | What I Read |
|-------|---------|-------------|
| 1. Git and GitHub | ✅ Yes | — |
| 2. The Terminal | ✅ Yes | — |
| 3. Reading TypeScript | ✅ Yes | Returns `{ ok: false, message: "sku and a positive whole quantity are required"}` because 2.5 is not integer and fails `z.number().int().positive()`. `fetch` is asynchronous and returns a Promise; `await` pauses until the HTTP Response arrives before checking `res.ok`. Returns `{ ok: false, message: "Stock service answered 404"}`. |
| 4. HTTP, JSON and APIs | ✅ Yes | — |
| 5. SQL Basics | ✅ Yes | Returns 1 row: Karachi Foods | 500 (order 12 with total 50 is excluded by WHERE o.total > 100, and 300 + 200 sums to 500). |
| 6. Keeping Secrets Safe | ✅ Yes | — |
| 7. Working with Claude in a Claude Project | ✅ Yes | All 5 items confirmed - using Claude Code CLI directly in the learn-mcp folder with .claude skills loaded and fork HassanAhmedKhan31/learn-mcp connected. |

---

## Check 3 — Reading TypeScript (Your Answers)

1. **`checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns:**
   - Returns `{ ok: false, message: "sku and a positive whole quantity are required"}` because 2.5 is not integer and fails `z.number().int().positive()`.

2. **Why `await` before `fetch`:**
   - `fetch` is asynchronous and returns a Promise; `await` pauses until the HTTP Response arrives before checking `res.ok`.

3. **If stock service answers 404:**
   - Returns `{ ok: false, message: "Stock service answered 404"}`.

---

## Check 5 — SQL Basics (Your Answer)

**Query result:**
- Returns 1 row: Karachi Foods | 500 (order 12 with total 50 is excluded by WHERE o.total > 100, and 300 + 200 sums to 500).

---

## Check 7 — Claude Project Setup

- [x] Local `learn-mcp` folder added to project
- [x] GitHub fork added to project
- [x] "Never commit or push" in project instructions
- [x] `mcp-server-dev` skills installed
- [x] Test prompt from Build Instruction 2 works

---

## Next Steps

- [x] Fill in answers for Checks 3, 5, 7
- [ ] Commit `NOTES.md` in GitHub Desktop with message: `step-00: readiness check`
- [ ] Tag commit as `step-00-done` (History → right-click → Create Tag)
- [ ] Push origin
- [ ] Verify commit and tag appear on your fork's GitHub page