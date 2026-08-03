// test/mcp.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createToolHandlers, main as mcpMain } from "../src/mcp/server.mjs";
import { getCaptureSession, registerPrompt } from "../src/core/capture-state.mjs";
import { MAX_CAPTURE_STATE_BYTES } from "../src/core/capture-limits.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  searchTopK: 5, enableRerank: true, includeScores: true, autoCreateStore: true,
  dream: { applyMode: "safe_auto", confidence: 0.9 } };

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startFakeMcp(t, { scenario = "ok" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-mcp-process-"));
  const callsFile = path.join(home, "calls.jsonl");
  const loaderPath = path.join(home, "client-loader.mjs");
  const clientModuleUrl = new URL("../src/core/client.mjs", import.meta.url).href;
  fs.writeFileSync(loaderPath, `
    export async function load(url, context, nextLoad) {
      if (url !== process.env.TEST_CLIENT_MODULE_URL) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: \`
          import fs from "node:fs";
          const record = (name, body) => fs.appendFileSync(
            process.env.TEST_MCP_CALLS_FILE,
            JSON.stringify({ name, body }) + "\\\\n",
          );
          const failure = () => {
            const error = new Error(
              "mcp-sdk-canary mcp-secret-canary mcp-instructions-canary",
            );
            error.code = "ECONNRESET";
            return error;
          };
          export async function createClient() {
            record("createClient");
            return {
              async getMemoryStore(body) {
                record("getMemoryStore", body);
                if (process.env.TEST_MCP_SCENARIO === "store") throw failure();
                return {};
              },
              async createMemoryStore(body) { record("createMemoryStore", body); return {}; },
              async createMemoryDreamTask(body) {
                record("createMemoryDreamTask", body);
                if (process.env.TEST_MCP_SCENARIO === "dream") throw failure();
                return { dreamId: "mcp-dream-1", status: "queued" };
              },
            };
          }
        \`,
      };
    }
  `);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--no-warnings",
      "--experimental-loader",
      pathToFileURL(loaderPath).href,
      fileURLToPath(new URL("../src/mcp/server.mjs", import.meta.url)),
    ],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: home,
      TABLESTORE_MEMORY_ENDPOINT: "https://mcp-endpoint-canary.invalid",
      TABLESTORE_MEMORY_INSTANCE: "mcp-instance-canary",
      TABLESTORE_MEMORY_API_KEY: "mcp-secret-canary",
      TEST_CLIENT_MODULE_URL: clientModuleUrl,
      TEST_MCP_CALLS_FILE: callsFile,
      TEST_MCP_SCENARIO: scenario,
    },
  });
  const client = new Client({ name: "mcp-test", version: "1.0.0" }, { capabilities: {} });
  t.after(async () => {
    try { await client.close(); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  try { await client.connect(transport); }
  catch (error) {
    try { await client.close(); }
    catch { /* Preserve the connection failure. */ }
    throw error;
  }
  return {
    client,
    readCalls() {
      return fs.existsSync(callsFile)
        ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
        : [];
    },
  };
}

test("registered set_memory_metadata preserves prototype-named own metadata keys", async (t) => {
  const home = tmp(t);
  const dir = path.join(home, ".tablestore-memory");
  const dynamicMetadata = JSON.parse(
    '{"__proto__":{"description":"prototype","required":true},'
      + '"constructor":{"description":"constructor","required":true},'
      + '"toString":{"description":"toString","required":true}}',
  );
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "token-1",
    metadataSchema: dynamicMetadata,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mcp/server.mjs", import.meta.url))],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stderr: "pipe",
    env: {
      HOME: home,
      TABLESTORE_MEMORY_ENDPOINT: "https://example.com",
      TABLESTORE_MEMORY_INSTANCE: "instance",
      TABLESTORE_MEMORY_API_KEY: "key",
      TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify(dynamicMetadata),
    },
  });
  const client = new Client({ name: "mcp-test", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const registered = (await client.listTools()).tools.find(
      ({ name }) => name === "set_memory_metadata",
    );
    assert.deepEqual(
      registered.inputSchema.properties.metadata.additionalProperties,
      { type: "string" },
    );
    for (const [metadata, message] of [
      [null, /metadata must be a plain object/],
      [[], /metadata must be a plain object/],
      [{ constructor: 1 }, /metadata values must be strings/],
    ]) {
      const invalid = await client.callTool({
        name: "set_memory_metadata",
        arguments: { sessionToken: "token-1", metadata },
      });
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, message);
    }
    assert.deepEqual(getCaptureSession(dir, "s1").metadata, {});
    const metadata = JSON.parse(
      '{"__proto__":"prototype-value","constructor":"constructor-value",'
        + '"toString":"toString-value"}',
    );

    const result = await client.callTool({
      name: "set_memory_metadata",
      arguments: { sessionToken: "token-1", metadata },
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(getCaptureSession(dir, "s1").metadata, metadata);
    assert.doesNotMatch(result.content[0].text, /token-1|prototype-value|constructor-value|toString-value/);
  } finally {
    await client.close();
  }
});

test("set_memory_metadata fixes configured metadata for the capture session", async (t) => {
  const dir = tmp(t);
  const dynamicMetadata = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "token-1",
    metadataSchema: dynamicMetadata,
  });
  const client = makeFakeClient();
  const h = createToolHandlers({
    client,
    config: {
      ...config,
      writeback: {
        dynamicMetadata,
      },
    },
    stateDir: dir,
  });

  const res = await h.set_memory_metadata({
    sessionToken: "token-1",
    metadata: { cluster: "cluster-a" },
  });

  assert.match(res.content[0].text, /cluster/);
  assert.deepEqual(getCaptureSession(dir, "s1").metadata, { cluster: "cluster-a" });
  assert.equal(client.calls.length, 0);
});

