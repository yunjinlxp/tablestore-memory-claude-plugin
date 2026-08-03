import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import { buildCapturedRecord } from "./capture.mjs";
import {
  CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES,
  MAX_CAPTURE_DATA_BYTES,
  MAX_CAPTURE_STATE_BYTES,
  MAX_CONFIGURED_PENDING_BYTES,
  MAX_CONFIGURED_PENDING_RECORDS,
} from "./capture-limits.mjs";
import {
  isStateSizeError,
  readPrivateBytesAt,
  readPrivateJson,
  readPrivateJsonAt,
  sessionDiagnosticsFromSnapshot,
  snapshotSessionDiagnosticsAt,
  writeJsonAt,
  withStateLock,
} from "./state.mjs";
import { safeErrorCategory } from "./error-category.mjs";

const CAPTURE_FILENAME = "capture-state.json";
const fileOf = (dir) => path.join(dir, CAPTURE_FILENAME);
const bytes = (value) => Buffer.byteLength(value, "utf8");
const CAPTURE_STATE_VERSION = 2;
const SAFE_MODES = new Set(["conversation", "assistant_output"]);
const MAX_SESSION_ID_BYTES = 512;
const MAX_SESSION_TOKEN_BYTES = 512;
const MAX_RECORD_ID_BYTES = 512;
const MAX_MESSAGE_ID_BYTES = 512;
const MAX_CHUNK_GROUP_BYTES = 128;
const MAX_CLAIM_RECORDS = 100;
const MAX_CLAIM_ID_BYTES = 512;
const MAX_RECORD_MESSAGES = 30000;
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_KEY_BYTES = 64;
const CHUNK_METADATA_KEYS = new Set(["chunk_group_id", "chunk_index", "chunk_count"]);
const PERSISTED_ROOT_FIELDS = new Set(["version", "sessions", "tokens"]);
const PERSISTED_SESSION_FIELDS = new Set([
  "token",
  "nextSequence",
  "prompt",
  "metadata",
  "requiredMetadataKeys",
  "queue",
  "lastCapturedSequence",
  "uploadedRecords",
  "uploadedBatches",
  "capturePaused",
  "lastError",
]);
const PERSISTED_PROMPT_FIELDS = new Set(["sequence", "content", "capturedAt"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return Object.create(null);
  }
  const output = Object.create(null);
  for (const [key, entry] of Object.entries(value)) output[key] = entry;
  return output;
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map((entry) => cloneJson(entry));
  if (!isPlainObject(value)) return value;
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(output, key, {
      value: cloneJson(entry),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return output;
}

function blankRoot() {
  return { sessions: Object.create(null), tokens: Object.create(null) };
}

function invalidState(detail) {
  return new Error(`invalid capture state: ${detail}`);
}

function encodeContent(value) {
  const content = Buffer.from(value, "utf8");
  if (UTF8_DECODER.decode(content) !== value) {
    throw new TypeError("capture content must be valid UTF-8");
  }
  return content.toString("base64");
}

function base64Value(code) {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  if (code === 0x2b) return 62;
  if (code === 0x2f) return 63;
  return -1;
}

function hasCanonicalBase64Shape(value) {
  if (value.length % 4 !== 0) return false;
  let contentLength = value.length;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  contentLength -= padding;
  for (let index = 0; index < contentLength; index += 1) {
    if (base64Value(value.charCodeAt(index)) < 0) return false;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 0x3d) return false;
  }
  if (padding === 2 && (base64Value(value.charCodeAt(contentLength - 1)) & 0x0f) !== 0) {
    return false;
  }
  if (padding === 1 && (base64Value(value.charCodeAt(contentLength - 1)) & 0x03) !== 0) {
    return false;
  }
  return true;
}

function decodeContent(value) {
  if (typeof value !== "string" || !hasCanonicalBase64Shape(value)) {
    throw invalidState("encoded content is malformed");
  }
  const encodedBytes = Buffer.from(value, "base64");
  try {
    return UTF8_DECODER.decode(encodedBytes);
  } catch {
    throw invalidState("encoded content is malformed");
  }
}

function optionalCounter(source, key, location, fallback = 0) {
  if (!Object.hasOwn(source, key)) return fallback;
  if (!Number.isSafeInteger(source[key]) || source[key] < 0) {
    throw invalidState(`${location}.${key} must be a non-negative safe integer`);
  }
  return source[key];
}

function rejectUnknownFields(source, allowed, location) {
  if (Reflect.ownKeys(source).some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw invalidState("current schema has unknown fields");
  }
}

function normalizePersistedSession(
  source,
  location,
  { strict = false, encodedContent = false } = {},
) {
  if (!isPlainObject(source)) throw invalidState(`${location} must be an object`);
  if (strict) rejectUnknownFields(source, PERSISTED_SESSION_FIELDS, location);
  if (Object.hasOwn(source, "token") && typeof source.token !== "string") {
    throw invalidState(`${location}.token must be a string`);
  }
  if (typeof source.token === "string" && source.token !== "") {
    try {
      validateSessionToken(source.token);
    } catch {
      throw invalidState(`${location}.token is malformed`);
    }
  }

  let prompt = null;
  if (Object.hasOwn(source, "prompt") && source.prompt != null) {
    if (strict && isPlainObject(source.prompt)) {
      rejectUnknownFields(source.prompt, PERSISTED_PROMPT_FIELDS, `${location}.prompt`);
    }
    if (!isPlainObject(source.prompt)
      || !Number.isSafeInteger(source.prompt.sequence) || source.prompt.sequence < 1
      || typeof source.prompt.content !== "string"
      || !Number.isFinite(source.prompt.capturedAt) || source.prompt.capturedAt < 0) {
      throw invalidState(`${location}.prompt is malformed`);
    }
    prompt = {
      sequence: source.prompt.sequence,
      content: encodedContent ? decodeContent(source.prompt.content) : source.prompt.content,
      capturedAt: source.prompt.capturedAt,
    };
  }

  let metadata = Object.create(null);
  if (Object.hasOwn(source, "metadata")) {
    if (!isPlainObject(source.metadata)) {
      throw invalidState(`${location}.metadata must be an object`);
    }
    metadata = ownObject(source.metadata);
    const metadataEntries = Object.entries(metadata);
    if (metadataEntries.length > MAX_METADATA_KEYS
      || metadataEntries.some(([key]) => !key || bytes(key) > MAX_METADATA_KEY_BYTES)) {
      throw invalidState(`${location}.metadata keys must be bounded`);
    }
    for (const [key, value] of metadataEntries) {
      if (typeof value !== "string" || !value.trim() || bytes(value) > 1024) {
        throw invalidState(`${location}.metadata.${key} must be a non-empty bounded string`);
      }
    }
  }

  if (!Object.hasOwn(source, "requiredMetadataKeys")) {
    throw invalidState("required metadata identity is invalid");
  }
  if (!Array.isArray(source.requiredMetadataKeys)
    || source.requiredMetadataKeys.length > MAX_METADATA_KEYS) {
    throw invalidState("required metadata identity is invalid");
  }
  const uniqueKeys = new Set();
  for (let index = 0; index < source.requiredMetadataKeys.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(
      source.requiredMetadataKeys,
      String(index),
    );
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string" || !descriptor.value
      || bytes(descriptor.value) > MAX_METADATA_KEY_BYTES
      || uniqueKeys.has(descriptor.value)) {
      throw invalidState("required metadata identity is invalid");
    }
    uniqueKeys.add(descriptor.value);
  }
  const requiredMetadataKeys = [...uniqueKeys].sort();
  if (requiredMetadataKeys.some((key, index) => source.requiredMetadataKeys[index] !== key)) {
    throw invalidState("required metadata identity is invalid");
  }

  let queue = [];
  if (Object.hasOwn(source, "queue")) {
    if (!Array.isArray(source.queue)) throw invalidState(`${location}.queue must be an array`);
    if (source.queue.length > MAX_CONFIGURED_PENDING_RECORDS) {
      throw invalidState(`${location}.queue must be bounded`);
    }
    let previousSequence = 0;
    const recordIds = new Set();
    const messageIds = new Set();
    for (let index = 0; index < source.queue.length; index += 1) {
      let record;
      try {
        record = canonicalizeRecord(source.queue[index], {
          allowOperationalFields: true,
          encodedContent,
        });
      } catch (error) {
        throw invalidState(`${location}.queue[${index}] ${error.message}`);
      }
      if (record.sequence <= previousSequence) {
        throw invalidState(`${location}.queue records must have increasing sequences`);
      }
      if (recordIds.has(record.id)) {
        throw invalidState(`${location}.queue record ids must be unique`);
      }
      previousSequence = record.sequence;
      recordIds.add(record.id);
      for (const message of record.messages) {
        if (messageIds.has(message.messageId)) {
          throw invalidState(`${location}.queue messageIds must be unique`);
        }
        messageIds.add(message.messageId);
      }
      queue.push(record);
    }
  }

  if (Object.hasOwn(source, "capturePaused") && typeof source.capturePaused !== "boolean") {
    throw invalidState(`${location}.capturePaused must be a boolean`);
  }
  if (Object.hasOwn(source, "lastError") && typeof source.lastError !== "string") {
    throw invalidState(`${location}.lastError must be a string`);
  }

  const queueSequence = queue.at(-1)?.sequence ?? 0;
  const lastCapturedSequence = optionalCounter(
    source,
    "lastCapturedSequence",
    location,
    queueSequence,
  );
  const minimumNextSequence = Math.max(
    lastCapturedSequence,
    prompt?.sequence ?? 0,
  );
  const nextSequence = optionalCounter(source, "nextSequence", location, minimumNextSequence);
  if (nextSequence < minimumNextSequence
    || queue.some((record) => record.sequence > lastCapturedSequence)) {
    throw invalidState(`${location} sequence counters are inconsistent with its queue`);
  }
  return {
    token: typeof source.token === "string" ? source.token : "",
    nextSequence,
    prompt,
    metadata,
    requiredMetadataKeys,
    queue,
    lastCapturedSequence,
    uploadedRecords: optionalCounter(source, "uploadedRecords", location),
    uploadedBatches: optionalCounter(source, "uploadedBatches", location),
    capturePaused: source.capturePaused === true,
    lastError: typeof source.lastError === "string"
      ? safeErrorCategory(source.lastError, { allowEmpty: true })
      : "",
  };
}

