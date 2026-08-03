// test/dream.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldRunDream, shouldRunTurnDream, runDream } from "../src/core/dream.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

const HOUR = 3600 * 1000;

test("shouldRunDream true when no watermark", () => {
  assert.equal(shouldRunDream(null, 1000, 24), true);
});
test("shouldRunDream false within min interval", () => {
  assert.equal(shouldRunDream({ lastRunAt: 0 }, 1 * HOUR, 24), false);
});
test("shouldRunDream true after min interval", () => {
  assert.equal(shouldRunDream({ lastRunAt: 0 }, 25 * HOUR, 24), true);
});

test("shouldRunTurnDream fires once per crossed 20-turn boundary", () => {
  assert.equal(shouldRunTurnDream(0, 19), false);
  assert.equal(shouldRunTurnDream(0, 20), true);
  assert.equal(shouldRunTurnDream(20, 39), false);
  assert.equal(shouldRunTurnDream(20, 40), true);
  assert.equal(shouldRunTurnDream(21, 40), true);
  assert.equal(shouldRunTurnDream(40, 40), false);
});

test("runDream builds memory task with safe_auto thresholds", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  const scope = { appId: "a", tenantId: "t" };
  const r = await runDream(c, { storeName: "s", dream: { applyMode: "safe_auto", confidence: 0.9 } },
    { scopes: [scope], incremental: true, wait: false });
  const b = c.calls[0].body;
  assert.equal(b.memoryStoreName, "s");
  assert.deepEqual(b.scopes, [scope]);
  assert.equal(b.taskType, "memory");
  assert.equal(b.applyMode, "safe_auto");
  assert.equal(b.incremental, true);
  assert.deepEqual(b.confidenceThresholds, { add: 0.9, update: 0.9, merge: 0.9 });
  assert.equal(r.dreamId, "d1");
});

test("runDream builds configured skill tasks without memory-only fields", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "skill-1", status: "queued" } });
  const scope = { appId: "a", tenantId: "t" };
  await runDream(c, {
    storeName: "s",
    dream: {
      taskType: "skill",
      instructions: "提取诊断步骤",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  }, { scopes: [scope], incremental: true, wait: false });

  assert.deepEqual(c.calls[0].body, {
    memoryStoreName: "s",
    scopes: [scope],
    taskType: "skill",
    instructions: "提取诊断步骤",
    incremental: true,
  });
});

test("runDream one-call profile override omits memory fields and implicit incremental", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "profile-1", status: "queued" } });
  const scope = { appId: "a", tenantId: "t" };
  await runDream(c, {
    storeName: "s",
    dream: {
      taskType: "memory",
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  }, {
    scopes: [scope],
    taskType: "profile",
    instructions: "生成稳定画像",
    wait: false,
  });

  assert.deepEqual(c.calls[0].body, {
    memoryStoreName: "s",
    scopes: [scope],
    taskType: "profile",
    instructions: "生成稳定画像",
  });
});

test("runDream validates task type and UTF-8 instructions before SDK calls", async () => {
  for (const options of [
    { scopes: [], taskType: "unknown" },
    { scopes: [], taskType: "skill", instructions: 42 },
    { scopes: [], taskType: "skill", instructions: null },
    { scopes: [], taskType: "skill", instructions: "中".repeat(1400) },
  ]) {
    const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
    await assert.rejects(
      () => runDream(c, { storeName: "s", dream: {} }, options),
      options.taskType === "unknown"
        ? /Dream task type/i
        : (typeof options.instructions !== "string" ? /instructions.*string/i : /4000 UTF-8 bytes/i),
    );
    assert.equal(c.calls.length, 0);
  }
});

test("runDream accepts exactly 4000 UTF-8 instruction bytes", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "skill-4000" } });
  await runDream(c, { storeName: "s", dream: {} }, {
    scopes: [],
    taskType: "skill",
    instructions: "a".repeat(4000),
  });
  assert.equal(c.calls[0].body.instructions.length, 4000);
});

