/**
 * Helpers for the offline unit tests (*.test.ts). No function imports this file,
 * so it is not part of what gets deployed.
 *
 * Every helper replaces a global for the length of one callback and puts the
 * original back afterwards. With fetch replaced, the code under test cannot
 * reach the network.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type FetchCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
};

// Runs `run` with fetch answered by `respond`. `calls` lists what was requested.
export async function withFetch<T>(
  respond: (call: FetchCall, nth: number) => Response | Promise<Response>,
  run: (calls: FetchCall[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      // The real fetch rejects anything that is not a URL the same way.
      return Promise.reject(new TypeError("Invalid URL"));
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => headers[name] = value);
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    try {
      return Promise.resolve(respond(call, calls.length));
    } catch (error) {
      return Promise.reject(error);
    }
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// Sets (string) or removes (null) environment variables for the length of `run`.
export async function withEnv<T>(
  vars: Record<string, string | null>,
  run: () => Promise<T> | T,
): Promise<T> {
  const before = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    before.set(name, Deno.env.get(name));
    if (value === null) Deno.env.delete(name);
    else Deno.env.set(name, value);
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

// Makes setTimeout fire at once, so a retry delay costs no test time.
// `delays` lists the milliseconds that were asked for.
export async function withInstantTimers<T>(
  run: (delays: number[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    queueMicrotask(callback);
    return 0;
  }) as unknown as typeof setTimeout;
  try {
    return await run(delays);
  } finally {
    globalThis.setTimeout = original;
  }
}

// Fixes the clock: `new Date()` and `Date.now()` answer `iso` for the length of `run`.
export async function withClock<T>(
  iso: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const RealDate = Date;
  const fixed = new RealDate(iso).getTime();
  class FixedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fixed);
      else super(...(args as ConstructorParameters<DateConstructor>));
    }
    static override now(): number {
      return fixed;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  try {
    return await run();
  } finally {
    globalThis.Date = RealDate;
  }
}

export type ConsoleLine = { level: "log" | "warn" | "error"; args: unknown[] };

// Keeps console output out of the test report and hands it to the test instead.
export async function withConsole<T>(
  run: (lines: ConsoleLine[]) => Promise<T> | T,
): Promise<T> {
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const lines: ConsoleLine[] = [];
  console.log = (...args: unknown[]) => lines.push({ level: "log", args });
  console.warn = (...args: unknown[]) => lines.push({ level: "warn", args });
  console.error = (...args: unknown[]) => lines.push({ level: "error", args });
  try {
    return await run(lines);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

// One database call as the code under test built it: the table or RPC, then
// every chained method with its arguments.
export type DbQuery = {
  from?: string;
  rpc?: string;
  args?: unknown;
  ops: Array<[string, unknown[]]>;
};

export const hasOp = (query: DbQuery, method: string): boolean =>
  query.ops.some(([name]) => name === method);
export const opArgs = (query: DbQuery, method: string): unknown[] | undefined =>
  query.ops.find(([name]) => name === method)?.[1];

// A stand-in for the Supabase client. It records each query and answers it
// with whatever `answer` returns (default: { data: null, error: null }).
// `answer` may throw to play a failed request.
export function fakeSupabase(
  answer: (query: DbQuery, nth: number) => unknown = () => undefined,
): { client: SupabaseClient; queries: DbQuery[] } {
  const queries: DbQuery[] = [];

  const builder = (root: { from?: string; rpc?: string; args?: unknown }) => {
    const ops: Array<[string, unknown[]]> = [];
    const proxy: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") {
          return (
            resolve: (value: unknown) => unknown,
            reject: (reason: unknown) => unknown,
          ) => {
            const query: DbQuery = { ...root, ops: [...ops] };
            queries.push(query);
            let result: unknown;
            try {
              result = answer(query, queries.length);
            } catch (error) {
              return Promise.reject(error).then(resolve, reject);
            }
            return Promise.resolve(result ?? { data: null, error: null })
              .then(resolve, reject);
          };
        }
        return (...args: unknown[]) => {
          ops.push([String(prop), args]);
          return proxy;
        };
      },
    });
    return proxy;
  };

  const client = {
    from: (table: string) => builder({ from: table }),
    rpc: (name: string, args: unknown) => builder({ rpc: name, args }),
  };
  return { client: client as unknown as SupabaseClient, queries };
}

// A Gemini generateContent answer carrying `text`.
export function geminiAnswer(text: string, status = 200): Response {
  return new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

// HMAC-SHA256 in base64, written out here so tests do not check the signing
// code with itself.
export async function hmacBase64(
  secret: string,
  payload: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(payload)),
  );
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary);
}
