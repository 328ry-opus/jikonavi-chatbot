import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import {
  CHAT_HANDOFF_CONTACT,
  CHAT_HANDOFF_FIELDS,
  CHAT_HANDOFF_REQUEST,
  CHAT_HANDOFF_TITLE,
  parseChatHandoff,
} from "../supabase/functions/_shared/chat-handoff.ts";

const source = await readFile(new URL("../widget.js", import.meta.url), "utf8");
const makeText = source.match(/  function lineContinueText\(answers, sessionId\) \{[\s\S]*?\n  \}/u)[0];
const lineContinueText = vm.runInNewContext("(" + makeText + ")");
const session = "1a2b3c4d-0000-4000-8000-000000000000";
const answers = {
  inquiry_type: "通院先を探している",
  accident_situation: "追突（被害者）",
  accident_date: "2026-12-20",
  symptoms: "首・肩、腰・背中",
  pref: "東京都",
  area: "新宿区",
};
const contact = { name: "TEST_ONLY", phone: "00000000000", contact_time: "午前" };
const expected = [
  "【最後にお名前と電話番号を書いて送信してください】事故なびのチャットの続き",
  "相談内容：通院先を探している",
  "事故の状況：追突（被害者）",
  "事故にあった日：2026年12月20日",
  "症状：首・肩、腰・背中",
  "希望エリア：東京都新宿区",
  "受付番号：C-1A2B3C4D",
  "お名前と電話番号：",
];

test("the widget and LINE reader agree on every label, the exact message and its answers", () => {
  const text = lineContinueText(Object.freeze({ ...answers, ...contact }), session);
  assert.equal(text, expected.join("\n"));
  assert.equal(expected[0], CHAT_HANDOFF_REQUEST + CHAT_HANDOFF_TITLE);
  assert.deepEqual(expected.slice(1).map((line) => line.split("：")[0]), [
    ...Object.values(CHAT_HANDOFF_FIELDS), CHAT_HANDOFF_CONTACT,
  ]);
  assert.deepEqual(parseChatHandoff(text), { receipt: "C-1A2B3C4D", ...answers, extra: "" });
});

test("a name and phone number typed on the blank last line stay out of the answers", () => {
  const text = lineContinueText(answers, session) + contact.name + contact.phone;
  assert.deepEqual(parseChatHandoff(text), {
    receipt: "C-1A2B3C4D", ...answers, extra: contact.name + contact.phone,
  });
});

test("a clinic inquiry with its own colon and a single-digit month/day round trips", () => {
  const input = { ...answers, inquiry_type: "この院を希望：見本整骨院", accident_date: "2026-01-02" };
  const text = lineContinueText(input, session);
  assert.match(text, /事故にあった日：2026年1月2日/u);
  assert.deepEqual(parseChatHandoff(text), { receipt: "C-1A2B3C4D", ...input, extra: "" });
});

test("contact fields typed into the form, empty answers and a malformed date never reach the text", () => {
  const input = { ...contact, area: " \t ", inquiry_type: "\n", accident_date: "2026-1-2" };
  assert.equal(lineContinueText(input, session), [expected[0], ...expected.slice(-2)].join("\n"));
});

test("untrusted line breaks and controls are collapsed and long fields stay encodable", () => {
  const text = lineContinueText({
    ...answers, area: " 新宿\r\n\t区\x00駅\u2028付近 ", inquiry_type: "院".repeat(70),
    accident_situation: "あ".repeat(59) + "🚗🚗", symptoms: "痛".repeat(121),
  }, session);
  const parsed = parseChatHandoff(decodeURIComponent(encodeURIComponent(text)));
  assert.equal(parsed.area, "新宿 区 駅 付近");
  assert.equal(parsed.inquiry_type, "院".repeat(60));
  assert.equal(parsed.accident_situation, "あ".repeat(59) + "🚗");
  assert.equal(parsed.symptoms, "痛".repeat(120));
  const longArea = lineContinueText({ ...answers, area: "区".repeat(80) }, session);
  assert.equal(parseChatHandoff(longArea).area, "区".repeat(57));
});

