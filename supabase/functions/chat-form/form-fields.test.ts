import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  buildPatientNotes,
  formatPhone,
  normalizeArea,
  parseAccidentDate,
  PREFECTURES,
  validatePrefecture,
} from "./form-fields.ts";

Deno.test("validatePrefecture accepts only the 47 prefecture names, exactly as written", () => {
  assertEquals(PREFECTURES.size, 47);
  assertEquals(validatePrefecture("東京都"), "東京都");
  assertEquals(validatePrefecture("北海道"), "北海道");
  assertEquals(validatePrefecture("東京"), null);
  assertEquals(validatePrefecture(" 東京都"), null);
  assertEquals(validatePrefecture(""), null);
  assertEquals(validatePrefecture(13), null);
  assertEquals(validatePrefecture(undefined), null);
  assertEquals(validatePrefecture(["東京都"]), null);
});

Deno.test("normalizeArea with a prefecture only trims the area and puts the prefecture in front", () => {
  assertEquals(normalizeArea({ area: "  渋谷 " }, "東京都"), {
    area: "渋谷",
    address: "東京都渋谷",
  });
  // No station suffix is added once the prefecture is known.
  assertEquals(normalizeArea({ area: "梅田" }, "大阪府"), {
    area: "梅田",
    address: "大阪府梅田",
  });
  assertEquals(normalizeArea({}, "東京都"), { area: "", address: "東京都" });
});

Deno.test("normalizeArea without a prefecture adds 駅 to short text that looks like a station", () => {
  assertEquals(normalizeArea({ area: "渋谷" }, null), {
    area: "渋谷駅",
    address: "渋谷駅",
  });
  assertEquals(normalizeArea({ area: " 新宿 " }, null).area, "新宿駅");
  // 15 characters is the longest text that still gets the suffix.
  assertEquals(normalizeArea({ area: "あ".repeat(15) }, null).area, "あ".repeat(15) + "駅");
  assertEquals(normalizeArea({ area: "あ".repeat(16) }, null).area, "あ".repeat(16));
});

Deno.test("normalizeArea without a prefecture leaves place names and addresses as typed", () => {
  for (
    const area of [
      "渋谷駅",
      "横浜市",
      "港区",
      "大手町",
      "白川村",
      "神奈川県",
      "大阪府",
      "東京都",
      "北海道",
      "渋谷1",
      "渋谷２",
      "本町2丁目",
    ]
  ) {
    assertEquals(normalizeArea({ area }, null), { area, address: area });
  }
  // Current behaviour: 丁 目 番 地 号 anywhere in the text count as "address-like",
  // so a station such as 目黒 is left without the suffix.
  assertEquals(normalizeArea({ area: "目黒" }, null).area, "目黒");
  assertEquals(normalizeArea({}, null), { area: "", address: "" });
  assertEquals(normalizeArea({ area: "   " }, null), { area: "", address: "" });
});

Deno.test("formatPhone hyphenates mobile, toll-free and landline numbers", () => {
  const phone = (value: string) => formatPhone({ phone: value });
  assertEquals(phone("09012345678"), "090-1234-5678");
  assertEquals(phone("080-1234-5678"), "080-1234-5678");
  assertEquals(phone("070 1234 5678"), "070-1234-5678");
  assertEquals(phone("０９０１２３４５６７８"), "090-1234-5678");
  assertEquals(phone("090‐1234―5678"), "090-1234-5678");
  assertEquals(phone("090−1234－5678"), "090-1234-5678");
  assertEquals(phone("0120123456"), "0120-123-456");
  assertEquals(phone("0312345678"), "03-1234-5678");
  assertEquals(phone("0612345678"), "06-1234-5678");
  assertEquals(phone("0451234567"), "045-123-4567");
  assertEquals(phone("0112345678"), "011-234-5678");
});