function normalizePersistedRoot(value, { strict = false } = {}) {
  if (!isPlainObject(value)) throw invalidState("root must be an object");
  if (strict) rejectUnknownFields(value, PERSISTED_ROOT_FIELDS, "root");
  if (!Object.hasOwn(value, "version") || value.version !== CAPTURE_STATE_VERSION) {
    throw invalidState("version is unsupported");
  }
  const encodedContent = true;
  if (Object.hasOwn(value, "sessions") && !isPlainObject(value.sessions)) {
    throw invalidState("sessions must be an object");
  }
  if (Object.hasOwn(value, "tokens") && !isPlainObject(value.tokens)) {
    throw invalidState("tokens must be an object");
  }

  const root = blankRoot();
  for (const [sessionId, source] of Object.entries(value.sessions ?? {})) {
    try {
      validateSessionId(sessionId);
    } catch {
      throw invalidState("session mapping contains an invalid identifier");
    }
    root.sessions[sessionId] = normalizePersistedSession(
      source,
      `sessions.${sessionId}`,
      { strict, encodedContent },
    );
  }
  for (const [token, sessionId] of Object.entries(value.tokens ?? {})) {
    try {
      validateSessionToken(token);
      validateSessionId(sessionId);
    } catch {
      throw invalidState("token mapping is malformed");
    }
    if (!Object.hasOwn(root.sessions, sessionId)) {
      throw invalidState("token mapping does not identify a stored session");
    }
    if (root.sessions[sessionId].token !== token) {
      throw invalidState("token mapping does not match its stored session");
    }
    root.tokens[token] = sessionId;
  }
  for (const [sessionId, session] of Object.entries(root.sessions)) {
    if (session.token
      && (!Object.hasOwn(root.tokens, session.token) || root.tokens[session.token] !== sessionId)) {
      throw invalidState(`sessions.${sessionId}.token has no matching mapping`);
    }
  }
  return root;
}

