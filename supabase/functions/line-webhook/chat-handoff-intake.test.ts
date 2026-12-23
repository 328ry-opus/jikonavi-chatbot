import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { CHAT_HANDOFF_HEADER } from "../_shared/chat-handoff.ts";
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
import { FORM_GUIDANCE_FLEX } from "./line-reply.ts";
import type { ExtractedPatientInfo, TalkLogMessage } from "./types.ts";

// Run the real handler without listening on a port or constructing a network client.
// Only replace the two remote entry-point imports; all local modules run as shipped.
const entry = new URL("./index.ts", import.meta.url);
const source = (await Deno.readTextFile(entry))
  .replace(/^import \{ (serve|createClient) \} from "https:.*";$/gm, "")
  .replace(/from "(\.[^"]+)"/g, (_, path) => 'from "' + new URL(path, entry).href + '"')
  .replace("serve(async (req)", "export default (createClient) => (async (req)");
const { default: webhook } = await import("data:application/typescript," + encodeURIComponent(source));

const handoff = [
  CHAT_HANDOFF_HEADER, "相談内容：通院先を探している", "事故の状況：追突（被害者）",
  "事故にあった日：2026年12月20日", "症状：首・肩、腰・背中", "希望エリア：東京都新宿区",
  "受付番号：C-12345678",
].join("\n");
const user = (text: string) => ({ text, role: "user", timestamp: 1 });
const pasted = { ...user("申請"), kind: "form_fallback" };
const now = "2026-12-23T01:00:00.000Z";
const info = {
  has_enough_info: true, patient_name: "テスト", phone: "00000000000",
  accident_date: "12/1", accident_detail: "AI状況", injury_parts: "AI症状",
  preferred_area: "千葉県船橋市", extra_notes: "補足",
};
const notice = {
  source: "line", type: "chat_handoff", name: "（LINEで確認中）", phone: "（LINEで確認中）",
  area: "東京都新宿区", accident_date: "2026-12-20", inquiry_type: "通院先を探している",
  accident_type: "追突（被害者）", patient_id: "",
};

