// test/config.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadFileConfig, resolveConfig } from "../src/core/config.mjs";

const base = {
  TABLESTORE_MEMORY_ENDPOINT: "https://i.cn-beijing.ots.aliyuncs.com",
  TABLESTORE_MEMORY_INSTANCE: "i",
};

test("apiKey mode ok", () => {
  const r = resolveConfig({ ...base, TABLESTORE_MEMORY_API_KEY: "k" });
  assert.equal(r.ok, true);
  assert.equal(r.config.auth.apiKey, "k");
  assert.equal(r.config.storeName, "claude_code_mem");
  assert.equal(r.config.searchTopK, 5);
  assert.equal(r.config.retrievalEnabled, true);
  assert.equal(r.config.mcpRetrievalEnabled, true);
  assert.equal(r.config.dream.applyMode, "safe_auto");
});

test("ak/sk mode ok", () => {
  const r = resolveConfig({ ...base, TABLESTORE_ACCESS_KEY_ID: "a", TABLESTORE_ACCESS_KEY_SECRET: "b" });
  assert.equal(r.ok, true);
  assert.equal(r.config.auth.accessKeyId, "a");
});

test("missing endpoint fails", () => {
  const r = resolveConfig({ TABLESTORE_MEMORY_INSTANCE: "i", TABLESTORE_MEMORY_API_KEY: "k" });
  assert.equal(r.ok, false);
  assert.match(r.error, /endpoint/i);
});

test("missing auth fails", () => {
  const r = resolveConfig(base);
  assert.equal(r.ok, false);
  assert.match(r.error, /auth|api key|access key/i);
});

test("apiKey requires https", () => {
  const r = resolveConfig({ ...base, TABLESTORE_MEMORY_ENDPOINT: "http://i.ots.aliyuncs.com", TABLESTORE_MEMORY_API_KEY: "k" });
  assert.equal(r.ok, false);
  assert.match(r.error, /https/i);
});

test("overrides parse numbers and booleans", () => {
  const r = resolveConfig({ ...base, TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_SEARCH_TOP_K: "8", TABLESTORE_MEMORY_ENABLE_RERANK: "false",
    TABLESTORE_MEMORY_DREAM_CONFIDENCE: "0.7" });
  assert.equal(r.config.searchTopK, 8);
  assert.equal(r.config.enableRerank, false);
  assert.equal(r.config.dream.confidence, 0.7);
});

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

test("defaults writeback to safe conversation mode", () => {
  const r = resolveConfig({ ...base, TABLESTORE_MEMORY_API_KEY: "k" });
  assert.equal(r.ok, true);
  assert.equal(r.config.writeback.mode, "conversation");
  assert.deepEqual(r.config.writeback.dynamicMetadata, {});
  assert.equal(r.config.writeback.pendingMaxRecords, 1000);
  assert.equal(r.config.writeback.pendingMaxBytes, 10 * 1024 * 1024);
  assert.equal(r.config.writeback.pendingRetentionHours, 168);
  assert.equal(r.config.writeback.claimTtlMs, 300000);
});

test("parses safe writeback and dynamic metadata configuration", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "assistant_output",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "current cluster", required: true },
      diagnosis_type: { description: "diagnosis category" },
    }),
    TABLESTORE_MEMORY_PENDING_MAX_RECORDS: "50",
    TABLESTORE_MEMORY_PENDING_MAX_BYTES: "64000",
  }, {
    dynamicMetadata: {
      ignored: { description: "environment JSON takes precedence" },
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writeback.mode, "assistant_output");
  assert.deepEqual(r.config.writeback.dynamicMetadata, {
    cluster: { description: "current cluster", required: true },
    diagnosis_type: { description: "diagnosis category", required: false },
  });
  assert.equal(r.config.writeback.pendingMaxRecords, 50);
  assert.equal(r.config.writeback.pendingMaxBytes, 64000);
});

test("clamps pending writeback limits", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_PENDING_MAX_RECORDS: "10001",
    TABLESTORE_MEMORY_PENDING_MAX_BYTES: "1",
    TABLESTORE_MEMORY_PENDING_RETENTION_HOURS: "0",
    TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS: "4000",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writeback.pendingMaxRecords, 10000);
  assert.equal(r.config.writeback.pendingMaxBytes, 32000);
  assert.equal(r.config.writeback.pendingRetentionHours, 1);
  assert.equal(r.config.writeback.claimTtlMs, 3600000);
});

test("rejects an invalid writeback mode", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "transcript",
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /writeback mode/i);
});

