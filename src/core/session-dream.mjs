import { randomUUID } from "node:crypto";
import { runDream } from "./dream.mjs";
import {
  claimSessionDream,
  claimLegacySessionDream,
  renewSessionDream,
  releaseSessionDream,
  completeSessionDream,
  failSessionDream,
} from "./state.mjs";

const MAX_DREAM_DRAIN_TASKS = 4;
const MAX_DREAM_DRAIN_ADMISSION_MS = 20000;
const MAX_DREAM_ERROR_BYTES = 2000;

function boundedDreamError(error) {
  let message;
  try { message = String(error?.message ?? error); }
  catch { message = "Dream request failed"; }
  const bytes = Buffer.from(message, "utf8");
  if (bytes.length <= MAX_DREAM_ERROR_BYTES) return message;
  let end = MAX_DREAM_ERROR_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function renewOwnedDream(dir, sessionId, owner) {
  try {
    return renewSessionDream(dir, sessionId, {
      ...owner,
      now: Date.now(),
    }).status === "renewed";
  } catch {
    return false;
  }
}

async function createOwnedDream({
  client,
  config,
  dir,
  sessionId,
  scope,
  owner,
  leaseTtlMs,
  taskType,
  instructions,
}) {
  if (!renewOwnedDream(dir, sessionId, owner)) return { status: "lost" };
  let ownershipLost = false;
  const heartbeatMs = Math.max(1, Math.min(1000, Math.floor(leaseTtlMs / 3)));
  const heartbeat = setInterval(() => {
    if (!renewOwnedDream(dir, sessionId, owner)) ownershipLost = true;
  }, heartbeatMs);
  heartbeat.unref?.();
  let result;
  try {
    result = await runDream(client, config, {
      scopes: [scope],
      taskType,
      instructions,
      incremental: true,
      wait: false,
    });
  } finally {
    clearInterval(heartbeat);
  }
  if (ownershipLost || !renewOwnedDream(dir, sessionId, owner)) {
    return { status: "lost" };
  }
  return { status: "created", result };
}

export async function runSessionDreams({
  client,
  config,
  logger,
  dir,
  sessionId,
  scope,
  targetTurn,
  leaseTtlMs,
  legacyTranscriptEpoch,
  taskType: requestedTaskType,
  instructions: requestedInstructions,
}) {
  const taskType = requestedTaskType ?? config.dream?.taskType ?? "memory";
  const instructions = requestedInstructions ?? config.dream?.instructions ?? "";
  const ownerId = randomUUID();
  const claim = legacyTranscriptEpoch === undefined
    ? claimSessionDream
    : claimLegacySessionDream;
  const reservation = claim(dir, sessionId, {
    taskType,
    ownerId,
    targetTurn,
    now: Date.now(),
    leaseTtlMs,
    ...(legacyTranscriptEpoch === undefined ? {} : { legacyTranscriptEpoch }),
  });
  if (reservation.status !== "claimed") return reservation;

  const admissionDeadline = Date.now() + MAX_DREAM_DRAIN_ADMISSION_MS;
  let currentTarget = reservation.targetTurn;
  for (let completedTasks = 0;; completedTasks += 1) {
    const owner = { taskType, ownerId, targetTurn: currentTarget };
    if (completedTasks >= MAX_DREAM_DRAIN_TASKS || Date.now() >= admissionDeadline) {
      releaseSessionDream(dir, sessionId, owner);
      return { status: "budget", targetTurn: currentTarget };
    }

    let created;
    try {
      created = await createOwnedDream({
        client,
        config,
        dir,
        sessionId,
        scope,
        owner,
        leaseTtlMs,
        taskType,
        instructions,
      });
    } catch (error) {
      try {
        failSessionDream(dir, sessionId, {
          ...owner,
          dreamLastError: boundedDreamError(error),
        });
      } catch { /* Preserve remote error. */ }
      throw error;
    }
    if (created.status === "lost") return created;

    const committed = completeSessionDream(dir, sessionId, {
      ...owner,
      dreamId: created.result?.dreamId,
      dreamStatus: created.result?.status ?? "queued",
      dreamLastError: "",
      now: Date.now(),
    });
    if (committed.status === "lost") return committed;
    logger.debug(
      `session dream queued dreamId=${created.result?.dreamId} session=${sessionId} turns=${currentTarget}`,
    );
    if (committed.status !== "continued") return committed;
    currentTarget = committed.targetTurn;
  }
}
