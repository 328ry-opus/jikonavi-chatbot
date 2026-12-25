import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CHAT_HANDOFF_REQUEST,
  CHAT_HANDOFF_TITLE,
  EXTRACTION_CHARS,
} from "../_shared/chat-handoff.ts";
import {
  fakeSupabase,
  geminiAnswer,
  hasOp,
  hmacBase64,
  opArgs,
  withClock,
  withConsole,
  withEnv,
  withFetch,
} from "../_shared/test-support.ts";
import { CONTACT_REQUEST_FLEX, FORM_GUIDANCE_FLEX, HANDOFF_RECEIVED_FLEX } from "./line-reply.ts";
import type { ExtractedPatientInfo, TalkLogMessage } from "./types.ts";

// Run the real handler without listening on a port or constructing a network client.
// Only replace the two remote entry-point imports; all local modules run as shipped.
const entry = new URL("./index.ts", import.meta.url);
const source = (await Deno.readTextFile(entry))
  .replace(/^import \{ (serve|createClient) \} from "https:.*";$/gm, "")
  .replace(/from "(\.[^"]+)"/g, (_, path) => 'from "' + new URL(path, entry).href + '"')
  .replace("serve(async (req)", "export default (createClient) => (async (req)");
const { default: webhook } = await import("data:application/typescript," + encodeURIComponent(source));

// The prepared text sent as it is, and with the contact line filled in.
const blank = [
  CHAT_HANDOFF_REQUEST + CHAT_HANDOFF_TITLE, "相談内容：通院先を探している", "事故の状況：追突（被害者）",
  "事故にあった日：2026年12月20日", "症状：首・肩、腰・背中", "希望エリア：東京都新宿区",
  "受付番号：C-12345678", "お名前と電話番号：",
].join("\n");
const contact = "テスト 00000000000";
const filled = blank + contact;
const user = (text: string) => ({ text, role: "user", timestamp: 1 });
const pasted = { ...user("申請"), kind: "form_fallback" };
const now = "2026-12-23T01:00:00.000Z";
const info = {
  has_enough_info: true, patient_name: "テスト", phone: "00000000000",
  accident_date: "12/1", accident_detail: "AI状況", injury_parts: "AI症状",
  preferred_area: "千葉県船橋市", extra_notes: "補足",
};
const asked = [{ replyToken: "test", messages: [CONTACT_REQUEST_FLEX] }];
const received = [{ replyToken: "test", messages: [HANDOFF_RECEIVED_FLEX] }];
// The staff e-mail about a handoff; `details` stands in for the name and the number.
const notice = (details: string) => ({
  source: "line", type: "chat_handoff", name: details, phone: details,
  area: "東京都新宿区", accident_date: "2026-12-20", inquiry_type: "通院先を探している",
  accident_type: "追突（被害者）", patient_id: "",
});
const asking = [notice("（自動返信で確認中）")];
const seeTalk = [notice("（LINEのトークを確認）")];
const inCrm = [notice("（CRMに登録済み）")];
const isNewPatient = (notices: { type: string }[]) =>
  assertEquals(notices.map(({ type }) => type), ["new_patient"]);