async function receive(options: {
  text?: string;
  status?: string;
  messages?: TalkLogMessage[];
  limited?: boolean;
  brokenCounter?: boolean;
  // Another message from the same person opened the log just before this one did.
  openedMeanwhile?: TalkLogMessage[];
  // Another message moves the log on right after this one opened it.
  movedOn?: string;
  failedReads?: number;
  failedAppend?: boolean;
  noDatabase?: boolean;
  noReplyToken?: boolean;
  failedReply?: boolean;
  noticeAnswer?: () => Response;
  failedPatient?: boolean;
  result?: ExtractedPatientInfo;
} = {}) {
  const { text = handoff, status, messages = [], result = { has_enough_info: false } } = options;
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
    if (options.noDatabase) return { data: null, error: { message: handoff } };
    if (q.rpc === "consume_public_entry_limit") {
      const scope = (q.args as { p_scope: string }).p_scope;
      if (!scope.startsWith("line_chat_handoff:")) return { data: true };
      return options.brokenCounter ? { error: { message: handoff } } : { data: !options.limited };
    }
    if (q.rpc === "append_to_array_column") {
      order.push("append");
      if (options.failedAppend) return { error: { message: "offline" } };
      const line = (q.args as { p_value: TalkLogMessage }).p_value;
      log.messages = [...log.messages, line];
      return { data: log };
    }
    if (q.rpc === "record_line_followup") return { data: { duplicate: false } };
    if (q.from === "line_message_log") {
      if (hasOp(q, "insert")) {
        if (options.openedMeanwhile) {
          Object.assign(log, { status: "collecting", messages: options.openedMeanwhile });
          return { error: { code: "23505", message: handoff } };
        }
        order.push("insert");
        Object.assign(log, opArgs(q, "insert")![0]);
        const opened = structuredClone(log);
        if (options.movedOn) log.status = options.movedOn;
        return { data: opened };
      }
      if (hasOp(q, "update")) Object.assign(log, opArgs(q, "update")![0]);
      else if (failedReads-- > 0) return { error: { message: handoff } };
      if (hasOp(q, "select")) return { data: log.status ? structuredClone(log) : null };
    }
    if (q.from === "patients") {
      order.push("patient");
      if (options.failedPatient) return { error: { message: handoff } };
    }
    if (q.from === "chat_events") return { error: { message: handoff } };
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
        GEMINI_API_KEY: "test", GAS_NOTIFY_WEBHOOK_URL: "https://example.test/notice", GAS_WEBHOOK_SECRET: null,
      }, () =>
        withConsole((logs) =>
          withFetch((call) => {
            if (call.url.endsWith("/reply")) {
              order.push("reply");
              if (options.failedReply) throw new Error("offline");
            } else if (call.url.endsWith("/notice")) {
              order.push("notice");
              return options.noticeAnswer?.() ?? Response.json({ success: true });
            } else {
              order.push("ai");
              return geminiAnswer(JSON.stringify(result));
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
            assert(!JSON.stringify(logs).includes("新宿区"));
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

Deno.test("first handoff is stored with its log, then answered, then reported, then read", async () => {
  const { order, log, queries, replies, notices, prompts, timeouts } = await receive();
  assertEquals(order, ["insert", "reply", "notice", "ai"]);
  assertEquals(queries.filter((q) => hasOp(q, "insert")).map((q) => opArgs(q, "insert")![0]), [{
    line_user_id: "U-test", status: "collecting", messages: [user(handoff)],
  }]);
  assertEquals(log.messages, [user(handoff)]);
  assertEquals(log.status, "collecting");
  const limits = queries.filter((q) => q.rpc === "consume_public_entry_limit")
    .map((q) => q.args as Record<string, unknown>);
  assertEquals(limits.map((a) => [a.p_scope, a.p_limit, a.p_window_seconds]), [
    ["line_chat_handoff:client", 5, 86400], ["line_chat_handoff:all", 100, 86400],
    ["line_talk:client", 30, 3600], ["line_talk:all", 500, 86400],
  ]);
  assertEquals(limits[0].p_key, limits[2].p_key);
  assertEquals(limits[1].p_key, "all");
  assertEquals(replies.length, 1);
  assertEquals(replies[0].messages.length, 1);
  const card = replies[0].messages[0];
  assertEquals(card.type, "flex");
  assertEquals(card.altText, "事故なび｜チャットの内容を受け取りました");
  assertEquals(card.contents.body.contents.map((line: { text: string }) => line.text), [
    "チャットの内容を受け取りました",
    "担当者がこのトークで返信します。相談フォームに入力する必要はありません。",
    "通院先をご紹介するときに、お名前とお電話番号をお聞きします。",
  ]);
  assertEquals(card.contents.body.contents[0].weight, "bold");
  assertEquals(card.contents.body.contents[2].size, "xs");
  assertEquals(card.contents.footer.contents.map((b: { action: unknown }) => b.action), [
    { type: "uri", label: "電話で相談（24時間・無料）", uri: "tel:0120911427" },
  ]);
  assertEquals(notices, [notice]);
  assertEquals(timeouts, [10_000]);
  assert(prompts[0].includes("<message>\n" + handoff.split("\n").slice(1, -1).join("\n") + "\n</message>"));
  assert(!prompts[0].includes("12345678"));
});

Deno.test("collecting and fallback-only logs get just one handoff reply, never a second card", async () => {
  for (const first of [user("相談"), pasted]) {
    const r = await receive({ status: "collecting", messages: [first] });
    assertEquals(r.order, ["append", "reply", "notice", "ai"]);
    assertEquals(r.log.messages, [first, user(handoff)]);
    assertEquals(r.replies[0].messages[0].altText, "事故なび｜チャットの内容を受け取りました");
    assertEquals(r.notices, [notice]);
    assert(!r.prompts[0].includes("申請"));
  }
});

Deno.test("a repeated receipt anywhere in this user's log suppresses only the notice", async () => {
  const other = user(handoff.replace("12345678", "AAAABBBB"));
  const r = await receive({ status: "collecting", messages: [user(handoff), other] });
  assertEquals(r.order, ["append", "reply", "ai"]);
  assertEquals(r.log.messages.length, 3);
  const fresh = await receive({ status: "collecting", messages: [other] });
  assertEquals(fresh.notices.length, 1);
  const broken = user(handoff.replace("12345678", "?"));
  const unnumbered = await receive({ status: "collecting", messages: [broken], text: broken.text });
  assertEquals(unnumbered.notices.length, 1);
});

Deno.test("two deliveries at once: the second joins the log the first one opened and stays quiet", async () => {
  const second = await receive({ openedMeanwhile: [user(handoff)] });
  assertEquals(second.order, ["append", "reply", "ai"]);
  assertEquals(second.log.messages, [user(handoff), user(handoff)]);
  const contact = user("テスト 00000000000");
  const joined = await receive({ openedMeanwhile: [contact], result: info });
  assertEquals(joined.order, ["append", "reply", "notice", "ai", "patient", "notice"]);
  assertEquals(joined.log.messages, [contact, user(handoff)]);
  assertEquals(joined.patient?.injury_part, "首・肩、腰・背中");
});

Deno.test("a first-time sender's answers survive reads that fail and a log that moves on at once", async () => {
  for (const failedReads of [1, 2]) {
    const r = await receive({ failedReads });
    assertEquals(r.order, ["insert", "reply", "notice", "ai"]);
    assertEquals(r.log.messages, [user(handoff)]);
    assertEquals(r.errors, Array(failedReads).fill("handoff_log_read"));
  }
  for (const [status, read] of [["collecting", ["ai"]], ["registered", []], ["registering", []]] as const) {
    const r = await receive({ failedReads: 1, status });
    assertEquals(r.order, ["append", "reply", "notice", ...read]);
    assertEquals(r.log.messages.map((line) => line.text), [handoff]);
  }
  for (const movedOn of ["registering", "registered"]) {
    const r = await receive({ movedOn });
    assertEquals(r.order, ["insert", "reply", "notice", "ai"]);
    assertEquals([r.log.status, r.log.messages], [movedOn, [user(handoff)]]);
  }
});

Deno.test("registered users get the short card, a notice and the original follow-up", async () => {
  const r = await receive({ status: "registered" });
  assertEquals(r.order, ["append", "reply", "notice"]);
  assertEquals(r.replies[0].messages[0].contents.body.contents.length, 2);
  assertEquals(r.notices, [{ ...notice, name: "（CRMに登録済み）", phone: "（CRMに登録済み）" }]);
  assertEquals(r.log.messages, [{ ...user(handoff), patient_id: "p-old", event_id: "event-1" }]);
  assertEquals(r.queries.at(-1)?.rpc, "record_line_followup");
  assertEquals(r.queries.at(-1)?.args, {
    p_patient_id: "p-old", p_event_id: "event-1", p_note: "\n【LINE追加メッセージ 12/23 10:00】" + handoff,
  });
});

Deno.test("a handoff during a registration, or after one got stuck, is stored and reported", async () => {
  const before = [user("テスト 00000000000")];
  const r = await receive({ status: "registering", messages: before });
  assertEquals(r.order, ["append", "reply", "notice"]);
  assertEquals(r.log, { id: "log", status: "registering", patient_id: null, messages: [...before, user(handoff)] });
});

Deno.test("over the limit only the notice is dropped; a broken counter drops nothing", async () => {
  for (const [status, stored] of [[undefined, "insert"], ["collecting", "append"], ["registered", "append"]]) {
    const read = status === "registered" ? [] : ["ai"];
    const limited = await receive({ status, limited: true });
    assertEquals(limited.order, [stored, "reply", ...read]);
    assertEquals(limited.log.messages.at(-1)?.text, handoff);
    const broken = await receive({ status, brokenCounter: true });
    assertEquals(broken.order, [stored, "reply", "notice", ...read]);
  }
});

Deno.test("a reply or notice that fails cannot undo what was stored, and leaves a trace", async () => {
  const offline = await receive({ failedReply: true });
  assertEquals(offline.order, ["insert", "reply", "notice", "ai"]);
  assertEquals(offline.log.messages, [user(handoff)]);
  const missing = await receive({ noReplyToken: true });
  assertEquals(missing.order, ["insert", "notice", "ai"]);
  assertEquals(missing.errors, []);
  for (const noticeAnswer of [
    () => { throw new DOMException("Signal timed out.", "TimeoutError"); },
    () => new Response("{}", { status: 500 }),
    () => Response.json({ success: false, error: "Unauthorized" }),
    () => Response.json({}),
    () => new Response("<html>ログインしてください</html>"),
  ]) {
    const r = await receive({ noticeAnswer });
    assertEquals(r.order, ["insert", "reply", "notice", "ai"]);
    assertEquals(r.errors.at(-1), "handoff_notice");
  }
  assertEquals((await receive()).errors, []);
});

Deno.test("when the text cannot be stored, the sender and the staff are still told", async () => {
  for (const status of ["collecting", "registered", "registering"]) {
    const r = await receive({ status, failedAppend: true });
    assertEquals(r.order, ["append", "reply", "notice"]);
    const repeated = await receive({ status, failedAppend: true, messages: [user(handoff)] });
    assertEquals(repeated.order, ["append", "reply"]);
  }
  const r = await receive({ noDatabase: true });
  assertEquals(r.order, ["reply", "notice"]);
  assertEquals(r.notices, [notice]);
});

Deno.test("neither a name nor a phone alone can register a handoff", async () => {
  for (const result of [{ ...info, patient_name: "" }, { ...info, phone: "" }]) {
    const r = await receive({ result });
    assertEquals(r.patient, undefined);
    assertEquals(r.log.status, "collecting");
    assertEquals(r.notices.length, 1);
  }
});

Deno.test("registration uses the last handoff, leaves parsed_data intact and survives a link failure", async () => {
  const r = await receive({
    text: "追記", status: "collecting", messages: [user(handoff)], result: info,
  });
  assertEquals(r.order, ["append", "ai", "patient", "notice"]);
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
  const typed = await receive({ text: handoff + " テスト 00000000000", result: info });
  assertEquals(quoted(typed), ["LINEで本人が書いた文: テスト 00000000000"]);
  assertEquals([typed.patient?.pref, typed.patient?.area], ["東京都", "新宿区"]);
  assert(typed.prompts[0].includes("テスト 00000000000"));
  const corrected = await receive({
    text: "テスト\n00000000000", status: "collecting", result: { ...info, accident_date: "12/19" },
    messages: [user("最初の文"), user(handoff), user("事故は19日でした。\n吐き気もあります"), pasted],
  });
  assertEquals(quoted(corrected), [
    "LINEで本人が書いた文: 最初の文／事故は19日でした。／吐き気もあります／テスト／00000000000",
  ]);
  assertEquals(corrected.patient?.accident_date, "2026-12-20");
  const long = await receive({
    text: "19日でした" + "あ".repeat(494), status: "collecting", messages: [user("最初の文"), user(handoff)], result: info,
  });
  assertEquals(quoted(long), [
    "LINEで本人が書いた文: （前の文はLINEのトークにあります）…19日でした" + "あ".repeat(494),
  ]);
  assertEquals(quoted(await receive({ result: info })), []);
});

Deno.test("missing handoff fields fall back to AI results; a missing receipt skips linking", async () => {
  const r = await receive({ text: CHAT_HANDOFF_HEADER, result: info });
  const row = r.patient!;
  assertEquals(row.accident_date, "2026-12-01");
  assertEquals([row.pref, row.area, row.address, row.injury_part], ["千葉県", "船橋市", "千葉県船橋市", "AI症状"]);
  assert(!r.queries.some((q) => q.from === "chat_events"));
});

Deno.test("a nullable AI area cannot discard a valid handoff or block registration", async () => {
  const result = JSON.parse(JSON.stringify({ ...info, preferred_area: null }));
  const r = await receive({ result });
  assertEquals(r.log.status, "registered");
  assertEquals(r.patient?.address, "東京都新宿区");
  assertEquals(r.notices[1].area, "東京都新宿区");
});

Deno.test("a failed patient insert keeps collection open and does not link or log the answers", async () => {
  const r = await receive({ result: info, failedPatient: true });
  assertEquals(r.log.status, "collecting");
  assertEquals(r.notices.length, 1);
  assert(!r.queries.some((q) => q.from === "chat_events"));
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
