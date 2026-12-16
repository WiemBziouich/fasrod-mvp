import { rm } from "node:fs/promises";

const SAFE_METHODS = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
]);
const SAFE_PATHS = new Set([
  "/admin/commandes",
  "/api/admin/export",
  "/api/admin/export/confirm",
  "/api/admin/orders/cleanup",
  "/api/admin/orders/cleanup-backup",
  "/api/admin/orders/review",
  "/api/admin/orders/supersede",
  "/api/cron/navex-sync",
  "/api/orders",
  "/api/orders/cleanup",
  "/api/orders/cleanup-backup",
  "/api/products",
]);

function safeLocalUrl(input) {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input?.url;
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    ) {
      return "local://[redacted]";
    }

    const pathname = SAFE_PATHS.has(url.pathname)
      ? url.pathname
      : /^\/api\/admin\/orders\/\d+$/.test(url.pathname)
        ? "/api/admin/orders/[id]"
        : "/[redacted]";
    return `http://${url.host}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  } catch {
    return "local://[redacted]";
  }
}

export async function fetchTest(
  url,
  options = {},
  { fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}
) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const method = String(options.method ?? "GET").toUpperCase();
  const safeMethod = SAFE_METHODS.has(method) ? method : "UNKNOWN";
  try {
    return await fetchImpl(url, { ...options, signal: timeoutSignal });
  } catch {
    if (!timeoutSignal.aborted) throw new Error("Local test request failed.");
    throw new Error(
      `${safeMethod} ${safeLocalUrl(url)} timed out after ${timeoutMs}ms.`
    );
  }
}

const RETRYABLE_REMOVE_CODES = new Set([
  "EACCES",
  "EBUSY",
  "ENOTEMPTY",
  "EPERM",
]);

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function removeTemporaryDirectory(
  directory,
  {
    maxAttempts = 30,
    retryDelayMs = 500,
    remove = rm,
    wait = sleep,
  } = {}
) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError("maxAttempts must be a positive integer.");
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await remove(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (
        !RETRYABLE_REMOVE_CODES.has(error?.code) ||
        attempt === maxAttempts
      ) {
        throw error;
      }
      await wait(retryDelayMs);
    }
  }
}
