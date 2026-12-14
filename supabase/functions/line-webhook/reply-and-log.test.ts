import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  fakeSupabase,
  hmacBase64,
  withConsole,
  withEnv,
  withFetch,
} from "../_shared/test-support.ts";
import {
  FORM_GUIDANCE_FLEX,
  replyFormGuidance,
  replyLineMessages,
} from "./line-reply.ts";
import { notifyStaff, postStaffNotice } from "./staff-notice.ts";
import {
  appendLineMessageToLog,
  FORM_FALLBACK_KIND,
  isFallbackOnlyLog,
} from "./talk-log.ts";

// ── talk-log.ts ──

Deno.test("isFallbackOnlyLog is true only for a non-empty log made of pasted form applications", () => {
  assertEquals(FORM_FALLBACK_KIND, "form_fallback");
  const pasted = { text: "【お見舞金の申請】…", timestamp: 1, role: "user", kind: "form_fallback" };
  const typed = { text: "相談したいです", timestamp: 2, role: "user" };
  assertEquals(isFallbackOnlyLog([pasted]), true);
  assertEquals(isFallbackOnlyLog([pasted, pasted]), true);
  assertEquals(isFallbackOnlyLog([pasted, typed]), false);
  assertEquals(isFallbackOnlyLog([typed]), false);
  assertEquals(isFallbackOnlyLog([]), false);
  assertEquals(isFallbackOnlyLog([null]), false);
  assertEquals(isFallbackOnlyLog(null), false);
  assertEquals(isFallbackOnlyLog(undefined), false);
  assertEquals(isFallbackOnlyLog("form_fallback"), false);
  assertEquals(isFallbackOnlyLog({ kind: "form_fallback" }), false);
});

Deno.test("appendLineMessageToLog appends through the array RPC and returns the updated row", async () => {
  const message = { text: "相談したいです", timestamp: 1765681445000, role: "user", event_id: "ev-1" };
  const row = { messages: [message] };
  const { client, queries } = fakeSupabase(() => ({ data: row, error: null }));

  assertEquals(await appendLineMessageToLog(client, "log-9", message), row);
  assertEquals(queries, [{
    rpc: "append_to_array_column",
    args: {
      p_table_name: "line_message_log",
      p_row_id: "log-9",
      p_array_column: "messages",
      p_value: message,
    },
    ops: [],
  }]);
});

Deno.test("appendLineMessageToLog returns null when the RPC fails, logging the row id but not the message", async () => {
  await withConsole(async (lines) => {
    const { client } = fakeSupabase(() => ({ data: null, error: { message: "rpc failed" } }));
    const message = { text: "山田です 09012345678", timestamp: 1, role: "user" };
    assertEquals(await appendLineMessageToLog(client, "log-9", message), null);
    assertEquals(lines, [{
      level: "error",
      args: ["append_to_array_column failed for log log-9:", "rpc failed"],
    }]);
  });
});

// ── line-reply.ts ──

Deno.test("replyLineMessages posts the messages to the LINE reply API with the channel token", async () => {
  await withFetch(() => new Response("{}", { status: 200 }), async (calls) => {
    const messages = [{ type: "text", text: "受け付けました" }];
    await replyLineMessages("channel-token", "reply-token", messages);
    assertEquals(calls, [{
      url: "https://api.line.me/v2/bot/message/reply",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer channel-token",
      },
      body: JSON.stringify({ replyToken: "reply-token", messages }),
    }]);
  });
});

Deno.test("replyLineMessages never throws: a refused or failed reply is only logged", async () => {
  await withConsole(async (lines) => {
    await withFetch(
      () => new Response('{"message":"Invalid reply token"}', { status: 400 }),
      () => replyLineMessages("channel-token", "reply-token", []),
    );
    await withFetch(() => {
      throw new Error("network down");
    }, () => replyLineMessages("channel-token", "reply-token", []));
    assertEquals(lines.map((l) => l.args), [
      ["LINE reply failed:", 400, '{"message":"Invalid reply token"}'],
      ["LINE reply error:", "network down"],
    ]);
  });
});