test("set_memory_metadata rejects metadata keys that are not configured", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token-1" });
  const client = makeFakeClient();
  const h = createToolHandlers({
    client,
    config: { ...config, writeback: { dynamicMetadata: {} } },
    stateDir: dir,
  });

  await assert.rejects(
    h.set_memory_metadata({
      sessionToken: "token-1",
      metadata: { cluster: "cluster-a" },
    }),
    /unknown metadata key/i,
  );
  assert.equal(client.calls.length, 0);
});

test("set_memory_metadata rejects a symlinked capture file without touching its target", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = tmp(t);
  const dynamicMetadata = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "token-1",
    metadataSchema: dynamicMetadata,
  });
  const file = path.join(dir, "capture-state.json");
  const target = path.join(dir, "mcp-target-secret-canary.json");
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  const before = fs.readFileSync(target, "utf8");
  const client = makeFakeClient();
  const handlers = createToolHandlers({
    client,
    config: { ...config, writeback: { dynamicMetadata } },
    stateDir: dir,
  });

  await assert.rejects(
    handlers.set_memory_metadata({
      sessionToken: "token-1",
      metadata: { cluster: "must-not-persist" },
    }),
    (error) => error.message === "cannot read capture state JSON"
      && !error.stack.includes("mcp-target-secret-canary"),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(target, "utf8"), before);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
});

test("set_memory_metadata rejects oversized capture state without SDK calls or writes", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const descriptor = fs.openSync(file, "w", 0o600);
  try { fs.ftruncateSync(descriptor, MAX_CAPTURE_STATE_BYTES + 1); }
  finally { fs.closeSync(descriptor); }
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  const client = makeFakeClient();
  const handlers = createToolHandlers({
    client,
    config: { ...config, writeback: { dynamicMetadata: {} } },
    stateDir: dir,
  });

  await assert.rejects(
    handlers.set_memory_metadata({ sessionToken: "token-1", metadata: {} }),
    (error) => error.message === "cannot read capture state JSON",
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.statSync(file).size, MAX_CAPTURE_STATE_BYTES + 1);
});

