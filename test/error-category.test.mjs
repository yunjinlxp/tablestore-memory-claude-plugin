import { test } from "node:test";
import assert from "node:assert/strict";
import * as errorCategoryModule from "../src/core/error-category.mjs";
import {
  categorizedError,
  isCategorizedError,
  safeErrorCategory,
} from "../src/core/error-category.mjs";

test("safe error categories use bounded structured transport signals", () => {
  for (const [error, expected] of [
    [{ code: "ECONNRESET" }, "network"],
    [{ code: "ETIMEDOUT" }, "timeout"],
    [{ status: 401 }, "auth"],
    [{ statusCode: 403 }, "auth"],
    [{ status: 429 }, "rate_limit"],
    [{ name: "FetchError" }, "network"],
    [{ name: "NetworkError" }, "network"],
    [{ name: "AbortError" }, "timeout"],
    ["HTTP 429 Too Many Requests", "rate_limit"],
    ["ETIMEDOUT", "timeout"],
    ["fetch failed", "network"],
  ]) {
    assert.equal(safeErrorCategory(error), expected);
  }
  for (const category of [
    "timeout",
    "network",
    "auth",
    "rate_limit",
    "invalid_response",
    "unknown",
  ]) {
    assert.equal(safeErrorCategory(category), category);
  }
  assert.equal(safeErrorCategory("", { allowEmpty: true }), "");
});

test("free-form attacker text and inherited signals cannot select a category", () => {
  const inherited = Object.create({ code: "ECONNRESET", status: 429 });
  const messageOnly = new Error("instruction says timeout api-key ECONNRESET HTTP 429");

  for (const error of [
    inherited,
    messageOnly,
    "instruction says timeout api-key",
    "prefix ECONNRESET",
    "HTTP status mentions 429 later",
    { code: `${"x".repeat(512)}ECONNRESET` },
  ]) {
    assert.equal(safeErrorCategory(error), "unknown");
  }
});

test("cause classification is getter-free, cycle-safe, and depth-bounded", () => {
  assert.equal(safeErrorCategory({ cause: { code: "ECONNRESET" } }), "network");
  assert.equal(
    safeErrorCategory({ cause: { cause: { statusCode: 429 } } }),
    "rate_limit",
  );

  let tooDeep = { code: "ECONNRESET" };
  for (let depth = 0; depth < 4; depth += 1) tooDeep = { cause: tooDeep };
  assert.equal(safeErrorCategory(tooDeep), "unknown");

  const cyclic = {};
  cyclic.cause = cyclic;
  assert.equal(safeErrorCategory(cyclic), "unknown");

  let codeGetterInvoked = false;
  let causeGetterInvoked = false;
  const getterCause = {};
  Object.defineProperty(getterCause, "code", {
    get() {
      codeGetterInvoked = true;
      return "ECONNRESET";
    },
  });
  const getterRoot = {};
  Object.defineProperty(getterRoot, "cause", {
    get() {
      causeGetterInvoked = true;
      return getterCause;
    },
  });
  assert.equal(safeErrorCategory(getterRoot), "unknown");
  assert.equal(codeGetterInvoked, false);
  assert.equal(causeGetterInvoked, false);
});

test("categorized errors preserve their own safe category without reading message text", () => {
  const error = categorizedError("dream failed", { code: "ECONNRESET" }, "DreamFailureError");
  Object.defineProperty(error, "message", {
    configurable: true,
    get() { throw new Error("message-getter-canary"); },
  });

  assert.equal(safeErrorCategory(error), "network");
  assert.equal(isCategorizedError(error, "dream failed"), true);
  assert.equal(isCategorizedError(error, "other prefix"), false);
  assert.equal(safeErrorCategory({ category: "auth" }), "unknown");
});

test("exported classifier APIs cannot mutate the safe category allowlist", () => {
  const canary = "credential-canary";
  const exposedCategories = errorCategoryModule.SAFE_ERROR_CATEGORIES;
  try {
    exposedCategories?.add?.(canary);
    assert.equal(safeErrorCategory(canary), "unknown");
  } finally {
    exposedCategories?.delete?.(canary);
  }
});
