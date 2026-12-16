import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchTest,
  removeTemporaryDirectory,
} from "./helpers/local-integration-utils.mjs";

test("timeout diagnostics include method and sanitized local URL only", async () => {
  const privateValues = [
    "customer-name",
    "address-secret",
    "auth-token-secret",
    "request-body-secret",
    "query-secret",
  ];
  await assert.rejects(
    fetchTest(
      "http://127.0.0.1:4311/api/admin/orders/123?token=query-secret",
      {
        method: "POST",
        headers: { Authorization: "Bearer auth-token-secret" },
        body: JSON.stringify({ name: "customer-name", address: "address-secret" }),
      },
      {
        timeoutMs: 1,
        fetchImpl: async (_url, { signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
      }
    ),
    (error) => {
      assert.equal(
        error.message,
        "POST http://127.0.0.1:4311/api/admin/orders/[id] timed out after 1ms."
      );
      for (const value of privateValues) {
        assert.equal(error.message.includes(value), false);
      }
      return true;
    }
  );
});

test("temporary directory cleanup retries transient open-handle errors", async () => {
  let removeAttempts = 0;
  let waitAttempts = 0;

  await removeTemporaryDirectory("synthetic-temp-dir", {
    maxAttempts: 4,
    retryDelayMs: 10,
    remove: async () => {
      removeAttempts += 1;
      if (removeAttempts < 3) {
        const error = new Error("synthetic busy handle");
        error.code = "EBUSY";
        throw error;
      }
    },
    wait: async (delay) => {
      assert.equal(delay, 10);
      waitAttempts += 1;
    },
  });

  assert.equal(removeAttempts, 3);
  assert.equal(waitAttempts, 2);
});

test("temporary directory cleanup stops after its bounded attempts", async () => {
  let removeAttempts = 0;
  let waitAttempts = 0;

  await assert.rejects(
    removeTemporaryDirectory("synthetic-temp-dir", {
      maxAttempts: 3,
      retryDelayMs: 10,
      remove: async () => {
        removeAttempts += 1;
        const error = new Error("synthetic busy handle");
        error.code = "EBUSY";
        throw error;
      },
      wait: async () => {
        waitAttempts += 1;
      },
    }),
    { message: "synthetic busy handle" }
  );

  assert.equal(removeAttempts, 3);
  assert.equal(waitAttempts, 2);
});
