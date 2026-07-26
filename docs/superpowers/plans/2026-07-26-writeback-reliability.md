# Writeback Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make writeback respect the 32,000-byte service limit, resume after the last successful batch, and preserve all state keys under concurrent Claude Code processes.

**Architecture:** Normalize oversized message content inside the shared batcher, carry raw transcript line cursors alongside parsed messages, and checkpoint after each successful service batch. Preserve the existing aggregate state files while serializing their read-modify-write transactions with a short-lived cross-process directory lock.

**Tech Stack:** Node.js ESM, `node:test`, synchronous `node:fs` state operations, esbuild bundles.

---

### Task 1: Truncate oversized messages before batching

**Files:**
- Modify: `test/add.test.mjs`
- Modify: `src/core/add.mjs`

- [ ] **Step 1: Write the failing UTF-8 truncation test**

Add this test to `test/add.test.mjs`:

```js
test("single oversized message is truncated at a valid UTF-8 boundary", () => {
  const message = { role: "assistant", content: "中".repeat(11000), marker: "keep" };
  const batches = chunkMessages([message]);
  const saved = batches[0][0];

  assert.equal(batches.length, 1);
  assert.ok(Buffer.byteLength(saved.content, "utf8") <= 32000);
  assert.ok(!saved.content.includes("�"));
  assert.equal(saved.marker, "keep");
  assert.equal(saved.content, "中".repeat(Math.floor(32000 / 3)));
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/add.test.mjs`

Expected: FAIL because the returned content remains 33,000 bytes.

- [ ] **Step 3: Implement deterministic UTF-8 truncation**

Add this helper and normalize each message before applying batch limits in `src/core/add.mjs`:

```js
function truncateUtf8(value, maxBytes) {
  const text = String(value ?? "");
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function normalizeMessage(message, maxBytes) {
  const content = truncateUtf8(message?.content, maxBytes);
  return content === message?.content ? message : { ...message, content };
}
```

Within the loop, replace the raw message with the normalized value before byte counting and pushing:

```js
for (const input of messages) {
  const m = normalizeMessage(input, maxBytes);
  const b = bytes(m.content);
  // existing batch flush condition
  cur.push(m);
  curBytes += b;
}
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/add.test.mjs`

Expected: all add tests pass.

- [ ] **Step 5: Commit the truncation fix**

```bash
git add src/core/add.mjs test/add.test.mjs
git commit -m "fix: truncate oversized writeback messages"
```

### Task 2: Checkpoint every successful writeback batch

**Files:**
- Modify: `test/transcript.test.mjs`
- Modify: `test/writeback.test.mjs`
- Modify: `src/core/transcript.mjs`
- Modify: `src/hooks/writeback.mjs`

- [ ] **Step 1: Write the failing transcript cursor test**

Add to `test/transcript.test.mjs`:

```js
test("readNewMessages returns the raw end cursor for each accepted message", () => {
  const ignored = JSON.stringify({ type: "progress", data: {} });
  const jsonl = [L("user", "a"), ignored, L("assistant", "b")].join("\n");
  const r = readNewMessages(jsonl, 0);
  assert.deepEqual(r.messageCursors, [1, 3]);
});
```

- [ ] **Step 2: Write the failing partial-batch recovery test**

Add to `test/writeback.test.mjs`:

