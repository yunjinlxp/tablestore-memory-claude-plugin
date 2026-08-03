// src/hooks/writeback.mjs
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { writeScope } from "../core/scope.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { addMemories, addMemoryBatch, chunkCompletedTurns } from "../core/add.mjs";
import { buildCapturedRecord, batchCapturedRecords } from "../core/capture.mjs";
import {
  getCaptureSession,
  enqueueStandaloneOutput,
  enqueueRecord,
  claimRecords,
  renewClaim,
  acknowledgeMessages,
  releaseClaim,
  requiredMetadataReady,
} from "../core/capture-state.mjs";
import { shouldRunTurnDream } from "../core/dream.mjs";
import { runSessionDreams } from "../core/session-dream.mjs";
import { isCategorizedError, isSafeErrorCategory } from "../core/error-category.mjs";
import { countCompletedTurns, readNewCompletedTurns } from "../core/transcript.mjs";
import {
  stateDir as defaultStateDir,
  advanceSessionCompletedTurns,
  recoverLegacySessionReset,
  checkpointLegacyWritebackCursor,
  commitLegacySessionCompletedTurns,
  finalizeLegacySessionReset,
  getSessionState,
  rebaseLegacySessionDreamProgress,
} from "../core/state.mjs";

const SAFE_WRITEBACK_FAILURE = Symbol("safeWritebackFailure");
const MAX_DRAIN_BATCHES = 8;
const MAX_DRAIN_ADMISSION_MS = 20000;

function safeWritebackFailure(category = "unknown") {
  const safeCategory = isSafeErrorCategory(category) ? category : "unknown";
  const error = new Error(`safe writeback failed: ${safeCategory}`);
  error.name = "SafeWritebackError";
  error.category = safeCategory;
  error[SAFE_WRITEBACK_FAILURE] = true;
  return error;
}

function sanitizedWritebackFailure(error) {
  return error?.[SAFE_WRITEBACK_FAILURE] === true ? error : safeWritebackFailure();
}

async function queueAutomaticDream({
  client,
  config,
  logger,
  dir,
  sessionId,
  scope,
  targetTurn,
  legacyTranscriptEpoch,
}) {
  const taskType = config.dream?.taskType ?? "memory";
  return runSessionDreams({
    client,
    config,
    logger,
    dir,
    sessionId,
    scope,
    taskType,
    targetTurn,
    leaseTtlMs: config.writeback.claimTtlMs,
    ...(legacyTranscriptEpoch === undefined ? {} : { legacyTranscriptEpoch }),
  });
}

async function runLegacyWriteback(input, {
  client,
  config,
  logger,
  dir,
  sessionId,
  readTranscript,
}) {
  const taskType = config.dream?.taskType ?? "memory";
  const { cursor, legacyTranscriptEpoch } = recoverLegacySessionReset(dir, sessionId);
  let jsonl = "";
  try { jsonl = readTranscript(input.transcript_path); }
  catch (e) { logger.warn(`cannot read transcript: ${e?.message || e}`); return; }

  const checkpointCursor = (nextCursor, expectedEpoch = legacyTranscriptEpoch) =>
    checkpointLegacyWritebackCursor(dir, sessionId, {
      legacyTranscriptEpoch: expectedEpoch,
      cursor: nextCursor,
    }).status === "updated";
  const turnOptions = { lastAssistantMessage: input.last_assistant_message };
  const { messages, messageCursors, newCursor, reset } = readNewCompletedTurns(jsonl, cursor, turnOptions);
  if (reset) {
    const rebased = rebaseLegacySessionDreamProgress(dir, sessionId, {
      taskType,
      completedTurns: countCompletedTurns(jsonl, turnOptions),
      expectedLegacyTranscriptEpoch: legacyTranscriptEpoch,
      expectedCursor: cursor,
      resetCursor: newCursor,
    });
    if (rebased.status !== "rebased") return;
    finalizeLegacySessionReset(dir, sessionId, {
      legacyTranscriptEpoch: rebased.legacyTranscriptEpoch,
    });
    return;
  }
  if (!messages.length) { checkpointCursor(newCursor); return; }

  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const batches = chunkCompletedTurns(messages);
  let completedMessages = 0;
  for (const batch of batches) {
    await addMemories(client, config, { messages: batch, scope, sync: false });
    completedMessages += batch.length;
    if (!checkpointCursor(messageCursors[completedMessages - 1])) return;
  }
  if (!checkpointCursor(newCursor)) return;

  const completedTurns = countCompletedTurns(jsonl, turnOptions);
  const committed = commitLegacySessionCompletedTurns(dir, sessionId, {
    legacyTranscriptEpoch,
    completedTurns,
  });
  if (committed.status !== "updated") return;
  const sessionState = getSessionState(dir, sessionId, taskType);
  if (!config.dream?.enabled || !shouldRunTurnDream(sessionState.lastDreamTurn, completedTurns)) return;

  await queueAutomaticDream({
    client,
    config,
    logger,
    dir,
    sessionId,
    scope,
    targetTurn: sessionState.completedTurns,
    legacyTranscriptEpoch,
  });
}