test("runDream rejects accessor options without invoking them or the SDK", async () => {
  let accessed = false;
  const options = { scopes: [] };
  Object.defineProperty(options, "taskType", {
    enumerable: true,
    get() {
      accessed = true;
      return "skill";
    },
  });
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
  await assert.rejects(
    () => runDream(c, { storeName: "s", dream: {} }, options),
    /data property/i,
  );
  assert.equal(accessed, false);
  assert.equal(c.calls.length, 0);
});

test("runDream rejects accessor configuration without invoking it or the SDK", async () => {
  let accessed = false;
  const dream = {};
  Object.defineProperty(dream, "instructions", {
    enumerable: true,
    get() {
      accessed = true;
      return "hidden";
    },
  });
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
  await assert.rejects(
    () => runDream(c, { storeName: "s", dream }, { scopes: [] }),
    /data property/i,
  );
  assert.equal(accessed, false);
  assert.equal(c.calls.length, 0);
});

test("runDream rejects invalid explicit controls before every SDK call", async () => {
  const config = {
    storeName: "s",
    dream: { applyMode: "safe_auto", confidence: 0.9 },
  };
  const invalidOptions = [
    { applyMode: "auto" },
    { taskType: "skill", applyMode: "auto" },
    { applyMode: null },
    { incremental: "true" },
    { incremental: 1 },
    { incremental: undefined },
    { wait: "false" },
    { wait: 1 },
    { wait: undefined },
    { pollIntervalMs: 0 },
    { pollIntervalMs: -1 },
    { pollIntervalMs: 1.5 },
    { pollIntervalMs: Number.MAX_SAFE_INTEGER + 1 },
    { pollIntervalMs: "1" },
    { pollIntervalMs: Number.NaN },
    { pollTimeoutMs: -1 },
    { pollTimeoutMs: 1.5 },
    { pollTimeoutMs: Number.MAX_SAFE_INTEGER + 1 },
    { pollTimeoutMs: "1" },
    { pollTimeoutMs: Number.NaN },
  ];
  for (const invalid of invalidOptions) {
    const client = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
    await assert.rejects(() => runDream(client, config, { scopes: [], ...invalid }));
    assert.equal(client.calls.length, 0);
  }
});

test("runDream validates configured controls even when the task type would omit them", async () => {
  const invalidDreamConfigs = [
    { taskType: "memory", applyMode: "auto", confidence: 0.9 },
    { taskType: "skill", applyMode: "auto", confidence: 0.9 },
    { taskType: "profile", applyMode: "proposal", confidence: Number.NaN },
    { taskType: "skill", applyMode: "safe_auto", confidence: Number.POSITIVE_INFINITY },
    { taskType: "memory", applyMode: "safe_auto", confidence: -0.1 },
    { taskType: "memory", applyMode: "safe_auto", confidence: 1.1 },
    { taskType: "memory", applyMode: "safe_auto", confidence: "0.9" },
  ];
  for (const dream of invalidDreamConfigs) {
    const client = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
    await assert.rejects(() => runDream(client, { storeName: "s", dream }, { scopes: [] }));
    assert.equal(client.calls.length, 0);
  }
});

test("runDream rejects explicit nullish configured task fields before SDK calls", async () => {
  for (const dream of [
    { taskType: null },
    { taskType: undefined },
    { instructions: null },
    { instructions: undefined },
  ]) {
    const client = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
    await assert.rejects(
      () => runDream(client, { storeName: "s", dream }, { scopes: [] }),
      /Dream (task type|instructions)/i,
    );
    assert.equal(client.calls.length, 0);
  }
});

test("runDream rejects inherited option and config controls", async () => {
  const inheritedOptions = Object.create({ wait: true });
  inheritedOptions.scopes = [];
  const first = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
  await assert.rejects(() => runDream(first, {
    storeName: "s",
    dream: { applyMode: "proposal", confidence: 0.9 },
  }, inheritedOptions), /plain object|prototype/i);
  assert.equal(first.calls.length, 0);

  const inheritedDream = Object.create({ applyMode: "safe_auto" });
  inheritedDream.confidence = 0.9;
  const second = makeFakeClient({ createMemoryDreamTask: { dreamId: "unexpected" } });
  await assert.rejects(() => runDream(second, {
    storeName: "s",
    dream: inheritedDream,
  }, { scopes: [] }), /plain object|prototype/i);
  assert.equal(second.calls.length, 0);
});

