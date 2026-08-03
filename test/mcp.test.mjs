// test/mcp.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createToolHandlers } from "../src/mcp/server.mjs";
import { getCaptureSession, registerPrompt } from "../src/core/capture-state.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  searchTopK: 5, enableRerank: true, includeScores: true, autoCreateStore: true,
  dream: { applyMode: "safe_auto", confidence: 0.9 } };

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("set_memory_metadata fixes configured metadata for the capture session", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token-1" });
  const client = makeFakeClient();
  const h = createToolHandlers({
    client,
    config: {
      ...config,
      writeback: {
        dynamicMetadata: { cluster: { description: "cluster", required: true } },
      },
    },
    stateDir: dir,
  });

  const res = await h.set_memory_metadata({
    sessionToken: "token-1",
    metadata: { cluster: "cluster-a" },
  });

  assert.match(res.content[0].text, /cluster/);
  assert.deepEqual(getCaptureSession(dir, "s1").metadata, { cluster: "cluster-a" });
  assert.equal(client.calls.length, 0);
});

test("set_memory_metadata rejects metadata keys that are not configured", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token-1" });
  const client = makeFakeClient();
  const h = createToolHandlers({
    client,
    config: { ...config, writeback: { dynamicMetadata: {} } },
    stateDir: dir,
  });

  await assert.rejects(
    h.set_memory_metadata({
      sessionToken: "token-1",
      metadata: { cluster: "cluster-a" },
    }),
    /unknown metadata key/i,
  );
  assert.equal(client.calls.length, 0);
});

test("search_memory returns formatted text", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [{ unit: { text: "tea" }, score: 1 }] } });
  const h = createToolHandlers({ client, config });
  const res = await h.search_memory({ query: "drink" });
  assert.match(res.content[0].text, /tea/);
  assert.equal(client.calls.find(c => c.name === "searchMemories").body.scope.agentId, "*");
});

test("search_memory returns an error without SDK calls when MCP retrieval is disabled", async () => {
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "must not be returned" }, score: 1 }] },
  });
  const h = createToolHandlers({ client, config: { ...config, mcpRetrievalEnabled: false } });
  const res = await h.search_memory({ query: "drink" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /retrieval.*disabled/i);
  assert.equal(client.calls.length, 0);
});

test("add_memory writes text", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const h = createToolHandlers({ client, config });
  const res = await h.add_memory({ text: "I like tea" });
  assert.match(res.content[0].text, /ok|added|saved/i);
  assert.equal(client.calls.find(c => c.name === "addMemories").body.text, "I like tea");
});

test("consolidate_memory creates dream task", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  const h = createToolHandlers({ client, config });
  const res = await h.consolidate_memory({});
  assert.match(res.content[0].text, /d1/);
});