async function receive(options: {
  text?: string;
  status?: string;
  messages?: TalkLogMessage[];
  limited?: boolean;
  brokenCounter?: boolean;
  // Another message from the same person opened the log just before this one did.
  openedMeanwhile?: TalkLogMessage[];
  // Another message moves the log on right after this one stored its text.
  movedOn?: string;
  failedReads?: number;
  failedAppend?: boolean;
  noDatabase?: boolean;
  noReplyToken?: boolean;
  failedReply?: boolean;
  noticeAnswer?: () => Response;
  failedPatient?: boolean;
  failedClaim?: boolean;
  result?: ExtractedPatientInfo;
  // The answer to the reading of the talk, in place of `result`.
  aiAnswer?: () => Response;
  kanaAnswer?: () => Response;
  aiLimited?: boolean;
  noApiKey?: boolean;
} = {}) {
  const { text = blank, status, messages = [], result = { has_enough_info: false } } = options;
  let failedReads = options.failedReads ?? 0;
  const body = JSON.stringify({ events: [{
    type: "message", message: { type: "text", text }, timestamp: 1, source: { userId: "U-test" },
    webhookEventId: "event-1", replyToken: options.noReplyToken ? undefined : "test",
  }] });
  const request = new Request("https://example.test", {
    method: "POST", body, headers: { "X-Line-Signature": await hmacBase64("test", body) },
  });
  const log = { id: "log", status, messages, patient_id: status === "registered" ? "p-old" : null };
  const order: string[] = [];
  const { client, queries } = fakeSupabase((q) => {
    if (options.noDatabase) return { data: null, error: { message: filled } };
    if (q.rpc === "consume_public_entry_limit") {
      const scope = (q.args as { p_scope: string }).p_scope;
      if (!scope.startsWith("line_chat_handoff:")) return { data: !options.aiLimited };
      return options.brokenCounter ? { error: { message: filled } } : { data: !options.limited };
    }
    if (q.rpc === "append_to_array_column") {
      order.push("append");
      if (options.failedAppend) return { error: { message: "offline" } };
      const line = (q.args as { p_value: TalkLogMessage }).p_value;
      log.messages = [...log.messages, line];
      const stored = structuredClone(log);
      if (options.movedOn) log.status = options.movedOn;
      return { data: stored };
    }
    if (q.rpc === "record_line_followup") return { data: { duplicate: false } };
    if (q.from === "line_message_log") {
      if (hasOp(q, "insert")) {
        if (options.openedMeanwhile) {
          Object.assign(log, { status: "collecting", messages: options.openedMeanwhile });
          return { error: { code: "23505", message: filled } };
        }
        order.push("insert");
        Object.assign(log, opArgs(q, "insert")![0]);
        const opened = structuredClone(log);
        if (options.movedOn) log.status = options.movedOn;
        return { data: opened };
      }
      if (hasOp(q, "update")) {
        // Claiming a registration works for one delivery only.
        const expected = q.ops.find(([name, [column]]) => name === "eq" && column === "status");
        if (expected && options.failedClaim) return { error: { message: filled } };
        if (expected && expected[1][1] !== log.status) return { data: null };
        Object.assign(log, opArgs(q, "update")![0]);
      } else if (failedReads-- > 0) return { error: { message: filled } };
      if (hasOp(q, "select")) return { data: log.status ? structuredClone(log) : null };
    }
    if (q.from === "patients") {
      order.push("patient");
      if (options.failedPatient) return { error: { message: filled } };
    }
    if (q.from === "chat_events") return { error: { message: filled } };
  });
  const timeouts: number[] = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  };

  try {
    return await withClock(now, () =>
      withEnv({
        LINE_CHANNEL_SECRET: "test", LINE_CHANNEL_ACCESS_TOKEN: "test",
        SUPABASE_URL: "https://example.test", SUPABASE_SERVICE_ROLE_KEY: "test",
        GEMINI_API_KEY: options.noApiKey ? null : "test",
        GAS_NOTIFY_WEBHOOK_URL: "https://example.test/notice", GAS_WEBHOOK_SECRET: null,
      }, () =>
        withConsole((logs) =>
          withFetch((call) => {
            if (call.url.endsWith("/reply")) {
              order.push("reply");
              if (options.failedReply) throw new Error("offline");
            } else if (call.url.endsWith("/notice")) {
              order.push("notice");
              return options.noticeAnswer?.() ?? Response.json({ success: true });
            } else if (call.body!.includes("<message>")) {
              order.push("ai");
              return options.aiAnswer?.() ?? geminiAnswer(JSON.stringify(result));
            } else {
              order.push("kana");
              return options.kanaAnswer?.() ?? geminiAnswer("ミホン タロウ\n見本 太郎");
            }
            return new Response("{}");
          }, async (calls) => {
            const response = await webhook(() => client)(request);
            assertEquals(response.status, 200);
            const bodies = (suffix: string) =>
              calls.filter((c) => c.url.endsWith(suffix)).map((c) => JSON.parse(c.body!));
            const replies = bodies("/reply");
            const notices = bodies("/notice");
            const prompts = bodies(":generateContent").map((p) => p.contents[0].parts[0].text);
            const patient = queries.find((q) => q.from === "patients");
            // Whatever goes wrong, nothing that was typed may reach the function's log.
            for (const typed of ["新宿区", "テスト", "00000000000", "見本", "ミホン"]) {
              assert(!JSON.stringify(logs).includes(typed), typed);
            }
            // The reply token works once, and no e-mail is sent twice.
            assert(replies.length <= 1, order.join());
            assertEquals(new Set(notices.map(({ type }) => type)).size, notices.length, order.join());
            return {
              order, log, queries, replies, notices, prompts, timeouts,
              errors: logs.filter((line) => line.level === "error").map((line) => line.args[0]),
              patient: patient && opArgs(patient, "insert")![0] as Record<string, unknown>,
            };
          })
        )
      )
    );
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

Deno.test("the two cards ask for both details, or say that a person will be in touch", () => {
  for (const [flex, title, ...lines] of [
    [
      CONTACT_REQUEST_FLEX, "チャットの内容を受け取りました",
      "担当者がご案内するために、お名前とお電話番号の両方を、このトークに送ってください。",
      "例：山田 太郎 090-1234-5678",
    ],
    [
      HANDOFF_RECEIVED_FLEX, "ご相談の内容を受け取りました",
      "担当者からご連絡します。相談フォームに入力する必要はありません。",
    ],
  ] as const) {
    assertEquals([flex.type, flex.altText], ["flex", "事故なび｜" + title]);
    const texts = flex.contents.body.contents as { text: string; weight?: string; wrap: boolean }[];
    assertEquals(texts.map((line) => line.text), [title, ...lines]);
    assertEquals([texts[0].weight, texts.every((line) => line.wrap)], ["bold", true]);
    assertEquals(flex.contents.footer.contents.map((b) => b.action), [
      { type: "uri", label: "電話で相談（24時間・無料）", uri: "tel:0120911427" },
    ]);
  }
});

Deno.test("a first handoff with a blank contact line is stored with its log, answered, reported, then read", async () => {
  const { order, log, queries, replies, notices, prompts, timeouts } = await receive();
  assertEquals(order, ["insert", "reply", "notice", "ai"]);
  assertEquals(queries.filter((q) => hasOp(q, "insert")).map((q) => opArgs(q, "insert")![0]), [{
    line_user_id: "U-test", status: "collecting", messages: [user(blank)],
  }]);
  assertEquals(log.messages, [user(blank)]);
  assertEquals(log.status, "collecting");
  const limits = queries.filter((q) => q.rpc === "consume_public_entry_limit")
    .map((q) => q.args as Record<string, unknown>);
  assertEquals(limits.map((a) => [a.p_scope, a.p_limit, a.p_window_seconds]), [
    ["line_chat_handoff:client", 5, 86400], ["line_chat_handoff:all", 100, 86400],
    ["line_talk:client", 30, 3600], ["line_talk:all", 500, 86400],
  ]);
  assertEquals(limits[0].p_key, limits[2].p_key);
  assertEquals(limits[1].p_key, "all");
  assertEquals(replies, asked);
  assertEquals(notices, asking);
  assertEquals(timeouts, [10_000, 10_000, 15_000]);
  assert(prompts[0].includes("<message>\n" + blank.split("\n").slice(1, -2).join("\n") + "\n</message>"));
  assert(!prompts[0].includes("12345678") && !prompts[0].includes("お名前と電話番号"));
});

Deno.test("a handoff with both details registers first; then the sender and the staff hear once", async () => {
  for (const [status, messages, stored] of [
    [undefined, [], "insert"], ["collecting", [user("相談")], "append"], ["collecting", [pasted], "append"],
  ] as const) {
    const r = await receive({ text: filled, status, messages: [...messages], result: info });
    assertEquals(r.order, [stored, "ai", "patient", "reply", "notice"]);
    assertEquals(r.log.messages, [...messages, user(filled)]);
    assertEquals(r.log.status, "registered");
    assertEquals(r.replies, received);
    isNewPatient(r.notices);
    assertEquals([r.notices[0].name, r.notices[0].phone], ["テスト", "00000000000"]);
    assertEquals(r.timeouts, [15_000, 10_000, 10_000]);
    assert(r.prompts[0].includes("\nお名前と電話番号：" + contact + "\n</message>"));
    assertEquals(r.queries.at(-1)?.from, "chat_events");
  }
});

Deno.test("reading the talk and the name leaves time for the reply, however slow the AI is", async () => {
  const kanji = { ...info, patient_name: "見本太郎" };
  const r = await receive({ text: filled, result: kanji });
  assertEquals(r.order, ["insert", "ai", "kana", "patient", "reply", "notice"]);
  assertEquals([r.patient?.name_kanji, r.patient?.name_kana], ["見本 太郎", "ミホン タロウ"]);
  // LINE takes a reply within a minute of the message.
  assertEquals(r.timeouts, [15_000, 15_000, 10_000, 10_000]);
  const slow = await receive({
    text: filled, result: kanji,
    kanaAnswer: () => { throw new DOMException("Signal timed out.", "TimeoutError"); },
  });
  assertEquals(slow.order, r.order);
  assertEquals([slow.patient?.name_kanji, slow.patient?.name_kana], ["見本太郎", ""]);
  assertEquals(slow.replies, received);
});

Deno.test("details the AI cannot find are asked for, and the staff is pointed to the talk", async () => {
  for (const [reading, options] of [
    [["ai"], { result: { has_enough_info: false } }],
    [["ai"], { result: { ...info, patient_name: "" } }],
    [["ai"], { result: { ...info, phone: "" } }],
    [["ai"], { result: { ...info, has_enough_info: false } }],
    [["ai"], { aiAnswer: () => { throw new DOMException("Signal timed out.", "TimeoutError"); } }],
    [["ai"], { aiAnswer: () => new Response("{}", { status: 500 }) }],
    [["ai"], { aiAnswer: () => geminiAnswer("テスト 00000000000") }],
    [["ai"], { aiAnswer: () => geminiAnswer("null") }],
    [[], { aiLimited: true }],
    [[], { noApiKey: true }],
  ] as [string[], Parameters<typeof receive>[0]][]) {
    for (const status of [undefined, "collecting"]) {
      const r = await receive({ ...options, text: filled, status });
      assertEquals(r.order, [status ? "append" : "insert", ...reading, "reply", "notice"]);
      assertEquals([r.log.status, r.log.messages], ["collecting", [user(filled)]]);
      assertEquals(r.replies, asked);
      assertEquals(r.notices, seeTalk);
      assertEquals(r.patient, undefined);
    }
  }
});

Deno.test("details that were found but not registered here are confirmed, and the staff is pointed to the talk", async () => {
  // Another message registers the same person at this moment.
  for (const movedOn of ["registering", "registered"]) {
    for (const status of [undefined, "collecting"]) {
      const r = await receive({ text: filled, status, movedOn, result: info });
      assertEquals(r.order, [status ? "append" : "insert", "ai", "reply", "notice"]);
      assertEquals([r.log.status, r.replies, r.notices], [movedOn, received, seeTalk]);
    }
  }
  // The CRM does not take the patient: collection stays open and nothing is linked.
  const r = await receive({ text: filled, result: info, failedPatient: true });
  assertEquals(r.order, ["insert", "ai", "patient", "reply", "notice"]);
  assertEquals([r.log.status, r.replies, r.notices], ["collecting", received, seeTalk]);
  assert(!r.queries.some((q) => q.from === "chat_events"));
});

Deno.test("a number sent before the handoff counts: nobody is asked again before the AI has looked", async () => {
  const before = { status: "collecting", messages: [user(contact)] };
  const both = await receive({ ...before, result: info });
  assertEquals(both.order, ["append", "ai", "patient", "reply", "notice"]);
  assertEquals(both.replies, received);
  isNewPatient(both.notices);
  const numberOnly = await receive({ ...before, result: { ...info, patient_name: "" } });
  assertEquals(numberOnly.order, ["append", "ai", "reply", "notice"]);
  assertEquals([numberOnly.replies, numberOnly.notices], [asked, seeTalk]);
});

Deno.test("a number in a form only the AI can read is asked for once more, but still registers the patient", async () => {
  for (const number of ["000\n0000\n0000", "〇〇〇の〇〇〇〇の〇〇〇〇"]) {
    const r = await receive({ text: blank + "テスト\n" + number, result: info });
    assertEquals(r.order, ["insert", "reply", "notice", "ai", "patient", "notice"]);
    assertEquals([r.replies, r.log.status], [asked, "registered"]);
    assertEquals(r.notices.map(({ type }) => type), ["chat_handoff", "new_patient"]);
  }
});

Deno.test("details sent after the handoff register the patient and are confirmed", async () => {
  const before = { status: "collecting", messages: [user(blank)] };
  const both = await receive({ ...before, text: contact, result: info });
  assertEquals(both.order, ["append", "ai", "patient", "reply", "notice"]);
  assertEquals(both.replies, received);
  isNewPatient(both.notices);
  // A number without a name is enough for a call: the staff is pointed to the talk.
  const number = await receive({ ...before, text: "00000000000" });
  assertEquals(number.order, ["append", "ai", "reply", "notice"]);
  assertEquals([number.log.status, number.replies, number.notices], ["collecting", received, seeTalk]);
  // Anything else adds nothing that the staff has not heard of, so stay quiet.
  for (const messages of [[user(blank)], [user(blank), user("00000000000")]]) {
    for (const text of ["テスト", "追加です"]) {
      const r = await receive({ ...before, messages, text });
      assertEquals([r.order, r.log.status], [["append", "ai"], "collecting"]);
    }
  }
  const noToken = await receive({ ...before, text: contact, result: info, noReplyToken: true });
  assertEquals(noToken.order, ["append", "ai", "patient", "notice"]);
});

Deno.test("details sent after the handoff are never met with silence when something fails", async () => {
  const before = { status: "collecting", messages: [user(blank)], text: contact };
  for (const [steps, options] of [
    [["ai"], { aiAnswer: () => { throw new DOMException("Signal timed out.", "TimeoutError"); } }],
    [["ai"], { aiAnswer: () => new Response("{}", { status: 503 }) }],
    [["ai"], { aiAnswer: () => geminiAnswer(contact) }],
    [["ai"], { aiAnswer: () => geminiAnswer("null") }],
    [[], { aiLimited: true }],
    [[], { noApiKey: true }],
    [[], { failedAppend: true }],
    [["ai"], { result: info, failedClaim: true }],
    [["ai", "patient"], { result: info, failedPatient: true }],
  ] as [string[], Parameters<typeof receive>[0]][]) {
    // Sent twice, the second one may be the one that fails to register.
    for (const messages of [before.messages, [...before.messages, user(contact)]]) {
      const r = await receive({ ...before, messages, ...options });
      assertEquals(r.order, ["append", ...steps, "reply", "notice"]);
      assertEquals([r.log.status, r.replies, r.notices], ["collecting", received, seeTalk]);
    }
  }
  // The name may follow the number in a message of its own.
  const apart = await receive({
    ...before, messages: [user(blank), user("00000000000")], text: "テスト", aiLimited: true,
  });
  assertEquals([apart.order, apart.notices], [["append", "reply", "notice"], seeTalk]);
  const limited = await receive({ ...before, aiLimited: true, limited: true });
  assertEquals([limited.order, limited.replies], [["append", "reply"], received]);
  // Another message from the same person registers at this moment and answers for itself.
  for (const movedOn of ["registering", "registered"]) {
    const r = await receive({ ...before, result: info, movedOn });
    assertEquals([r.order, r.log.status], [["append", "ai"], movedOn]);
  }
  // Nothing to register without a number; and a talk without a handoff stays as it was.
  for (const other of [{ text: "テスト" }, { messages: [user("相談")] }]) {
    for (const failure of [{ aiLimited: true }, { failedAppend: true }]) {
      assertEquals((await receive({ ...before, ...other, ...failure })).order, ["append"]);
    }
  }
});

Deno.test("collecting and fallback-only logs get just one handoff reply, never a second card", async () => {
  for (const first of [user("相談"), pasted]) {
    const r = await receive({ status: "collecting", messages: [first] });
    assertEquals(r.order, ["append", "reply", "notice", "ai"]);
    assertEquals(r.log.messages, [first, user(blank)]);
    assertEquals([r.replies, r.notices], [asked, asking]);
    assert(!r.prompts[0].includes("申請"));
  }
});

Deno.test("the same text again suppresses only the notice; more in it reaches the staff", async () => {
  const other = user(blank.replace("12345678", "AAAABBBB"));
  const again = await receive({ status: "collecting", messages: [user(blank), other] });
  assertEquals(again.order, ["append", "reply", "ai"]);
  assertEquals(again.log.messages.length, 3);
  const unread = await receive({ status: "collecting", messages: [user(filled)], text: filled });
  assertEquals([unread.order, unread.replies], [["append", "ai", "reply"], asked]);
  const fresh = await receive({ status: "collecting", messages: [other] });
  assertEquals(fresh.notices, asking);
  // Sent once without the details and once with them, under the same receipt number.
  const added = await receive({ status: "collecting", messages: [user(blank)], text: filled });
  assertEquals([added.order, added.notices], [["append", "ai", "reply", "notice"], seeTalk]);
  const complete = await receive({
    status: "collecting", messages: [user(blank)], text: filled, result: info,
  });
  assertEquals(complete.order, ["append", "ai", "patient", "reply", "notice"]);
  isNewPatient(complete.notices);
});

Deno.test("two deliveries at once: the second joins the log the first one opened and stays quiet", async () => {
  const second = await receive({ openedMeanwhile: [user(blank)] });
  assertEquals(second.order, ["append", "reply", "ai"]);
  assertEquals(second.log.messages, [user(blank), user(blank)]);
  const joined = await receive({ openedMeanwhile: [user(contact)], result: info });
  assertEquals(joined.order, ["append", "ai", "patient", "reply", "notice"]);
  assertEquals(joined.log.messages, [user(contact), user(blank)]);
  assertEquals(joined.patient?.injury_part, "首・肩、腰・背中");
});

Deno.test("a first-time sender's answers survive reads that fail and a log that moves on at once", async () => {
  for (const failedReads of [1, 2]) {
    const r = await receive({ failedReads });
    assertEquals(r.order, ["insert", "reply", "notice", "ai"]);
    assertEquals(r.log.messages, [user(blank)]);
    assertEquals(r.errors, Array(failedReads).fill("handoff_log_read"));
  }
  for (const [status, read] of [["collecting", ["ai"]], ["registered", []], ["registering", []]] as const) {
    const r = await receive({ failedReads: 1, status });
    assertEquals(r.order, ["append", "reply", "notice", ...read]);
    assertEquals(r.log.messages.map((line) => line.text), [blank]);
  }
  for (const movedOn of ["registering", "registered"]) {
    const r = await receive({ movedOn });
    assertEquals(r.order, ["insert", "reply", "notice", "ai"]);
    assertEquals([r.log.status, r.log.messages], [movedOn, [user(blank)]]);
  }
});

Deno.test("registered users are not asked again; the original follow-up stays", async () => {
  for (const text of [blank, filled]) {
    const r = await receive({ status: "registered", text });
    assertEquals(r.order, ["append", "reply", "notice"]);
    assertEquals([r.replies, r.notices], [received, inCrm]);
    assertEquals(r.log.messages, [{ ...user(text), patient_id: "p-old", event_id: "event-1" }]);
    assertEquals(r.queries.at(-1)?.rpc, "record_line_followup");
    assertEquals(r.queries.at(-1)?.args, {
      p_patient_id: "p-old", p_event_id: "event-1", p_note: "\n【LINE追加メッセージ 12/23 10:00】" + text,
    });
  }
});

Deno.test("a handoff during a registration, or after one got stuck, is stored and reported", async () => {
  const before = [user(contact)];
  const r = await receive({ status: "registering", messages: before });
  assertEquals(r.order, ["append", "reply", "notice"]);
  assertEquals([r.replies, r.notices], [received, seeTalk]);
  assertEquals(r.log, { id: "log", status: "registering", patient_id: null, messages: [...before, user(blank)] });
});

Deno.test("over the limit only the notice is dropped; a broken counter drops nothing", async () => {
  for (const [status, stored] of [[undefined, "insert"], ["collecting", "append"], ["registered", "append"]]) {
    for (const text of [blank, filled]) {
      const read = status === "registered" ? [] : ["ai"];
      const order = (notices: string[]) =>
        text === blank || !read.length
          ? [stored, "reply", ...notices, ...read]
          : [stored, ...read, "reply", ...notices];
      const limited = await receive({ status, text, limited: true });
      assertEquals(limited.order, order([]));
      assertEquals(limited.log.messages.at(-1)?.text, text);
      const broken = await receive({ status, text, brokenCounter: true });
      assertEquals(broken.order, order(["notice"]));
    }
  }
});

Deno.test("a reply or notice that fails cannot undo what was stored, and leaves a trace", async () => {
  for (const [text, order] of [
    [blank, ["insert", "reply", "notice", "ai"]], [filled, ["insert", "ai", "reply", "notice"]],
  ] as [string, string[]][]) {
    const offline = await receive({ text, failedReply: true });
    assertEquals(offline.order, order);
    assertEquals(offline.log.messages, [user(text)]);
    const missing = await receive({ text, noReplyToken: true });
    assertEquals(missing.order, order.filter((step) => step !== "reply"));
    assertEquals(missing.errors, []);
    for (const noticeAnswer of [
      () => { throw new DOMException("Signal timed out.", "TimeoutError"); },
      () => new Response("{}", { status: 500 }),
      () => Response.json({ success: false, error: "Unauthorized" }),
      () => Response.json({}),
      () => new Response("<html>ログインしてください</html>"),
    ]) {
      const r = await receive({ text, noticeAnswer });
      assertEquals(r.order, order);
      assertEquals(r.errors.at(-1), "handoff_notice");
    }
    assertEquals((await receive({ text })).errors, []);
  }
  // The patient is registered before anyone is told.
  const registered = await receive({ text: filled, result: info, failedReply: true });
  assertEquals([registered.order, registered.log.status], [["insert", "ai", "patient", "reply", "notice"], "registered"]);
  // Mostly the only e-mail: a lost one leaves a trace, too. Ordinary talks stay as they were.
  const noticeAnswer = () => Response.json({ success: false });
  const lost = await receive({ text: filled, result: info, noticeAnswer });
  assertEquals([lost.order, lost.log.status], [registered.order, "registered"]);
  assert(lost.errors.includes("handoff_notice"));
  assertEquals((await receive({ text: contact, result: info, noticeAnswer })).errors, []);
});

Deno.test("when the text cannot be stored, the sender and the staff are still told", async () => {
  for (const [status, replies, notices] of [
    ["collecting", asked, seeTalk], ["registered", received, inCrm], ["registering", received, seeTalk],
  ] as const) {
    for (const text of [blank, filled]) {
      const r = await receive({ status, text, failedAppend: true });
      assertEquals(r.order, ["append", "reply", "notice"]);
      assertEquals([r.replies, r.notices], [replies, notices]);
      const repeated = await receive({ status, text, failedAppend: true, messages: [user(text)] });
      assertEquals(repeated.order, ["append", "reply"]);
    }
  }
  const r = await receive({ text: filled, noDatabase: true });
  assertEquals(r.order, ["reply", "notice"]);
  assertEquals([r.replies, r.notices], [asked, seeTalk]);
});

Deno.test("neither a name nor a phone alone can register a handoff", async () => {
  for (const result of [{ ...info, patient_name: "" }, { ...info, phone: "" }]) {
    for (const text of [blank, filled]) {
      const r = await receive({ text, result });
      assertEquals(r.patient, undefined);
      assertEquals(r.log.status, "collecting");
      assertEquals(r.notices.length, 1);
    }
  }
});

Deno.test("registration uses the last handoff, leaves parsed_data intact and survives a link failure", async () => {
  const r = await receive({
    text: "追記", status: "collecting", messages: [user(blank)], result: info,
  });
  assertEquals(r.order, ["append", "ai", "patient", "reply", "notice"]);
  assertEquals(r.log.status, "registered");
  assertEquals((r.log as { parsed_data?: unknown }).parsed_data, info);
  assertEquals(r.queries.at(-1)?.from, "chat_events");
  const row = r.patient!;
  assertEquals(row.accident_date, "2026-12-20");
  assertEquals([row.pref, row.area, row.address, row.injury_part], ["東京都", "新宿区", "東京都新宿区", "首・肩、腰・背中"]);
  assertEquals(row.notes, [
    "【LINE経由】チャットの続き（受付番号 C-12345678）", "相談内容: 通院先を探している",
    "事故状況: 追突（被害者）", "症状: 首・肩、腰・背中", "希望エリア: 東京都新宿区",
    "LINEで本人が書いた文: 追記", "備考: 補足", "LINE User ID: U-test",
  ].join("\n"));
  assertEquals(r.notices, [{
    source: "line", type: "new_patient", name: info.patient_name, phone: info.phone,
    area: "東京都新宿区", accident_date: "2026-12-20", inquiry_type: "通院先を探している",
    accident_detail: info.accident_detail, patient_id: row.id,
  }]);
});

Deno.test("what the person writes before, around or after the answers is quoted in the patient notes", async () => {
  const quoted = (r: { patient?: Record<string, unknown> }) =>
    String(r.patient?.notes).split("\n").filter((line) => line.startsWith("LINEで本人が書いた文"));
  for (const text of [filled, blank + "\n" + contact, blank.replace("お名前と電話番号：", contact)]) {
    const typed = await receive({ text, result: info });
    assertEquals(quoted(typed), ["LINEで本人が書いた文: " + contact]);
    assertEquals([typed.patient?.pref, typed.patient?.area], ["東京都", "新宿区"]);
    assert(typed.prompts[0].includes(contact));
  }
  const corrected = await receive({
    text: "テスト\n00000000000", status: "collecting", result: { ...info, accident_date: "12/19" },
    messages: [user("最初の文"), user(blank), user("事故は19日でした。\n吐き気もあります"), pasted],
  });
  assertEquals(quoted(corrected), [
    "LINEで本人が書いた文: 最初の文／事故は19日でした。／吐き気もあります／テスト／00000000000",
  ]);
  assertEquals(corrected.patient?.accident_date, "2026-12-20");
  const long = await receive({
    text: "19日でした" + "あ".repeat(494), status: "collecting", messages: [user("最初の文"), user(blank)], result: info,
  });
  assertEquals(quoted(long), [
    "LINEで本人が書いた文: （前の文はLINEのトークにあります）…19日でした" + "あ".repeat(494),
  ]);
  assertEquals(quoted(await receive({ result: info })), []);
});

Deno.test("in a long talk the AI still gets the contact line, which comes last", async () => {
  const messages = [user("長い相談です。".repeat(400)), user(blank)];
  const r = await receive({ status: "collecting", messages, text: filled, result: info });
  const [read] = r.prompts[0].split("<message>\n")[1].split("\n</message>");
  assertEquals(read.length, EXTRACTION_CHARS);
  assert(read.endsWith("\nお名前と電話番号：" + contact));
  assertEquals(r.log.status, "registered");
});

Deno.test("missing handoff fields fall back to AI results; a missing receipt skips linking", async () => {
  const r = await receive({ text: CHAT_HANDOFF_TITLE + "\nお名前と電話番号：" + contact, result: info });
  const row = r.patient!;
  assertEquals(row.accident_date, "2026-12-01");
  assertEquals([row.pref, row.area, row.address, row.injury_part], ["千葉県", "船橋市", "千葉県船橋市", "AI症状"]);
  assert(!r.queries.some((q) => q.from === "chat_events"));
});

Deno.test("a nullable AI area cannot discard a valid handoff or block registration", async () => {
  const result = JSON.parse(JSON.stringify({ ...info, preferred_area: null }));
  const r = await receive({ text: filled, result });
  assertEquals(r.log.status, "registered");
  assertEquals(r.patient?.address, "東京都新宿区");
  assertEquals(r.notices[0].area, "東京都新宿区");
});

Deno.test("a quoted title is an ordinary message, answered with the form guidance", async () => {
  const text = "「" + CHAT_HANDOFF_REQUEST + CHAT_HANDOFF_TITLE + "」と出ました";
  const r = await receive({ text });
  assertEquals(r.order, ["insert", "reply", "ai"]);
  assertEquals(r.replies, [{ replyToken: "test", messages: [FORM_GUIDANCE_FLEX] }]);
});

Deno.test("0b23496: ordinary first, ongoing and fallback-only talks retain the same patient, notice and log", async () => {
  const text = "通常の相談です";
  const previous = user("最初の文\r\n");
  const bot = { ...user("返信"), role: "assistant" };
  for (const messages of [[], [previous, bot, pasted], [pasted]]) {
    const first = !messages.length;
    const greeted = first || messages[0] === pasted;
    const r = await receive({ status: first ? undefined : "collecting", messages, text, result: info });
    assertEquals(r.order, [
      first ? "insert" : "append", ...(greeted ? ["reply"] : []), "ai", "patient", "notice",
    ]);
    assertEquals(r.replies, greeted ? [{ replyToken: "test", messages: [FORM_GUIDANCE_FLEX] }] : []);
    assertEquals(r.timeouts, []);
    assertEquals(r.log.messages, [...messages, user(text)]);
    assertEquals(r.log.status, "registered");
    assertEquals((r.log as { parsed_data?: unknown }).parsed_data, info);
    assertEquals(r.prompts.length, 1);
    const allText = greeted ? text : previous.text + "\n" + text;
    assert(r.prompts[0].includes("<message>\n" + allText + "\n</message>"));
    assert(!r.queries.some((q) => q.from === "chat_events" || q.from === "chat_sessions"));
    assertEquals(r.queries.filter((q) => q.rpc === "consume_public_entry_limit").length, 2);
    assertEquals(r.patient, {
      id: r.log.patient_id, name_kanji: "テスト", name_kana: "テスト", phone: info.phone, address: "千葉県船橋市",
      channel: "line", status: "問合せ受付", staff: "ボット", inquiry_date: "2026-12-23", inquiry_time: "10:00",
      accident_date: "2026-12-01", next_date: "2026-12-23",
      notes: "【LINE経由】\n事故状況: AI状況\n希望エリア: 千葉県船橋市\n受傷部位: AI症状\n備考: 補足\nLINE User ID: U-test",
      check_permission: false, check_clinic: false, check_contacted: false, check_sent: false,
    });
    assertEquals(r.notices, [{
      source: "line", type: "new_patient", name: info.patient_name, phone: info.phone,
      area: info.preferred_area, accident_detail: info.accident_detail, patient_id: r.log.patient_id,
    }]);
  }
});

Deno.test("0b23496: an ordinary talk that is too long still loses its newest words, and waits as long as before", async () => {
  const text = "古い文".repeat(700);
  const kanji = { ...info, patient_name: "見本太郎" };
  for (const messages of [[], [user("最初の文")]]) {
    const r = await receive({ status: messages.length ? "collecting" : undefined, messages, text, result: kanji });
    const allText = [...messages, user(text)].map((message) => message.text).join("\n");
    assert(r.prompts[0].includes("<message>\n" + allText.slice(0, EXTRACTION_CHARS) + "\n</message>"));
    assertEquals([r.order.filter((step) => step === "kana").length, r.timeouts], [1, []]);
  }
});

Deno.test("0b23496: ordinary registered follow-ups and registration in progress stay unchanged", async () => {
  const text = "追加";
  const r = await receive({ status: "registered", text });
  assertEquals(r.order, ["append"]);
  assertEquals(r.log.messages, [{ ...user(text), patient_id: "p-old", event_id: "event-1" }]);
  assertEquals(r.queries.map((q) => q.rpc ?? q.from), [
    "line_message_log", "append_to_array_column", "record_line_followup",
  ]);
  assertEquals(r.queries[2].args, {
    p_patient_id: "p-old", p_event_id: "event-1", p_note: "\n【LINE追加メッセージ 12/23 10:00】追加",
  });
  const pending = await receive({ status: "registering", text });
  assertEquals(pending.order, []);
  assertEquals(pending.log.messages, []);
  assertEquals(pending.queries.length, 1);
});