test("set_memory_metadata rejects unknown current capture fields without SDK calls or rewrites", async (t) => {
  const dir = tmp(t);
  const dynamicMetadata = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "token-1",
    metadataSchema: dynamicMetadata,
  });
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.s1.mcp_unknown_secret_canary = true;
  const serialized = JSON.stringify(state);
  fs.writeFileSync(file, serialized, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  const client = makeFakeClient();
  const handlers = createToolHandlers({
    client,
    config: { ...config, writeback: { dynamicMetadata } },
    stateDir: dir,
  });

  await assert.rejects(
    handlers.set_memory_metadata({ sessionToken: "token-1", metadata: { cluster: "x" } }),
    (error) => error.message === "invalid capture state: current schema has unknown fields"
      && !error.stack.includes("mcp_unknown_secret_canary"),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(file, "utf8"), serialized);
});

test("search_memory returns formatted text", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [{ unit: { text: "tea" }, score: 1 }] } });
  const h = createToolHandlers({ client, config });
  const res = await h.search_memory({ query: "drink" });
  assert.match(res.content[0].text, /tea/);
  assert.equal(client.calls.find(c => c.name === "searchMemories").body.scope.agentId, "*");
});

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

test("add_memory writes text", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const h = createToolHandlers({ client, config });
  const res = await h.add_memory({ text: "I like tea" });
  assert.match(res.content[0].text, /ok|added|saved/i);
  assert.equal(client.calls.find(c => c.name === "addMemories").body.text, "I like tea");
});

test("consolidate_memory creates one-call skill task without memory-only fields", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  const before = structuredClone(config);
  const h = createToolHandlers({ client, config });
  const res = await h.consolidate_memory({
    tenantId: "alice",
    taskType: "skill",
    instructions: "提取操作技能",
  });
  assert.match(res.content[0].text, /d1/);
  assert.deepEqual(client.calls.find(c => c.name === "createMemoryDreamTask").body, {
    memoryStoreName: "s",
    scopes: [{ appId: "a", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "skill",
    instructions: "提取操作技能",
  });
  assert.deepEqual(config, before);
});

test("consolidate_memory validates controls before store calls and preserves wait type", async () => {
  let index = 0;
  for (const [args, pattern] of [
    [{ taskType: "other" }, /task type/i],
    [{ instructions: "中".repeat(1334) }, /4000 UTF-8 bytes/i],
    [{ applyMode: "auto" }, /apply mode/i],
    [{ wait: 0 }, /wait.*boolean/i],
  ]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const h = createToolHandlers({
      client,
      config: { ...config, storeName: `mcp-invalid-control-${index++}` },
    });
    await assert.rejects(() => h.consolidate_memory(args), pattern);
    assert.equal(client.calls.length, 0);
  }
});

test("consolidate_memory rejects argument accessors without invoking them or the store", async () => {
  const values = new Map([
    ["taskType", "skill"],
    ["instructions", "extract a skill"],
    ["applyMode", "proposal"],
    ["wait", false],
    ["tenantId", "alice"],
  ]);
  let index = 0;
  for (const [key, value] of values) {
    let getterCalls = 0;
    const args = {};
    Object.defineProperty(args, key, {
      enumerable: true,
      get() {
        getterCalls += 1;
        return value;
      },
    });
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const h = createToolHandlers({
      client,
      config: { ...config, storeName: `mcp-accessor-${index++}` },
    });

    await assert.rejects(() => h.consolidate_memory(args), /data property/i);
    assert.equal(getterCalls, 0);
    assert.equal(client.calls.length, 0);
  }
});

test("consolidate_memory preserves explicit undefined controls for strict validation", async () => {
  let index = 0;
  for (const key of ["taskType", "instructions", "applyMode", "wait"]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const h = createToolHandlers({
      client,
      config: { ...config, storeName: `mcp-undefined-${index++}` },
    });

    await assert.rejects(() => h.consolidate_memory({ [key]: undefined }));
    assert.equal(client.calls.length, 0);
  }
});

test("consolidate_memory rejects inherited, symbol, non-enumerable, and non-plain arguments", async () => {
  const inherited = Object.create({ taskType: "skill" });
  const symbol = { taskType: "skill", [Symbol("canary")]: true };
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, "taskType", {
    value: "skill",
    enumerable: false,
  });
  let index = 0;
  for (const args of [inherited, symbol, nonEnumerable, new (class DreamArgs {})()]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const h = createToolHandlers({
      client,
      config: { ...config, storeName: `mcp-shape-${index++}` },
    });

    await assert.rejects(() => h.consolidate_memory(args));
    assert.equal(client.calls.length, 0);
  }
});

