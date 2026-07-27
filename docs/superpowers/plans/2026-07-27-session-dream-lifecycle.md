# Session Dream Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use Claude `session_id` as the exact write/Dream runID, keep tenant-wide retrieval, and trigger configurable current-session Dream tasks after every 20 complete turns and for an unprocessed SessionEnd tail.

**Architecture:** Count complete user/assistant turns from the full transcript, persist per-session progress under the existing cross-process state lock, and let Stop and SessionEnd queue the same exact-scope incremental Dream. Advance the Dream turn watermark only after task creation succeeds so failures remain retryable.

**Tech Stack:** Node.js ESM, `node:test`, Claude Code hooks, Tablestore Agent Storage SDK, esbuild bundles.

---

### Task 1: Count complete user/assistant turns

**Files:**
- Modify: `test/transcript.test.mjs`
- Modify: `src/core/transcript.mjs`

- [ ] **Step 1: Write the failing turn-counting test**

Import `countCompletedTurns` from the transcript module and add:

```js
test("countCompletedTurns counts only completed user-assistant pairs", () => {
  const jsonl = [
    L("assistant", "orphan"),
    L("user", "u1"),
    L("assistant", "a1"),
    L("assistant", "a1-followup"),
    L("user", "u2"),
    L("user", "u2-rephrased"),
    L("assistant", "a2"),
    L("user", "unfinished"),
  ].join("\n");
  assert.equal(countCompletedTurns(jsonl), 2);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/transcript.test.mjs`

Expected: module import fails because `countCompletedTurns` is not exported.

- [ ] **Step 3: Implement the state-machine counter**

Add to `src/core/transcript.mjs`:

```js
export function countCompletedTurns(jsonl) {
  const { messages } = readNewMessages(jsonl, 0);
  let waitingForAssistant = false;
  let count = 0;
  for (const message of messages) {
    if (message.role === "user") {
      waitingForAssistant = true;
    } else if (message.role === "assistant" && waitingForAssistant) {
      count++;
      waitingForAssistant = false;
    }
  }
  return count;
}
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/transcript.test.mjs`

Expected: all transcript tests pass.

- [ ] **Step 5: Commit turn counting**

```bash
git add src/core/transcript.mjs test/transcript.test.mjs
git commit -m "feat: count completed conversation turns"
```

### Task 2: Persist per-session Dream progress

**Files:**
- Modify: `test/state.test.mjs`
- Modify: `test/dream.test.mjs`
- Modify: `src/core/state.mjs`
- Modify: `src/core/dream.mjs`

- [ ] **Step 1: Write failing session-state tests**

Import `getSessionState` and `updateSessionState` in `test/state.test.mjs`, then add:

```js
test("session Dream progress defaults and merges atomically", () => {
  const dir = tmp();
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 0,
    lastDreamTurn: 0,
  });
  updateSessionState(dir, "s1", { completedTurns: 20 });
  updateSessionState(dir, "s1", { lastDreamTurn: 20, dreamId: "d1" });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "d1",
  });
  assert.deepEqual(getSessionState(dir, "s2"), {
    completedTurns: 0,
    lastDreamTurn: 0,
  });
});
```

- [ ] **Step 2: Write failing periodic-boundary tests**

Import `shouldRunTurnDream` in `test/dream.test.mjs`, then add:

```js
test("shouldRunTurnDream fires once per crossed 20-turn boundary", () => {
  assert.equal(shouldRunTurnDream(0, 19), false);
  assert.equal(shouldRunTurnDream(0, 20), true);
  assert.equal(shouldRunTurnDream(20, 39), false);
  assert.equal(shouldRunTurnDream(20, 40), true);
  assert.equal(shouldRunTurnDream(21, 40), true);
  assert.equal(shouldRunTurnDream(40, 40), false);
});
```

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test test/state.test.mjs test/dream.test.mjs`

Expected: imports fail because the new state and boundary functions do not exist.

- [ ] **Step 4: Implement session state under the existing lock**

Add `session-state.json` support in `src/core/state.mjs`:

```js
const sessionsFile = (dir) => path.join(dir, "session-state.json");

function normalizeSessionState(value = {}) {
  const state = {
    completedTurns: Number.isInteger(value.completedTurns) ? value.completedTurns : 0,
    lastDreamTurn: Number.isInteger(value.lastDreamTurn) ? value.lastDreamTurn : 0,
  };
  if (typeof value.dreamId === "string" && value.dreamId) state.dreamId = value.dreamId;
  return state;
}

export function getSessionState(dir, sessionId) {
  return normalizeSessionState(readJson(sessionsFile(dir))[sessionId]);
}