```js
test("checkpoints each successful batch and retries only the failed suffix", async () => {
  const dir = tmp();
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, Array.from({ length: 25 }, (_, i) => L("user", `m${i}`)).join("\n"));
  let attempt = 0;
  const first = makeFakeClient({
    getMemoryStore: {},
    addMemories: () => {
      attempt++;
      if (attempt === 2) throw new Error("transient second-batch failure");
      return {};
    },
  });

  await assert.rejects(() => runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: first, config, stateDir: dir },
  ), /second-batch/);
  assert.equal(getCursor(dir, "s1"), 20);

  const retry = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: retry, config, stateDir: dir },
  );
  assert.deepEqual(
    retry.calls.filter((c) => c.name === "addMemories").map((c) => c.body.messages.length),
    [5],
  );
  assert.equal(getCursor(dir, "s1"), 25);
});
```

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test test/transcript.test.mjs test/writeback.test.mjs`

Expected: transcript result lacks `messageCursors`, and cursor remains 0 after the second batch fails.

- [ ] **Step 4: Return message cursors from transcript parsing**

Update `readNewMessages` in `src/core/transcript.mjs` so every return contains `messageCursors`. For accepted line `i`, append `i + 1`:

```js
const messages = [];
const messageCursors = [];
for (let i = cursor; i < lines.length; i++) {
  const m = entryMessage(lines[i]);
  if (m) {
    messages.push(m);
    messageCursors.push(i + 1);
  }
}
return { messages, messageCursors, newCursor: lines.length, reset: false };
```

Reset returns `{ messages: [], messageCursors: [], newCursor: lines.length, reset: true }`.

- [ ] **Step 5: Write and checkpoint explicit batches**

Import `chunkMessages` beside `addMemories` in `src/hooks/writeback.mjs`. Replace the single `addMemories` call with:

```js
const batches = chunkMessages(messages);
let completedMessages = 0;
for (const batch of batches) {
  await addMemories(client, config, { messages: batch, scope, sync: false });
  completedMessages += batch.length;
  setCursor(dir, sessionId, messageCursors[completedMessages - 1]);
}
setCursor(dir, sessionId, newCursor);
```

Destructure `messageCursors` from `readNewMessages`. Keep existing reset and empty-message behavior.

- [ ] **Step 6: Run focused tests and verify GREEN**

Run: `node --test test/transcript.test.mjs test/writeback.test.mjs`

Expected: all transcript and writeback tests pass.

- [ ] **Step 7: Commit batch checkpointing**

```bash
git add src/core/transcript.mjs src/hooks/writeback.mjs test/transcript.test.mjs test/writeback.test.mjs
git commit -m "fix: checkpoint successful writeback batches"
```

### Task 3: Serialize cross-process state updates

**Files:**
- Modify: `test/state.test.mjs`
- Modify: `src/core/state.mjs`

- [ ] **Step 1: Write the failing concurrent-process regression test**

Extend `test/state.test.mjs` with imports from `node:child_process`, then add an async test that starts writers behind a shared barrier:

```js
test("concurrent processes preserve every session cursor", async () => {
  const dir = tmp();
  const go = path.join(dir, "go");
  const workerCount = 16;
  const baseline = Object.fromEntries(
    Array.from({ length: 10000 }, (_, i) => [`seed-${i}`, i]),
  );
  fs.writeFileSync(path.join(dir, "writeback-state.json"), JSON.stringify(baseline));
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const code = `
    import fs from "node:fs";
    import { setCursor } from ${JSON.stringify(moduleUrl)};
    const [dir, key, ready, go] = process.argv.slice(1);
    fs.writeFileSync(ready, "ready");
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(go)) Atomics.wait(waiter, 0, 0, 5);
    setCursor(dir, key, 1);
  `;
  const children = Array.from({ length: workerCount }, (_, i) => {
    const ready = path.join(dir, `ready-${i}`);
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, `s${i}`, ready, go]);
    return { child, ready };
  });
  while (children.some(({ ready }) => !fs.existsSync(ready))) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  fs.writeFileSync(go, "go");
  await Promise.all(children.map(({ child }) => new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`worker exited ${code}`)));
  })));
  for (let i = 0; i < workerCount; i++) assert.equal(getCursor(dir, `s${i}`), 1);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/state.test.mjs`

Expected: at least one session cursor is missing because concurrent writers overwrite the aggregate JSON file.

- [ ] **Step 3: Add a bounded cross-process state lock**

In `src/core/state.mjs`, implement `withStateLock(dir, fn)` using an atomically created `.state.lock` directory. The implementation must:

```js
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 10;
const WAITER = new Int32Array(new SharedArrayBuffer(4));

function withStateLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".state.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`timed out acquiring state lock: ${lock}`);
      Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
```

Wrap each setter's complete read-modify-write transaction:

```js
export function setCursor(dir, sessionId, n) {
  withStateLock(dir, () => {
    const all = readJson(cursorsFile(dir));
    all[sessionId] = n;
    writeJson(cursorsFile(dir), all);
  });
}
```

Apply the same structure to `setDreamWatermark`.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/state.test.mjs`

Expected: every concurrent session key is preserved and all state tests pass.

- [ ] **Step 5: Commit state locking**

```bash
git add src/core/state.mjs test/state.test.mjs
git commit -m "fix: serialize concurrent state updates"
```

### Task 4: Rebuild and verify the plugin

**Files:**
- Modify: `dist/hooks/writeback.mjs`
- Modify as generated when shared core changes are bundled: `dist/hooks/consolidate.mjs`, `dist/hooks/retrieve.mjs`, `dist/mcp/server.mjs`, `dist/cli.mjs`

- [ ] **Step 1: Run the complete source test suite**

Run: `npm test`

Expected: all tests pass with zero failures.

- [ ] **Step 2: Run syntax checks**

Run: `npm run check`

Expected: exit code 0.

- [ ] **Step 3: Rebuild committed bundles**

Run: `npm run build`

Expected: esbuild produces all five `dist` entry points successfully.

- [ ] **Step 4: Re-run tests against rebuilt artifacts**

Run: `npm test`

Expected: all tests pass, including manifest checks over `dist`.

- [ ] **Step 5: Validate Claude marketplace metadata**

Run: `claude plugin validate .`

Expected: `Validation passed`.

- [ ] **Step 6: Inspect the final diff**

Run: `git diff --check && git status --short && git diff --stat`

Expected: no whitespace errors; only planned source, tests, plan, and generated `dist` files differ.

- [ ] **Step 7: Commit generated artifacts**

```bash
git add dist
git commit -m "build: refresh plugin bundles"
```