function pendingLimits(config) {
  return {
    pendingMaxRecords: config.writeback.pendingMaxRecords,
    pendingMaxBytes: config.writeback.pendingMaxBytes,
  };
}

function resolvedWriteMetadata(schema, metadata) {
  const output = Object.create(null);
  for (const key of Object.keys(schema ?? {})) {
    if (metadata != null && Object.hasOwn(metadata, key)) output[key] = metadata[key];
  }
  return output;
}

function renewOwnedRecords(dir, sessionId, claimId, recordIds) {
  try {
    return renewClaim(dir, sessionId, {
      claimId,
      recordIds,
      now: Date.now(),
    }).status === "renewed";
  } catch {
    return false;
  }
}

async function uploadClaimedBatch({
  client,
  config,
  dir,
  sessionId,
  claimId,
  recordIds,
  batch,
  scope,
  metadata,
}) {
  if (!renewOwnedRecords(dir, sessionId, claimId, recordIds)) return { status: "lost" };
  let ownershipLost = false;
  const heartbeatMs = Math.max(1, Math.min(1000, Math.floor(config.writeback.claimTtlMs / 3)));
  const heartbeat = setInterval(() => {
    if (!renewOwnedRecords(dir, sessionId, claimId, recordIds)) ownershipLost = true;
  }, heartbeatMs);
  heartbeat.unref?.();
  try {
    await addMemoryBatch(client, config, {
      messages: batch.messages,
      scope,
      metadata,
      sync: false,
    });
  } finally {
    clearInterval(heartbeat);
  }
  // This layer cannot cancel an SDK call already accepted by the client. If
  // ownership is lost, keep the record durable: remote-success/local-ack is
  // still at-least-once. Stable IDs help only if the service offers idempotency.
  if (ownershipLost
    || !renewOwnedRecords(dir, sessionId, claimId, recordIds)) {
    return { status: "lost" };
  }
  return { status: "uploaded" };
}

function consumeBatchRecords(remainingMessages, messageOwners, messageIds) {
  for (const messageId of messageIds) {
    const recordId = messageOwners.get(messageId);
    if (!recordId || !remainingMessages.has(recordId)) continue;
    const remaining = remainingMessages.get(recordId) - 1;
    if (remaining === 0) remainingMessages.delete(recordId);
    else remainingMessages.set(recordId, remaining);
  }
}

function logDeferredDrain(logger, result) {
  if (result.status === "budget") {
    logger.warn("safe writeback drain deferred: budget reached");
  } else if (result.status === "ownership_lost") {
    logger.warn("safe writeback drain deferred: claim ownership lost");
  }
}

