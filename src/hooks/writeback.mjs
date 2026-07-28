// src/hooks/writeback.mjs
import fs from "node:fs";
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { writeScope } from "../core/scope.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { addMemories, chunkCompletedTurns } from "../core/add.mjs";
import { runDream, shouldRunTurnDream } from "../core/dream.mjs";
import { countCompletedTurns, readNewCompletedTurns } from "../core/transcript.mjs";
import {
  stateDir as defaultStateDir,
  getCursor,
  setCursor,
  updateSessionState,
} from "../core/state.mjs";

export async function runWriteback(input, { client, config, logger = makeLogger(), stateDir }) {
  if (!config.writebackEnabled) return;
  const dir = stateDir ?? defaultStateDir();
  const sessionId = String(input.session_id ?? "").trim() || "__default__";
  let jsonl = "";
  try { jsonl = fs.readFileSync(input.transcript_path, "utf8"); }
  catch (e) { logger.warn(`cannot read transcript: ${e?.message || e}`); return; }

  const cursor = getCursor(dir, sessionId);
  const turnOptions = { lastAssistantMessage: input.last_assistant_message };
  const { messages, messageCursors, newCursor, reset } = readNewCompletedTurns(jsonl, cursor, turnOptions);
  if (reset) { setCursor(dir, sessionId, newCursor); return; }
  if (!messages.length) { setCursor(dir, sessionId, newCursor); return; }

  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const batches = chunkCompletedTurns(messages);
  let completedMessages = 0;
  for (const batch of batches) {
    await addMemories(client, config, { messages: batch, scope, sync: false });
    completedMessages += batch.length;
    setCursor(dir, sessionId, messageCursors[completedMessages - 1]);
  }
  setCursor(dir, sessionId, newCursor);

  const completedTurns = countCompletedTurns(jsonl, turnOptions);
  const sessionState = updateSessionState(dir, sessionId, { completedTurns });
  if (!config.dream?.enabled || !shouldRunTurnDream(sessionState.lastDreamTurn, completedTurns)) return;

  const result = await runDream(client, config, { scopes: [scope], wait: false });
  updateSessionState(dir, sessionId, {
    completedTurns,
    lastDreamTurn: completedTurns,
    dreamId: result?.dreamId,
  });
  logger.debug(`session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${completedTurns}`);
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
  } catch (e) {
    logger.warn(`writeback failed: ${e?.message || e}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