function readCaptureRoot(dir) {
  let parsed;
  try {
    parsed = readPrivateJson(fileOf(dir), MAX_CAPTURE_STATE_BYTES);
  } catch {
    throw new Error("cannot read capture state JSON");
  }
  if (parsed === undefined) return blankRoot();
  return normalizePersistedRoot(parsed, { strict: true });
}

function readCaptureRootAt(directory) {
  let parsed;
  try {
    parsed = readPrivateJsonAt(directory, CAPTURE_FILENAME, MAX_CAPTURE_STATE_BYTES);
  } catch {
    throw new Error("cannot read capture state JSON");
  }
  if (parsed === undefined) return blankRoot();
  return normalizePersistedRoot(parsed, { strict: true });
}

function captureRootFromStrictSnapshot(snapshot) {
  if (snapshot === undefined) return blankRoot();
  let parsed;
  try { parsed = JSON.parse(snapshot.toString("utf8")); }
  catch { throw new Error("cannot read capture state JSON"); }
  return normalizePersistedRoot(parsed, { strict: true });
}

function persistedCaptureRoot(root) {
  const sessions = Object.create(null);
  for (const [sessionId, session] of Object.entries(root.sessions)) {
    sessions[sessionId] = {
      ...session,
      prompt: session.prompt == null
        ? null
        : { ...session.prompt, content: encodeContent(session.prompt.content) },
      queue: session.queue.map((record) => ({
        ...record,
        messages: record.messages.map((message) => ({
          ...message,
          content: encodeContent(message.content),
        })),
      })),
    };
  }
  return {
    version: CAPTURE_STATE_VERSION,
    sessions,
    tokens: root.tokens,
  };
}

function pendingRequiredMetadataReserve(root) {
  let missingFields = 0;
  const maximumReservableFields = Math.floor(
    MAX_CAPTURE_DATA_BYTES / CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES,
  );
  for (const session of Object.values(root.sessions)) {
    if (session.queue.length === 0) continue;
    for (const key of session.requiredMetadataKeys) {
      if (!Object.hasOwn(session.metadata, key)) {
        missingFields += 1;
        if (missingFields > maximumReservableFields) return MAX_CAPTURE_DATA_BYTES + 1;
      }
    }
  }
  return missingFields * CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES;
}

function writeCaptureRootAt(
  directory,
  root,
  maxBytes = MAX_CAPTURE_STATE_BYTES,
  reservedBytes = 0,
) {
  writeJsonAt(directory, CAPTURE_FILENAME, persistedCaptureRoot(root), {
    maxBytes: Math.max(0, maxBytes - reservedBytes),
  });
}

function mutate(
  dir,
  operation,
  {
    maxBytes = MAX_CAPTURE_STATE_BYTES,
    reservePendingMetadata = false,
    onCapacity,
  } = {},
) {
  return withStateLock(dir, (anchoredDir) => {
    const root = readCaptureRootAt(anchoredDir);
    const result = operation(root);
    try {
      const reservedBytes = reservePendingMetadata
        ? pendingRequiredMetadataReserve(root)
        : 0;
      writeCaptureRootAt(anchoredDir, root, maxBytes, reservedBytes);
      return result;
    } catch (error) {
      if (!isStateSizeError(error) || typeof onCapacity !== "function") throw error;
      const original = readCaptureRootAt(anchoredDir);
      const capacityResult = onCapacity(original);
      writeCaptureRootAt(anchoredDir, original);
      return capacityResult;
    }
  });
}

