// src/hooks/retrieve.mjs
import fs from "node:fs";
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { readScope } from "../core/scope.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { searchMemories, formatResults } from "../core/search.mjs";
import { latestUserPrompt } from "../core/transcript.mjs";
import { metadataInstruction } from "../core/capture.mjs";
import { registerPrompt } from "../core/capture-state.mjs";
import { stateDir as defaultStateDir } from "../core/state.mjs";

function queryOf(input) {
  let q = (input.prompt ?? input.user_prompt ?? "").trim();
  if (!q && input.transcript_path) {
    try { q = latestUserPrompt(fs.readFileSync(input.transcript_path, "utf8")); } catch { /* ignore */ }
  }
  return q;
}

function trustedPromptOf(input) {
  if (typeof input.prompt === "string") return input.prompt;
  if (typeof input.user_prompt === "string") return input.user_prompt;
  return "";
}

// 纯逻辑：注入 client/config，返回钩子输出对象或 null。
export async function runRetrieve(input, {
  client, config, logger = makeLogger(), stateDir,
}) {
  const contexts = [];
  const trustedPrompt = trustedPromptOf(input);
  const mode = config.writeback?.mode ?? "legacy_transcript";
  const safeMode = mode === "conversation" || mode === "assistant_output";
  if (config.writebackEnabled !== false && safeMode) {
    if (!trustedPrompt.trim()) {
      logger.warn("safe writeback skipped prompt capture: missing trusted prompt");
    } else {
      const sessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
      if (!sessionId) {
        logger.warn("safe writeback skipped prompt capture: missing session_id");
      } else {
        try {
          const registered = registerPrompt(
            stateDir ?? defaultStateDir(),
            sessionId,
            trustedPrompt,
            {
              pendingMaxBytes: config.writeback?.pendingMaxBytes,
              metadataSchema: config.writeback?.dynamicMetadata ?? {},
            },
          );
          const instruction = metadataInstruction({
            sessionToken: registered.token,
            schema: config.writeback?.dynamicMetadata ?? {},
            resolved: registered.metadata,
          });
          if (instruction) contexts.push(instruction);
        } catch {
          logger.warn("safe writeback prompt capture failed");
        }
      }
    }
  }

  if (config.retrievalEnabled !== false) {
    try {
      const query = queryOf(input);
      if (query && query.length >= config.minQueryLength) {
        await ensureMemoryStore(client, config);
        const scope = readScope(config, {});
        const { results } = await searchMemories(client, config, { query, scope });
        if (results.length) {
          logger.debug(`retrieved ${results.length} memories`);
          contexts.push(formatResults(results, { includeScores: config.includeScores }));
        }
      }
    } catch {
      logger.warn("automatic memory retrieval failed");
    }
  }

  if (!contexts.length) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: contexts.join("\n\n"),
    },
  };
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
    const out = await runRetrieve(input, { client, config, logger });
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    logger.warn(`retrieval failed: ${e?.message || e}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
