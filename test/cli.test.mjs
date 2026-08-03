// test/cli.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cmdSearch, cmdAdd, cmdDoctor, cmdDream, main } from "../bin/cli.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  searchTopK: 5, enableRerank: true, includeScores: true, autoCreateStore: true,
  dream: { applyMode: "safe_auto", confidence: 0.9 } };

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(t, args, { scenario = "ok" } = {}) {
  const home = tmp(t);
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
            process.env.TEST_CLI_CALLS_FILE,
            JSON.stringify({ name, body }) + "\\\\n",
          );
          const failure = () => {
            const error = new Error(
              "cli-sdk-canary cli-secret-canary cli-instructions-canary",
            );
            error.code = process.env.TEST_CLI_SCENARIO === "store" ? "401" : "ECONNRESET";
            return error;
          };
          export async function createClient() {
            record("createClient");
            return {
              async getMemoryStore(body) {
                record("getMemoryStore", body);
                if (process.env.TEST_CLI_SCENARIO === "store") throw failure();
                return {};
              },
              async createMemoryStore(body) { record("createMemoryStore", body); return {}; },
              async createMemoryDreamTask(body) {
                record("createMemoryDreamTask", body);
                if (process.env.TEST_CLI_SCENARIO === "dream") throw failure();
                return { dreamId: "dream-1", status: "queued" };
              },
            };
          }
        \`,
      };
    }
  `);
  const result = spawnSync(process.execPath, [
    "--no-warnings",
    "--experimental-loader",
    pathToFileURL(loaderPath).href,
    fileURLToPath(new URL("../bin/cli.mjs", import.meta.url)),
    "dream",
    ...args,
  ], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      TABLESTORE_MEMORY_ENDPOINT: "https://cli-endpoint-canary.invalid",
      TABLESTORE_MEMORY_INSTANCE: "cli-instance-canary",
      TABLESTORE_MEMORY_API_KEY: "cli-secret-canary",
      TEST_CLIENT_MODULE_URL: clientModuleUrl,
      TEST_CLI_CALLS_FILE: callsFile,
      TEST_CLI_SCENARIO: scenario,
    },
  });
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];
  return { ...result, calls };
}

test("cmdSearch returns results with read scope", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [{ unit: { text: "x" }, score: 1 }] } });
  const out = await cmdSearch({ _: ["hello world"], "top-k": 3 }, { client, config });
  assert.equal(out.results.length, 1);
  const b = client.calls.find(c => c.name === "searchMemories").body;
  assert.equal(b.topK, 3);
  assert.equal(b.scope.agentId, "*");
});

test("cmdAdd writes text with concrete scope and uid override", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await cmdAdd({ _: ["alice likes tea"], uid: "alice", sync: true }, { client, config });
  const b = client.calls.find(c => c.name === "addMemories").body;
  assert.equal(b.text, "alice likes tea");
  assert.equal(b.sync, true);
  assert.equal(b.scope.tenantId, "alice");
  assert.ok(b.scope.runId && b.scope.runId !== "*");
});

test("cmdDoctor reports endpoint and store", async () => {
  const client = makeFakeClient({ getMemoryStore: { memoryStoreName: "s" }, listMemories: { memories: [] } });
  const out = await cmdDoctor({}, { client, config: { ...config, endpoint: "https://i", instanceName: "i" } });
  assert.equal(out.ok, true);
  assert.equal(out.store.memoryStoreName, "s");
});