function mutateCaptureData(dir, operation, { onCapacity } = {}) {
  return mutate(dir, operation, {
    maxBytes: MAX_CAPTURE_DATA_BYTES,
    reservePendingMetadata: true,
    onCapacity,
  });
}

function requiredMetadataKeysFromSchema(schema) {
  if (schema == null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("metadata schema must be a bounded object");
  }
  const schemaKeys = Reflect.ownKeys(schema);
  if (schemaKeys.length > MAX_METADATA_KEYS
    || schemaKeys.some((key) => typeof key !== "string"
      || !key || bytes(key) > MAX_METADATA_KEY_BYTES)) {
    throw new TypeError("metadata schema keys must be bounded");
  }
  return schemaKeys.filter((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(schema, key);
    return descriptor?.enumerable === true
      && Object.hasOwn(descriptor, "value")
      && descriptor.value?.required === true;
  }).sort();
}

function assertRequiredMetadataIdentity(session, requiredMetadataKeys) {
  if (session.requiredMetadataKeys.length !== requiredMetadataKeys.length
    || session.requiredMetadataKeys.some((key, index) => key !== requiredMetadataKeys[index])) {
    throw new Error("metadata schema conflicts with fixed required keys");
  }
}

function pauseForGlobalCapacity(root, sessionId) {
  if (Object.hasOwn(root.sessions, sessionId)) {
    root.sessions[sessionId].capturePaused = true;
  }
  return { accepted: false, reason: "pending state limit reached" };
}

function sessionFrom(root, sessionId, requiredMetadataKeys) {
  if (Object.hasOwn(root.sessions, sessionId)) {
    const session = root.sessions[sessionId];
    if (requiredMetadataKeys !== undefined) {
      assertRequiredMetadataIdentity(session, requiredMetadataKeys);
    }
    return session;
  }
  return normalizePersistedSession(
    { requiredMetadataKeys: requiredMetadataKeys ?? [] },
    `sessions.${sessionId}`,
  );
}

export function getCaptureSession(dir, sessionId) {
  validateSessionId(sessionId);
  const root = readCaptureRoot(dir);
  return cloneJson(sessionFrom(root, sessionId));
}

export function registerPrompt(
  dir,
  sessionId,
  prompt,
  {
    tokenFactory = randomUUID,
    pendingMaxBytes = MAX_CONFIGURED_PENDING_BYTES,
    metadataSchema,
  } = {},
) {
  validateSessionId(sessionId);
  if (!Number.isSafeInteger(pendingMaxBytes)
    || pendingMaxBytes < 1
    || pendingMaxBytes > MAX_CONFIGURED_PENDING_BYTES) {
    throw new TypeError("pending prompt limit must be a bounded positive safe integer");
  }
  const requiredMetadataKeys = metadataSchema === undefined
    ? undefined
    : requiredMetadataKeysFromSchema(metadataSchema);
  const content = String(prompt);
  return mutateCaptureData(dir, (root) => {
    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    if (queueBytes(session.queue) + bytes(content) > pendingMaxBytes) {
      throw new RangeError("pending capture byte limit reached");
    }
    if (!session.token) {
      const token = tokenFactory();
      try {
        validateSessionToken(token);
      } catch {
        throw new Error("session token factory must return a bounded non-empty string");
      }
      if (Object.hasOwn(root.tokens, token) && root.tokens[token] !== sessionId) {
        throw new Error("session token collision with another session");
      }
      session.token = token;
    } else if (Object.hasOwn(root.tokens, session.token)
      && root.tokens[session.token] !== sessionId) {
      throw new Error("session token collision with another session");
    }

    root.tokens[session.token] = sessionId;
    if (session.nextSequence === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("nextSequence cannot exceed the maximum safe integer");
    }
    session.nextSequence += 1;
    session.prompt = {
      sequence: session.nextSequence,
      content,
      capturedAt: Date.now(),
    };
    root.sessions[sessionId] = session;
    return {
      token: session.token,
      sequence: session.nextSequence,
      metadata: cloneJson(session.metadata),
    };
  });
}

