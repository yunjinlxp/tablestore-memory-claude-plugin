# MCP Retrieval Switch Inheritance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make MCP retrieval inherit `retrievalEnabled` unless `mcpRetrievalEnabled` is explicitly configured, so a user can disable all retrieval and selectively restore only MCP search.

**Architecture:** Resolve both retrieval switches centrally in `resolveConfig`, with the resolved Hook switch serving as the default for the MCP switch. Guard only the MCP `search_memory` handler before it accesses storage; leave MCP writes, Dream consolidation, CLI search, and slash commands unchanged.

**Tech Stack:** Node.js ESM, built-in `node:test`, MCP SDK, esbuild.

---

### Task 1: Resolve the inherited MCP retrieval setting

**Files:**
- Modify: `test/config.test.mjs`
- Modify: `src/core/config.mjs`

- [ ] **Step 1: Write failing tests for the inheritance truth table**

Add the default assertion to `apiKey mode ok`:

```js
assert.equal(r.config.mcpRetrievalEnabled, true);
```

Replace the current automatic-retrieval switch test with these focused cases:

```js
test("MCP retrieval inherits disabled retrieval setting", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_RETRIEVAL_ENABLED: "false",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.retrievalEnabled, false);
  assert.equal(r.config.mcpRetrievalEnabled, false);
});

test("MCP retrieval can be restored without restoring automatic retrieval", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_RETRIEVAL_ENABLED: "false",
    TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED: "true",
  });
  assert.equal(r.config.retrievalEnabled, false);
  assert.equal(r.config.mcpRetrievalEnabled, true);
});

test("MCP retrieval can be disabled independently and env overrides file", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED: "false",
  }, { mcpRetrievalEnabled: true });
  assert.equal(r.config.retrievalEnabled, true);
  assert.equal(r.config.mcpRetrievalEnabled, false);
});
```

- [ ] **Step 2: Run the config tests and verify RED**

Run: `node --test test/config.test.mjs`

Expected: FAIL because `mcpRetrievalEnabled` is currently absent from the resolved config.

- [ ] **Step 3: Implement inheritance in the config resolver**

Before constructing `config` in `resolveConfig`, resolve the Hook setting once:

```js
const retrievalEnabled = bool(env.TABLESTORE_MEMORY_RETRIEVAL_ENABLED ?? file.retrievalEnabled, true);
```

Then replace the current inline retrieval property and add the MCP property:

```js
retrievalEnabled,
mcpRetrievalEnabled: bool(
  env.TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED ?? file.mcpRetrievalEnabled,
  retrievalEnabled,
),
```

- [ ] **Step 4: Run the config tests and verify GREEN**

Run: `node --test test/config.test.mjs`

Expected: all config tests PASS.

- [ ] **Step 5: Commit the config behavior**

```bash
git add src/core/config.mjs test/config.test.mjs
git commit -m "feat: inherit MCP retrieval setting"
```

### Task 2: Block disabled MCP searches before storage access

**Files:**
- Modify: `test/mcp.test.mjs`
- Modify: `src/mcp/server.mjs`
- Modify: `test/retrieve.test.mjs`

- [ ] **Step 1: Write a failing MCP disabled-path test**

Add this test after the successful `search_memory` test:

```js
test("search_memory returns an error without SDK calls when MCP retrieval is disabled", async () => {
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "must not be returned" }, score: 1 }] },
  });
  const h = createToolHandlers({ client, config: { ...config, mcpRetrievalEnabled: false } });
  const res = await h.search_memory({ query: "drink" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /retrieval.*disabled/i);
  assert.equal(client.calls.length, 0);
});
```

- [ ] **Step 2: Run the MCP tests and verify RED**

Run: `node --test test/mcp.test.mjs`

Expected: FAIL because `search_memory` still searches and returns no `isError` flag.

- [ ] **Step 3: Add the minimal MCP search guard**

At the start of `search_memory`, before `ensureMemoryStore`, add:

```js
if (config.mcpRetrievalEnabled === false) {
  return {
    content: [{ type: "text", text: "error: MCP retrieval is disabled by configuration" }],
    isError: true,
  };
}
```

The strict `=== false` check preserves compatibility for directly constructed test or library configs that predate the new resolved property, while `resolveConfig` always supplies a boolean in production.

- [ ] **Step 4: Run the MCP tests and verify GREEN**

Run: `node --test test/mcp.test.mjs`

Expected: all MCP tests PASS, including the existing add and consolidate cases.

- [ ] **Step 5: Strengthen the Hook independence regression test**

In `disabled automatic retrieval performs no SDK calls or injection`, pass the explicitly restored MCP value while retaining `retrievalEnabled: false`:

```js
{ client, config: { ...config, retrievalEnabled: false, mcpRetrievalEnabled: true } },
```

Run: `node --test test/retrieve.test.mjs`

Expected: all Hook retrieval tests PASS; the Hook remains disabled despite MCP retrieval being restored.

- [ ] **Step 6: Commit the MCP guard**

```bash
git add src/mcp/server.mjs test/mcp.test.mjs test/retrieve.test.mjs
git commit -m "feat: guard MCP retrieval with inherited switch"
```

### Task 3: Document the new semantics and rebuild distributable artifacts

**Files:**
- Modify: `README.md`
- Regenerate: `dist/hooks/retrieve.mjs`
- Regenerate: `dist/hooks/writeback.mjs`
- Regenerate: `dist/hooks/consolidate.mjs`
- Regenerate: `dist/mcp/server.mjs`
- Regenerate: `dist/cli.mjs`

- [ ] **Step 1: Update the configuration table**

Change the existing retrieval row and add the MCP row:

```md
| `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` | `true` | 是否启用 Hook 自动检索；设为 `false` 时 MCP 检索也默认关闭 |
| `TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED` | 继承 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` | 是否启用 MCP `search_memory`；可显式设为 `true` 单独恢复 MCP 检索 |
```

- [ ] **Step 2: Update the behavior boundary note**

Replace the old “automatic path only” wording with:

```md
- 设置 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED=false` 可启用“只写不读”模式，默认同时关闭 Hook 自动检索和 MCP `search_memory`；如需保留显式 MCP 检索，可另设 `TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED=true`。斜杠命令和 CLI 的显式搜索不受影响。
```

- [ ] **Step 3: Build committed distribution bundles**

Run: `npm run build`

Expected: esbuild reports five outputs and ends with `build complete -> dist/`.

- [ ] **Step 4: Run full verification**

Run:

```bash
npm test
npm run check
git diff --check
```

Expected: all tests PASS, all tracked source `.mjs` files pass syntax checking, and `git diff --check` emits no errors.

- [ ] **Step 5: Inspect the final diff for scope**

Run: `git status --short && git diff --stat && git diff -- README.md src/core/config.mjs src/mcp/server.mjs test/config.test.mjs test/mcp.test.mjs test/retrieve.test.mjs`

Expected: only the planned source, tests, README, plan, and generated `dist` artifacts are changed; no credentials or unrelated edits appear.

- [ ] **Step 6: Commit documentation and bundles**

```bash
git add README.md dist docs/superpowers/plans/2026-07-29-mcp-retrieval-inheritance.md
git commit -m "docs: explain MCP retrieval override"
```