test("a receipt requires exactly eight initial hex digits", () => {
  for (const id of [undefined, null, "", "1234567", "1234567g-0000", "-12345678"]) {
    assert.equal(lineContinueText(answers, id), "");
  }
});

const render = source.match(/  function renderLineOption\(option\) \{[\s\S]*?\n  \}/u)[0];
const lineId = source.match(/lineId: '([^']+)'/u)[1];
// The button is stopped, so no scenario holds this text now. The widget code stays, and is checked with the text that was live.
const option = {
  lead: "LINEで相談したい方は",
  label: "LINEで続ける",
  note: "ここまでの答えは引き継がれます。\nお名前と電話番号は、LINEに書いて送ってください。",
  after_note: "LINEが開いたら、メッセージの最後に\nお名前と電話番号を書いて送信してください。\n担当者からご連絡します。",
  after_label: "もう一度LINEを開く",
};

function mount(userAgent, sessionId = session, options = option, dataLayer) {
  const state = Object.freeze({
    formData: Object.freeze({ ...answers, ...contact }), sessionId, abVariant: "b",
    nodeHistory: Object.freeze(["root", "step3_contact"]), currentNodeId: "step3_contact",
  });
  const events = [];
  const window = { dataLayer };
  const document = { createElement(tag) {
    return {
      tag, children: [],
      scrollIntoView() {},
      append(...items) { items.forEach((item) => this.appendChild(item)); },
      appendChild(item) {
        if (this.children.length) this.children.at(-1).nextElementSibling = item;
        this.children.push(item);
      },
      addEventListener(type, fn) { this[type] = fn; },
    };
  } };
  const create = vm.runInNewContext("(" + render + ")", {
    CONFIG: { lineId }, navigator: { userAgent }, state, document, window, lineContinueText,
    trackEvent: (...args) => events.push(args), scrollToBottom() {},
  });
  return { box: create(options), events, window };
}

test("only supported mobile agents with an option and receipt see a native, fixed LINE link", () => {
  assert.doesNotMatch(render, /preventDefault|window\.open|innerHTML/u);
  assert.equal(mount("Macintosh").box, null);
  assert.equal(mount("Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36").box, null);
  assert.equal(mount("iPhone", "invalid").box, null);
  assert.equal(mount("iPhone", session, null).box, null);
  for (const ua of ["iPhone", "iPod"]) {
    const { box, events, window } = mount(ua, session, { ...option, lineId: "ignored", href: "ignored" });
    const [lead, btn, note] = box.children;
    assert.equal(lead.textContent, option.lead);
    assert.equal(btn.tag, "a");
    assert.equal(btn.target, "_blank");
    assert.equal(btn.rel, "noopener");
    assert.equal(btn.href, "https://line.me/R/oaMessage/%40627xhuvy/?" + encodeURIComponent(expected.join("\n")));
    assert.equal(btn.textContent, option.label);
    assert.equal(note.textContent, option.note);
    assert.deepEqual(events, []);
    btn.click();
    assert.deepEqual(events, [["navigate", "line_continue"]]);
    assert.deepEqual(structuredClone(window.dataLayer), [{ event: "jn_chat_line_continue", jn_variant: "b" }]);
    assert.equal(btn.textContent, option.after_label);
    assert.equal(note.textContent, option.after_note);
    assert.equal(box.children.length, 3);
  }
});

test("optional second paragraph appears once even if analytics fails or the link is retried", () => {
  const { box } = mount("iPhone", session, { ...option, friend_note: "<b>TEST</b>" }, Object.freeze([]));
  box.children[1].click();
  box.children[1].click();
  assert.equal(box.children[2].textContent, option.after_note);
  assert.equal(box.children.length, 4);
  assert.equal(box.children[3].textContent, "<b>TEST</b>");
});
