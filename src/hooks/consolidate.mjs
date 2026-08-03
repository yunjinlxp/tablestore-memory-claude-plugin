// src/hooks/consolidate.mjs
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { writeScope } from "../core/scope.mjs";
import { runSessionDreams } from "../core/session-dream.mjs";
import { safeErrorCategory } from "../core/error-category.mjs";
import {
  stateDir as defaultStateDir,
  getSessionState,
} from "../core/state.mjs";

const DEFAULT_DREAM_LEASE_TTL_MS = 300000;

export async function runConsolidate(input, { client, config, logger = makeLogger(), stateDir }) {
  if (!config.dream.enabled) return;
  const dir = stateDir ?? defaultStateDir();
  const sessionId = String(input.session_id ?? "").trim() || "__default__";
  const taskType = config.dream?.taskType ?? "memory";
  const sessionState = getSessionState(dir, sessionId, taskType);
  if (sessionState.completedTurns <= sessionState.lastDreamTurn) {
    logger.debug(`session dream has no unprocessed tail session=${sessionId}`);
    return;
  }
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  await runSessionDreams({
    client,
    config,
    logger,
    dir,
    sessionId,
    scope,
    taskType,
    targetTurn: sessionState.completedTurns,
    leaseTtlMs: config.writeback?.claimTtlMs ?? DEFAULT_DREAM_LEASE_TTL_MS,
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
    const { ok, config } = resolveConfig(process.env, loadFileConfig());
    if (!ok) { logger.debug("disabled: config error"); return; }
    const client = await createClient(config);
    await runConsolidate(input, { client, config, logger });
  } catch (error) {
    logger.warn(`consolidate failed: ${safeErrorCategory(error)}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
