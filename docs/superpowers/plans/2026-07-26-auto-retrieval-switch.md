# Auto Retrieval Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a backward-compatible switch that disables automatic memory search and context injection while leaving writeback and explicit search entry points enabled.

**Architecture:** Parse one positive boolean into the shared resolved config, then guard only the `UserPromptSubmit` retrieval handler. Keep MCP, slash command, and CLI search paths unchanged because they call the shared search core without consulting this automatic-retrieval flag.

**Tech Stack:** Node.js ESM, `node:test`, Claude Code hooks, esbuild bundles.

---

### Task 1: Parse the automatic retrieval switch

**Files:**
- Modify: `test/config.test.mjs`
- Modify: `src/core/config.mjs`

- [ ] **Step 1: Write failing configuration tests**

In the existing `apiKey mode ok` test, assert the backward-compatible default:

```js
assert.equal(r.config.retrievalEnabled, true);
```

Add a separate precedence test:

```js
test("automatic retrieval can be disabled and env overrides file", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_RETRIEVAL_ENABLED: "false",
  }, { retrievalEnabled: true });
  assert.equal(r.ok, true);
  assert.equal(r.config.retrievalEnabled, false);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/config.test.mjs`

Expected: FAIL because `config.retrievalEnabled` is undefined.

- [ ] **Step 3: Add the resolved configuration field**

Add this property beside `writebackEnabled` in `resolveConfig`:

```js
retrievalEnabled: bool(env.TABLESTORE_MEMORY_RETRIEVAL_ENABLED ?? file.retrievalEnabled, true),
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/config.test.mjs`

Expected: all configuration tests pass.

- [ ] **Step 5: Commit configuration support**

```bash
git add src/core/config.mjs test/config.test.mjs
git commit -m "feat: add automatic retrieval config switch"
```

### Task 2: Stop automatic search and injection when disabled

**Files:**
- Modify: `test/retrieve.test.mjs`
- Modify: `src/hooks/retrieve.mjs`

- [ ] **Step 1: Write the failing disabled-retrieval test**

Add to `test/retrieve.test.mjs`:

```js
test("disabled automatic retrieval performs no SDK calls or injection", async () => {
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "must not be injected" }, score: 1 }] },
  });
  const out = await runRetrieve(
    { prompt: "what do I like to drink" },
    { client, config: { ...config, retrievalEnabled: false } },
  );
  assert.equal(out, null);
  assert.equal(client.calls.length, 0);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/retrieve.test.mjs`

Expected: FAIL because the current handler calls `getMemoryStore` and `searchMemories` and returns `additionalContext`.

- [ ] **Step 3: Add the retrieval guard**

Make the first statement in `runRetrieve`:

```js
if (config.retrievalEnabled === false) return null;
```

Use an explicit `=== false` comparison so existing direct callers that construct minimal test config objects without the new property retain the enabled behavior.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/retrieve.test.mjs`

Expected: all retrieval tests pass, including existing enabled-path injection tests.

- [ ] **Step 5: Verify explicit search remains enabled**

Run: `node --test test/mcp.test.mjs test/cli.test.mjs`

Expected: MCP `search_memory` and CLI `cmdSearch` tests pass unchanged.

- [ ] **Step 6: Commit hook behavior**

```bash
git add src/hooks/retrieve.mjs test/retrieve.test.mjs
git commit -m "feat: disable automatic retrieval when configured"
```

### Task 3: Document, bundle, and verify the feature

**Files:**
- Modify: `README.md`
- Modify as generated: `dist/cli.mjs`
- Modify as generated: `dist/hooks/consolidate.mjs`
- Modify as generated: `dist/hooks/retrieve.mjs`
- Modify as generated: `dist/hooks/writeback.mjs`
- Modify as generated: `dist/mcp/server.mjs`

- [ ] **Step 1: Document the new setting**

Add this row to the README optional configuration table immediately before writeback:

```markdown
| `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` | `true` | 是否自动检索并注入记忆；关闭后显式搜索仍可用 |
```

Add this sentence under behavior boundaries:

```markdown
- 设置 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED=false` 可启用“自动链路只写不读”模式；MCP、斜杠命令和 CLI 的显式搜索不受影响。
```

- [ ] **Step 2: Run source verification before bundling**

Run: `npm test && npm run check`

Expected: all tests pass and syntax checking exits 0.

- [ ] **Step 3: Rebuild committed plugin bundles**

Run: `npm run build`

Expected: esbuild generates all five `dist` entry points.

- [ ] **Step 4: Re-run complete verification against bundles**

Run: `npm test && npm run check && claude plugin validate .`

Expected: all tests pass, syntax checking exits 0, and Claude reports `Validation passed`.

- [ ] **Step 5: Inspect and commit the release diff**

Run: `git diff --check && git status --short && git diff --stat`

Expected: only `README.md` and the five generated bundles are uncommitted at this stage.

```bash
git add README.md dist
git commit -m "docs: document automatic retrieval switch"
```
