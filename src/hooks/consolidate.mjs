// src/hooks/consolidate.mjs
import { randomUUID } from "node:crypto";
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { writeScope } from "../core/scope.mjs";
import { runDream } from "../core/dream.mjs";
import {
  stateDir as defaultStateDir,
  getSessionState,
  claimSessionDream,
  releaseSessionDream,
  completeSessionDream,
} from "../core/state.mjs";

const DEFAULT_DREAM_LEASE_TTL_MS = 300000;

export async function runConsolidate(input, { client, config, logger = makeLogger(), stateDir }) {
  if (!config.dream.enabled) return;
  const dir = stateDir ?? defaultStateDir();
  const sessionId = String(input.session_id ?? "").trim() || "__default__";
  const sessionState = getSessionState(dir, sessionId);
  if (sessionState.completedTurns <= sessionState.lastDreamTurn) {
    logger.debug(`session dream has no unprocessed tail session=${sessionId}`);
    return;
  }
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const taskType = "memory";
  const ownerId = randomUUID();
  const targetTurn = sessionState.completedTurns;
  const reservation = claimSessionDream(dir, sessionId, {
    taskType,
    ownerId,
    targetTurn,
    now: Date.now(),
    leaseTtlMs: config.writeback?.claimTtlMs ?? DEFAULT_DREAM_LEASE_TTL_MS,
  });
  if (reservation.status !== "claimed") return;

  let result;
  try {
    result = await runDream(client, config, { scopes: [scope], wait: false });
  } catch (error) {
    try {
      releaseSessionDream(dir, sessionId, { taskType, ownerId, targetTurn });
    } catch { /* Preserve the original remote error. */ }
    throw error;
  }
  const committed = completeSessionDream(dir, sessionId, {
    taskType,
    ownerId,
    targetTurn,
    dreamId: result?.dreamId,
  });
  if (committed.status === "committed") {
    logger.debug(
      `session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${targetTurn}`,
    );
  }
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
    await runConsolidate(input, { client, config, logger });
  } catch (e) {
    logger.warn(`consolidate failed: ${e?.message || e}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
