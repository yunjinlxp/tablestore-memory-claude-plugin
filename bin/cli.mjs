// bin/cli.mjs
// 注：发布产物 dist/cli.mjs 由 esbuild 统一加 shebang；源文件不带，避免打包后重复。
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveConfig, loadFileConfig } from "../src/core/config.mjs";
import { makeLogger } from "../src/core/log.mjs";
import { createClient } from "../src/core/client.mjs";
import { readScope, writeScope } from "../src/core/scope.mjs";
import { ensureMemoryStore } from "../src/core/store.mjs";
import { searchMemories, formatResults } from "../src/core/search.mjs";
import { addMemories } from "../src/core/add.mjs";
import {
  canonicalDreamArguments,
  runDream,
  validateDreamOptions,
} from "../src/core/dream.mjs";
import { summarizeLocalDiagnostics } from "../src/core/capture-state.mjs";
import { stateDir as defaultStateDir } from "../src/core/state.mjs";
import { categorizedError, safeErrorCategory } from "../src/core/error-category.mjs";

const RUN_ID = () => `cli-${process.pid}-${Math.floor(Date.now() / 1000)}`;
const DREAM_ARGUMENT_ERRORS = new Map([
  ["Dream task type must be memory, profile, or skill",
    "dream --task-type must be memory, profile, or skill\n"],
  ["Dream instructions must not exceed 4000 UTF-8 bytes",
    "dream --instructions exceeds 4000 bytes\n"],
  ["Dream apply mode must be proposal or safe_auto",
    "dream --apply-mode must be proposal or safe_auto\n"],
]);

function dreamOptionsFromArgs(args) {
  const values = canonicalDreamArguments(args);
  const options = {};
  if (Object.hasOwn(values, "task-type")) options.taskType = values["task-type"];
  if (Object.hasOwn(values, "instructions")) options.instructions = values.instructions;
  if (Object.hasOwn(values, "apply-mode")) options.applyMode = values["apply-mode"];
  if (Object.hasOwn(values, "wait")) options.wait = values.wait;
  return { options: validateDreamOptions(options), values };
}

export async function cmdSearch(args, { client, config }) {
  await ensureMemoryStore(client, config);
  const scope = readScope(config, { uid: args.uid });
  const topK = args["top-k"] != null ? Number(args["top-k"]) : config.searchTopK;
  const cfg = { ...config, enableRerank: args["no-rerank"] ? false : config.enableRerank };
  const { results } = await searchMemories(client, cfg, { query: args._[0] ?? "", scope, topK });
  return { results, text: formatResults(results, { includeScores: config.includeScores }) };
}

export async function cmdAdd(args, { client, config }) {
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId: RUN_ID(), uid: args.uid });
  await addMemories(client, config, { text: args._[0] ?? "", scope, sync: !!args.sync });
  return { ok: true, scope };
}

export async function cmdDoctor(args, { client, config, stateDir = defaultStateDir() }) {
  const values = canonicalDreamArguments(args);
  if (Object.hasOwn(values, "uid") && typeof values.uid !== "string") {
    throw new TypeError("doctor uid must be a string");
  }
  const taskType = config.dream?.taskType ?? "memory";
  let capture;
  try {
    capture = summarizeLocalDiagnostics(
      stateDir,
      config.writeback?.dynamicMetadata ?? {},
      {
        taskType,
        retentionHours: config.writeback?.pendingRetentionHours ?? 168,
      },
    );
  } catch (error) {
    throw categorizedError("local diagnostics failed", error, "LocalDiagnosticsError");
  }
  const result = {
    ok: false,
    endpoint: config.endpoint,
    instanceName: config.instanceName,
    writebackMode: config.writeback?.mode ?? "legacy_transcript",
    dreamTaskType: taskType,
    dreamConfigError: config.dream?.configError ?? "",
    store: null,
    sample: [],
    sampleCount: 0,
    capture,
  };
  try {
    await ensureMemoryStore(client, config);
    await client.getMemoryStore({ memoryStoreName: config.storeName });
    result.store = { memoryStoreName: config.storeName };
    const scope = readScope(config, { uid: values.uid });
    const list = await client.listMemories({ memoryStoreName: config.storeName, scope, limit: 3 });
    const samples = list?.memories ?? list?.results;
    result.sampleCount = Array.isArray(samples) ? samples.length : 0;
  } catch (error) {
    throw categorizedError("remote diagnostics failed", error, "RemoteDiagnosticsError");
  }
  result.ok = true;
  return result;
}

export async function cmdDream(args, { client, config }) {
  const { options, values } = dreamOptionsFromArgs(args);
  await ensureMemoryStore(client, config);
  // 整租户整理：通配 agentId/runId，服务端展开到该租户下所有具体 scope。
  const tenantScope = readScope(config, { uid: values.uid });
  return runDream(client, config, {
    scopes: [tenantScope],
    ...options,
  });
}

const COMMANDS = { search: cmdSearch, add: cmdAdd, doctor: cmdDoctor, dream: cmdDream };

export async function main(argv = process.argv.slice(2)) {
  const logger = makeLogger("tablestore-memory-cli");
  const [cmd, ...rest] = argv;
  if (!cmd || !COMMANDS[cmd]) {
    process.stderr.write("usage: tablestore-memory <search|add|doctor|dream> [args]\n");
    process.exit(cmd ? 1 : 0);
    return;
  }
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      uid: { type: "string" }, "top-k": { type: "string" }, "no-rerank": { type: "boolean" },
      sync: { type: "boolean" }, "task-type": { type: "string" },
      instructions: { type: "string" }, "apply-mode": { type: "string" }, wait: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
    },
  });
  const { ok, config, error } = resolveConfig(process.env, loadFileConfig());
  if (!ok) {
    process.stderr.write(`config error: ${error}\n`);
    process.exit(2);
    return;
  }
  if (cmd === "dream") {
    try { dreamOptionsFromArgs(values); }
    catch (e) {
      const message = DREAM_ARGUMENT_ERRORS.get(e?.message);
      if (!message) throw e;
      process.stderr.write(message);
      process.exit(1);
      return;
    }
  }
  try {
    const client = await createClient(config);
    const out = await COMMANDS[cmd]({ ...values, _: positionals }, { client, config });
    process.stdout.write(JSON.stringify(values.quiet ? (out.results ?? out) : out, null, 2) + "\n");
  } catch (e) {
    if (cmd === "dream" || cmd === "doctor") {
      logger.error(`${cmd} failed: ${safeErrorCategory(e)}`);
    }
    else logger.error(`${cmd} failed: ${e?.message || e}`);
    process.exit(1);
    return;
  }
}

let isCliEntry = false;
try {
  isCliEntry = typeof process.argv[1] === "string"
    && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
} catch {}
if (isCliEntry) main();
