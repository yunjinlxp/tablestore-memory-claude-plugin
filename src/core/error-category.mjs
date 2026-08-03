const CATEGORIES = [
  "timeout",
  "network",
  "auth",
  "rate_limit",
  "invalid_response",
  "unknown",
];

export const SAFE_ERROR_CATEGORIES = new Set(CATEGORIES);
const SAFE_CATEGORIZED_ERROR = Symbol("safeCategorizedError");

function dataProperty(source, key) {
  if (source == null || typeof source !== "object" || !Object.hasOwn(source, key)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function classifyErrorCategory(error, allowEmpty) {
  if (allowEmpty && error === "") return "";
  const parts = [];
  let code = "";
  if (typeof error === "string") {
    parts.push(error);
  } else if (error != null && typeof error === "object") {
    const codeValue = dataProperty(error, "code");
    if (typeof codeValue === "string") code = codeValue.toLowerCase();
    for (const key of ["code", "name", "message"]) {
      const value = dataProperty(error, key);
      if (typeof value === "string") parts.push(value);
    }
    for (const key of ["status", "statusCode"]) {
      const value = dataProperty(error, key);
      if (Number.isSafeInteger(value)) parts.push(String(value));
    }
  }
  if (/rate.?limit|throttl|\b429\b/.test(code)) return "rate_limit";
  if (/unauth|forbidden|access.?denied|credential|api.?key|\b40[13]\b/.test(code)) {
    return "auth";
  }
  if (/timeout|timed out|etimedout|aborterror/.test(code)) return "timeout";
  if (/network|econn|enet|eai_again|socket|\bdns\b/.test(code)) return "network";
  if (/invalid.?response/.test(code)) return "invalid_response";
  const signal = parts.join(" ").toLowerCase();
  if (SAFE_ERROR_CATEGORIES.has(signal)) return signal;
  if (/rate.?limit|throttl|too many requests|\b429\b/.test(signal)) return "rate_limit";
  if (/unauth|forbidden|access.?denied|credential|api.?key|\b40[13]\b/.test(signal)) {
    return "auth";
  }
  if (/timeout|timed out|etimedout|aborterror/.test(signal)) return "timeout";
  if (/network|econn|enet|eai_again|socket|fetch failed|\bdns\b/.test(signal)) {
    return "network";
  }
  if (/invalid.?response|malformed.?response|unexpected.?status/.test(signal)
    || error instanceof TypeError) {
    return "invalid_response";
  }
  return "unknown";
}

export function safeErrorCategory(error, { allowEmpty = false } = {}) {
  try {
    return classifyErrorCategory(error, allowEmpty);
  } catch {
    return "unknown";
  }
}

export function categorizedError(prefix, categoryOrError, name) {
  const category = safeErrorCategory(categoryOrError);
  const error = new Error(`${prefix}: ${category}`);
  error.name = name;
  error.category = category;
  error[SAFE_CATEGORIZED_ERROR] = prefix;
  return error;
}

export function isCategorizedError(error, prefix) {
  return error?.[SAFE_CATEGORIZED_ERROR] === prefix
    && SAFE_ERROR_CATEGORIES.has(error?.category);
}