test("cmdDream creates one-call profile task for tenant scope", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  const before = structuredClone(config);
  const out = await cmdDream({
    uid: "alice",
    "task-type": "profile",
    instructions: "聚合稳定画像",
  }, { client, config });
  assert.equal(out.dreamId, "d1");
  assert.deepEqual(client.calls.find(c => c.name === "createMemoryDreamTask").body, {
    memoryStoreName: "s",
    scopes: [{ appId: "a", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "profile",
    instructions: "聚合稳定画像",
  });
  assert.deepEqual(config, before);
});

test("cmdDream validates explicit controls before store calls and preserves wait type", async () => {
  let index = 0;
  for (const [args, pattern] of [
    [{ "task-type": "other" }, /task type/i],
    [{ instructions: "中".repeat(1334) }, /4000 UTF-8 bytes/i],
    [{ "apply-mode": "auto" }, /apply mode/i],
    [{ wait: 0 }, /wait.*boolean/i],
  ]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const invalidConfig = { ...config, storeName: `cli-invalid-control-${index++}` };
    await assert.rejects(() => cmdDream(args, { client, config: invalidConfig }), pattern);
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream rejects argument accessors without invoking them or the store", async () => {
  const values = new Map([
    ["task-type", "skill"],
    ["instructions", "extract a skill"],
    ["apply-mode", "proposal"],
    ["wait", false],
    ["uid", "alice"],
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

    await assert.rejects(
      () => cmdDream(args, {
        client,
        config: { ...config, storeName: `cli-accessor-${index++}` },
      }),
      /data property/i,
    );
    assert.equal(getterCalls, 0);
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream preserves explicit undefined controls for strict validation", async () => {
  let index = 0;
  for (const key of ["task-type", "instructions", "apply-mode", "wait"]) {
    const args = { [key]: undefined };
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });

    await assert.rejects(() => cmdDream(args, {
      client,
      config: { ...config, storeName: `cli-undefined-${index++}` },
    }));
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream rejects inherited, symbol, non-enumerable, and non-plain arguments", async () => {
  const inherited = Object.create({ "task-type": "skill" });
  const symbol = { "task-type": "skill", [Symbol("canary")]: true };
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, "task-type", {
    value: "skill",
    enumerable: false,
  });
  let index = 0;
  for (const args of [inherited, symbol, nonEnumerable, new (class DreamArgs {})()]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });

    await assert.rejects(() => cmdDream(args, {
      client,
      config: { ...config, storeName: `cli-shape-${index++}` },
    }));
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream accepts null-prototype arguments", async () => {
  const args = Object.assign(Object.create(null), {
    uid: "alice",
    "task-type": "skill",
    instructions: "extract a skill",
  });
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "null-prototype", status: "queued" },
  });

  await cmdDream(args, {
    client,
    config: { ...config, storeName: "cli-null-prototype" },
  });
  assert.equal(
    client.calls.find(({ name }) => name === "createMemoryDreamTask").body.taskType,
    "skill",
  );
});

test("main returns immediately when a stubbed process.exit handles an invalid command", async () => {
  const originalExit = process.exit;
  const originalWrite = process.stderr.write;
  const exits = [];
  let stderr = "";
  process.exit = (code) => { exits.push(code); };
  process.stderr.write = (chunk) => {
    stderr += chunk;
    return true;
  };
  try {
    await main(["invalid-command"]);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalWrite;
  }

  assert.deepEqual(exits, [1]);
  assert.equal(stderr, "usage: tablestore-memory <search|add|doctor|dream> [args]\n");
});

for (const [name, args, expected] of [
  ["task type", ["--task-type", "other"], "dream --task-type must be memory, profile, or skill\n"],
  ["UTF-8 instructions", ["--instructions", "中".repeat(1334)], "dream --instructions exceeds 4000 bytes\n"],
  ["apply mode", ["--apply-mode", "auto"], "dream --apply-mode must be proposal or safe_auto\n"],
]) {
  test(`CLI rejects invalid ${name} before client creation without leaking secrets`, (t) => {
    const result = runCli(t, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, expected);
    assert.deepEqual(result.calls, []);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /cli-(?:endpoint|instance|secret)-canary|中中中/,
    );
  });
}

test("CLI accepts exactly 4000 UTF-8 instruction bytes", (t) => {
  const instructions = `${"中".repeat(1333)}a`;
  assert.equal(Buffer.byteLength(instructions, "utf8"), 4000);

  const result = runCli(t, [
    "--uid", "alice",
    "--task-type", "skill",
    "--instructions", instructions,
  ]);

  assert.equal(result.status, 0, result.stderr);
  const body = result.calls.find(({ name }) => name === "createMemoryDreamTask")?.body;
  assert.deepEqual(body, {
    memoryStoreName: "claude_code_mem",
    scopes: [{ appId: "claude-code", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "skill",
    instructions,
  });
});

for (const [scenario, category] of [["store", "auth"], ["dream", "network"]]) {
  test(`CLI sanitizes ${scenario} failures to a safe Dream category`, (t) => {
    const result = runCli(t, [
      "--task-type", "skill",
      "--instructions", "cli-instructions-canary",
    ], { scenario });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `tablestore-memory-cli: dream failed: ${category}\n`);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /cli-(?:sdk|secret|instructions|endpoint|instance)-canary/,
    );
  });
}

test("dream command documents task overrides and memory-only apply mode", () => {
  const document = fs.readFileSync(
    fileURLToPath(new URL("../commands/dream.md", import.meta.url)),
    "utf8",
  );
  assert.match(
    document,
    /^---\ndescription: Run a Dream memory, profile, or skill task now\nargument-hint: "\[--uid <id>\] \[--task-type memory\|profile\|skill\] \[--instructions <text>\] \[--apply-mode proposal\|safe_auto\] \[--wait\]"\n---\n/,
  );
  assert.match(document, /--apply-mode.*only applies to memory tasks/i);
  assert.match(
    document,
    /!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/cli\.mjs" dream \$ARGUMENTS`/,
  );
});
