// src/core/config.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { MAX_CONFIGURED_PENDING_BYTES } from "./capture-limits.mjs";

const bool = (v, d) => v == null ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const str = (v) => { const s = v == null ? "" : String(v).trim(); return s || undefined; };
const boundedInt = (v, d, min, max) => Math.max(min, Math.min(max, Math.trunc(num(v, d))));
const utf8Bytes = (v) => Buffer.byteLength(String(v ?? ""), "utf8");
const MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES = 512;
const MAX_DREAM_INSTRUCTIONS_BYTES = 4000;
const MAX_DREAM_INSTRUCTIONS_FILE_BYTES = 4096;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function readDreamInstructionsFile(filename) {
  const posix = process.platform !== "win32";
  let pathStat;
  let descriptor;
  try {
    pathStat = fs.lstatSync(filename);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()
      || (posix && pathStat.uid !== process.getuid())) throw new Error();
    const flags = fs.constants.O_RDONLY
      | (posix ? (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) : 0);
    descriptor = fs.openSync(filename, flags);
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || !sameIdentity(pathStat, before)
      || (posix && before.uid !== process.getuid())) throw new Error();
    const buffer = Buffer.allocUnsafe(MAX_DREAM_INSTRUCTIONS_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(filename);
    if (after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || current.isSymbolicLink() || !sameIdentity(current, before)) throw new Error();
    if (offset > MAX_DREAM_INSTRUCTIONS_FILE_BYTES
      || before.size > MAX_DREAM_INSTRUCTIONS_FILE_BYTES) {
      return { oversized: true };
    }
    return { content: UTF8_DECODER.decode(buffer.subarray(0, offset)) };
  } catch {
    throw new Error("Dream instructions file is unreadable");
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Return only a fixed safe error below. */ }
    }
  }
}

