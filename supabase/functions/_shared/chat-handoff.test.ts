import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CHAT_HANDOFF_CONTACT,
  CHAT_HANDOFF_FIELDS,
  CHAT_HANDOFF_REQUEST as request,
  CHAT_HANDOFF_TITLE as title,
  EXTRACTION_CHARS,
  extractionText,
  handoffArea,
  isChatHandoff,
  latestChatHandoff,
  mayHoldPhone,
  parseChatHandoff,
} from "./chat-handoff.ts";
import { withClock } from "./test-support.ts";
import { FORM_FALLBACK_KIND } from "../line-webhook/talk-log.ts";
import type { TalkLogMessage } from "../line-webhook/types.ts";

const empty = {
  receipt: "", inquiry_type: "", accident_situation: "", accident_date: "",
  symptoms: "", pref: "", area: "", extra: "",
};
const message = (text: string, role = "user", kind?: string) => ({ text, role, kind, timestamp: 1 });
const header = request + title;
const prepared = [
  header, "相談内容：通院先を探している", "事故の状況：追突（被害者）", "事故にあった日：2026年12月20日",
  "症状：首・肩、腰・背中", "希望エリア：東京都新宿区", "受付番号：C-12345678", "お名前と電話番号：",
];
const answers = {
  receipt: "C-12345678", inquiry_type: "通院先を探している", accident_situation: "追突（被害者）",
  accident_date: "2026-12-20", symptoms: "首・肩、腰・背中", pref: "東京都", area: "新宿区", extra: "",
};
const contact = "見本 090-0000-0000";
// The clock decides which accident dates are in the future.
const at = (iso: string, run: () => void) => withClock(iso, run);

Deno.test("the prepared text is read back completely, and a blank contact line counts as nothing", () =>
  at("2026-12-23T01:00:00Z", () => {
    const text = prepared.join("\n");
    assertEquals(isChatHandoff(text), true);
    assertEquals(parseChatHandoff(text), answers);
    assertEquals(extractionText([message(text)]), prepared.slice(1, -2).join("\n"));
    assertEquals(mayHoldPhone(extractionText([message(text)])), false);
    assertEquals(extractionText([message(text + " 　")]), prepared.slice(1, -2).join("\n"));
  }));

Deno.test("words typed around the prepared text never land in an answer and are never lost", () =>
  at("2026-12-23T01:00:00Z", () => {
    const text = prepared.join("\n");
    const rest = prepared.slice(1).join("\n");
    for (const [typed, extra] of [
      [text + contact, contact],
      [text + " " + contact, contact],
      [text + "\n" + contact, contact],
      [text + "見本\n090-0000-0000", "見本\n090-0000-0000"],
      [text + "090-0000-0000", "090-0000-0000"],
      [text.replace("お名前と電話番号：", contact), contact],
      [text.replace("\nお名前と電話番号：", contact), contact],
      [header + contact + "\n" + rest, contact],
      [header + "！\n" + rest, "！"],
      [contact + "\n" + text, contact],
      [contact + text, contact],
      [text.replace("\n症状", "\n" + contact + "\n症状"), contact],
      // Written into the request itself, or in its place.
      [text.replace(request, "【" + contact + "】"), "【" + contact + "】"],
      [text.replace("書いて送信してください】", contact + "】"), "【最後にお名前と電話番号を" + contact + "】"],
      [text.replace(request, contact + " "), contact],
    ]) {
      assertEquals(isChatHandoff(typed), true, typed);
      assertEquals(parseChatHandoff(typed), { ...answers, extra }, typed);
      const ai = extractionText([message(typed)]);
      assertEquals(
        [ai.includes(extra), ai.includes(title), ai.includes(request), ai.includes("12345678")],
        [true, false, false, false], typed,
      );
      assertEquals(mayHoldPhone(ai), extra !== "！", typed);
    }
  }));

Deno.test("a client that drops the line breaks still delivers every answer", () =>
  at("2026-12-23T01:00:00Z", () => {
    for (const gap of [" ", "　", ""]) {
      assertEquals(parseChatHandoff(prepared.join(gap)), answers);
      assertEquals(parseChatHandoff(prepared.join(gap) + " " + contact), { ...answers, extra: contact });
      const ai = extractionText([message(prepared.join(gap) + " " + contact)]);
      assertEquals([ai.includes(contact), ai.includes("追突（被害者）")], [true, true]);
      assertEquals(extractionText([message(prepared.join(gap))]).includes(CHAT_HANDOFF_CONTACT), false);
    }
  }));

