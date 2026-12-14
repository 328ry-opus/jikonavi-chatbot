import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { withConsole, withInstantTimers } from "../_shared/test-support.ts";
import {
  DB_RETRY_DELAY_MS,
  type DbRetryResult,
  isUniqueViolation,
  safeError,
  verifyDuplicateRecovery,
  withSingleDbRetry,
} from "./db-retry.ts";

const CONTEXT = { session_id: "s-1" };
const DUPLICATE = { message: "duplicate key value violates unique constraint", code: "23505" };
const TIMEOUT = { message: "upstream timeout", code: "57014" };

// Answers one queued step per call. A function step is called (to throw).
function steps<T extends DbRetryResult>(...queue: Array<T | (() => T)>) {
  let calls = 0;
  const operation = (): Promise<T> => {
    const step = queue[calls++];
    try {
      return Promise.resolve(typeof step === "function" ? step() : step);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { operation, count: () => calls };
}

// Runs with retries instant and the console quiet; hands back the delays asked for.
async function quiet<T>(run: () => Promise<T>): Promise<{ value: T; delays: number[] }> {
  return await withConsole(() =>
    withInstantTimers(async (delays) => ({ value: await run(), delays }))
  );
}

Deno.test("safeError keeps only the message and a string code", () => {
  assertEquals(safeError(null), null);
  assertEquals(safeError(undefined), null);
  assertEquals(safeError(""), null);
  assertEquals(safeError(new Error("boom")), { message: "boom" });
  assertEquals(safeError({ message: "bad", code: "23505", details: "secret row" }), {
    message: "bad",
    code: "23505",
  });
  assertEquals(safeError({ message: "bad", code: 500 }), { message: "bad", code: undefined });
  assertEquals(safeError({ code: "X1" }), { message: "[object Object]", code: "X1" });
  assertEquals(safeError("plain text"), { message: "plain text" });
  assertEquals(safeError(42), { message: "42" });
});

Deno.test("isUniqueViolation recognises code 23505 and duplicate/unique messages", () => {
  assertEquals(isUniqueViolation({ code: "23505" }), true);
  assertEquals(isUniqueViolation({ message: "duplicate key value" }), true);
  assertEquals(isUniqueViolation({ message: "violates unique constraint" }), true);
  assertEquals(isUniqueViolation(TIMEOUT), false);
  assertEquals(isUniqueViolation({ code: 23505 }), false);
  assertEquals(isUniqueViolation({ message: "Duplicate" }), false);
  assertEquals(isUniqueViolation("duplicate"), false);
  assertEquals(isUniqueViolation(null), false);
  assertEquals(isUniqueViolation(undefined), false);
});

Deno.test("withSingleDbRetry returns a first success without waiting", async () => {
  const first = { data: { id: "p-1" }, error: null };
  const op = steps(first);
  const { value, delays } = await quiet(() => withSingleDbRetry("insert", CONTEXT, op.operation));
  assertEquals(value, first);
  assertEquals(op.count(), 1);
  assertEquals(delays, []);
});

Deno.test("withSingleDbRetry retries once, 700 ms later, after an error answer or a throw", async () => {
  assertEquals(DB_RETRY_DELAY_MS, 700);
  const second = { data: { id: "p-1" }, error: null };

  const afterError = steps<DbRetryResult>({ data: null, error: TIMEOUT }, second);
  const one = await quiet(() => withSingleDbRetry("insert", CONTEXT, afterError.operation));
  assertEquals(one.value, second);
  assertEquals(afterError.count(), 2);
  assertEquals(one.delays, [700]);

  const afterThrow = steps<DbRetryResult>(() => {
    throw new Error("socket closed");
  }, second);
  const two = await quiet(() => withSingleDbRetry("insert", CONTEXT, afterThrow.operation));
  assertEquals(two.value, second);
  assertEquals(afterThrow.count(), 2);
  assertEquals(two.delays, [700]);
});

Deno.test("withSingleDbRetry hands back the second error answer and never tries a third time", async () => {
  const second = { data: null, error: { message: "still down" } };
  const op = steps<DbRetryResult>({ data: null, error: TIMEOUT }, second, { data: "never", error: null });
  const { value, delays } = await quiet(() => withSingleDbRetry("insert", CONTEXT, op.operation));
  assertEquals(value, second);
  assertEquals(op.count(), 2);
  assertEquals(delays, [700]);
});

Deno.test("withSingleDbRetry rethrows when the retry itself throws", async () => {
  const op = steps<DbRetryResult>({ data: null, error: TIMEOUT }, () => {
    throw new Error("socket closed again");
  });
  await withConsole(() =>
    withInstantTimers(() =>
      assertRejects(
        () => withSingleDbRetry("insert", CONTEXT, op.operation),
        Error,
        "socket closed again",
      )
    )
  );
  assertEquals(op.count(), 2);
});

Deno.test("withSingleDbRetry retries a duplicate-key answer when the caller gave no way to verify it", async () => {
  const second = { data: null, error: DUPLICATE };
  const op = steps<DbRetryResult>({ data: null, error: DUPLICATE }, second);
  const { value, delays } = await quiet(() => withSingleDbRetry("insert", CONTEXT, op.operation));
  assertEquals(value, second);
  assertEquals(op.count(), 2);
  assertEquals(delays, [700]);
});

Deno.test("withSingleDbRetry returns a first duplicate-key answer at once when recovery is offered", async () => {
  const first = { data: null, error: DUPLICATE };
  const op = steps<DbRetryResult>(first, { data: "never", error: null });
  const verify = steps<DbRetryResult>({ data: { id: "p-1" }, error: null });
  const { value, delays } = await quiet(() =>
    withSingleDbRetry("insert", CONTEXT, op.operation, {
      knownId: "p-1",
      verifyExisting: verify.operation,
    })
  );
  // A duplicate on the first try is a real duplicate, not our own retry.
  assertEquals(value, first);
  assertEquals(op.count(), 1);
  assertEquals(verify.count(), 0);
  assertEquals(delays, []);
});

Deno.test("withSingleDbRetry treats a duplicate on the retry as success once the known row is found", async () => {
  type Answer = DbRetryResult & { status?: number };
  const op = steps<Answer>(
    { data: null, error: TIMEOUT },
    { data: null, error: DUPLICATE, status: 409 },
  );
  const verify = steps<Answer>({ data: { id: "p-1" }, error: null });
  const { value, delays } = await quiet(() =>
    withSingleDbRetry("insert", CONTEXT, op.operation, {
      knownId: "p-1",
      verifyExisting: verify.operation,
    })
  );
  // The first try did reach the database: the row is there, so report it as stored.
  assertEquals(value, { data: { id: "p-1" }, error: null, status: 409 });
  assertEquals(op.count(), 2);
  assertEquals(verify.count(), 1);
  assertEquals(delays, [700]);
});

Deno.test("withSingleDbRetry keeps the duplicate error when the known row cannot be found", async () => {
  const second = { data: null, error: DUPLICATE };

  const missing = steps<DbRetryResult>({ data: null, error: null });
  const opA = steps<DbRetryResult>({ data: null, error: TIMEOUT }, second);
  const a = await quiet(() =>
    withSingleDbRetry("insert", CONTEXT, opA.operation, {
      knownId: "p-1",
      verifyExisting: missing.operation,
    })
  );
  assertEquals(a.value, second);
  assertEquals(missing.count(), 1);

  // The check is itself retried once, 700 ms later, before giving up.
  const failing = steps<DbRetryResult>(
    { data: null, error: TIMEOUT },
    { data: null, error: TIMEOUT },
  );
  const opB = steps<DbRetryResult>({ data: null, error: TIMEOUT }, second);
  const b = await quiet(() =>
    withSingleDbRetry("insert", CONTEXT, opB.operation, {
      knownId: "p-1",
      verifyExisting: failing.operation,
    })
  );
  assertEquals(b.value, second);
  assertEquals(failing.count(), 2);
  assertEquals(b.delays, [700, 700]);
});

Deno.test("verifyDuplicateRecovery checks once more, 700 ms later, after an error answer or a throw", async () => {
  const found = { data: { id: "p-1" }, error: null };

  const first = steps<DbRetryResult>(found);
  const a = await quiet(() =>
    verifyDuplicateRecovery("insert", CONTEXT, { knownId: "p-1", verifyExisting: first.operation })
  );
  assertEquals(a.value, found);
  assertEquals(first.count(), 1);
  assertEquals(a.delays, []);

  const afterError = steps<DbRetryResult>({ data: null, error: TIMEOUT }, found);
  const b = await quiet(() =>
    verifyDuplicateRecovery("insert", CONTEXT, {
      knownId: "p-1",
      verifyExisting: afterError.operation,
    })
  );
  assertEquals(b.value, found);
  assertEquals(afterError.count(), 2);
  assertEquals(b.delays, [700]);

  const afterThrow = steps<DbRetryResult>(() => {
    throw new Error("socket closed");
  }, found);
  const c = await quiet(() =>
    verifyDuplicateRecovery("insert", CONTEXT, {
      knownId: "p-1",
      verifyExisting: afterThrow.operation,
    })
  );
  assertEquals(c.value, found);
  assertEquals(afterThrow.count(), 2);
  assertEquals(c.delays, [700]);
});

Deno.test("the retry log lines carry the context and a trimmed error, never the row", async () => {
  await withConsole(async (lines) => {
    const op = steps<DbRetryResult>(
      { data: null, error: { message: "bad", code: "XX000", details: "name=山田" } },
      { data: { id: "p-1" }, error: null },
    );
    await withInstantTimers(() => withSingleDbRetry("patient insert", CONTEXT, op.operation));
    assertEquals(lines, [{
      level: "warn",
      args: ["patient insert failed; retrying once", {
        session_id: "s-1",
        error: { message: "bad", code: "XX000" },
      }],
    }]);
  });
});