export function enqueueStandaloneOutput(
  dir,
  sessionId,
  finalOutput,
  limits,
  { capturedAt = Date.now(), metadataSchema } = {},
) {
  validateSessionId(sessionId);
  if (typeof finalOutput !== "string") {
    throw new TypeError("standalone output must be a string");
  }
  if (!finalOutput.trim()) {
    throw new TypeError("standalone output must be a non-empty string");
  }
  const canonicalLimits = canonicalizeLimits(limits);
  const requiredMetadataKeys = metadataSchema === undefined
    ? undefined
    : requiredMetadataKeysFromSchema(metadataSchema);
  return mutateCaptureData(dir, (root) => {
    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    if (session.queue.length >= canonicalLimits.pendingMaxRecords) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending record limit reached" };
    }
    if (queueBytes(session.queue) + bytes(finalOutput) > canonicalLimits.pendingMaxBytes) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending byte limit reached" };
    }
    if (session.nextSequence === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("nextSequence cannot exceed the maximum safe integer");
    }
    const sequence = session.nextSequence + 1;
    const record = buildCapturedRecord({
      sessionId,
      sequence,
      mode: "assistant_output",
      finalOutput,
      capturedAt,
    });
    if (!record) throw new TypeError("standalone output could not be captured");
    const queued = enqueueCanonicalRecord(
      session,
      canonicalizeRecord(record),
      canonicalLimits,
    );
    if (!queued.accepted) {
      root.sessions[sessionId] = session;
      return queued;
    }
    root.sessions[sessionId] = session;
    return { ...queued, sequence };
  }, {
    onCapacity: (root) => pauseForGlobalCapacity(root, sessionId),
  });
}

export function setMetadataByToken(dir, token, patch, schema) {
  validateSessionToken(token);
  const requiredMetadataKeys = requiredMetadataKeysFromSchema(schema);
  return mutateCaptureData(dir, (root) => {
    if (!Object.hasOwn(root.tokens, token)) {
      throw new Error("unknown or expired session token");
    }
    const sessionId = root.tokens[token];
    if (!Object.hasOwn(root.sessions, sessionId)) {
      throw new Error("unknown or expired session token");
    }
    if (patch == null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("metadata patch must be an object");
    }

    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    const updates = [];
    for (const [key, rawValue] of Object.entries(patch)) {
      if (schema == null || typeof schema !== "object" || !Object.hasOwn(schema, key)) {
        throw new Error(`unknown metadata key: ${key}`);
      }
      if (typeof rawValue !== "string") {
        throw new Error(`metadata ${key} must be a string`);
      }
      const value = rawValue.trim();
      if (!value) throw new Error(`metadata ${key} must be a non-empty string`);
      if (bytes(value) > 1024) {
        throw new Error(`metadata ${key} exceeds 1024 UTF-8 bytes`);
      }
      if (Object.hasOwn(session.metadata, key) && session.metadata[key] !== value) {
        throw new Error(`metadata ${key} is already fixed for this session`);
      }
      updates.push([key, value]);
    }

    for (const [key, value] of updates) session.metadata[key] = value;
    root.sessions[sessionId] = session;
    return { sessionId, metadata: cloneJson(session.metadata) };
  });
}

function queueBytes(queue) {
  return queue.reduce((total, record) => total
    + (Array.isArray(record?.messages) ? record.messages : []).reduce(
      (sum, message) => sum + bytes(message?.content),
      0,
    ), 0);
}

function dataValues(value, allowedKeys, requiredKeys, location) {
  if (!isPlainObject(value)) throw new TypeError(`${location} must be a plain object`);
  const output = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new TypeError(`${location} has an unknown field`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(output, key)) throw new TypeError(`${location}.${key} is required`);
  }
  return output;
}

function canonicalizeMetadata(metadata) {
  if (!isPlainObject(metadata)) {
    throw new TypeError("record message metadata must be a plain object");
  }
  const output = Object.create(null);
  const keys = Reflect.ownKeys(metadata);
  if (keys.length !== 0
    && (keys.length !== CHUNK_METADATA_KEYS.size
      || keys.some((key) => typeof key !== "string" || !CHUNK_METADATA_KEYS.has(key)))) {
    throw new TypeError("record message metadata must contain only complete chunk fields");
  }
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new TypeError("record message metadata keys must be strings");
    }
    const descriptor = Object.getOwnPropertyDescriptor(metadata, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string") {
      throw new TypeError("record message metadata must contain enumerable string values");
    }
    output[key] = descriptor.value;
  }
  if (keys.length === 0) return output;
  const group = output.chunk_group_id;
  const indexText = output.chunk_index;
  const countText = output.chunk_count;
  if (!group || bytes(group) > MAX_CHUNK_GROUP_BYTES) {
    throw new TypeError("record chunk_group_id must be a bounded non-empty string");
  }
  if (!/^(0|[1-9]\d*)$/.test(indexText) || !/^[1-9]\d*$/.test(countText)) {
    throw new TypeError("record chunk index and count must be canonical integers");
  }
  const index = Number(indexText);
  const count = Number(countText);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index >= count) {
    throw new TypeError("record chunk index must be less than its safe chunk count");
  }
  return output;
}

function canonicalizeMessage(message, { encodedContent = false } = {}) {
  const values = dataValues(
    message,
    new Set(["role", "content", "messageId", "metadata"]),
    ["role", "content", "messageId"],
    "record message",
  );
  if (values.role !== "user" && values.role !== "assistant") {
    throw new TypeError("record message role must be user or assistant");
  }
  if (typeof values.content !== "string") {
    throw new TypeError("record message content must be a string");
  }
  if (typeof values.messageId !== "string" || values.messageId.length === 0
    || bytes(values.messageId) > MAX_MESSAGE_ID_BYTES) {
    throw new TypeError("record messageId must be a bounded non-empty string");
  }
  const output = Object.assign(Object.create(null), {
    role: values.role,
    content: encodedContent ? decodeContent(values.content) : values.content,
    messageId: values.messageId,
  });
  if (Object.hasOwn(values, "metadata")) {
    output.metadata = canonicalizeMetadata(values.metadata);
  }
  return output;
}