Deno.test("the title needs a line of the prepared text after it, so a quotation is no handoff", () => {
  for (const text of [
    "受付番号：C-12345678", title, header, "「" + title + "」と出ました", "受付番号：C-12345678 " + header,
    title + "を送りました。相談内容は昨日のとおりです", "事故なびのチャット\n受付番号：C-12345678",
  ]) {
    assertEquals(isChatHandoff(text), false, text);
    assertEquals(extractionText([message(text)]), text);
  }
  // The request in front of the title may be deleted or reworded, and any one line is enough.
  for (const start of ["", request, "【このまま送信】", "こんにちは\r\n　", "見本"]) {
    for (const label of [...Object.values(CHAT_HANDOFF_FIELDS), CHAT_HANDOFF_CONTACT]) {
      for (const colon of ["：", ":"]) {
        assertEquals(isChatHandoff(start + title + "\n" + label + colon), true, start + label + colon);
      }
    }
  }
  assertEquals(parseChatHandoff(prepared.join("\n").replace(request, "")).extra, "");
  assertEquals(parseChatHandoff(title + "\n受付番号："), empty);
});

Deno.test("read a reordered handoff, keeping the first value and all added lines in order", () => {
  const text = [
    "こんにちは", "  " + header, " 希望エリア： 北海道 札幌市 ", "お名前と電話番号： 見本", "症状： 首 ・ 肩 ",
    "事故にあった日：2024年2月29日", "事故の状況：追突（被害者）", "症状：腰",
    "受付番号：ｃ－１２ａＢ３４ｃＤ", "相談内容：この院を希望：見本整骨院", "", "補足です",
  ].join("\r\n");
  assertEquals(parseChatHandoff(text), {
    receipt: "C-12AB34CD", inquiry_type: "この院を希望：見本整骨院",
    accident_situation: "追突（被害者）", accident_date: "2024-02-29",
    symptoms: "首 ・ 肩", pref: "北海道", area: "札幌市", extra: "こんにちは\n見本\n症状：腰\n補足です",
  });
});

Deno.test("omitted fields, unknown prefectures, empty values and oversized values", () => {
  const long = "🚗".repeat(200);
  const text = [
    header, "希望エリア：新宿区", "相談内容：  " + long + "abc", "事故の状況：" + long,
    "症状：", "受付番号：", "受付番号：C-11111111",
  ].join("\n");
  assertEquals(parseChatHandoff(text), {
    ...empty, receipt: "C-11111111", area: "新宿区", inquiry_type: long, accident_situation: long,
    extra: long + "abc",
  });
  assertEquals(parseChatHandoff(header + "\n希望エリア：東京都" + "あ".repeat(4500)).area.length, 197);
});

Deno.test("invalid numbers and impossible accident dates stay text instead of becoming data", () =>
  at("2026-12-23T01:00:00Z", () => {
    for (const value of ["C-1234567", "C-1234567G", "12345678"]) {
      assertEquals(parseChatHandoff(header + "\n受付番号：" + value), { ...empty, extra: "受付番号：" + value });
    }
    for (const value of [
      "2025年2月29日", "2026年4月31日", "2026年13月1日", "2026年1月0日", "不明",
      "0001年1月1日", "0202年6月1日", "1999年12月31日", "2026年12月24日", "9999年12月31日",
    ]) {
      const line = "事故にあった日：" + value;
      assertEquals(parseChatHandoff(header + "\n" + line), { ...empty, extra: line });
    }
    const read = (value: string) => {
      const { accident_date, extra } = parseChatHandoff(header + "\n事故にあった日：" + value);
      return [accident_date, extra];
    };
    assertEquals(read("2000年1月1日"), ["2000-01-01", ""]);
    assertEquals(read("2026年12月23日"), ["2026-12-23", ""]);
    assertEquals(read("2026年12月20日の朝"), ["2026-12-20", "2026年12月20日の朝"]);
  }));

Deno.test("today follows the date in Japan", async () => {
  const line = header + "\n事故にあった日：2026年12月24日";
  await at("2026-12-23T14:59:00Z", () => assertEquals(parseChatHandoff(line).accident_date, ""));
  await at("2026-12-23T15:00:00Z", () => assertEquals(parseChatHandoff(line).accident_date, "2026-12-24"));
});

