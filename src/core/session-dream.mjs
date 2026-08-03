import { randomUUID } from "node:crypto";
import { runDream } from "./dream.mjs";
import {
  claimSessionDream,
  claimLegacySessionDream,
  renewSessionDream,
  releaseSessionDream,
  completeSessionDream,
} from "./state.mjs";

const MAX_DREAM_DRAIN_TASKS = 4;
const MAX_DREAM_DRAIN_ADMISSION_MS = 20000;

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
    result = await runDream(client, config, { scopes: [scope], wait: false });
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
}) {
  const taskType = "memory";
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
      });
    } catch (error) {
      try { releaseSessionDream(dir, sessionId, owner); } catch { /* Preserve remote error. */ }
      throw error;
    }
    if (created.status === "lost") return created;

    const committed = completeSessionDream(dir, sessionId, {
      ...owner,
      dreamId: created.result?.dreamId,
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
