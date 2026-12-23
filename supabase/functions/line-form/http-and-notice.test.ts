import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  fakeSupabase,
  hasOp,
  hmacBase64,
  opArgs,
  withClock,
  withConsole,
  withEnv,
  withFetch,
} from "../_shared/test-support.ts";
import {
  ALLOWED_ORIGINS,
  corsHeaders,
  isAllowedOrigin,
  jsonResponse,
} from "./http.ts";
import { notifyStaff } from "./staff-notice.ts";
import { linkLineMessageLog } from "./talk-log-link.ts";
import type { ValidatedPayload } from "./validation.ts";

// ── http.ts ──

Deno.test("line-form CORS allows the LIFF host, the site and any local port, and always varies on Origin", () => {
  for (
    const origin of [
      "https://328ry-opus.github.io",
      "https://jiko-navi.jp",
      "https://www.jiko-navi.jp",
      "http://localhost:3000",
      "http://127.0.0.1",
    ]
  ) {
    assertEquals(isAllowedOrigin(origin), true, origin);
    assertEquals(corsHeaders(origin), {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    });
  }
});

Deno.test("line-form CORS answers any other origin with the LIFF host", () => {
  // Unlike chat-form, the old sakura host is not on this list.
  for (
    const origin of [
      "",
      "not a url",
      "http://jiko-navi.sakura.ne.jp",
      "http://jiko-navi.jp",
      "https://example.com",
    ]
  ) {
    assertEquals(isAllowedOrigin(origin), false, origin);
    assertEquals(corsHeaders(origin)["Access-Control-Allow-Origin"], "https://328ry-opus.github.io");
    assertEquals(corsHeaders(origin)["Vary"], "Origin");
  }
  assertEquals(ALLOWED_ORIGINS[0], "https://328ry-opus.github.io");
});

Deno.test("jsonResponse sends the body as JSON with the given status and headers", async () => {
  const response = jsonResponse({ success: true, id: "p-1" }, 201, {
    "Vary": "Origin",
    "Content-Type": "text/plain",
  });
  assertEquals(response.status, 201);
  assertEquals(response.headers.get("Vary"), "Origin");
  assertEquals(response.headers.get("Content-Type"), "application/json");
  assertEquals(await response.json(), { success: true, id: "p-1" });
});

// ── talk-log-link.ts ──

Deno.test("linkLineMessageLog marks the user's latest talk log as registered", async () => {
  await withClock("2026-12-14T03:04:05Z", async () => {
    const { client, queries } = fakeSupabase((query) =>
      hasOp(query, "select") ? { data: { id: "log-9" }, error: null } : undefined
    );
    await linkLineMessageLog(client, "U123", "p-1");

    assertEquals(queries.length, 2);
    assertEquals(queries[0], {
      from: "line_message_log",
      ops: [
        ["select", ["id, messages"]],
        ["eq", ["line_user_id", "U123"]],
        ["order", ["created_at", { ascending: false }]],
        ["limit", [1]],
        ["maybeSingle", []],
      ],
    });
    assertEquals(queries[1], {
      from: "line_message_log",
      ops: [
        ["update", [{
          status: "registered",
          patient_id: "p-1",
          updated_at: "2026-12-14T03:04:05.000Z",
        }]],
        ["eq", ["id", "log-9"]],
      ],
    });
  });
});

Deno.test("linkLineMessageLog starts an empty talk log when the user has none", async () => {
  const { client, queries } = fakeSupabase();
  await linkLineMessageLog(client, "U123", "p-1");

  assertEquals(queries.length, 2);
  assertEquals(opArgs(queries[1], "insert"), [{
    line_user_id: "U123",
    status: "registered",
    messages: [],
    patient_id: "p-1",
  }]);
});

Deno.test("linkLineMessageLog throws the database error of whichever step failed", async () => {
  const boom = { message: "db down" };

  const select = fakeSupabase(() => ({ data: null, error: boom }));
  assertEquals(await assertRejects(() => linkLineMessageLog(select.client, "U123", "p-1")), boom);
  assertEquals(select.queries.length, 1);

  const update = fakeSupabase((query) =>
    hasOp(query, "select") ? { data: { id: "log-9" }, error: null } : { data: null, error: boom }
  );
  assertEquals(await assertRejects(() => linkLineMessageLog(update.client, "U123", "p-1")), boom);

  const insert = fakeSupabase((query) => hasOp(query, "insert") ? { data: null, error: boom } : undefined);
  assertEquals(await assertRejects(() => linkLineMessageLog(insert.client, "U123", "p-1")), boom);
});

// ── staff-notice.ts ──

const PAYLOAD: ValidatedPayload = {
  accidentSituation: "追突（被害者）",
  accidentDate: "2026-12-01",
  symptoms: ["首・肩", "腰・背中"],
  pref: "東京都",
  area: "渋谷区",
  name: "山田 太郎",
  phoneDigits: "09012345678",
  contactTime: "いつでもOK",
  lineUserId: "U123",
  liffContextType: "utou",
};
const GAS = "https://script.example.test/exec";
const okResponse = () => new Response('{"ok":true}', { status: 200 });
const send = () => notifyStaff(PAYLOAD, "090-1234-5678", "東京都渋谷区", "p-1");

Deno.test("line-form staff notice posts the lead as a LINE new patient, signed as ts then sig", async () => {
  await withConsole(() =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await send();

        assertEquals(calls.length, 1);
        const call = calls[0];
        assertEquals(call.method, "POST");
        assertEquals(call.headers["content-type"], "application/json; charset=utf-8");
        assertEquals(call.headers["accept"], "application/json");
        assertEquals(JSON.parse(call.body ?? ""), {
          source: "line",
          type: "new_patient",
          name: "山田 太郎",
          phone: "090-1234-5678",
          area: "東京都渋谷区",
          accident_type: "追突（被害者）",
          accident_date: "2026-12-01",
          accident_detail: "症状: 首・肩、腰・背中",
          contact_time: "いつでもOK",
          patient_id: "p-1",
        });

        const match = call.url.match(/^https:\/\/script\.example\.test\/exec\?ts=(\d+)&sig=([^&]+)$/);
        assert(match, call.url);
        const [, ts, sig] = match;
        assertEquals(
          decodeURIComponent(sig),
          await hmacBase64("test-secret", `${ts}.${call.body}`),
        );
      }))
  );
});

Deno.test("line-form staff notice joins the signature with & on a URL that has a query, and skips it without a secret", async () => {
  await withConsole(async () => {
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: `${GAS}?v=2`, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await send();
        assert(/^https:\/\/script\.example\.test\/exec\?v=2&ts=\d+&sig=[^&]+$/.test(calls[0].url));
      }));
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
      withFetch(okResponse, async (calls) => {
        await send();
        assertEquals(calls.map((c) => c.url), [GAS]);
      }));
  });
});

Deno.test("line-form staff notice does nothing when no webhook URL is set", async () => {
  await withConsole((lines) =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: null, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await send();
        assertEquals(calls.length, 0);
        assertEquals(lines, []);
      }))
  );
});

Deno.test("line-form staff notice never throws: a refused or failed webhook is only logged", async () => {
  await withConsole((lines) =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, async () => {
      await withFetch(() => new Response("denied", { status: 403 }), send);
      await withFetch(() => {
        throw new Error("network down");
      }, send);
      assertEquals(lines.map((l) => [l.level, l.args[0]]), [
        ["log", "GAS webhook response:"],
        ["error", "GAS webhook non-2xx:"],
        ["error", "GAS notification failed:"],
      ]);
    })
  );
});
