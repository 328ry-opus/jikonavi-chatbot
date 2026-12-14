import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { parseAccidentDate, parseDate, parseReceivedAt } from "./date-utils.ts";
import {
  cleanPatientName,
  resolveNameKana,
  sanitizeKana,
  toKatakana,
} from "./name-utils.ts";
import { normalizePhone } from "./phone-utils.ts";
import {
  geminiAnswer,
  withClock,
  withConsole,
  withFetch,
} from "./test-support.ts";

// ── date-utils.ts ──

const MID_DECEMBER = "2026-12-14T03:04:05Z"; // 2026-12-14 12:04 in Japan
const EARLY_JANUARY = "2027-01-05T03:04:05Z"; // 2027-01-05 12:04 in Japan
const NEW_YEAR_IN_JAPAN = "2026-12-31T15:30:00Z"; // 2027-01-01 00:30 in Japan

Deno.test("parseDate reads ISO, slash and Japanese dates and returns YYYY-MM-DD", async () => {
  await withClock(MID_DECEMBER, () => {
    assertEquals(parseDate("2026-03-25"), "2026-03-25");
    assertEquals(parseDate("2026-3-5"), "2026-03-05");
    assertEquals(parseDate("事故日は2026-03-25です"), "2026-03-25");
    assertEquals(parseDate("2025/3/25"), "2025-03-25");
    assertEquals(parseDate("3/25"), "2026-03-25");
    assertEquals(parseDate("3/25頃"), "2026-03-25");
    assertEquals(parseDate("2025年3月25日"), "2025-03-25");
    assertEquals(parseDate("3月25日"), "2026-03-25");
    assertEquals(parseDate("12月1日の夜"), "2026-12-01");
    assertEquals(parseAccidentDate("12/1"), "2026-12-01");
  });
});

Deno.test("parseDate returns null when there is no date to read", async () => {
  await withClock(MID_DECEMBER, () => {
    assertEquals(parseDate(undefined), null);
    assertEquals(parseDate(""), null);
    assertEquals(parseDate("   "), null);
    assertEquals(parseDate("先週の金曜日"), null);
    assertEquals(parseDate("3月下旬"), null);
    assertEquals(parseAccidentDate(undefined), null);
  });
});

Deno.test("parseDate without a year uses this year in Japan, and last year for December read in January", async () => {
  await withClock(EARLY_JANUARY, () => {
    assertEquals(parseDate("12/28"), "2026-12-28");
    assertEquals(parseDate("12月28日"), "2026-12-28");
    assertEquals(parseDate("1/3"), "2027-01-03");
    assertEquals(parseDate("11/30"), "2027-11-30");
    assertEquals(parseDate("2027/12/28"), "2027-12-28");
  });
  // Still December 31 in UTC, already January 1 in Japan.
  await withClock(NEW_YEAR_IN_JAPAN, () => {
    assertEquals(parseDate("12/31"), "2026-12-31");
    assertEquals(parseDate("1/1"), "2027-01-01");
  });
});

Deno.test("parseDate does not check that the month and day exist", async () => {
  // Current behaviour: the numbers are formatted as they were written.
  await withClock(MID_DECEMBER, () => {
    assertEquals(parseDate("13/45"), "2026-13-45");
    assertEquals(parseDate("2026-02-30"), "2026-02-30");
  });
});

Deno.test("parseReceivedAt reads 'M/D H:MM' and falls back to now in Japan", async () => {
  await withClock(MID_DECEMBER, () => {
    assertEquals(parseReceivedAt("12/14 9:05"), { date: "2026-12-14", time: "09:05" });
    assertEquals(parseReceivedAt("2026/12/01 18:30"), { date: "2026-12-01", time: "18:30" });
    assertEquals(parseReceivedAt("受電: 12/14 23:59 山田様"), { date: "2026-12-14", time: "23:59" });
    const now = { date: "2026-12-14", time: "12:04" };
    assertEquals(parseReceivedAt(undefined), now);
    assertEquals(parseReceivedAt(""), now);
    assertEquals(parseReceivedAt("12月14日 9時5分"), now);
    assertEquals(parseReceivedAt("12/14"), now);
  });
  await withClock(EARLY_JANUARY, () => {
    assertEquals(parseReceivedAt("12/31 23:50"), { date: "2026-12-31", time: "23:50" });
    assertEquals(parseReceivedAt("1/4 08:00"), { date: "2027-01-04", time: "08:00" });
  });
});

// ── phone-utils.ts ──

Deno.test("normalizePhone hyphenates mobile, IP, toll-free and landline numbers", () => {
  assertEquals(normalizePhone("09012345678"), "090-1234-5678");
  assertEquals(normalizePhone("080 1234 5678"), "080-1234-5678");
  assertEquals(normalizePhone("０７０１２３４５６７８"), "070-1234-5678");
  assertEquals(normalizePhone("05012345678"), "050-1234-5678");
  assertEquals(normalizePhone("0120-123-456"), "0120-123-456");
  assertEquals(normalizePhone("0312345678"), "03-1234-5678");
  assertEquals(normalizePhone("0612345678"), "06-1234-5678");
  assertEquals(normalizePhone("0451234567"), "045-123-4567");
  assertEquals(normalizePhone("090‐1234―5678"), "090-1234-5678");
});

Deno.test("normalizePhone splits an 0800 toll-free number like a mobile number", () => {
  // Current behaviour: the mobile pattern (0?0 + 8 digits) also fits 0800 numbers
  // and is tried first, so the 0800 branch below it is never reached.
  assertEquals(normalizePhone("08001234567"), "080-0123-4567");
  assertEquals(normalizePhone("0800-123-4567"), "080-0123-4567");
});