export function updateSessionState(dir, sessionId, patch) {
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const next = normalizeSessionState({
      ...normalizeSessionState(all[sessionId]),
      ...patch,
    });
    all[sessionId] = next;
    writeJson(sessionsFile(dir), all);
    return next;
  });
}
```

- [ ] **Step 5: Implement the turn-boundary predicate**

Add to `src/core/dream.mjs`:

```js
export function shouldRunTurnDream(lastDreamTurn, completedTurns, interval = 20) {
  if (completedTurns <= lastDreamTurn) return false;
  return Math.floor(completedTurns / interval) > Math.floor(lastDreamTurn / interval);
}
```

- [ ] **Step 6: Run focused tests and verify GREEN**

Run: `node --test test/state.test.mjs test/dream.test.mjs`

Expected: all state and Dream tests pass.

- [ ] **Step 7: Commit session progress support**

```bash
git add src/core/state.mjs src/core/dream.mjs test/state.test.mjs test/dream.test.mjs
git commit -m "feat: persist session Dream progress"
```

### Task 3: Trigger exact-scope Dream after every 20 turns

**Files:**
- Modify: `test/writeback.test.mjs`
- Modify: `src/hooks/writeback.mjs`

- [ ] **Step 1: Add a transcript-pair helper and failing 20/40-turn test**

Add this helper in `test/writeback.test.mjs`:

```js
const pairs = (count) => Array.from({ length: count }, (_, i) => [
  L("user", `u${i + 1}`),
  L("assistant", `a${i + 1}`),
]).flat().join("\n");
```

Import `getSessionState`, then add:

```js
test("queues exact-session Dream at 20 and 40 completed turns", async () => {
  const dir = tmp();
  const tp = path.join(dir, "t.jsonl");
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: (body) => ({
      dreamId: `d${body.scopes[0].runId}-${client.calls.filter((c) => c.name === "createMemoryDreamTask").length}`,
      status: "queued",
    }),
  });

  fs.writeFileSync(tp, pairs(20));
  await runWriteback({ session_id: "claude-s1", transcript_path: tp }, { client, config: dreamConfig, stateDir: dir });
  fs.writeFileSync(tp, pairs(40));
  await runWriteback({ session_id: "claude-s1", transcript_path: tp }, { client, config: dreamConfig, stateDir: dir });

  const dreams = client.calls.filter((c) => c.name === "createMemoryDreamTask");
  assert.equal(dreams.length, 2);
  assert.deepEqual(dreams[0].body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "claude-s1" }]);
  assert.deepEqual(dreams[1].body.scopes, dreams[0].body.scopes);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 40);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 40);
});
```

- [ ] **Step 2: Add failing disabled and retry tests**

Add these tests:

```js
test("does not queue periodic Dream when automatic Dream is disabled", async () => {
  const dir = tmp();
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, pairs(20));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client, config: { ...config, dream: { enabled: false } }, stateDir: dir },
  );
  assert.equal(client.calls.filter((c) => c.name === "createMemoryDreamTask").length, 0);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 20);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 0);
});

test("failed periodic Dream keeps its watermark retryable", async () => {
  const dir = tmp();
  const tp = path.join(dir, "t.jsonl");
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  fs.writeFileSync(tp, pairs(20));
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: new Error("dream unavailable"),
  });
  await assert.rejects(() => runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client: failed, config: dreamConfig, stateDir: dir },
  ), /dream unavailable/);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 20);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 0);

  fs.writeFileSync(tp, pairs(21));
  const retry = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "d-retry", status: "queued" },
  });
  await runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client: retry, config: dreamConfig, stateDir: dir },
  );
  const dream = retry.calls.find((c) => c.name === "createMemoryDreamTask");
  assert.deepEqual(dream.body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "claude-s1" }]);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 21);
});
```

- [ ] **Step 3: Run the focused test and verify RED**

Run: `node --test test/writeback.test.mjs`

Expected: no Dream calls are made and session progress remains at its default.

- [ ] **Step 4: Integrate turn progress and periodic Dream into Stop**

Import `countCompletedTurns`, `runDream`, `shouldRunTurnDream`, `getSessionState`, and `updateSessionState`. After all batches and the final cursor checkpoint:

```js
const completedTurns = countCompletedTurns(jsonl);
let sessionState = updateSessionState(dir, sessionId, { completedTurns });
if (!config.dream?.enabled || !shouldRunTurnDream(sessionState.lastDreamTurn, completedTurns)) return;

const result = await runDream(client, config, { scopes: [scope], wait: false });
sessionState = updateSessionState(dir, sessionId, {
  completedTurns,
  lastDreamTurn: completedTurns,
  dreamId: result?.dreamId,
});
logger.debug(`session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${completedTurns}`);
```

Do not catch the Dream error inside `runWriteback`; the existing hook entry point remains fail-open, while the old `lastDreamTurn` makes the next eligible Stop retry.

- [ ] **Step 5: Run the focused test and verify GREEN**

Run: `node --test test/writeback.test.mjs`

Expected: all writeback tests pass, including 20/40, disabled, failure, and exact runID coverage.

- [ ] **Step 6: Commit periodic session Dream**

```bash
git add src/hooks/writeback.mjs test/writeback.test.mjs
git commit -m "feat: run session Dream every 20 turns"
```

### Task 4: Make SessionEnd Dream exact and tail-aware

**Files:**
- Modify: `test/consolidate.test.mjs`
- Modify: `src/hooks/consolidate.mjs`

- [ ] **Step 1: Replace tenant-Dream tests with failing session-tail tests**

Import `getSessionState` and `updateSessionState`, then replace the current tests with:

```js
test("SessionEnd consolidates only the current session tail", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 25, lastDreamTurn: 20 });
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "d1", status: "queued" },
  });
  await runConsolidate({ session_id: "s1" }, { client, config, stateDir: dir });
  const body = client.calls.find((c) => c.name === "createMemoryDreamTask").body;
  assert.deepEqual(body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "s1" }]);
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 25);
  assert.equal(getSessionState(dir, "s1").dreamId, "d1");
});

