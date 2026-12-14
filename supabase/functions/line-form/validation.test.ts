import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  ACCIDENT_SITUATIONS,
  CONTACT_TIMES,
  isValidDate,
  type LineFormPayload,
  normalizePhoneDigits,
  PREFECTURES,
  stringValue,
  SYMPTOMS,
  validatePayload,
} from "./validation.ts";

const VALID: LineFormPayload = {
  accident_situation: "追突（被害者）",
  accident_date: "2026-12-01",
  symptoms: ["首・肩", "腰・背中"],
  pref: "東京都",
  area: " 渋谷区 ",
  name: "山田　太郎（ヤマダ タロウ）様",
  phone: "０９０-1234-5678",
  contact_time: "いつでもOK",
  line_user_id: " U0123456789abcdef ",
  liff_context_type: "utou",
};
const errorOf = (patch: LineFormPayload) => validatePayload({ ...VALID, ...patch }).error;

Deno.test("the LIFF form's choice lists are the ones the form offers", () => {
  assertEquals(PREFECTURES.size, 47);
  assertEquals([...ACCIDENT_SITUATIONS], ["追突（被害者）", "出合い頭", "加害者", "不明"]);
  assertEquals([...SYMPTOMS], ["首・肩", "腰・背中", "頭痛・めまい", "手足", "症状なし", "その他"]);
  assertEquals([...CONTACT_TIMES], ["午前", "午後", "夕方以降", "いつでもOK"]);
});

Deno.test("validatePayload returns the cleaned values of a complete submission", () => {
  assertEquals(validatePayload(VALID), {
    data: {
      accidentSituation: "追突（被害者）",
      accidentDate: "2026-12-01",
      symptoms: ["首・肩", "腰・背中"],
      pref: "東京都",
      area: "渋谷区",
      name: "山田 太郎",
      phoneDigits: "09012345678",
      contactTime: "いつでもOK",
      lineUserId: "U0123456789abcdef",
      liffContextType: "utou",
    },
    error: null,
  });
});

Deno.test("validatePayload treats the prefecture and the LINE ids as optional", () => {
  const result = validatePayload({
    ...VALID,
    pref: "東京",
    line_user_id: undefined,
    liff_context_type: 5,
  });
  assertEquals(result.error, null);
  assertEquals(result.data?.pref, "");
  assertEquals(result.data?.lineUserId, null);
  assertEquals(result.data?.liffContextType, null);
});

Deno.test("validatePayload names the first field that fails, in a fixed order", () => {
  assertEquals(errorOf({ name: "山" }), "Invalid name");
  assertEquals(errorOf({ name: undefined }), "Invalid name");
  assertEquals(errorOf({ name: "（ヤマダ）" }), "Invalid name");
  assertEquals(errorOf({ phone: "9012345678" }), "Invalid phone number");
  assertEquals(errorOf({ phone: "090123456789" }), "Invalid phone number");
  assertEquals(errorOf({ phone: "090-1234" }), "Invalid phone number");
  assertEquals(errorOf({ phone: null }), "Invalid phone number");
  assertEquals(errorOf({ accident_situation: "追突" }), "Invalid accident situation");
  assertEquals(errorOf({ accident_date: "2026/12/01" }), "Invalid accident date");
  assertEquals(errorOf({ accident_date: "2026-02-30" }), "Invalid accident date");
  assertEquals(errorOf({ symptoms: [] }), "Invalid symptoms");
  assertEquals(errorOf({ symptoms: "首・肩" }), "Invalid symptoms");
  assertEquals(errorOf({ symptoms: ["首・肩", "腕"] }), "Invalid symptoms");
  assertEquals(errorOf({ symptoms: ["首・肩", 3] }), "Invalid symptoms");
  assertEquals(errorOf({ area: "   " }), "Invalid area");
  assertEquals(errorOf({ contact_time: "深夜" }), "Invalid contact time");

  // With everything wrong, the name is reported.
  assertEquals(validatePayload({}), { data: null, error: "Invalid name" });
  assertEquals(errorOf({ phone: "x", accident_situation: "x", area: "" }), "Invalid phone number");
});

Deno.test("validatePayload accepts 10 and 11 digit numbers that start with 0", () => {
  assertEquals(validatePayload({ ...VALID, phone: "03-1234-5678" }).data?.phoneDigits, "0312345678");
  assertEquals(validatePayload({ ...VALID, phone: "0120 123 456" }).data?.phoneDigits, "0120123456");
  assertEquals(validatePayload({ ...VALID, phone: "05012345678" }).data?.phoneDigits, "05012345678");
});

Deno.test("validatePayload removes repeated symptoms and cuts over-long text", () => {
  const result = validatePayload({
    ...VALID,
    symptoms: ["首・肩", " 首・肩 ", "手足"],
    area: "あ".repeat(150),
    // Only the first 10 characters of the date are read.
    accident_date: "2026-12-01T09:00:00",
  });
  assertEquals(result.error, null);
  assertEquals(result.data?.symptoms, ["首・肩", "手足"]);
  assertEquals(result.data?.area.length, 100);
  assertEquals(result.data?.accidentDate, "2026-12-01");
});

Deno.test("isValidDate accepts only real calendar dates written YYYY-MM-DD", () => {
  assertEquals(isValidDate("2026-12-01"), true);
  assertEquals(isValidDate("2024-02-29"), true);
  assertEquals(isValidDate("2026-02-29"), false);
  assertEquals(isValidDate("2026-02-30"), false);
  assertEquals(isValidDate("2026-04-31"), false);
  assertEquals(isValidDate("2026-13-01"), false);
  assertEquals(isValidDate("2026-00-10"), false);
  assertEquals(isValidDate("2026-2-3"), false);
  assertEquals(isValidDate("20261201"), false);
  assertEquals(isValidDate(""), false);
});

Deno.test("stringValue trims, then cuts to the limit, and turns non-strings into an empty string", () => {
  assertEquals(stringValue("  abc  ", 10), "abc");
  assertEquals(stringValue("  abcdef  ", 3), "abc");
  assertEquals(stringValue("", 3), "");
  assertEquals(stringValue(123, 3), "");
  assertEquals(stringValue(null, 3), "");
  assertEquals(stringValue(["a"], 3), "");
});

Deno.test("line-form normalizePhoneDigits keeps digits only, full-width ones included", () => {
  assertEquals(normalizePhoneDigits("０９０‐１２３４‐５６７８"), "09012345678");
  assertEquals(normalizePhoneDigits("+81 90 1234 5678"), "819012345678");
  assertEquals(normalizePhoneDigits(312345678), "312345678");
  assertEquals(normalizePhoneDigits(undefined), "");
});