Deno.test("replyFormGuidance sends the one form-guidance card with a form button and a phone button", async () => {
  await withFetch(() => new Response("{}", { status: 200 }), async (calls) => {
    await replyFormGuidance("channel-token", "reply-token");
    assertEquals(JSON.parse(calls[0].body ?? ""), {
      replyToken: "reply-token",
      messages: [FORM_GUIDANCE_FLEX],
    });
  });
  assertEquals(FORM_GUIDANCE_FLEX.type, "flex");
  assertEquals(FORM_GUIDANCE_FLEX.altText, "事故なび｜無料相談のご案内");
  assertEquals(
    FORM_GUIDANCE_FLEX.contents.footer.contents.map((button) => button.action),
    [
      { type: "uri", label: "相談フォームを開く", uri: "https://liff.line.me/2011041230-1Cb2lg53" },
      { type: "uri", label: "電話で相談（24時間・無料）", uri: "tel:0120911427" },
    ],
  );
  // House rule: buttons, never a bare link in the text.
  for (const line of FORM_GUIDANCE_FLEX.contents.body.contents) assert(!/https?:/.test(line.text));
});

// ── staff-notice.ts ──

const GAS = "https://script.example.test/exec";
const okResponse = () => new Response('{"ok":true}', { status: 200 });

Deno.test("line-webhook notifyStaff sends the extracted lead as a LINE new patient", async () => {
  await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
    withFetch(okResponse, async (calls) => {
      await notifyStaff({
        patient_name: "山田太郎",
        phone: "09012345678",
        preferred_area: "渋谷区",
        accident_detail: "追突された",
        injury_parts: "首",
        extra_notes: "not sent",
      }, "p-1");
      assertEquals(JSON.parse(calls[0].body ?? ""), {
        source: "line",
        type: "new_patient",
        name: "山田太郎",
        phone: "09012345678",
        area: "渋谷区",
        accident_detail: "追突された",
        patient_id: "p-1",
      });

      await notifyStaff({}, "p-2");
      assertEquals(JSON.parse(calls[1].body ?? ""), {
        source: "line",
        type: "new_patient",
        name: "",
        phone: "",
        area: "",
        accident_detail: "",
        patient_id: "p-2",
      });
    }));
});

Deno.test("postStaffNotice signs the body as ts then sig and reports whether the webhook answered 2xx", async () => {
  await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: "test-secret" }, async () => {
    await withFetch(okResponse, async (calls) => {
      assertEquals(await postStaffNotice({ source: "line", type: "medicine_fallback" }), true);

      const call = calls[0];
      assertEquals(call.method, "POST");
      assertEquals(call.headers, { "content-type": "application/json; charset=utf-8" });
      assertEquals(call.body, '{"source":"line","type":"medicine_fallback"}');
      const match = call.url.match(/^https:\/\/script\.example\.test\/exec\?ts=(\d+)&sig=([^&]+)$/);
      assert(match, call.url);
      assertEquals(
        decodeURIComponent(match[2]),
        await hmacBase64("test-secret", `${match[1]}.${call.body}`),
      );
    });
    await withFetch(() => new Response("mail not sent", { status: 500 }), async () => {
      assertEquals(await postStaffNotice({ source: "line" }), false);
    });
  });
  await withEnv({ GAS_NOTIFY_WEBHOOK_URL: `${GAS}?v=2`, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
    withFetch(okResponse, async (calls) => {
      await postStaffNotice({ source: "line" });
      assert(/^https:\/\/script\.example\.test\/exec\?v=2&ts=\d+&sig=[^&]+$/.test(calls[0].url));
    }));
  await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
    withFetch(okResponse, async (calls) => {
      assertEquals(await postStaffNotice({ source: "line" }), true);
      assertEquals(calls[0].url, GAS);
    }));
});

Deno.test("postStaffNotice answers false without sending when no URL is set, and false when the request fails", async () => {
  await withConsole(async (lines) => {
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: null, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        assertEquals(await postStaffNotice({ source: "line" }), false);
        assertEquals(calls.length, 0);
      }));
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
      withFetch(() => {
        throw new Error("network down");
      }, async () => {
        assertEquals(await postStaffNotice({ source: "line" }), false);
      }));
    assertEquals(lines.map((l) => l.args), [["GAS notification failed:", "network down"]]);
  });
});
