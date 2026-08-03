import { randomUUID } from "node:crypto";
import { runDream } from "./dream.mjs";
import { categorizedError, safeErrorCategory } from "./error-category.mjs";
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
const DREAM_FAILURE_PREFIX = "dream failed";
const DREAM_TASK_STATUSES = new Set([
  "queued",
  "running",
  "planning",
  "applying",
  "completed",
  "completed_with_failures",
  "failed",
  "cancelled",
]);

function invalidDreamResponse() {
  const error = new TypeError("invalid Dream response");
  error.code = "INVALID_RESPONSE";
  return error;
}

function responseDataProperty(response, key) {
  if (!Object.hasOwn(response, key)) return { present: false };
  const descriptor = Object.getOwnPropertyDescriptor(response, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw invalidDreamResponse();
  }
  return { present: true, value: descriptor.value };
}

function canonicalDreamResponse(response) {
  if (response == null || typeof response !== "object" || Array.isArray(response)) {
    throw invalidDreamResponse();
  }
  const statusProperty = responseDataProperty(response, "status");
  const status = statusProperty.present ? statusProperty.value : "queued";
  if (!DREAM_TASK_STATUSES.has(status)) throw invalidDreamResponse();
  const dreamIdProperty = responseDataProperty(response, "dreamId");
  if (dreamIdProperty.present && dreamIdProperty.value != null
    && (typeof dreamIdProperty.value !== "string" || dreamIdProperty.value.length === 0)) {
    throw invalidDreamResponse();
  }
  return {
    status,
    dreamId: dreamIdProperty.present ? dreamIdProperty.value : undefined,
  };
}

function failOwnedDream(dir, sessionId, owner, error) {
  const category = safeErrorCategory(error);
  try {
    failSessionDream(dir, sessionId, {
      ...owner,
      dreamLastError: category,
    });
  } catch { /* Preserve the fixed Dream failure. */ }
  throw categorizedError(DREAM_FAILURE_PREFIX, category, "DreamFailureError");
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
      failOwnedDream(dir, sessionId, owner, error);
    }
    if (created.status === "lost") return created;

    let response;
    let committed;
    try {
      response = canonicalDreamResponse(created.result);
      committed = completeSessionDream(dir, sessionId, {
        ...owner,
        dreamId: response.dreamId,
        dreamStatus: response.status,
        dreamLastError: "",
        now: Date.now(),
      });
    } catch (error) {
      failOwnedDream(dir, sessionId, owner, error);
    }
    if (committed.status === "lost") return committed;
    logger.debug(
      `session dream queued dreamId=${response.dreamId} session=${sessionId} turns=${currentTarget}`,
    );
    if (committed.status !== "continued") return committed;
    currentTarget = committed.targetTurn;
  }
}
