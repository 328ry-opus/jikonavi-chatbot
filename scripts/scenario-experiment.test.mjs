import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../widget.js", import.meta.url), "utf8");
const load = async (file) => JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));

test("line_continue splits visitors equally and only B adds the approved LINE option", async () => {
  const id = source.match(/const EXPERIMENT = \{\s*id: '([^']+)'/u)?.[1];
  assert.equal(id, "line_continue");
  const files = [...source.matchAll(/\{ key: '([ab])', weight: ([\d.]+), file: '([^']+)' \}/gu)];
  assert.deepEqual(files.map(([, key, weight, file]) => [key, weight, file]), [
    ["a", "0.5", "scenario.json"], ["b", "0.5", "scenario_line_continue.json"],
  ]);
  const a = await load("scenario.json");
  const b = await load("scenario_line_continue.json");
  assert.deepEqual(a._meta, { experiment_id: id, variant: "a", scenario_version: "line-continue-draft" });
  assert.deepEqual(b, {
    ...a,
    _meta: { ...a._meta, variant: "b" },
    step3_contact: {
      ...a.step3_contact,
      line_option: {
        lead: "LINEで相談したい方は",
        label: "LINEで続ける",
        note: "ここまでの答えは引き継がれます。\nお名前と電話番号は、LINEに書いて送ってください。",
        after_note: "LINEが開いたら、メッセージの最後に\nお名前と電話番号を書いて送信してください。\n担当者からご連絡します。",
        after_label: "もう一度LINEを開く",
      },
    },
  });
});

test("everyone gets the privacy note on the first screens and the contact step", async () => {
  for (const file of ["scenario.json", "scenario_line_continue.json"]) {
    const s = await load(file);
    const notes = [s.root, s.clinic_entry.root, s.step3_contact].map((node) => node.privacy_note);
    for (const note of notes) {
      assert.equal(note.link_url, "https://jiko-navi.jp/policy/");
      assert.equal(note.link_label, "個人情報の取り扱い");
      assert.match(note.text, /のためにのみ使用いたします。$/u);
    }
    assert.equal(new Set(notes.map((note) => note.text)).size, 1);
  }
  // Same content as the arm that was tested; only the meta differs.
  const s = await load("scenario.json");
  const tested = await load("scenario_privacy_note.json");
  assert.deepEqual({ ...s, _meta: null }, { ...tested, _meta: null });
});

test("clinic pages get a greeting and choices with the clinic name that fit the stored inquiry type", async () => {
  for (const file of ["scenario.json", "scenario_privacy_note.json"]) {
    const { clinic_entry: entry } = await load(file);
    assert.match(entry.greeting, /^\{clinic\}への通院をお考えの方へ/u);
    assert.match(entry.greeting, /院への確認や予約を無料でお手伝いします。$/u);
    const labels = entry.root.options.map(o => o.label);
    assert.deepEqual(labels, ["この院に通いたい", "近くのほかの院も知りたい", "その他のご相談（慰謝料・診断書について）", "すぐに電話で相談したい"]);
    assert.equal(entry.root.options[0].form_value, "この院を希望：{clinic}");
    assert.equal(entry.root.options.at(-1).next, "phone");
  }
  assert.match(source, /if \(!document\.querySelector\('\.clinic-hero-contact'\)\) return null;/u);
  assert.match(source, /form_value: fillClinic\(opt\.form_value, clinic\.name, INQUIRY_TYPE_MAX\)/u);
  assert.match(source, /const INQUIRY_TYPE_MAX = 50;/u);
});

test("accident date offers one-tap choices and defaults to the local today; contact time starts at いつでもOK", async () => {
  for (const file of ["scenario.json", "scenario_privacy_note.json"]) {
    const s = await load(file);
    const date = s.step1_accident.fields.find(f => f.field === "accident_date");
    assert.deepEqual(date.quick.map(q => q.days), [0, 1, 2, undefined]);
    assert.deepEqual(date.quick.map(q => q.label), ["今日", "昨日", "一昨日（おととい）", "それより前"]);
    const time = s.step3_contact.fields.find(f => f.field === "contact_time");
    assert.equal(time.default, "いつでもOK");
    assert.ok(time.options.some(o => o.value === time.default));
  }
  assert.doesNotMatch(source, /new Date\(\)\.toISOString\(\)\.split\('T'\)\[0\]/u);
  assert.match(source, /const today = localDateString\(new Date\(\)\);/u);
  // Choosing "それより前" clears the date so the required check waits for a calendar pick.
  assert.match(source, /\} else \{\s*\/\/ Earlier date[^\n]*\n\s*input\.value = '';\s*formState\[field\.field\] = '';/u);
});

test("chat header shows the Jikonavi logo mark instead of an emoji", () => {
  assert.match(source, /const LOGO_MARK_SRC = 'data:image\/webp;base64,[A-Za-z0-9+/=]+';/u);
  assert.match(source, /<div class="jn-header-avatar"><img src="\$\{LOGO_MARK_SRC\}" alt="" width="28" height="28"><\/div>/u);
  assert.doesNotMatch(source, /🏥/u);
});

test("bot messages use the receptionist photo from the site hero as the avatar", () => {
  assert.match(source, /const OPERATOR_PHOTO_SRC = 'data:image\/png;base64,[A-Za-z0-9+/=]+';/u);
  assert.match(source, /const ICON_OPERATOR = `<img src="\$\{OPERATOR_PHOTO_SRC\}" alt="" width="32" height="32">`;/u);
  assert.match(source, /\.jn-msg-avatar img \{ width: 100%; height: 100%; object-fit: cover; display: block; \}/u);
});

test("the phone guidance matches the 24-hour line", async () => {
  for (const file of ["scenario.json", "scenario_privacy_note.json"]) {
    const scenario = await load(file);
    assert.match(scenario.phone.message, /受付時間：24時間365日（通話無料）/u);
    assert.doesNotMatch(scenario.phone.message, /9:00〜21:00/u);
  }
});
