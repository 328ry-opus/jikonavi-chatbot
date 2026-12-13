import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { withEnv, withFetch } from "../_shared/test-support.ts";
import { ALLOWED_ORIGINS, corsHeaders, isAllowedOrigin } from "./cors.ts";
import { callGemini } from "./gemini-stream.ts";
import { FAQ_KNOWLEDGE, SYSTEM_PROMPT } from "./knowledge.ts";

const KEY = { GEMINI_API_KEY: "test-key" };

// A Gemini SSE answer delivered as the given network chunks.
function sse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next >= chunks.length) controller.close();
      else controller.enqueue(encoder.encode(chunks[next++]));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
const event = (text: string) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`;
const read = (stream: ReadableStream) => new Response(stream).text();

// ── cors.ts ──

Deno.test("chat CORS allows the site, the GitHub Pages preview and any local port", () => {
  for (
    const origin of [
      "https://jiko-navi.jp",
      "https://www.jiko-navi.jp",
      "http://jiko-navi.sakura.ne.jp",
      "https://328ry-opus.github.io",
      "http://localhost:5173",
      "http://127.0.0.1",
    ]
  ) {
    assertEquals(isAllowedOrigin(origin), true, origin);
    assertEquals(corsHeaders(origin)["Access-Control-Allow-Origin"], origin);
  }
});

Deno.test("chat CORS answers any other origin with the site's own origin", () => {
  for (const origin of ["", "not a url", "http://jiko-navi.jp", "https://example.com"]) {
    assertEquals(isAllowedOrigin(origin), false, origin);
    assertEquals(corsHeaders(origin), {
      "Access-Control-Allow-Origin": "https://jiko-navi.jp",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
  }
  assertEquals(ALLOWED_ORIGINS[0], "https://jiko-navi.jp");
});

// ── knowledge.ts ──

Deno.test("the system prompt introduces the assistant and carries the whole FAQ", () => {
  assert(SYSTEM_PROMPT.startsWith("あなたは「事故なび」のAIアシスタントです。"));
  assert(FAQ_KNOWLEDGE.trim().startsWith("Q: 交通事故に遭ったら最初に何をすべきですか？"));
  assert(SYSTEM_PROMPT.includes(FAQ_KNOWLEDGE));
  const questions = FAQ_KNOWLEDGE.match(/^Q: /gm)?.length ?? 0;
  const answers = FAQ_KNOWLEDGE.match(/^A: /gm)?.length ?? 0;
  assert(questions > 0);
  assertEquals(questions, answers);
});

// ── gemini-stream.ts ──

Deno.test("chat callGemini refuses to run without an API key", async () => {
  await withEnv({ GEMINI_API_KEY: null }, () =>
    withFetch(() => sse([]), async (calls) => {
      await assertRejects(() => callGemini("こんにちは", []), Error, "GEMINI_API_KEY not set");
      assertEquals(calls.length, 0);
    }));
});

Deno.test("chat callGemini sends the history as user/model turns with the system prompt and safety settings", async () => {
  await withEnv(KEY, () =>
    withFetch(() => sse([event("はい")]), async (calls) => {
      const stream = await callGemini("通院先を探しています", [
        { role: "user", content: "こんにちは" },
        { role: "assistant", content: "こんにちは。ご相談内容を教えてください。" },
        { role: "system", content: "anything that is not assistant counts as user" },
      ]);
      await read(stream);

      assertEquals(calls.length, 1);
      assertEquals(
        calls[0].url,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=test-key",
      );
      assertEquals(calls[0].method, "POST");
      assertEquals(calls[0].headers, { "content-type": "application/json" });
      assertEquals(JSON.parse(calls[0].body ?? ""), {
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          { role: "user", parts: [{ text: "こんにちは" }] },
          { role: "model", parts: [{ text: "こんにちは。ご相談内容を教えてください。" }] },
          { role: "user", parts: [{ text: "anything that is not assistant counts as user" }] },
          { role: "user", parts: [{ text: "通院先を探しています" }] },
        ],
        generationConfig: { temperature: 0.3, maxOutputTokens: 500, topP: 0.8 },
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
        ],
      });
    }));
});

Deno.test("chat callGemini does not repeat the message when the history already ends with it", async () => {
  await withEnv(KEY, () =>
    withFetch(() => sse([event("はい")]), async (calls) => {
      await read(await callGemini("通院先を探しています", [{ role: "user", content: "通院先を探しています" }]));
      assertEquals(JSON.parse(calls[0].body ?? "").contents, [
        { role: "user", parts: [{ text: "通院先を探しています" }] },
      ]);

      await read(await callGemini("通院先を探しています", []));
      assertEquals(JSON.parse(calls[1].body ?? "").contents, [
        { role: "user", parts: [{ text: "通院先を探しています" }] },
      ]);
    }));
});

Deno.test("chat callGemini re-emits each text part as its own event and ends with [DONE]", async () => {
  await withEnv(KEY, () =>
    withFetch(
      () =>
        sse([
          event("こんにちは。"),
          // Several events in one network chunk, with noise between them.
          event("事故なびです。") + ": keep-alive\n\n" + "data: not json\n\n" + event("ご相談ください。"),
          event('引用符 " と改行 \n も、そのまま届く'),
        ]),
      async () => {
        assertEquals(
          await read(await callGemini("こんにちは", [])),
          [
            'data: {"text":"こんにちは。"}\n\n',
            'data: {"text":"事故なびです。"}\n\n',
            'data: {"text":"ご相談ください。"}\n\n',
            'data: {"text":"引用符 \\" と改行 \\n も、そのまま届く"}\n\n',
            "data: [DONE]\n\n",
          ].join(""),
        );
      },
    ));
});

Deno.test("chat callGemini passes on only the text of an event, nothing else Gemini sent with it", async () => {
  const withExtras = `data: ${
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: "はい" }], role: "model" }, finishReason: "STOP" }],
      usageMetadata: { totalTokenCount: 12 },
    })
  }\n\n`;
  await withEnv(KEY, () =>
    withFetch(() => sse([withExtras]), async () => {
      assertEquals(
        await read(await callGemini("こんにちは", [])),
        'data: {"text":"はい"}\n\ndata: [DONE]\n\n',
      );
    }));
});

Deno.test("chat callGemini throws with Gemini's status and body when the request is refused", async () => {
  await withEnv(KEY, () =>
    withFetch(() => new Response("quota exceeded", { status: 429 }), async () => {
      await assertRejects(
        () => callGemini("こんにちは", []),
        Error,
        "Gemini API error: 429 quota exceeded",
      );
    }));
});
