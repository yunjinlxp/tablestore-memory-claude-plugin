// src/mcp/server.mjs
import { resolveConfig, loadFileConfig } from "../core/config.mjs";
import { makeLogger } from "../core/log.mjs";
import { createClient } from "../core/client.mjs";
import { readScope, writeScope } from "../core/scope.mjs";
import { ensureMemoryStore } from "../core/store.mjs";
import { searchMemories, formatResults } from "../core/search.mjs";
import { addMemories } from "../core/add.mjs";
import {
  canonicalDreamArguments,
  runDream,
  validateDreamOptions,
} from "../core/dream.mjs";
import { categorizedError } from "../core/error-category.mjs";
import { setMetadataByToken } from "../core/capture-state.mjs";
import { stateDir as defaultStateDir } from "../core/state.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const text = (t) => ({ content: [{ type: "text", text: t }] });
const RUN_ID = () => `mcp-${process.pid}-${Math.floor(Date.now() / 1000)}`;
const DREAM_FAILURE_PREFIX = "dream failed";
const DREAM_INSTRUCTIONS_ERROR = "instructions must not exceed 4000 UTF-8 bytes";
const dreamInstructionsSchema = z.string()
  .max(4000, { message: DREAM_INSTRUCTIONS_ERROR })
  .refine(
    (value) => Buffer.byteLength(value, "utf8") <= 4000,
    { message: DREAM_INSTRUCTIONS_ERROR },
  );

function dreamOptionsFromArgs(args) {
  const values = canonicalDreamArguments(args);
  const options = {};
  if (Object.hasOwn(values, "taskType")) options.taskType = values.taskType;
  if (Object.hasOwn(values, "instructions")) options.instructions = values.instructions;
  if (Object.hasOwn(values, "applyMode")) options.applyMode = values.applyMode;
  if (Object.hasOwn(values, "wait")) options.wait = values.wait;
  return { options: validateDreamOptions(options), values };
}

const metadataRecordSchema = z.unknown().superRefine((value, ctx) => {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    ctx.addIssue({ code: "custom", message: "metadata must be a plain object" });
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    ctx.addIssue({ code: "custom", message: "metadata must be a plain object" });
    return;
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string"
      || !Object.hasOwn(descriptor, "value")
      || typeof descriptor.value !== "string") {
      ctx.addIssue({
        code: "custom",
        path: typeof key === "string" ? [key] : [],
        message: "metadata values must be strings",
      });
    }
  }
}).meta({
  type: "object",
  additionalProperties: { type: "string" },
}).describe("configured metadata key/value pairs");

// 纯逻辑工具处理器，便于单测；MCP 传输层在 main() 中接线。
export function createToolHandlers({ client, config, stateDir = defaultStateDir() }) {
  return {
    async set_memory_metadata(args) {
      const schema = config.writeback?.dynamicMetadata ?? {};
      const result = setMetadataByToken(stateDir, args.sessionToken, args.metadata, schema);
      const keys = Object.keys(result.metadata).sort();
      return text(`ok: fixed session metadata keys: ${keys.join(", ")}`);
    },
    async search_memory(args) {
      if (config.mcpRetrievalEnabled === false) {
        return {
          content: [{ type: "text", text: "error: MCP retrieval is disabled by configuration" }],
          isError: true,
        };
      }
      await ensureMemoryStore(client, config);
      const scope = readScope(config, { uid: args.tenantId });
      if (args.agentId) scope.agentId = args.agentId;
      if (args.runId) scope.runId = args.runId;
      const { results } = await searchMemories(client, config, { query: args.query ?? "", scope, topK: args.topK });
      return text(results.length ? formatResults(results, { includeScores: config.includeScores }) : "No relevant memories found.");
    },
    async add_memory(args) {
      await ensureMemoryStore(client, config);
      const scope = writeScope(config, { sessionId: args.runId ?? RUN_ID(), uid: args.tenantId });
      if (args.agentId) scope.agentId = args.agentId;
      await addMemories(client, config, { text: args.text, messages: args.messages, scope, sync: !!args.sync });
      return text("ok: memory saved");
    },
    async consolidate_memory(args) {
      const { options, values } = dreamOptionsFromArgs(args);
      try {
        await ensureMemoryStore(client, config);
        // 整租户整理：通配 agentId/runId，服务端展开到该租户下所有具体 scope。
        const scope = readScope(config, { uid: values.tenantId });
        const res = await runDream(client, config, { scopes: [scope], ...options });
        return text(`dream started: dreamId=${res?.dreamId} status=${res?.status ?? "queued"}`);
      } catch (error) {
        throw categorizedError(DREAM_FAILURE_PREFIX, error, "DreamFailureError");
      }
    },
  };
}

// 把纯逻辑 handler 包一层：捕获异常并转成 MCP 错误结果，避免抛出中断会话。
function guard(fn) {
  return async (args) => {
    try { return await fn(args ?? {}); }
    catch (e) { return { content: [{ type: "text", text: `error: ${e?.message || e}` }], isError: true }; }
  };
}

export async function main() {
  const logger = makeLogger("tablestore-memory-mcp");
  const { ok, config, error } = resolveConfig(process.env, loadFileConfig());
  if (!ok) {
    logger.error(`config error: ${error}`);
    process.exit(2);
    return;
  }

  const client = await createClient(config);
  const handlers = createToolHandlers({ client, config });
  const server = new McpServer({ name: "tablestore-memory", version: "0.1.0" });

  server.registerTool("set_memory_metadata", {
    description: "Set configured write-only memory metadata inferred from the current conversation.",
    inputSchema: {
      sessionToken: z.string().min(1).describe("opaque token supplied in hidden memory context"),
      metadata: metadataRecordSchema,
    },
  }, guard(handlers.set_memory_metadata));

  server.registerTool("search_memory", {
    description: "Search long-term memories by natural-language query.",
    inputSchema: {
      query: z.string().describe("natural-language query"),
      topK: z.number().optional(),
      tenantId: z.string().optional(),
      agentId: z.string().optional(),
      runId: z.string().optional(),
    },
  }, guard(handlers.search_memory));

  server.registerTool("add_memory", {
    description: "Save a memory (text or messages) for later recall.",
    inputSchema: {
      text: z.string().optional().describe("preprocessed memory text"),
      messages: z.array(z.object({ role: z.string(), content: z.string() })).optional(),
      sync: z.boolean().optional(),
      tenantId: z.string().optional(),
      agentId: z.string().optional(),
      runId: z.string().optional(),
    },
  }, guard(handlers.add_memory));

  server.registerTool("consolidate_memory", {
    description: "Run offline Dream consolidation for the current tenant.",
    inputSchema: {
      taskType: z.enum(["memory", "profile", "skill"]).optional(),
      instructions: dreamInstructionsSchema.optional(),
      applyMode: z.enum(["proposal", "safe_auto"]).optional(),
      wait: z.boolean().optional(),
      tenantId: z.string().optional(),
    },
  }, guard(handlers.consolidate_memory));

  await server.connect(new StdioServerTransport());
  logger.debug("mcp server connected");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