function canonicalizeMessages(messages, { encodedContent = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError("record messages must be a non-empty array");
  }
  if (messages.length > MAX_RECORD_MESSAGES) {
    throw new TypeError("record messages must be a bounded non-empty array");
  }
  const allowedKeys = new Set(["length"]);
  for (let index = 0; index < messages.length; index += 1) allowedKeys.add(String(index));
  for (const key of Reflect.ownKeys(messages)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new TypeError("record messages array has an unknown field");
    }
  }
  const output = [];
  for (let index = 0; index < messages.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(messages, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError("record messages must contain only data elements");
    }
    output.push(canonicalizeMessage(descriptor.value, { encodedContent }));
  }
  return output;
}

function canonicalizeRecord(
  record,
  { allowOperationalFields = false, encodedContent = false } = {},
) {
  const allowedKeys = new Set(["id", "sequence", "mode", "capturedAt", "messages"]);
  if (allowOperationalFields) {
    allowedKeys.add("claimId");
    allowedKeys.add("claimedAt");
  }
  const values = dataValues(
    record,
    allowedKeys,
    ["id", "sequence", "mode", "capturedAt", "messages"],
    "record",
  );
  if (typeof values.id !== "string" || values.id.length === 0
    || bytes(values.id) > MAX_RECORD_ID_BYTES) {
    throw new TypeError("record id must be a bounded non-empty string");
  }
  if (!Number.isSafeInteger(values.sequence) || values.sequence < 1) {
    throw new TypeError("record sequence must be a positive safe integer");
  }
  if (!Number.isFinite(values.capturedAt) || values.capturedAt < 0) {
    throw new TypeError("record capturedAt must be a finite non-negative number");
  }
  if (!SAFE_MODES.has(values.mode)) {
    throw new TypeError("record mode must be conversation or assistant_output");
  }

  const messages = canonicalizeMessages(values.messages, { encodedContent });
  const messageIds = new Set();
  for (const message of messages) {
    if (messageIds.has(message.messageId)) {
      throw new TypeError("record messageIds must be unique");
    }
    messageIds.add(message.messageId);
  }

  const output = Object.assign(Object.create(null), {
    id: values.id,
    sequence: values.sequence,
    mode: values.mode,
    capturedAt: values.capturedAt,
    messages,
  });
  const hasClaimId = Object.hasOwn(values, "claimId");
  const hasClaimedAt = Object.hasOwn(values, "claimedAt");
  if (hasClaimId !== hasClaimedAt) {
    throw new TypeError("record claim fields must appear together");
  }
  if (hasClaimId) {
    validateClaimId(values.claimId);
    if (!Number.isFinite(values.claimedAt) || values.claimedAt < 0) {
      throw new TypeError("record claimedAt must be a finite non-negative number");
    }
    output.claimId = values.claimId;
    output.claimedAt = values.claimedAt;
  }
  return output;
}

function canonicalizeLimits(limits) {
  let values;
  try {
    values = dataValues(
      limits,
      new Set(["pendingMaxRecords", "pendingMaxBytes"]),
      ["pendingMaxRecords", "pendingMaxBytes"],
      "pending limits",
    );
  } catch (error) {
    throw new TypeError(`pending limits are invalid: ${error.message}`);
  }
  if (!Number.isSafeInteger(values.pendingMaxRecords) || values.pendingMaxRecords < 1
    || values.pendingMaxRecords > MAX_CONFIGURED_PENDING_RECORDS
    || !Number.isSafeInteger(values.pendingMaxBytes) || values.pendingMaxBytes < 1
    || values.pendingMaxBytes > MAX_CONFIGURED_PENDING_BYTES) {
    throw new TypeError("pending limits must be bounded positive safe integers");
  }
  return {
    pendingMaxRecords: values.pendingMaxRecords,
    pendingMaxBytes: values.pendingMaxBytes,
  };
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new TypeError("sessionId must be a non-empty string");
  }
  if (bytes(sessionId) > MAX_SESSION_ID_BYTES) {
    throw new TypeError("sessionId must be a bounded non-empty string");
  }
}

function validateSessionToken(token) {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TypeError("session token must be a non-empty string");
  }
  if (bytes(token) > MAX_SESSION_TOKEN_BYTES) {
    throw new TypeError("session token must be a bounded non-empty string");
  }
}

function validateClaimId(claimId) {
  if (typeof claimId !== "string" || claimId.length === 0
    || bytes(claimId) > MAX_CLAIM_ID_BYTES) {
    throw new TypeError("claimId must be a bounded non-empty string");
  }
}

function validateClaimTiming(now, claimTtlMs) {
  if (!Number.isFinite(now) || now < 0) {
    throw new TypeError("claim now must be a finite non-negative number");
  }
  if (!Number.isFinite(claimTtlMs) || claimTtlMs <= 0) {
    throw new TypeError("claim TTL must be a finite positive number");
  }
}

function validateClaimLimit(maxRecords) {
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_CLAIM_RECORDS) {
    throw new TypeError(`claim maxRecords must be between 1 and ${MAX_CLAIM_RECORDS}`);
  }
}

