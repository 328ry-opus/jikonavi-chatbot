import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  geminiAnswer,
  withConsole,
  withEnv,
  withFetch,
} from "../_shared/test-support.ts";
import { resolveFormNameKana, sanitizeKana, toKatakana } from "./name-kana.ts";

const KEY = { GEMINI_API_KEY: "test-key" };

Deno.test("toKatakana turns hiragana into katakana and leaves the rest alone", () => {
  assertEquals(toKatakana("やまだ たろう"), "ヤマダ タロウ");
  assertEquals(toKatakana("ヤマダ"), "ヤマダ");
  assertEquals(toKatakana("山田たろう"), "山田タロウ");
  assertEquals(toKatakana(""), "");
});

Deno.test("sanitizeKana returns katakana for kana input and an empty string for anything else", () => {
  assertEquals(sanitizeKana("やまだ たろう"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("ヤマダ　タロウ"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("  やまだ \n たろう  "), "ヤマダ タロウ");
  assertEquals(sanitizeKana("ﾔﾏﾀﾞ ﾀﾛｳ"), "ヤマダ タロウ");
  assertEquals(sanitizeKana("サトー"), "サトー");
  assertEquals(sanitizeKana("山田"), "");
  assertEquals(sanitizeKana("山田たろう"), "");
  assertEquals(sanitizeKana("Yamada"), "");
  assertEquals(sanitizeKana("ヤマダ1"), "");
  assertEquals(sanitizeKana("   "), "");
  assertEquals(sanitizeKana(""), "");
  assertEquals(sanitizeKana(undefined), "");
  assertEquals(sanitizeKana(123), "");
});

Deno.test("resolveFormNameKana uses the kana the form sent without asking Gemini", async () => {
  await withEnv(KEY, () =>
    withFetch(() => geminiAnswer("unused"), async (calls) => {
      assertEquals(
        await resolveFormNameKana({ name: "山田太郎", name_kana: "やまだ たろう" }),
        { nameKana: "ヤマダ タロウ", kanaPredicted: false, nameKanjiFormatted: "" },
      );
      assertEquals(calls.length, 0);
    }));
});

Deno.test("resolveFormNameKana uses a name that is already kana without asking Gemini", async () => {
  await withEnv(KEY, () =>
    withFetch(() => geminiAnswer("unused"), async (calls) => {
      assertEquals(await resolveFormNameKana({ name: " やまだ　たろう " }), {
        nameKana: "ヤマダ タロウ",
        kanaPredicted: false,
        nameKanjiFormatted: "",
      });
      // A sent kana that is not kana is ignored, then the name decides.
      assertEquals(
        (await resolveFormNameKana({ name: "タナカ", name_kana: "tanaka" })).nameKana,
        "タナカ",
      );
      assertEquals(calls.length, 0);
    }));
});

Deno.test("resolveFormNameKana with nothing to work from returns empty values", async () => {
  await withEnv(KEY, () =>
    withFetch(() => geminiAnswer("unused"), async (calls) => {
      const empty = { nameKana: "", kanaPredicted: false, nameKanjiFormatted: "" };
      assertEquals(await resolveFormNameKana({}), empty);
      assertEquals(await resolveFormNameKana({ name: "" }), empty);
      assertEquals(calls.length, 0);
    }));
});

Deno.test("resolveFormNameKana asks Gemini for a kanji name and marks the kana as predicted", async () => {
  await withEnv(KEY, () =>
    withFetch(() => geminiAnswer("ヤマダ タロウ\n山田 太郎\n"), async (calls) => {
      assertEquals(await resolveFormNameKana({ name: " 山田太郎 " }), {
        nameKana: "ヤマダ タロウ",
        kanaPredicted: true,
        nameKanjiFormatted: "山田 太郎",
      });
      assertEquals(calls.length, 1);
      assertEquals(
        calls[0].url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=test-key",
      );
      assertEquals(calls[0].method, "POST");
      assertEquals(calls[0].headers["content-type"], "application/json");
      const body = JSON.parse(calls[0].body ?? "");
      assertEquals(body.generationConfig, {
        temperature: 0,
        maxOutputTokens: 200,
        thinkingConfig: { thinkingBudget: 0 },
      });
      assertEquals(
        body.contents[0].parts[0].text,
        "以下の人名について、2行で回答してください。他の文字や説明は一切不要です。\n1行目: 読みをカタカナのみで出力（姓と名の間に半角スペース1つ）\n2行目: 漢字表記を姓と名の間に半角スペース1つ入れて出力\n山田太郎",
      );
    }));
});

Deno.test("resolveFormNameKana keeps the space the sender typed over Gemini's split", async () => {
  await withEnv(KEY, () =>
    withFetch(() => geminiAnswer("ヤマダ タロウ\n山 田太郎"), async () => {
      assertEquals(await resolveFormNameKana({ name: "山田　　太郎" }), {
        nameKana: "ヤマダ タロウ",
        kanaPredicted: true,
        nameKanjiFormatted: "山田 太郎",
      });
    }));
});

Deno.test("resolveFormNameKana drops a kanji line that does not match the name or has no space", async () => {
  await withConsole(() =>
    withEnv(KEY, async () => {
      await withFetch(() => geminiAnswer("ヤマモト タロウ\n山本 太郎"), async () => {
        assertEquals(await resolveFormNameKana({ name: "山田太郎" }), {
          nameKana: "ヤマモト タロウ",
          kanaPredicted: true,
          nameKanjiFormatted: "",
        });
      });
      await withFetch(() => geminiAnswer("ヤマダタロウ\n山田太郎"), async () => {
        assertEquals(
          (await resolveFormNameKana({ name: "山田太郎" })).nameKanjiFormatted,
          "",
        );
      });
    })
  );
});

Deno.test("resolveFormNameKana ignores a first line that is not kana", async () => {
  await withConsole((lines) =>
    withEnv(KEY, () =>
      withFetch(() => geminiAnswer("読み: やまだ たろう\n山田 太郎"), async () => {
        assertEquals(await resolveFormNameKana({ name: "山田太郎" }), {
          nameKana: "",
          kanaPredicted: false,
          nameKanjiFormatted: "山田 太郎",
        });
        assertEquals(lines.map((l) => l.args[0]), ["Gemini returned non-kana:"]);
      }))
  );
});

Deno.test("resolveFormNameKana never throws: Gemini errors, network errors and a missing key give empty kana", async () => {
  await withConsole(async (lines) => {
    const empty = { nameKana: "", kanaPredicted: false, nameKanjiFormatted: "" };

    await withEnv(KEY, () =>
      withFetch(() => new Response("quota", { status: 429 }), async () => {
        assertEquals(await resolveFormNameKana({ name: "山田太郎" }), empty);
      }));
    await withEnv(KEY, () =>
      withFetch(() => {
        throw new Error("network down");
      }, async () => {
        assertEquals(await resolveFormNameKana({ name: "山田太郎" }), empty);
      }));
    await withEnv({ GEMINI_API_KEY: null }, () =>
      withFetch(() => geminiAnswer("unused"), async (calls) => {
        assertEquals(await resolveFormNameKana({ name: "山田太郎" }), empty);
        assertEquals(calls.length, 0);
      }));

    assertEquals(lines.map((l) => l.args[0]), [
      "Gemini API error:",
      "Furigana prediction failed:",
      "GEMINI_API_KEY not set for chat-form",
    ]);
  });
});
