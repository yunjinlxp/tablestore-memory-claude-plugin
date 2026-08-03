const CATEGORIES = [
  "timeout",
  "network",
  "auth",
  "rate_limit",
  "invalid_response",
  "unknown",
];

const SAFE_ERROR_CATEGORIES = new Set(CATEGORIES);
const SAFE_CATEGORIZED_ERROR = Symbol("safeCategorizedError");
const MAX_SIGNAL_BYTES = 128;
const MAX_CAUSE_DEPTH = 3;

const CODE_CATEGORIES = new Map([
  ["401", "auth"],
  ["403", "auth"],
  ["UNAUTHORIZED", "auth"],
  ["FORBIDDEN", "auth"],
  ["ACCESS_DENIED", "auth"],
  ["AUTH_ERROR", "auth"],
  ["AUTHENTICATION_ERROR", "auth"],
  ["INVALID_CREDENTIALS", "auth"],
  ["429", "rate_limit"],
  ["RATE_LIMIT", "rate_limit"],
  ["RATE_LIMITED", "rate_limit"],
  ["ERR_RATE_LIMIT", "rate_limit"],
  ["THROTTLED", "rate_limit"],
  ["TOO_MANY_REQUESTS", "rate_limit"],
  ["ETIMEDOUT", "timeout"],
  ["ESOCKETTIMEDOUT", "timeout"],
  ["ERR_REQUEST_TIMEOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["TIMEOUT", "timeout"],
  ["ABORT_ERR", "timeout"],
  ["ECONNRESET", "network"],
  ["ECONNREFUSED", "network"],
  ["ECONNABORTED", "network"],
  ["ENETUNREACH", "network"],
  ["ENETDOWN", "network"],
  ["ENETRESET", "network"],
  ["EHOSTUNREACH", "network"],
  ["EPIPE", "network"],
  ["EAI_AGAIN", "network"],
  ["ENOTFOUND", "network"],
  ["ERR_NETWORK", "network"],
  ["NETWORK_ERROR", "network"],
  ["FETCH_ERROR", "network"],
  ["FETCH_FAILED", "network"],
  ["UND_ERR_SOCKET", "network"],
  ["UND_ERR_CONNECT", "network"],
  ["INVALID_RESPONSE", "invalid_response"],
  ["ERR_INVALID_RESPONSE", "invalid_response"],
  ["MALFORMED_RESPONSE", "invalid_response"],
  ["UNEXPECTED_STATUS", "invalid_response"],
]);

const NAME_CATEGORIES = new Map([
  ["timeouterror", "timeout"],
  ["aborterror", "timeout"],
  ["networkerror", "network"],
  ["fetcherror", "network"],
  ["socketerror", "network"],
  ["dnserror", "network"],
  ["authenticationerror", "auth"],
  ["authorizationerror", "auth"],
  ["unauthorizederror", "auth"],
  ["forbiddenerror", "auth"],
  ["credentialerror", "auth"],
  ["ratelimiterror", "rate_limit"],
  ["throttleerror", "rate_limit"],
  ["throttlingerror", "rate_limit"],
  ["toomanyrequestserror", "rate_limit"],
  ["invalidresponseerror", "invalid_response"],
]);

export function isSafeErrorCategory(value) {
  return SAFE_ERROR_CATEGORIES.has(value);
}

function dataProperty(source, key) {
  if (source == null || typeof source !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function boundedString(value) {
  if (typeof value !== "string" || value.length > MAX_SIGNAL_BYTES
    || Buffer.byteLength(value, "utf8") > MAX_SIGNAL_BYTES) {
    return undefined;
  }
  return value;
}

function categoryFromStatus(value) {
  let status = value;
  if (typeof status === "string") {
    const bounded = boundedString(status);
    if (!bounded || !/^[0-9]{3}$/.test(bounded)) return undefined;
    status = Number(bounded);
  }
  if (!Number.isSafeInteger(status)) return undefined;
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status === 502 || status === 503) return "network";
  return undefined;
}

function categoryFromCode(value) {
  if (typeof value === "number") return categoryFromStatus(value);
  const code = boundedString(value);
  return code ? CODE_CATEGORIES.get(code.toUpperCase()) : undefined;
}

function categoryFromName(value) {
  const name = boundedString(value);
  return name ? NAME_CATEGORIES.get(name.toLowerCase()) : undefined;
}

function categoryFromTransportString(value, allowEmpty) {
  if (allowEmpty && value === "") return "";
  const signal = boundedString(value);
  if (signal === undefined) return "unknown";
  const exact = signal.toLowerCase();
  if (isSafeErrorCategory(exact)) return exact;
  const codeCategory = categoryFromCode(signal);
  if (codeCategory) return codeCategory;
  if (exact === "fetch failed" || exact === "network error" || exact === "network failure") {
    return "network";
  }
  const http = /^HTTP (401|403|408|429|502|503|504)(?: (?:Unauthorized|Forbidden|Request Timeout|Too Many Requests|Bad Gateway|Service Unavailable|Gateway Timeout))?$/i.exec(signal);
  return http ? categoryFromStatus(Number(http[1])) : "unknown";
}

function classifyStructuredError(error, depth, seen) {
  if (error == null || typeof error !== "object" || seen.has(error)) return "unknown";
  seen.add(error);

  const marker = dataProperty(error, SAFE_CATEGORIZED_ERROR);
  const storedCategory = boundedString(dataProperty(error, "category"));
  if (typeof marker === "string" && isSafeErrorCategory(storedCategory)) {
    return storedCategory;
  }

  const direct = categoryFromCode(dataProperty(error, "code"))
    ?? categoryFromStatus(dataProperty(error, "status"))
    ?? categoryFromStatus(dataProperty(error, "statusCode"))
    ?? categoryFromName(dataProperty(error, "name"));
  if (direct) return direct;
  if (depth >= MAX_CAUSE_DEPTH) return "unknown";

  const cause = dataProperty(error, "cause");
  return cause != null && typeof cause === "object"
    ? classifyStructuredError(cause, depth + 1, seen)
    : "unknown";
}

export function safeErrorCategory(error, { allowEmpty = false } = {}) {
  try {
    return typeof error === "string"
      ? categoryFromTransportString(error, allowEmpty)
      : classifyStructuredError(error, 0, new WeakSet());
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
  try {
    return dataProperty(error, SAFE_CATEGORIZED_ERROR) === prefix
      && isSafeErrorCategory(dataProperty(error, "category"));
  } catch {
    return false;
  }
}
