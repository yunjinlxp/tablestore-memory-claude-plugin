// src/core/dream.mjs
const TERMINAL = new Set(["completed", "completed_with_failures", "failed", "cancelled"]);
const DREAM_TASK_TYPES = new Set(["memory", "profile", "skill"]);
const MAX_TIMER_DELAY_MS = 2_147_483_647;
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

function assertPlainObject(value, location) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${location} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${location} must have a plain prototype`);
  }
}

function dreamApplyMode(value) {
  if (value !== "proposal" && value !== "safe_auto") {
    throw new TypeError("Dream apply mode must be proposal or safe_auto");
  }
  return value;
}

function dreamConfidence(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError("Dream confidence must be a finite number from 0 to 1");
  }
  return value;
}

function dreamBoolean(value, location) {
  if (typeof value !== "boolean") throw new TypeError(`${location} must be a boolean`);
  return value;
}

function dreamPollInteger(value, location, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new TypeError(
      `${location} must be a ${positive ? "positive" : "non-negative"} safe integer`,
    );
  }
  return value;
}

function dreamOptions(options) {
  assertPlainObject(options, "Dream options");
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

export function canonicalDreamArguments(args) {
  assertPlainObject(args, "Dream arguments");
  const output = Object.create(null);
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== "string") {
      throw new TypeError("Dream arguments must not contain symbol fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(args, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream argument ${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}

export function validateDreamOptions(options) {
  const requested = dreamOptions(options);
  if (Object.hasOwn(requested, "taskType")) dreamTaskType(requested.taskType);
  if (Object.hasOwn(requested, "instructions")) dreamInstructions(requested.instructions);
  if (Object.hasOwn(requested, "applyMode")) dreamApplyMode(requested.applyMode);
  if (Object.hasOwn(requested, "incremental")) {
    dreamBoolean(requested.incremental, "Dream incremental");
  }
  if (Object.hasOwn(requested, "wait")) dreamBoolean(requested.wait, "Dream wait");
  if (Object.hasOwn(requested, "pollIntervalMs")) {
    dreamPollInteger(requested.pollIntervalMs, "Dream poll interval", { positive: true });
  }
  if (Object.hasOwn(requested, "pollTimeoutMs")) {
    dreamPollInteger(requested.pollTimeoutMs, "Dream poll timeout");
  }
  return requested;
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
  const requested = validateDreamOptions(options);
  const configured = optionalDataProperty(config, "dream", "Dream config") ?? {};
  assertPlainObject(configured, "Dream config");
  if (Reflect.ownKeys(configured).some((key) => typeof key !== "string")) {
    throw new TypeError("Dream config must not contain symbol fields");
  }
  const configuredTaskType = optionalDataProperty(configured, "taskType", "Dream config");
  const configuredInstructions = optionalDataProperty(
    configured,
    "instructions",
    "Dream config",
  );
  const configuredApplyModeValue = optionalDataProperty(configured, "applyMode", "Dream config");
  const configuredConfidenceValue = optionalDataProperty(
    configured,
    "confidence",
    "Dream config",
  );
  const configuredApplyMode = Object.hasOwn(configured, "applyMode")
    ? dreamApplyMode(configuredApplyModeValue)
    : undefined;
  const conf = Object.hasOwn(configured, "confidence")
    ? dreamConfidence(configuredConfidenceValue)
    : undefined;
  const taskType = dreamTaskType(
    Object.hasOwn(requested, "taskType")
      ? requested.taskType
      : (Object.hasOwn(configured, "taskType") ? configuredTaskType : "memory"),
  );
  const instructions = dreamInstructions(
    Object.hasOwn(requested, "instructions")
      ? requested.instructions
      : (Object.hasOwn(configured, "instructions") ? configuredInstructions : ""),
  );
  const requestedApplyMode = Object.hasOwn(requested, "applyMode")
    ? dreamApplyMode(requested.applyMode)
    : undefined;
  const mode = Object.hasOwn(requested, "applyMode")
    ? requestedApplyMode
    : configuredApplyMode;
  const incremental = Object.hasOwn(requested, "incremental")
    ? dreamBoolean(requested.incremental, "Dream incremental")
    : false;
  const wait = Object.hasOwn(requested, "wait")
    ? dreamBoolean(requested.wait, "Dream wait")
    : false;
  const pollIntervalMs = Object.hasOwn(requested, "pollIntervalMs")
    ? dreamPollInteger(requested.pollIntervalMs, "Dream poll interval", { positive: true })
    : 3000;
  const pollTimeoutMs = Object.hasOwn(requested, "pollTimeoutMs")
    ? dreamPollInteger(requested.pollTimeoutMs, "Dream poll timeout")
    : 60000;
  if (mode === "safe_auto" && conf === undefined) {
    throw new TypeError("Dream confidence is required for safe_auto apply mode");
  }
  const body = {
    memoryStoreName: config.storeName,
    scopes: requested.scopes,
    taskType,
    ...(instructions.length > 0 ? { instructions } : {}),
    ...(incremental ? { incremental: true } : {}),
    ...(taskType === "memory" && mode != null ? { applyMode: mode } : {}),
    ...(taskType === "memory" && mode === "safe_auto"
      ? { confidenceThresholds: { add: conf, update: conf, merge: conf } }
      : {}),
  };
  const created = await client.createMemoryDreamTask(body);
  if (!wait) return created;
  const dreamId = created?.dreamId;
  if (!dreamId) return created;

  const deadline = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + pollTimeoutMs);
  let last = created;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    await sleep(Math.min(pollIntervalMs, remainingMs, MAX_TIMER_DELAY_MS));
    if (Date.now() >= deadline) break;
    try {
      last = await client.getMemoryDreamTask({ memoryStoreName: config.storeName, dreamId });
      if (TERMINAL.has(last?.status)) break;
    } catch { /* 409 index building 等：忽略后重试 */ }
  }
  return last;
}
