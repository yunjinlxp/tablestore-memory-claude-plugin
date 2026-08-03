import path from "node:path";
import { randomUUID } from "node:crypto";
import { readJson, writeJson, withStateLock } from "./state.mjs";

const fileOf = (dir) => path.join(dir, "capture-state.json");
const bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");

function ownObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return Object.create(null);
  }
  const output = Object.create(null);
  for (const [key, entry] of Object.entries(value)) output[key] = entry;
  return output;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeRoot(value) {
  const source = value != null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  return {
    sessions: ownObject(Object.hasOwn(source, "sessions") ? source.sessions : undefined),
    tokens: ownObject(Object.hasOwn(source, "tokens") ? source.tokens : undefined),
  };
}

function counter(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizeSession(value = {}) {
  const source = value != null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  return {
    token: typeof source.token === "string" ? source.token : "",
    nextSequence: counter(source.nextSequence),
    prompt: source.prompt != null && typeof source.prompt === "object"
      && !Array.isArray(source.prompt) ? source.prompt : null,
    metadata: ownObject(source.metadata),
    queue: Array.isArray(source.queue) ? source.queue : [],
    lastCapturedSequence: counter(source.lastCapturedSequence),
    uploadedRecords: counter(source.uploadedRecords),
    uploadedBatches: counter(source.uploadedBatches),
    capturePaused: source.capturePaused === true,
    lastError: typeof source.lastError === "string" ? source.lastError : "",
  };
}

function mutate(dir, operation) {
  return withStateLock(dir, () => {
    const root = normalizeRoot(readJson(fileOf(dir)));
    const result = operation(root);
    writeJson(fileOf(dir), root);
    return result;
  });
}

function sessionFrom(root, sessionId) {
  return normalizeSession(root.sessions[sessionId]);
}

export function getCaptureSession(dir, sessionId) {
  const root = normalizeRoot(readJson(fileOf(dir)));
  return cloneJson(sessionFrom(root, sessionId));
}

export function registerPrompt(dir, sessionId, prompt, { tokenFactory = randomUUID } = {}) {
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    if (!session.token) {
      const token = tokenFactory();
      if (typeof token !== "string" || token.length === 0) {
        throw new Error("session token factory must return a non-empty string");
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
    session.nextSequence += 1;
    session.prompt = {
      sequence: session.nextSequence,
      content: String(prompt),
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

export function setMetadataByToken(dir, token, patch, schema) {
  return mutate(dir, (root) => {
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

    const session = sessionFrom(root, sessionId);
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

export function enqueueRecord(dir, sessionId, record, limits) {
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    if (record.sequence <= session.lastCapturedSequence
      || session.queue.some((queued) => queued?.id === record.id)) {
      return { accepted: true, duplicate: true };
    }
    if (session.queue.length >= limits.pendingMaxRecords) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending record limit reached" };
    }
    if (queueBytes(session.queue) + queueBytes([record]) > limits.pendingMaxBytes) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending byte limit reached" };
    }

    session.queue.push(record);
    session.lastCapturedSequence = record.sequence;
    session.nextSequence = Math.max(session.nextSequence, record.sequence);
    session.capturePaused = false;
    root.sessions[sessionId] = session;
    return { accepted: true, duplicate: false };
  });
}

export function claimRecords(dir, sessionId, { claimId, now, claimTtlMs }) {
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
    }
    root.sessions[sessionId] = session;
    return {
      claimId,
      metadata: cloneJson(session.metadata),
      records: cloneJson(claimed),
    };
  });
}

export function acknowledgeMessages(dir, sessionId, claimId, messageIds) {
  const requested = new Set(messageIds);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const completed = new Set();
    let acknowledgedMessages = 0;
    for (const record of session.queue) {
      if (record.claimId !== claimId || !Array.isArray(record.messages)) continue;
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
      session.queue = session.queue.filter((record) => !completed.has(record));
      session.uploadedRecords += completedRecords;
    }
    if (acknowledgedMessages > 0) {
      session.uploadedBatches += 1;
      session.capturePaused = false;
      session.lastError = "";
    }
    root.sessions[sessionId] = session;
    return { completedRecords, uploadedRecords: session.uploadedRecords };
  });
}

export function releaseClaim(dir, sessionId, claimId, error = "") {
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    for (const record of session.queue) {
      if (record.claimId !== claimId) continue;
      delete record.claimId;
      delete record.claimedAt;
    }
    session.lastError = String(error);
    root.sessions[sessionId] = session;
    return { released: true };
  });
}

export function requiredMetadataReady(session, schema) {
  const metadata = session?.metadata;
  return Object.entries(schema ?? {}).every(([key, specification]) =>
    specification?.required !== true
      || (metadata != null && typeof metadata === "object" && Object.hasOwn(metadata, key)));
}

export function summarizeCaptureState(
  dir,
  schema,
  { now = Date.now(), retentionHours = 168 } = {},
) {
  const root = normalizeRoot(readJson(fileOf(dir)));
  const retentionMs = retentionHours * 60 * 60 * 1000;
  const sessions = Object.entries(root.sessions)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sessionId, rawSession]) => {
      const session = normalizeSession(rawSession);
      return {
        sessionId,
        resolvedKeys: Object.keys(session.metadata).sort(),
        unresolvedRequiredKeys: Object.entries(schema ?? {})
          .filter(([key, specification]) => specification?.required === true
            && !Object.hasOwn(session.metadata, key))
          .map(([key]) => key)
          .sort(),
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