function canonicalizeRecordIds(recordIds) {
  if (!Array.isArray(recordIds) || recordIds.length < 1
    || recordIds.length > MAX_CLAIM_RECORDS) {
    throw new TypeError("record IDs must be a non-empty bounded array");
  }
  const output = new Set();
  for (let index = 0; index < recordIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(recordIds, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string" || descriptor.value.length === 0
      || bytes(descriptor.value) > MAX_RECORD_ID_BYTES
      || output.has(descriptor.value)) {
      throw new TypeError("record IDs must contain unique own bounded non-empty strings");
    }
    output.add(descriptor.value);
  }
  return output;
}

function canonicalizeMessageIds(messageIds) {
  if (!Array.isArray(messageIds) || messageIds.length > 10000) {
    throw new TypeError("message IDs must be a bounded array");
  }
  const output = [];
  for (let index = 0; index < messageIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(messageIds, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string" || descriptor.value.length === 0
      || bytes(descriptor.value) > MAX_MESSAGE_ID_BYTES) {
      throw new TypeError("message IDs must contain own bounded non-empty string values");
    }
    output.push(descriptor.value);
  }
  return new Set(output);
}

function enqueueCanonicalRecord(session, record, limits) {
  if (record.sequence <= session.lastCapturedSequence
    || session.queue.some((queued) => queued?.id === record.id)) {
    return { accepted: true, duplicate: true };
  }
  const pendingMessageIds = new Set(session.queue.flatMap((queued) =>
    queued.messages.map((message) => message.messageId)));
  if (record.messages.some((message) => pendingMessageIds.has(message.messageId))) {
    throw new Error("record messageId already exists in the pending queue");
  }
  if (session.queue.length >= limits.pendingMaxRecords) {
    session.capturePaused = true;
    return { accepted: false, reason: "pending record limit reached" };
  }
  const stagedPromptBytes = session.prompt?.sequence === record.sequence
    ? 0
    : bytes(session.prompt?.content ?? "");
  if (queueBytes(session.queue) + queueBytes([record]) + stagedPromptBytes
    > limits.pendingMaxBytes) {
    session.capturePaused = true;
    return { accepted: false, reason: "pending byte limit reached" };
  }

  session.queue.push(record);
  session.lastCapturedSequence = record.sequence;
  session.nextSequence = Math.max(session.nextSequence, record.sequence);
  session.capturePaused = false;
  return { accepted: true, duplicate: false };
}

export function enqueueRecord(
  dir,
  sessionId,
  record,
  limits,
  { metadataSchema } = {},
) {
  validateSessionId(sessionId);
  const canonicalRecord = canonicalizeRecord(record);
  const canonicalLimits = canonicalizeLimits(limits);
  const requiredMetadataKeys = metadataSchema === undefined
    ? undefined
    : requiredMetadataKeysFromSchema(metadataSchema);
  return mutateCaptureData(dir, (root) => {
    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    const queued = enqueueCanonicalRecord(session, canonicalRecord, canonicalLimits);
    if (queued.accepted
      && session.prompt?.sequence === canonicalRecord.sequence) {
      session.prompt.content = "";
    }
    root.sessions[sessionId] = session;
    return queued;
  }, {
    onCapacity: (root) => pauseForGlobalCapacity(root, sessionId),
  });
}

export function claimRecords(
  dir,
  sessionId,
  { claimId, now, claimTtlMs, maxRecords = MAX_CLAIM_RECORDS },
) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  validateClaimTiming(now, claimTtlMs);
  validateClaimLimit(maxRecords);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const claimed = [];
    for (const record of session.queue) {
      const hasClaim = Object.hasOwn(record, "claimId");
      const foreignClaim = hasClaim && record.claimId !== claimId;
      const claimedAt = Number(record.claimedAt);
      const liveForeignClaim = foreignClaim && Number.isFinite(claimedAt)
        && now - claimedAt < claimTtlMs;
      if (liveForeignClaim) break;
      record.claimId = claimId;
      record.claimedAt = now;
      claimed.push(record);
      if (claimed.length >= maxRecords) break;
    }
    root.sessions[sessionId] = session;
    return {
      status: claimed.length > 0
        ? "claimed"
        : (session.queue.length > 0 ? "blocked" : "empty"),
      claimId,
      metadata: cloneJson(session.metadata),
      records: cloneJson(claimed),
    };
  });
}

export function renewClaim(dir, sessionId, { claimId, recordIds, now }) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  if (!Number.isFinite(now) || now < 0) {
    throw new TypeError("claim renewal now must be a finite non-negative number");
  }
  const requested = canonicalizeRecordIds(recordIds);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const records = new Map(session.queue.map((record) => [record.id, record]));
    for (const recordId of requested) {
      const record = records.get(recordId);
      if (!record || record.claimId !== claimId) {
        root.sessions[sessionId] = session;
        return { status: "lost", renewedRecords: 0 };
      }
    }
    for (const recordId of requested) records.get(recordId).claimedAt = now;
    root.sessions[sessionId] = session;
    return { status: "renewed", renewedRecords: requested.size };
  });
}