test("SessionEnd skips a session with no unprocessed tail", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 20, lastDreamTurn: 20 });
  const client = makeFakeClient({});
  await runConsolidate({ session_id: "s1" }, { client, config, stateDir: dir });
  assert.equal(client.calls.length, 0);
});

test("SessionEnd Dream disabled is a no-op", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 5, lastDreamTurn: 0 });
  const client = makeFakeClient({});
  await runConsolidate(
    { session_id: "s1" },
    { client, config: { ...config, dream: { ...config.dream, enabled: false } }, stateDir: dir },
  );
  assert.equal(client.calls.length, 0);
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 0);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/consolidate.test.mjs`

Expected: current code sends tenant wildcard Scope and ignores session progress.

- [ ] **Step 3: Implement exact-scope, tail-aware SessionEnd**

Replace tenant Scope and hourly watermark logic in `src/hooks/consolidate.mjs` with:

```js
const dir = stateDir ?? defaultStateDir();
const sessionId = String(input.session_id ?? "").trim() || "__default__";
const sessionState = getSessionState(dir, sessionId);
if (sessionState.completedTurns <= sessionState.lastDreamTurn) {
  logger.debug(`session dream has no unprocessed tail session=${sessionId}`);
  return;
}
await ensureMemoryStore(client, config);
const scope = writeScope(config, { sessionId });
const result = await runDream(client, config, { scopes: [scope], wait: false });
updateSessionState(dir, sessionId, {
  completedTurns: sessionState.completedTurns,
  lastDreamTurn: sessionState.completedTurns,
  dreamId: result?.dreamId,
});
logger.debug(`session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${sessionState.completedTurns}`);
```

Update imports to use `writeScope`, `getSessionState`, and `updateSessionState`; remove `readScope`, `scopeKey`, `shouldRunDream`, and legacy Dream watermark imports. Rename `_input` to `input` and remove `nowMs` from the dependency options.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/consolidate.test.mjs`

Expected: all consolidate tests pass with exact current-session Scope.

- [ ] **Step 5: Commit SessionEnd behavior**

```bash
git add src/hooks/consolidate.mjs test/consolidate.test.mjs
git commit -m "feat: consolidate the current session tail"
```

### Task 5: Document and publish the lifecycle

**Files:**
- Modify: `README.md`
- Modify as generated: `dist/cli.mjs`
- Modify as generated: `dist/hooks/consolidate.mjs`
- Modify as generated: `dist/hooks/retrieve.mjs`
- Modify as generated: `dist/hooks/writeback.mjs`
- Modify as generated: `dist/mcp/server.mjs`

- [ ] **Step 1: Update README behavior**

Change the Scope section to state that write and Dream use `runId=<Claude session_id>` while automatic retrieval keeps `agentId=*` and `runId=*`.

Replace the current tenant Dream paragraph with:

```markdown
- 自动 Dream 仅整理当前会话的精确 Scope：每累计 20 个完整 `user + assistant` 轮次触发一次；SessionEnd 只整理上次 Dream 后剩余的完整轮次，不重复处理已整理边界。
- `TABLESTORE_MEMORY_DREAM_ENABLED=false` 同时关闭每 20 轮和 SessionEnd 自动 Dream。
```

Remove the `TABLESTORE_MEMORY_DREAM_MIN_INTERVAL_HOURS` row from the optional configuration table because it no longer controls automatic session Dream. Keep `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` documentation unchanged.

- [ ] **Step 2: Run source tests and syntax checks**

Run: `npm test && npm run check`

Expected: all tests pass and syntax checking exits 0.

- [ ] **Step 3: Rebuild all committed bundles**

Run: `npm run build`

Expected: esbuild generates all five `dist` entry points.

- [ ] **Step 4: Re-run complete verification**

Run: `npm test && npm run check && claude plugin validate .`

Expected: all tests pass, syntax checking exits 0, and Claude reports `Validation passed`.

- [ ] **Step 5: Inspect and commit release artifacts**

Run: `git diff --check && git status --short && git diff --stat`

Expected: only `README.md` and generated `dist` files remain uncommitted.

```bash
git add README.md dist
git commit -m "docs: document session Dream lifecycle"
```