Deno.test("the talk only completes the area when it names the same place", () => {
  const area = (pref: string, rest: string, talk?: string) =>
    handoffArea({ ...empty, pref, area: rest }, talk).address;
  assertEquals(area("東京都", "新宿区", "千葉県船橋市"), "東京都新宿区");
  assertEquals(area("東京都", "", "東京都新宿区"), "東京都新宿区");
  assertEquals(area("東京都", "", "新宿区"), "東京都新宿区");
  assertEquals(area("東京都", "", "千葉県船橋市"), "東京都");
  assertEquals(area("", "新宿区", "東京都新宿区西新宿"), "東京都新宿区");
  assertEquals(area("", "新宿区", "千葉県船橋市"), "新宿区");
  assertEquals(area("", "", "千葉県船橋市"), "千葉県船橋市");
  assertEquals(area("", "", undefined), "");
});

Deno.test("extraction matches the original allText from 0b23496 byte for byte without a handoff", () => {
  const allText = (messages: TalkLogMessage[]) => messages.filter((m: TalkLogMessage) =>
    m.role === "user" && m.kind !== FORM_FALLBACK_KIND
  ).map((m: TalkLogMessage) => m.text).join("\n");
  const text = prepared.join("\n");
  for (const messages of [
    [], [message("")], [message("受付番号：C-01234567\r\n  相談　")],
    [message("a"), message("b", "assistant"), message(""), message("c", "user", "other")],
    [message(text, "user", "form_fallback"), message(text, "assistant"), message("a\r\nb\n")],
    [message("申請", "user", "form_fallback")], [message("「" + header + "」とは何ですか")],
    [message("お名前と電話番号：\n" + "長い文".repeat(1000)), message("追加")],
  ]) {
    assertEquals(extractionText(messages), allText(messages));
    assertEquals(latestChatHandoff(messages), null);
  }
});

Deno.test("the latest answers come with everything else the person wrote, in order", () => {
  const messages = [
    message("前の文"), message(header + "\n受付番号：C-12345678\n相談内容：相談\n手もしびれます"),
    message("こんにちは\r\n  " + header + "\r\n受付番号:C-11111111\r\n希望エリア：東京都\r\nお名前と電話番号：見本"),
    message(prepared.join("\n"), "assistant"), message("申請", "user", "form_fallback"),
    message("事故は19日でした\r\n\r\n吐き気もあります"), message("追加"),
  ];
  assertEquals(extractionText(messages), [
    "前の文", "相談内容：相談", "手もしびれます", "こんにちは", "希望エリア：東京都", "お名前と電話番号：見本",
    "事故は19日でした\r\n\r\n吐き気もあります", "追加",
  ].join("\n"));
  assertEquals(latestChatHandoff(messages), {
    ...empty, pref: "東京都", receipt: "C-11111111",
    extra: "前の文\n手もしびれます\nこんにちは\n見本\n事故は19日でした\n吐き気もあります\n追加",
  });
  for (const odd of [null, "", { text: header }]) assertEquals(latestChatHandoff(odd as never), null);
});

Deno.test("a talk that is too long for the AI loses its oldest words, not the contact line", () => {
  const typed = prepared.join("\n") + contact;
  for (const old of ["古い文です。".repeat(500), "🚗".repeat(1500), "🚗".repeat(1500) + "a"]) {
    const ai = extractionText([message(old), message(typed)]);
    assert(ai.length <= EXTRACTION_CHARS && ai.length > EXTRACTION_CHARS - 2);
    assert(ai.isWellFormed());
    assert(ai.endsWith("\nお名前と電話番号：" + contact));
    assert(ai.includes("\n相談内容：通院先を探している\n"));
  }
});

Deno.test("a phone number is noticed however it is typed, dates and times are not", () => {
  for (const text of [
    "090-0000-0000", "０９０００００００００", "090 0000 0000", "+81 90-0000-0000", "(03)0000-0000",
    "0300000000", "090.0000.0000", "０９０ー００００ー００００", "見本です\r\n携帯は090-0000-0000です",
  ]) assertEquals(mayHoldPhone(text), true, text);
  for (const text of [
    "", "見本", "2026年12月20日", "12/20 10:30", "2026年12月20日\n10時30分", "〒000-0000", "090-0000",
  ]) assertEquals(mayHoldPhone(text), false, text);
});