Deno.test("normalizePhone returns anything else with only spaces and hyphens removed", () => {
  assertEquals(normalizePhone(""), "");
  assertEquals(normalizePhone("12345"), "12345");
  assertEquals(normalizePhone("+81 90-1234-5678"), "+819012345678");
  // Ten digits are always read as a landline, a mobile number missing a digit included.
  assertEquals(normalizePhone("090-1234-567"), "090-123-4567");
  assertEquals(normalizePhone("電話なし"), "電話なし");
});

// ── name-utils.ts ──

Deno.test("cleanPatientName removes the honorific, a reading in brackets and extra spaces", () => {
  assertEquals(cleanPatientName("上田 琉（ウエダ リュウ）"), "上田 琉");
  assertEquals(cleanPatientName("山田太郎(やまだ たろう)様"), "山田太郎");
  assertEquals(cleanPatientName("山田　太郎様"), "山田 太郎");
  assertEquals(cleanPatientName("  山田   太郎  "), "山田 太郎");
  assertEquals(cleanPatientName("山田太郎（ﾔﾏﾀﾞ・ﾀﾛｳ）"), "山田太郎");
  assertEquals(cleanPatientName(""), "");
  // Only kana in brackets is a reading; other brackets and a 様 that is not last stay.
  assertEquals(cleanPatientName("山田太郎（代理：花子）"), "山田太郎(代理:花子)");
  assertEquals(cleanPatientName("山田様 太郎"), "山田様 太郎");
});

Deno.test("name-utils toKatakana and sanitizeKana accept kana only", () => {
  assertEquals(toKatakana("やまだ たろう"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("やまだ　たろう"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("ﾔﾏﾀﾞ ﾀﾛｳ"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("山田"), "");
  assertEquals(sanitizeKana("Yamada"), "");
  assertEquals(sanitizeKana("  "), "");
});

const nameAnswer = (text: string) => () => geminiAnswer(text);

Deno.test("resolveNameKana answers kana and empty names itself, without asking Gemini", async () => {
  await withFetch(nameAnswer("unused"), async (calls) => {
    assertEquals(await resolveNameKana("test-key", ""), {
      nameKana: "",
      nameKanji: "",
      kanaPredicted: false,
    });
    assertEquals(await resolveNameKana("test-key", "やまだ たろう"), {
      nameKana: "ヤマダ タロウ",
      nameKanji: "",
      kanaPredicted: false,
    });
    assertEquals(calls.length, 0);
  });
});

Deno.test("resolveNameKana asks Gemini for the reading and the split of a kanji name", async () => {
  await withFetch(nameAnswer("ヤマダ タロウ\n山田 太郎"), async (calls) => {
    assertEquals(await resolveNameKana("test-key", "山田太郎"), {
      nameKana: "ヤマダ タロウ",
      nameKanji: "山田 太郎",
      kanaPredicted: true,
    });
    assertEquals(calls.length, 1);
    assertEquals(calls[0].headers["x-goog-api-key"], "test-key");
    const body = JSON.parse(calls[0].body ?? "");
    assertEquals(body.generationConfig, {
      temperature: 0,
      maxOutputTokens: 32,
      thinkingConfig: { thinkingBudget: 0 },
    });
    assertEquals(
      body.contents[0].parts[0].text,
      "以下の人名について、2行で回答してください。他の文字や説明は一切不要です。\n1行目: 読みをカタカナのみで出力（姓と名の間に半角スペース1つ）\n2行目: 漢字表記を姓と名の間に半角スペース1つ入れて出力\n山田太郎",
    );
  });
});

Deno.test("resolveNameKana takes Gemini's kanji line only when it has a space and the same number of characters", async () => {
  const kanjiOf = async (answer: string, name = "山田太郎") => {
    let result = "";
    await withFetch(nameAnswer(answer), async () => {
      result = (await resolveNameKana("test-key", name)).nameKanji;
    });
    return result;
  };
  assertEquals(await kanjiOf("ヤマダ タロウ\n山田 太郎"), "山田 太郎");
  // Same length with another character (e.g. a variant kanji) is trusted.
  assertEquals(await kanjiOf("タカハシ タロウ\n髙橋 太郎", "高橋太郎"), "髙橋 太郎");
  assertEquals(await kanjiOf("ヤマダ タロウ\n山田太郎"), "");
  assertEquals(await kanjiOf("ヤマダ タロウ\n山田 太郎様"), "");
  assertEquals(await kanjiOf("ヤマダ タロウ\nヤマダ タロウ", "山田太郎ほ"), "");
  assertEquals(await kanjiOf("ヤマダ タロウ"), "");
});

Deno.test("resolveNameKana leaves the kana empty when Gemini's first line is not kana", async () => {
  await withFetch(nameAnswer("読み: ヤマダ\n山田 太郎"), async () => {
    assertEquals(await resolveNameKana("test-key", "山田太郎"), {
      nameKana: "",
      nameKanji: "山田 太郎",
      kanaPredicted: false,
    });
  });
});

Deno.test("resolveNameKana never throws: a Gemini failure gives empty values", async () => {
  await withConsole(async (lines) => {
    const empty = { nameKana: "", nameKanji: "", kanaPredicted: false };
    await withFetch(() => new Response("quota", { status: 429 }), async () => {
      assertEquals(await resolveNameKana("test-key", "山田太郎"), empty);
    });
    await withFetch(() => {
      throw new Error("network down");
    }, async () => {
      assertEquals(await resolveNameKana("test-key", "山田太郎"), empty);
    });
    assertEquals(lines.map((l) => l.args[0]), [
      "Gemini name resolution failed:",
      "Gemini name resolution failed:",
    ]);
  });
});
