// src/hooks/consolidate.mjs
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { writeScope } from "../core/scope.mjs";
import { runDream } from "../core/dream.mjs";
import {
  stateDir as defaultStateDir,
  getSessionState,
  updateSessionState,
} from "../core/state.mjs";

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
  const result = await runDream(client, config, { scopes: [scope], wait: false });
  updateSessionState(dir, sessionId, {
    completedTurns: sessionState.completedTurns,
    lastDreamTurn: sessionState.completedTurns,
    dreamId: result?.dreamId,
  });
  logger.debug(`session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${sessionState.completedTurns}`);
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