test("validates dynamic metadata schemas and UTF-8 key limits", () => {
  const cases = [
    { "   ": { description: "blank key" } },
    { ["中".repeat(22)]: { description: "66-byte key" } },
    { cluster: [] },
    { cluster: { description: "   " } },
    Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`key_${i}`, { description: "value" }])),
  ];
  for (const dynamicMetadata of cases) {
    const r = resolveConfig({
      ...base,
      TABLESTORE_MEMORY_API_KEY: "k",
      TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify(dynamicMetadata),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /dynamic metadata/i);
  }

  const invalidJson = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: "{",
  });
  assert.equal(invalidJson.ok, false);
  assert.match(invalidJson.error, /valid JSON/i);
});

test("dynamic metadata descriptions are limited to 512 UTF-8 bytes", () => {
  const exactDescription = `${"中".repeat(170)}ab`;
  const accepted = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: exactDescription },
    }),
  });
  assert.equal(Buffer.byteLength(exactDescription, "utf8"), 512);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.config.writeback.dynamicMetadata.cluster.description, exactDescription);

  const rejected = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: `${exactDescription}x` },
    }),
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /dynamic metadata cluster\.description.*512 UTF-8 bytes/i);
});

test("rejects duplicate normalized dynamic metadata keys", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "required cluster", required: true },
      " cluster ": { description: "optional cluster", required: false },
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /duplicate dynamic metadata key.*cluster/i);
});

test("rejects non-boolean dynamic metadata required values", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "current cluster", required: "treu" },
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /dynamic metadata cluster\.required.*boolean/i);
});

test("preserves __proto__ as an own dynamic metadata key", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON:
      '{"__proto__":{"description":"prototype metadata","required":false}}',
  });
  assert.equal(r.ok, true);
  assert.equal(Object.hasOwn(r.config.writeback.dynamicMetadata, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(r.config.writeback.dynamicMetadata), Object.prototype);
  assert.deepEqual(r.config.writeback.dynamicMetadata.__proto__, {
    description: "prototype metadata",
    required: false,
  });
});

test("rejects required __proto__ metadata with legacy transcript mode", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "legacy_transcript",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON:
      '{"__proto__":{"description":"prototype metadata","required":true}}',
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /required metadata.*legacy_transcript/i);
});

test("rejects required metadata with legacy transcript mode", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "legacy_transcript",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "current cluster", required: true },
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /required metadata.*legacy_transcript/i);
});

test("parses Dream type and inline instructions", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_TASK_TYPE: "skill",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "提取可复用诊断步骤",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.dream.taskType, "skill");
  assert.equal(r.config.dream.instructions, "提取可复用诊断步骤");
  assert.equal(r.config.dream.configError, "");
});

test("invalid Dream task type disables only Dream and falls back to memory", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_TASK_TYPE: "unknown",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.retrievalEnabled, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.equal(r.config.dream.taskType, "memory");
  assert.match(r.config.dream.configError, /task type/i);
});

test("invalid Dream apply mode disables only automatic Dream without promotion", () => {
  const canary = "propostal-secret-canary";
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_APPLY_MODE: canary,
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.equal(r.config.dream.applyMode, "safe_auto");
  assert.equal(r.config.dream.configError, "Dream apply mode must be proposal or safe_auto");
  assert.doesNotMatch(JSON.stringify(r.config.dream), new RegExp(canary, "i"));
});

test("valid Dream apply modes and the default remain enabled", () => {
  for (const [configured, expected] of [[undefined, "safe_auto"], ["safe_auto", "safe_auto"], ["proposal", "proposal"]]) {
    const r = resolveConfig({
      ...base,
      TABLESTORE_MEMORY_API_KEY: "k",
      ...(configured === undefined ? {} : { TABLESTORE_MEMORY_DREAM_APPLY_MODE: configured }),
    });
    assert.equal(r.config.dream.enabled, true);
    assert.equal(r.config.dream.applyMode, expected);
    assert.equal(r.config.dream.configError, "");
  }
});

test("invalid Dream instructions disable Dream without disabling writeback", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "中".repeat(1400),
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.match(r.config.dream.configError, /instructions.*4000 bytes/i);
});

test("loads Dream instructions relative to the config directory", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-config-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configDir = path.join(home, ".tablestore-memory");
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, "dream.txt"), "  提取可复用技能\n");
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    dreamInstructionsFile: "dream.txt",
  }));

  const file = loadFileConfig(home);
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
  }, file);
  assert.equal(file.__configDir, configDir);
  assert.equal(r.ok, true);
  assert.equal(r.config.dream.instructions, "提取可复用技能");
});

test("Dream instruction file errors never expose the absolute path or OS details", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-config-secret-path-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "instructions-path-secret-canary.txt");

  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: filename,
  });

  assert.equal(r.ok, true);
  assert.equal(r.config.dream.enabled, false);
  assert.equal(r.config.dream.configError, "Dream instructions file is unreadable");
  assert.doesNotMatch(
    JSON.stringify(r.config.dream),
    /instructions-path-secret-canary|ENOENT|no such file|tsm-config-secret-path/i,
  );
});