Deno.test("formatPhone returns anything else with only spaces and hyphens removed", () => {
  const phone = (value: string) => formatPhone({ phone: value });
  assertEquals(phone("12345"), "12345");
  assertEquals(phone("+81 90-1234-5678"), "+819012345678");
  assertEquals(phone(""), "");
  assertEquals(formatPhone({}), "");
  // The long vowel mark is not one of the removed hyphens.
  assertEquals(phone("090ー1234ー5678"), "090ー1234ー5678");
});

Deno.test("formatPhone: 050 numbers stay unhyphenated and 0800 is split like a mobile number", () => {
  // Current behaviour of this endpoint. _shared/phone-utils.ts hyphenates 050
  // numbers (and splits 0800 the same way as here); the two formatters are kept
  // apart on purpose.
  assertEquals(formatPhone({ phone: "05012345678" }), "05012345678");
  assertEquals(formatPhone({ phone: "08001234567" }), "080-0123-4567");
});

Deno.test("parseAccidentDate keeps YYYY-MM-DD dates and moves anything else to a note", () => {
  assertEquals(parseAccidentDate({ accident_date: "2026-12-01" }), {
    rawAccidentDate: "2026-12-01",
    accidentDate: "2026-12-01",
    accidentDateNote: "",
  });
  assertEquals(parseAccidentDate({ accident_date: " 2026-12-01 " }).accidentDate, "2026-12-01");
  assertEquals(parseAccidentDate({ accident_date: "2026/12/01" }), {
    rawAccidentDate: "2026/12/01",
    accidentDate: null,
    accidentDateNote: "事故日(入力原文): 2026/12/01",
  });
  assertEquals(parseAccidentDate({ accident_date: "先週の金曜日" }), {
    rawAccidentDate: "先週の金曜日",
    accidentDate: null,
    accidentDateNote: "事故日(入力原文): 先週の金曜日",
  });
  assertEquals(parseAccidentDate({ accident_date: "2026-13-01" }).accidentDate, null);
  assertEquals(parseAccidentDate({ accident_date: "2026-02-32" }).accidentDate, null);
  assertEquals(parseAccidentDate({}), {
    rawAccidentDate: "",
    accidentDate: null,
    accidentDateNote: "",
  });
});

Deno.test("parseAccidentDate: a day up to 31 passes even in a shorter month", () => {
  // Current behaviour: Date.parse rolls 02-30 over to March instead of rejecting it.
  assertEquals(parseAccidentDate({ accident_date: "2026-02-30" }).accidentDate, "2026-02-30");
  assertEquals(parseAccidentDate({ accident_date: "2026-04-31" }).accidentDate, "2026-04-31");
});

Deno.test("buildPatientNotes lists the filled-in items in a fixed order and appends the duplicate note as given", () => {
  const notes = buildPatientNotes({
    form_data: { inquiry_type: "通院先を探したい", contact_time: "平日の夕方" },
    accidentSituation: "車同士",
    symptoms: "首の痛み",
    injuryStatus: "通院中",
    accidentDateNote: "事故日(入力原文): 先週",
    address: "東京都渋谷",
    kanaPredicted: true,
    nameKana: "ヤマダ タロウ",
    dupNote: "\n⚠️ 重複の可能性: 山田太郎(問合せ受付)",
  });
  assertEquals(
    notes,
    [
      "【チャットbot経由】",
      "相談内容: 通院先を探したい",
      "事故状況: 車同士",
      "症状: 首の痛み",
      "けがの状況: 通院中",
      "事故日(入力原文): 先週",
      "希望エリア: 東京都渋谷",
      "連絡希望: 平日の夕方",
      "ふりがな「ヤマダ タロウ」はAI予測です（要確認）",
    ].join("\n") + "\n⚠️ 重複の可能性: 山田太郎(問合せ受付)",
  );
});

Deno.test("buildPatientNotes leaves out empty items", () => {
  assertEquals(
    buildPatientNotes({
      form_data: {},
      accidentSituation: "",
      symptoms: "",
      injuryStatus: "",
      accidentDateNote: "",
      address: "",
      kanaPredicted: false,
      nameKana: "ヤマダ タロウ",
      dupNote: "",
    }),
    "【チャットbot経由】",
  );
});
