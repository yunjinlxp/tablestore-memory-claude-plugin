// src/core/dream.mjs
const TERMINAL = new Set(["completed", "completed_with_failures", "failed", "cancelled"]);
const DREAM_TASK_TYPES = new Set(["memory", "profile", "skill"]);
const DREAM_OPTION_KEYS = new Set([
  "scopes",
  "taskType",
  "instructions",
  "applyMode",
  "incremental",
  "wait",
  "pollIntervalMs",
  "pollTimeoutMs",
]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dreamTaskType(value) {
  if (!DREAM_TASK_TYPES.has(value)) {
    throw new TypeError("Dream task type must be memory, profile, or skill");
  }
  return value;
}

function dreamInstructions(value) {
  if (typeof value !== "string") {
    throw new TypeError("Dream instructions must be a string");
  }
  if (Buffer.byteLength(value, "utf8") > 4000) {
    throw new TypeError("Dream instructions must not exceed 4000 UTF-8 bytes");
  }
  return value;
}

function dreamOptions(options) {
  if (options == null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Dream options must be an object");
  }
  const output = Object.create(null);
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !DREAM_OPTION_KEYS.has(key)) {
      throw new TypeError("Dream options have invalid fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream option ${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}

function optionalDataProperty(source, key, location) {
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError(`${location} must be an object`);
  }
  if (!Object.hasOwn(source, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError(`${location}.${key} must be an enumerable data property`);
  }
  return descriptor.value;
}

export function shouldRunDream(watermark, nowMs, minIntervalHours) {
  if (!watermark || typeof watermark.lastRunAt !== "number") return true;
  return nowMs - watermark.lastRunAt >= minIntervalHours * 3600 * 1000;
}

export function shouldRunTurnDream(lastDreamTurn, completedTurns, interval = 20) {
  if (completedTurns <= lastDreamTurn) return false;
  return Math.floor(completedTurns / interval) > Math.floor(lastDreamTurn / interval);
}

export async function runDream(client, config, options) {
  const requested = dreamOptions(options);
  const configured = optionalDataProperty(config, "dream", "Dream config") ?? {};
  const configuredTaskType = optionalDataProperty(configured, "taskType", "Dream config");
  const configuredInstructions = optionalDataProperty(
    configured,
    "instructions",
    "Dream config",
  );
  const configuredApplyMode = optionalDataProperty(configured, "applyMode", "Dream config");
  const conf = optionalDataProperty(configured, "confidence", "Dream config");
  const taskType = dreamTaskType(
    Object.hasOwn(requested, "taskType")
      ? requested.taskType
      : (configuredTaskType ?? "memory"),
  );
  const instructions = dreamInstructions(
    Object.hasOwn(requested, "instructions")
      ? requested.instructions
      : (configuredInstructions ?? ""),
  );
  const mode = requested.applyMode ?? configuredApplyMode;
  const body = {
    memoryStoreName: config.storeName,
    scopes: requested.scopes,
    taskType,
    ...(instructions.length > 0 ? { instructions } : {}),
    ...(requested.incremental === true ? { incremental: true } : {}),
    ...(taskType === "memory" && mode != null ? { applyMode: mode } : {}),
    ...(taskType === "memory" && mode === "safe_auto"
      ? { confidenceThresholds: { add: conf, update: conf, merge: conf } }
      : {}),
  };
  const created = await client.createMemoryDreamTask(body);
  const dreamId = created?.dreamId;
  const wait = requested.wait ?? false;
  if (!wait || !dreamId) return created;

  const pollIntervalMs = requested.pollIntervalMs ?? 3000;
  const pollTimeoutMs = requested.pollTimeoutMs ?? 60000;
  const deadline = Date.now() + pollTimeoutMs;
  let last = created;
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    try {
      last = await client.getMemoryDreamTask({ memoryStoreName: config.storeName, dreamId });
      if (TERMINAL.has(last?.status)) break;
    } catch { /* 409 index building 等：忽略后重试 */ }
  }
  return last;
}