async function flushSafeQueue({ client, config, dir, sessionId, scope }) {
  const session = getCaptureSession(dir, sessionId);
  const schema = config.writeback.dynamicMetadata ?? {};
  if (!requiredMetadataReady(session, schema)) {
    return { status: "metadata", uploadedRecords: session.uploadedRecords };
  }

  const claimId = randomUUID();
  // Soft admission budget: an Add already in flight may finish after this time.
  // The budget is checked again immediately before every new Add begins.
  const admissionDeadline = Date.now() + MAX_DRAIN_ADMISSION_MS;
  let completedBatches = 0;
  let uploadedRecords = session.uploadedRecords;
  try {
    for (;;) {
      const claim = claimRecords(dir, sessionId, {
        claimId,
        now: Date.now(),
        claimTtlMs: config.writeback.claimTtlMs,
      });
      if (claim.status === "empty") return { status: "empty", uploadedRecords };
      if (claim.status === "blocked") return { status: "blocked", uploadedRecords };
      if (completedBatches >= MAX_DRAIN_BATCHES || Date.now() >= admissionDeadline) {
        releaseClaim(dir, sessionId, claimId);
        return { status: "budget", uploadedRecords };
      }

      const metadata = resolvedWriteMetadata(schema, claim.metadata);
      const remainingMessages = new Map(
        claim.records.map((record) => [record.id, record.messages.length]),
      );
      const messageOwners = new Map(claim.records.flatMap((record) =>
        record.messages.map((message) => [message.messageId, record.id])));
      for (const batch of batchCapturedRecords(claim.records)) {
        if (completedBatches >= MAX_DRAIN_BATCHES || Date.now() >= admissionDeadline) {
          releaseClaim(dir, sessionId, claimId);
          return { status: "budget", uploadedRecords };
        }
        const ownedRecordIds = [...remainingMessages.keys()];
        const uploaded = await uploadClaimedBatch({
          client,
          config,
          dir,
          sessionId,
          claimId,
          recordIds: ownedRecordIds,
          batch,
          scope,
          metadata,
        });
        if (uploaded.status === "lost") {
          releaseClaim(dir, sessionId, claimId);
          return { status: "ownership_lost", uploadedRecords };
        }
        const acknowledged = acknowledgeMessages(
          dir,
          sessionId,
          claimId,
          batch.messageIds,
        );
        uploadedRecords = acknowledged.uploadedRecords;
        completedBatches += 1;
        consumeBatchRecords(remainingMessages, messageOwners, batch.messageIds);
      }
    }
  } catch (error) {
    releaseClaim(dir, sessionId, claimId, error);
    throw safeWritebackFailure(getCaptureSession(dir, sessionId).lastError);
  }
}