export function acknowledgeMessages(dir, sessionId, claimId, messageIds) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  const requested = canonicalizeMessageIds(messageIds);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const completed = new Set();
    let acknowledgedMessages = 0;
    for (const record of session.queue) {
      if (!Object.hasOwn(record, "claimId")
        || record.claimId !== claimId
        || !Array.isArray(record.messages)) continue;
      const remaining = [];
      let recordAcknowledgedMessages = 0;
      for (const message of record.messages) {
        if (requested.has(message?.messageId)) recordAcknowledgedMessages += 1;
        else remaining.push(message);
      }
      acknowledgedMessages += recordAcknowledgedMessages;
      record.messages = remaining;
      if (remaining.length === 0 && recordAcknowledgedMessages > 0) completed.add(record);
    }

    const completedRecords = completed.size;
    if (completedRecords > 0) {
      if (session.uploadedRecords > Number.MAX_SAFE_INTEGER - completedRecords) {
        throw new RangeError("uploadedRecords cannot exceed the maximum safe integer");
      }
      session.queue = session.queue.filter((record) => !completed.has(record));
      session.uploadedRecords += completedRecords;
    }
    if (acknowledgedMessages > 0) {
      if (session.uploadedBatches === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("uploadedBatches cannot exceed the maximum safe integer");
      }
      session.uploadedBatches += 1;
      session.capturePaused = false;
      session.lastError = "";
    }
    root.sessions[sessionId] = session;
    return { completedRecords, uploadedRecords: session.uploadedRecords };
  });
}

export function releaseClaim(dir, sessionId, claimId, error = "") {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    for (const record of session.queue) {
      if (!Object.hasOwn(record, "claimId") || record.claimId !== claimId) continue;
      delete record.claimId;
      delete record.claimedAt;
    }
    session.lastError = safeErrorCategory(error, { allowEmpty: true });
    root.sessions[sessionId] = session;
    return { released: true };
  });
}

export function requiredMetadataReady(session, schema) {
  const requiredMetadataKeys = requiredMetadataKeysFromSchema(schema ?? {});
  assertRequiredMetadataIdentity(session, requiredMetadataKeys);
  const metadata = session?.metadata;
  return requiredMetadataKeys.every((key) => metadata != null
    && typeof metadata === "object"
    && Object.hasOwn(metadata, key)
    && typeof metadata[key] === "string"
    && metadata[key].trim().length > 0);
}

export function summarizeCaptureState(
  dir,
  schema,
  { now = Date.now(), retentionHours = 168 } = {},
) {
  const window = diagnosticWindow(now, retentionHours);
  return summarizeCaptureRoot(readCaptureRoot(dir), schema, window);
}

function diagnosticWindow(now, retentionHours) {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
    throw new TypeError("diagnostic now must be a finite non-negative number");
  }
  if (typeof retentionHours !== "number" || !Number.isFinite(retentionHours)
    || retentionHours <= 0) {
    throw new TypeError("retention hours must be a finite positive number");
  }
  const retentionMs = retentionHours * 60 * 60 * 1000;
  if (!Number.isFinite(retentionMs)) {
    throw new TypeError("retention hours must be a finite positive number");
  }
  return { now, retentionMs };
}

function summarizeCaptureRoot(root, schema, { now, retentionMs }) {
  const requiredMetadataKeys = requiredMetadataKeysFromSchema(schema ?? {});
  const sessions = Object.entries(root.sessions)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sessionId, rawSession]) => {
      const session = rawSession;
      assertRequiredMetadataIdentity(session, requiredMetadataKeys);
      return {
        sessionId,
        resolvedKeys: Object.keys(session.metadata).sort(),
        unresolvedRequiredKeys: requiredMetadataKeys
          .filter((key) => !Object.hasOwn(session.metadata, key)),
        pendingRecords: session.queue.length,
        pendingBytes: queueBytes(session.queue),
        expiredPendingRecords: session.queue.filter((record) =>
          Number.isFinite(record?.capturedAt)
            && now - record.capturedAt >= retentionMs).length,
        uploadedRecords: session.uploadedRecords,
        uploadedBatches: session.uploadedBatches,
        capturePaused: session.capturePaused,
        lastError: session.lastError,
      };
    });
  return { sessions };
}

export function summarizeLocalDiagnostics(
  dir,
  schema,
  { taskType = "memory", now = Date.now(), retentionHours = 168 } = {},
) {
  const window = diagnosticWindow(now, retentionHours);
  const snapshots = withStateLock(dir, (anchoredDir) => {
    return {
      dreams: snapshotSessionDiagnosticsAt(anchoredDir),
      capture: readPrivateBytesAt(anchoredDir, CAPTURE_FILENAME, MAX_CAPTURE_STATE_BYTES),
    };
  });
  const dreams = sessionDiagnosticsFromSnapshot(snapshots.dreams, taskType);
  const capture = summarizeCaptureRoot(
    captureRootFromStrictSnapshot(snapshots.capture),
    schema,
    window,
  );
  for (const session of capture.sessions) {
    session.dream = Object.hasOwn(dreams, session.sessionId)
      ? dreams[session.sessionId]
      : { lastDreamRecord: 0, lastError: "" };
  }
  return capture;
}