test("Dream instructions files reject symlinks, invalid UTF-8, and oversized input", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dream-file-safe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "target-secret-canary.txt");
  const link = path.join(dir, "instructions.txt");
  fs.writeFileSync(target, "target-content-secret-canary");
  fs.symlinkSync(target, link);

  for (const [name, prepare, expected] of [
    ["symlink", () => {}, "Dream instructions file is unreadable"],
    ["invalid UTF-8", () => { fs.unlinkSync(link); fs.writeFileSync(link, Buffer.from([0xff])); }, "Dream instructions file is unreadable"],
    ["oversized", () => fs.writeFileSync(link, "x".repeat(4001)), "Dream instructions exceed 4000 bytes"],
  ]) {
    prepare();
    const r = resolveConfig({
      ...base,
      TABLESTORE_MEMORY_API_KEY: "k",
      TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: link,
    });
    assert.equal(r.config.dream.enabled, false, name);
    assert.equal(r.config.dream.configError, expected, name);
    assert.doesNotMatch(JSON.stringify(r.config.dream), /target-secret-canary|target-content-secret-canary|ELOOP|EINVAL/i);
  }

  fs.writeFileSync(link, `${"中".repeat(1333)}x`);
  const exact = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: link,
  });
  assert.equal(Buffer.byteLength(exact.config.dream.instructions, "utf8"), 4000);
  assert.equal(exact.config.dream.enabled, true);
});

test("Dream instructions apply the 4000-byte limit after bounded file trimming", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dream-trimmed-limit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "instructions.txt");
  const resolveFile = (content) => {
    fs.writeFileSync(file, content);
    return resolveConfig({
      ...base,
      TABLESTORE_MEMORY_API_KEY: "k",
      TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: file,
    });
  };
  const exact = "x".repeat(4000);

  for (const [name, content] of [
    ["LF", `${exact}\n`],
    ["CRLF", `${exact}\r\n`],
    ["raw 4096", `${exact}${" ".repeat(96)}`],
  ]) {
    const result = resolveFile(content);
    assert.equal(result.config.dream.enabled, true, name);
    assert.equal(result.config.dream.configError, "", name);
    assert.equal(Buffer.byteLength(result.config.dream.instructions, "utf8"), 4000, name);
  }

  for (const [name, content] of [
    ["raw 4097", `${exact}${" ".repeat(97)}`],
    ["trimmed 4001", "x".repeat(4001)],
  ]) {
    const result = resolveFile(content);
    assert.equal(result.config.dream.enabled, false, name);
    assert.equal(result.config.dream.configError, "Dream instructions exceed 4000 bytes", name);
  }
});

test("Dream instructions FIFO is rejected without blocking", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dream-fifo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, "instructions-secret-canary");
  const made = spawnSync("mkfifo", [fifo]);
  assert.equal(made.status, 0, made.stderr?.toString());
  const moduleUrl = new URL("../src/core/config.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { resolveConfig } = await import(${JSON.stringify(moduleUrl)});
    const r = resolveConfig({
      TABLESTORE_MEMORY_ENDPOINT: "https://example.invalid",
      TABLESTORE_MEMORY_INSTANCE: "i",
      TABLESTORE_MEMORY_API_KEY: "k",
      TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: process.argv[1],
    });
    if (r.config.dream.configError !== "Dream instructions file is unreadable") process.exit(2);
  `, fifo], { encoding: "utf8", timeout: 1000 });
  assert.equal(child.status, 0, `signal=${child.signal} stderr=${child.stderr}`);
});

test("Dream instructions reject a file identity read race with a fixed error", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dream-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "instructions-secret-canary.txt");
  fs.writeFileSync(file, "initial");
  const originalReadSync = fs.readSync;
  let changed = false;
  fs.readSync = function changeDuringRead(...args) {
    const count = Reflect.apply(originalReadSync, this, args);
    if (!changed) {
      changed = true;
      fs.appendFileSync(file, "changed-secret-canary");
    }
    return count;
  };
  t.after(() => { fs.readSync = originalReadSync; });

  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: file,
  });
  assert.equal(changed, true);
  assert.equal(r.config.dream.enabled, false);
  assert.equal(r.config.dream.configError, "Dream instructions file is unreadable");
  assert.doesNotMatch(JSON.stringify(r.config.dream), /instructions-secret-canary|changed-secret-canary/);
});

test("simultaneous inline and file Dream instructions disable only Dream", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "inline",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: "dream.txt",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.retrievalEnabled, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.match(r.config.dream.configError, /mutually exclusive/i);
});