async function runSafeWriteback(input, { client, config, logger, dir, sessionId }) {
  const taskType = config.dream?.taskType ?? "memory";
  const session = getCaptureSession(dir, sessionId);
  const finalOutput = String(input.last_assistant_message ?? "");
  if (!finalOutput.trim()) {
    logger.warn("safe writeback skipped: missing trusted final assistant output");
    return;
  }

  const needsPrompt = config.writeback.mode === "conversation";
  const prompt = session.prompt?.content ?? "";
  const pairedPrompt = session.prompt != null
    && prompt === ""
    && session.prompt.sequence <= session.lastCapturedSequence;
  if (needsPrompt && !prompt.trim() && !pairedPrompt) {
    logger.warn("safe writeback skipped: missing trusted user prompt");
    return;
  }

  const limits = pendingLimits(config);
  const schema = config.writeback.dynamicMetadata ?? {};
  let enqueueCurrent;
  if (pairedPrompt) {
    enqueueCurrent = () => ({ accepted: true, duplicate: true });
  } else if (session.prompt == null) {
    const capturedAt = Date.now();
    enqueueCurrent = () => enqueueStandaloneOutput(
      dir,
      sessionId,
      finalOutput,
      limits,
      { capturedAt, metadataSchema: schema },
    );
  } else {
    const record = buildCapturedRecord({
      sessionId,
      sequence: session.prompt.sequence,
      mode: config.writeback.mode,
      prompt,
      finalOutput,
    });
    if (!record) {
      logger.warn("safe writeback skipped: invalid trusted capture");
      return;
    }
    enqueueCurrent = () => enqueueRecord(
      dir,
      sessionId,
      record,
      limits,
      { metadataSchema: schema },
    );
  }

  let queued = enqueueCurrent();
  if (!queued.accepted) {
    const pending = getCaptureSession(dir, sessionId);
    if (requiredMetadataReady(pending, schema)) {
      const recoveryScope = writeScope(config, { sessionId });
      try {
        await ensureMemoryStore(client, config);
        const recovery = await flushSafeQueue({
          client, config, dir, sessionId, scope: recoveryScope,
        });
        logDeferredDrain(logger, recovery);
      } catch (error) {
        const safeError = sanitizedWritebackFailure(error);
        queued = enqueueCurrent();
        if (queued.accepted) logger.warn(safeError.message);
        else {
          logger.warn(
            `safe writeback capture paused: writeback failed: ${safeError.category}`,
          );
        }
        throw safeError;
      }
      queued = enqueueCurrent();
    }
    if (!queued.accepted) {
      logger.warn(`safe writeback capture paused: ${queued.reason}`);
      return;
    }
  }

  const pending = getCaptureSession(dir, sessionId);
  if (!requiredMetadataReady(pending, schema)) return;

  const scope = writeScope(config, { sessionId });
  let uploadedRecords;
  if (queued.duplicate && pending.queue.length === 0) {
    uploadedRecords = pending.uploadedRecords;
  } else {
    try {
      await ensureMemoryStore(client, config);
      const drained = await flushSafeQueue({
        client, config, dir, sessionId, scope,
      });
      ({ uploadedRecords } = drained);
      logDeferredDrain(logger, drained);
    } catch (error) {
      const safeError = sanitizedWritebackFailure(error);
      logger.warn(safeError.message);
      throw safeError;
    }
  }

  const sessionState = advanceSessionCompletedTurns(
    dir,
    sessionId,
    uploadedRecords,
    taskType,
  );
  if (!config.dream?.enabled
    || !shouldRunTurnDream(sessionState.lastDreamTurn, sessionState.completedTurns)) return;

  try {
    await queueAutomaticDream({
      client,
      config,
      logger,
      dir,
      sessionId,
      scope,
      targetTurn: sessionState.completedTurns,
    });
  } catch (error) {
    if (isCategorizedError(error, "dream failed")) {
      logger.warn(error.message);
      throw error;
    }
    const safeError = sanitizedWritebackFailure(error);
    logger.warn(safeError.message);
    throw safeError;
  }
}

export async function runWriteback(input, {
  client,
  config,
  logger = makeLogger(),
  stateDir,
  readTranscript = (file) => fs.readFileSync(file, "utf8"),
}) {
  if (!config.writebackEnabled) return;
  const dir = stateDir ?? defaultStateDir();
  const rawSessionId = String(input.session_id ?? "").trim();
  const mode = config.writeback?.mode ?? "legacy_transcript";
  if (mode === "legacy_transcript") {
    const sessionId = rawSessionId || "__default__";
    return runLegacyWriteback(input, {
      client,
      config,
      logger,
      dir,
      sessionId,
      readTranscript,
    });
  }
  if (!rawSessionId) {
    logger.warn("safe writeback skipped: missing session_id");
    return;
  }
  return runSafeWriteback(input, {
    client, config, logger, dir, sessionId: rawSessionId,
  });
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data || "{}"));
  });
}

export async function main() {
  const logger = makeLogger();
  try {
    const input = JSON.parse(await readStdin());
    const { ok, config, error } = resolveConfig(process.env, loadFileConfig());
    if (!ok) { logger.debug(`disabled: ${error}`); return; }
    const client = await createClient(config);
    await runWriteback(input, { client, config, logger });
  } catch {
    logger.warn("writeback failed");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