test("consolidate_memory accepts null-prototype arguments", async () => {
  const args = Object.assign(Object.create(null), {
    tenantId: "alice",
    taskType: "skill",
    instructions: "extract a skill",
  });
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "null-prototype", status: "queued" },
  });
  const h = createToolHandlers({
    client,
    config: { ...config, storeName: "mcp-null-prototype" },
  });

  const result = await h.consolidate_memory(args);
  assert.match(result.content[0].text, /null-prototype/);
});

test("MCP main returns immediately when a stubbed process.exit handles invalid config", async (t) => {
  const home = tmp(t);
  const envKeys = [
    "HOME",
    "TABLESTORE_MEMORY_ENDPOINT",
    "TABLESTORE_MEMORY_INSTANCE",
    "TABLESTORE_MEMORY_API_KEY",
    "TABLESTORE_ACCESS_KEY_ID",
    "TABLESTORE_ACCESS_KEY_SECRET",
  ];
  const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const originalExit = process.exit;
  const originalWrite = process.stderr.write;
  const exits = [];
  let stderr = "";
  process.env.HOME = home;
  for (const key of envKeys.slice(1)) delete process.env[key];
  process.exit = (code) => { exits.push(code); };
  process.stderr.write = (chunk) => {
    stderr += chunk;
    return true;
  };
  try {
    await mcpMain();
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalWrite;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  assert.deepEqual(exits, [2]);
  assert.equal(
    stderr,
    "tablestore-memory-mcp: config error: missing endpoint (TABLESTORE_MEMORY_ENDPOINT)\n",
  );
});

test("registered consolidate_memory schema rejects oversized UTF-8 instructions before SDK calls", async (t) => {
  const { client, readCalls } = await startFakeMcp(t);
  const registered = (await client.listTools()).tools.find(
    ({ name }) => name === "consolidate_memory",
  );
  assert.deepEqual(registered.inputSchema.properties.taskType.enum, ["memory", "profile", "skill"]);
  assert.equal(registered.inputSchema.properties.instructions.type, "string");
  assert.equal(registered.inputSchema.properties.instructions.maxLength, 4000);

  const callsBefore = readCalls();
  const invalid = await client.callTool({
    name: "consolidate_memory",
    arguments: { taskType: "skill", instructions: "中".repeat(1334) },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /instructions must not exceed 4000 UTF-8 bytes/);
  assert.deepEqual(readCalls(), callsBefore);

  const valid = await client.callTool({
    name: "consolidate_memory",
    arguments: { tenantId: "alice", taskType: "skill", instructions: "" },
  });
  assert.equal(valid.isError, undefined);
  assert.deepEqual(readCalls().find(({ name }) => name === "createMemoryDreamTask")?.body, {
    memoryStoreName: "claude_code_mem",
    scopes: [{ appId: "claude-code", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "skill",
  });
});

for (const scenario of ["store", "dream"]) {
  test(`registered consolidate_memory sanitizes ${scenario} SDK failures`, async (t) => {
    const { client } = await startFakeMcp(t, { scenario });
    const result = await client.callTool({
      name: "consolidate_memory",
      arguments: { taskType: "skill", instructions: "mcp-instructions-canary" },
    });

    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "error: dream failed: network");
    assert.doesNotMatch(JSON.stringify(result), /mcp-(?:sdk|secret|instructions)-canary/);
  });
}

test("direct consolidate_memory sanitizes SDK failure messages", async () => {
  const failure = new Error("direct-sdk-canary direct-secret-canary");
  failure.code = "ECONNRESET";
  const client = makeFakeClient({ getMemoryStore: failure });
  const h = createToolHandlers({
    client,
    config: { ...config, storeName: "mcp-direct-safe-store" },
  });

  await assert.rejects(
    () => h.consolidate_memory({ taskType: "skill" }),
    (error) => error.message === "dream failed: network"
      && !/direct-(?:sdk|secret)-canary/.test(error.message),
  );
});