test("runDream accepts control boundaries and proposal omits confidence thresholds", async () => {
  const client = makeFakeClient({ createMemoryDreamTask: { dreamId: "proposal" } });
  await runDream(client, {
    storeName: "s",
    dream: { applyMode: "proposal", confidence: 0 },
  }, {
    scopes: [],
    incremental: false,
    wait: false,
    pollIntervalMs: 1,
    pollTimeoutMs: 0,
  });
  assert.deepEqual(client.calls[0].body, {
    memoryStoreName: "s",
    scopes: [],
    taskType: "memory",
    applyMode: "proposal",
  });

  const upper = makeFakeClient({ createMemoryDreamTask: { dreamId: "upper" } });
  await runDream(upper, {
    storeName: "s",
    dream: { applyMode: "safe_auto", confidence: 1 },
  }, {
    scopes: [],
    pollIntervalMs: Number.MAX_SAFE_INTEGER,
    pollTimeoutMs: Number.MAX_SAFE_INTEGER,
  });
  assert.deepEqual(upper.calls[0].body.confidenceThresholds, {
    add: 1,
    update: 1,
    merge: 1,
  });
});

test("runDream does not fetch after the polling deadline", async (t) => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  let nowCalls = 0;
  Date.now = () => {
    nowCalls += 1;
    return nowCalls <= 3 ? 100 : 105;
  };
  globalThis.setTimeout = (callback, delay) => {
    scheduled.push(delay);
    callback();
  };
  t.after(() => {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  });
  const client = makeFakeClient({
    createMemoryDreamTask: { dreamId: "deadline", status: "queued" },
    getMemoryDreamTask: { dreamId: "deadline", status: "completed" },
  });
  const result = await runDream(client, {
    storeName: "s",
    dream: { applyMode: "safe_auto", confidence: 0.9 },
  }, {
    scopes: [],
    wait: true,
    pollIntervalMs: 50,
    pollTimeoutMs: 5,
  });

  assert.equal(result.status, "queued");
  assert.deepEqual(scheduled, [5]);
  assert.equal(
    client.calls.filter((call) => call.name === "getMemoryDreamTask").length,
    0,
  );
});

test("runDream bounds accepted large intervals to Node's maximum timer delay", async (t) => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  let nowCalls = 0;
  Date.now = () => {
    nowCalls += 1;
    return nowCalls <= 3 ? 0 : Number.MAX_SAFE_INTEGER;
  };
  globalThis.setTimeout = (callback, delay) => {
    scheduled.push(delay);
    callback();
  };
  t.after(() => {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  });
  const client = makeFakeClient({
    createMemoryDreamTask: { dreamId: "large-delay", status: "queued" },
    getMemoryDreamTask: { dreamId: "large-delay", status: "completed" },
  });

  const result = await runDream(client, {
    storeName: "s",
    dream: { applyMode: "safe_auto", confidence: 0.9 },
  }, {
    scopes: [],
    wait: true,
    pollIntervalMs: Number.MAX_SAFE_INTEGER,
    pollTimeoutMs: Number.MAX_SAFE_INTEGER,
  });

  assert.equal(result.status, "queued");
  assert.deepEqual(scheduled, [2_147_483_647]);
  assert.equal(
    client.calls.filter((call) => call.name === "getMemoryDreamTask").length,
    0,
  );
});

test("runDream wait polls until terminal", async () => {
  let n = 0;
  const c = makeFakeClient({
    createMemoryDreamTask: { dreamId: "d2", status: "queued" },
    getMemoryDreamTask: () => (++n >= 2
      ? { dreamId: "d2", status: "completed", actions: { total: 1, applied: 1 } }
      : { dreamId: "d2", status: "running" }),
  });
  const r = await runDream(c, { storeName: "s", dream: { applyMode: "safe_auto", confidence: 0.9 } },
    { scopes: [{ appId: "a", tenantId: "t" }], wait: true, pollIntervalMs: 1, pollTimeoutMs: 1000 });
  assert.equal(r.status, "completed");
  assert.equal(r.actions.applied, 1);
});