function parseJsonObject(value, label) {
  if (value == null || value === "") return {};
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); }
    catch (e) { throw new Error(`${label} must be valid JSON: ${e.message}`); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

function parseDynamicMetadata(value) {
  const raw = parseJsonObject(value, "dynamic metadata");
  const entries = Object.entries(raw);
  if (entries.length > 16) throw new Error("dynamic metadata supports at most 16 keys");
  const out = {};
  for (const [rawKey, rawSpec] of entries) {
    const key = String(rawKey).trim();
    if (!key || utf8Bytes(key) > 64) throw new Error(`invalid dynamic metadata key: ${rawKey}`);
    if (Object.hasOwn(out, key)) throw new Error(`duplicate dynamic metadata key after trimming: ${key}`);
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(`dynamic metadata ${key} must be an object`);
    }
    const description = str(rawSpec.description);
    if (!description) throw new Error(`dynamic metadata ${key}.description is required`);
    if (utf8Bytes(description) > MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES) {
      throw new Error(
        `dynamic metadata ${key}.description exceeds ${MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES} UTF-8 bytes`,
      );
    }
    const hasRequired = Object.hasOwn(rawSpec, "required");
    if (hasRequired && typeof rawSpec.required !== "boolean") {
      throw new Error(`dynamic metadata ${key}.required must be a boolean`);
    }
    Object.defineProperty(out, key, {
      value: { description, required: hasRequired ? rawSpec.required : false },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function resolveDreamInstructions(env, file) {
  const envInline = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS);
  const envFile = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE);
  const useEnv = envInline != null || envFile != null;
  const inline = useEnv ? envInline : str(file.dreamInstructions);
  const filename = useEnv ? envFile : str(file.dreamInstructionsFile);
  if (inline && filename) throw new Error("Dream instructions and instructions file are mutually exclusive");
  let instructions = inline ?? "";
  if (filename) {
    const baseDir = str(file.__configDir) ?? process.cwd();
    const resolved = path.isAbsolute(filename) ? filename : path.join(baseDir, filename);
    const loaded = readDreamInstructionsFile(resolved);
    if (loaded.oversized) throw new Error("Dream instructions exceed 4000 bytes");
    instructions = loaded.content.trim();
  }
  if (utf8Bytes(instructions) > 4000) throw new Error("Dream instructions exceed 4000 bytes");
  return instructions;
}

export function loadFileConfig(home = os.homedir()) {
  try {
    const p = path.join(home, ".tablestore-memory", "config.json");
    return { ...JSON.parse(fs.readFileSync(p, "utf8")), __configDir: path.dirname(p) };
  } catch { return {}; }
}

// env 优先于 file。file 的键为去前缀的小驼峰（apiKey/endpoint/instance/...），可选。
export function resolveConfig(env = process.env, file = {}) {
  const pick = (envKey, fileKey) => str(env[envKey]) ?? str(file[fileKey]);
  const endpoint = pick("TABLESTORE_MEMORY_ENDPOINT", "endpoint");
  const instanceName = pick("TABLESTORE_MEMORY_INSTANCE", "instance");
  const apiKey = pick("TABLESTORE_MEMORY_API_KEY", "apiKey");
  const accessKeyId = pick("TABLESTORE_ACCESS_KEY_ID", "accessKeyId");
  const accessKeySecret = pick("TABLESTORE_ACCESS_KEY_SECRET", "accessKeySecret");

  if (!endpoint) return { ok: false, error: "missing endpoint (TABLESTORE_MEMORY_ENDPOINT)" };
  if (!instanceName) return { ok: false, error: "missing instance (TABLESTORE_MEMORY_INSTANCE)" };

  let auth;
  if (apiKey) {
    if (!/^https:\/\//i.test(endpoint)) return { ok: false, error: "apiKey mode requires an https endpoint" };
    auth = { apiKey };
  } else if (accessKeyId && accessKeySecret) {
    auth = { accessKeyId, accessKeySecret };
  } else {
    return { ok: false, error: "missing auth: set TABLESTORE_MEMORY_API_KEY or TABLESTORE_ACCESS_KEY_ID+SECRET" };
  }

  let writebackMode;
  let dynamicMetadata;
  try {
    writebackMode = pick("TABLESTORE_MEMORY_WRITEBACK_MODE", "writebackMode") ?? "conversation";
    if (!["conversation", "assistant_output", "legacy_transcript"].includes(writebackMode)) {
      throw new Error("writeback mode must be conversation, assistant_output, or legacy_transcript");
    }
    dynamicMetadata = parseDynamicMetadata(
      env.TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON ?? file.dynamicMetadata,
    );
    if (writebackMode === "legacy_transcript"
      && Object.values(dynamicMetadata).some((spec) => spec.required)) {
      throw new Error("required metadata is not supported with legacy_transcript mode");
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }

  const requestedDreamTaskType = pick("TABLESTORE_MEMORY_DREAM_TASK_TYPE", "dreamTaskType")
    ?? "memory";
  let dreamTaskType = requestedDreamTaskType;
  let dreamInstructions = "";
  let dreamConfigError = "";
  const requestedDreamApplyMode = pick(
    "TABLESTORE_MEMORY_DREAM_APPLY_MODE",
    "dreamApplyMode",
  ) ?? "safe_auto";
  let dreamApplyMode = requestedDreamApplyMode;
  if (!["memory", "profile", "skill"].includes(requestedDreamTaskType)) {
    dreamTaskType = "memory";
    dreamConfigError = "Dream task type must be memory, profile, or skill";
  } else {
    try { dreamInstructions = resolveDreamInstructions(env, file); }
    catch (e) { dreamConfigError = e.message; }
  }
  if (!["proposal", "safe_auto"].includes(requestedDreamApplyMode)) {
    dreamApplyMode = "safe_auto";
    dreamConfigError ||= "Dream apply mode must be proposal or safe_auto";
  }

  const retrievalEnabled = bool(env.TABLESTORE_MEMORY_RETRIEVAL_ENABLED ?? file.retrievalEnabled, true);
  const config = {
    endpoint, instanceName, auth,
    storeName: pick("TABLESTORE_MEMORY_STORE_NAME", "storeName") ?? "claude_code_mem",
    storeDescription: pick("TABLESTORE_MEMORY_STORE_DESCRIPTION", "storeDescription") ?? "Claude Code long-term memory",
    appId: pick("TABLESTORE_MEMORY_APP_ID", "appId") ?? "claude-code",
    tenantId: pick("TABLESTORE_MEMORY_TENANT_ID", "tenantId"),
    agentId: pick("TABLESTORE_MEMORY_AGENT_ID", "agentId") ?? "claude-code",
    searchTopK: Math.max(1, Math.min(50, num(env.TABLESTORE_MEMORY_SEARCH_TOP_K ?? file.searchTopK, 5))),
    enableRerank: bool(env.TABLESTORE_MEMORY_ENABLE_RERANK ?? file.enableRerank, true),
    retrievalEnabled,
    mcpRetrievalEnabled: bool(
      env.TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED ?? file.mcpRetrievalEnabled,
      retrievalEnabled,
    ),
    writebackEnabled: bool(env.TABLESTORE_MEMORY_WRITEBACK_ENABLED ?? file.writebackEnabled, true),
    writeback: {
      mode: writebackMode,
      dynamicMetadata,
      pendingMaxRecords: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_RECORDS ?? file.pendingMaxRecords, 1000, 1, 10000,
      ),
      pendingMaxBytes: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_BYTES ?? file.pendingMaxBytes,
        10 * 1024 * 1024, 32000, MAX_CONFIGURED_PENDING_BYTES,
      ),
      pendingRetentionHours: Math.max(
        1, num(env.TABLESTORE_MEMORY_PENDING_RETENTION_HOURS ?? file.pendingRetentionHours, 168),
      ),
      claimTtlMs: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS ?? file.pendingClaimTtlSeconds,
        300, 30, 3600,
      ) * 1000,
    },
    includeScores: bool(env.TABLESTORE_MEMORY_INCLUDE_SCORES ?? file.includeScores, true),
    minQueryLength: Math.max(0, num(env.TABLESTORE_MEMORY_MIN_QUERY_LENGTH ?? file.minQueryLength, 6)),
    autoCreateStore: bool(env.TABLESTORE_MEMORY_AUTO_CREATE_STORE ?? file.autoCreateStore, true),
    dream: {
      enabled: bool(env.TABLESTORE_MEMORY_DREAM_ENABLED ?? file.dreamEnabled, true)
        && !dreamConfigError,
      taskType: dreamTaskType,
      instructions: dreamInstructions,
      configError: dreamConfigError,
      applyMode: dreamApplyMode,
      confidence: Math.max(0, Math.min(1, num(env.TABLESTORE_MEMORY_DREAM_CONFIDENCE ?? file.dreamConfidence, 0.9))),
      maxScopes: Math.max(1, Math.min(20, num(env.TABLESTORE_MEMORY_DREAM_MAX_SCOPES ?? file.dreamMaxScopes, 20))),
      minIntervalHours: Math.max(0, num(env.TABLESTORE_MEMORY_DREAM_MIN_INTERVAL_HOURS ?? file.dreamMinIntervalHours, 24)),
    },
  };
  return { ok: true, config };
}
