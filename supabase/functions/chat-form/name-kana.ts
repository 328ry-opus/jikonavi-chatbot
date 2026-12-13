/**
 * Furigana (name_kana) for the form endpoint — always katakana.
 * Uses the kana the form sent, then a name that is already kana, then Gemini.
 */

export const KANA_RE = /^[ぁ-ゖァ-ヺー 　]+$/u;
export const HAS_KANJI = /\p{Script=Han}/u;

export function toKatakana(s: string): string {
  return s.replace(
    /[ぁ-ゖ]/g,
    (c) => String.fromCharCode(c.charCodeAt(0) + 0x60),
  );
}

export function sanitizeKana(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.normalize("NFKC").replace(/[ \t\r\n　]+/g, " ").trim();
  if (!s || !KANA_RE.test(s) || HAS_KANJI.test(s)) return "";
  return toKatakana(s);
}

export async function resolveFormNameKana(
  form_data: Record<string, string>,
): Promise<{
  nameKana: string;
  kanaPredicted: boolean;
  nameKanjiFormatted: string;
}> {
  let nameKana = sanitizeKana(form_data.name_kana);
  let kanaPredicted = false;
  let nameKanjiFormatted = ""; // Gemini-formatted kanji name with space between family/given

  if (!nameKana && form_data.name) {
    const name = form_data.name.trim();

    // If name is already all kana, convert to katakana
    const directKana = sanitizeKana(name);
    if (directKana) {
      nameKana = directKana;
    } else {
      // If name already has a space, use it as-is for kanji formatting
      if (/\s/.test(name)) {
        nameKanjiFormatted = name.replace(/\s+/g, " ").trim();
      }
      // Name contains kanji/etc — predict furigana + split kanji name via Gemini
      try {
        const apiKey = Deno.env.get("GEMINI_API_KEY");
        if (apiKey) {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{
                  parts: [{
                    text:
                      `以下の人名について、2行で回答してください。他の文字や説明は一切不要です。\n1行目: 読みをカタカナのみで出力（姓と名の間に半角スペース1つ）\n2行目: 漢字表記を姓と名の間に半角スペース1つ入れて出力\n${name}`,
                  }],
                }],
                generationConfig: {
                  temperature: 0,
                  maxOutputTokens: 200,
                  thinkingConfig: { thinkingBudget: 0 },
                },
              }),
            },
          );
          if (res.ok) {
            const json = await res.json();
            const predicted = json?.candidates?.[0]?.content?.parts?.[0]?.text
              ?.trim();
            const lines = (predicted || "").split("\n").map((l: string) =>
              l.trim()
            ).filter(Boolean);

            // Line 1: furigana
            const cleanKana = sanitizeKana(lines[0]);
            if (cleanKana) {
              nameKana = cleanKana;
              kanaPredicted = true;
            } else {
              console.error("Gemini returned non-kana:", lines[0]);
            }

            // Line 2: kanji name with space (skip if user already provided space)
            if (lines[1] && !nameKanjiFormatted) {
              const kanjiLine = lines[1].trim();
              // Validate: all original characters (minus spaces) should be present
              const origChars = name.replace(/\s/g, "");
              const geminiChars = kanjiLine.replace(/\s/g, "");
              if (geminiChars === origChars && kanjiLine.includes(" ")) {
                nameKanjiFormatted = kanjiLine;
              } else {
                console.error("Gemini kanji mismatch:", {
                  original: name,
                  gemini: kanjiLine,
                });
              }
            }
          } else {
            console.error("Gemini API error:", res.status, await res.text());
          }
        } else {
          console.error("GEMINI_API_KEY not set for chat-form");
        }
      } catch (e) {
        console.error("Furigana prediction failed:", e);
      }
    }
  }
  return { nameKana, kanaPredicted, nameKanjiFormatted };
}
