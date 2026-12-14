import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { generateHmacSignature, timingSafeEqual } from "./auth-utils.ts";
import { callGemini } from "./gemini-client.ts";
import { geminiAnswer, hmacBase64, withFetch } from "./test-support.ts";

// ── gemini-client.ts ──

Deno.test("callGemini posts the prompt with the key in a header and the default settings", async () => {
  await withFetch(() => geminiAnswer("  こんにちは  "), async (calls) => {
    assertEquals(await callGemini("test-key", "あいさつして"), "こんにちは");
    assertEquals(calls, [{
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": "test-key" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: "あいさつして" }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 500,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    }]);
  });
});

Deno.test("callGemini passes the caller's model and settings on", async () => {
  await withFetch(() => geminiAnswer("{}"), async (calls) => {
    await callGemini("test-key", "p", {
      model: "gemini-test-model",
      temperature: 0.7,
      maxOutputTokens: 32,
      thinkingBudget: 128,
      responseMimeType: "application/json",
    });
    assertEquals(
      calls[0].url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent",
    );
    assertEquals(JSON.parse(calls[0].body ?? "").generationConfig, {
      temperature: 0.7,
      maxOutputTokens: 32,
      thinkingConfig: { thinkingBudget: 128 },
      responseMimeType: "application/json",
    });
  });
});

Deno.test("callGemini returns text unless JSON was asked for by parseJson or the mime type", async () => {
  const answer = '{"type":"new_patient"}';
  await withFetch(() => geminiAnswer(answer), async () => {
    assertEquals(await callGemini("test-key", "p"), answer);
    assertEquals(await callGemini("test-key", "p", { parseJson: false }), answer);
    // parseJson wins over the mime type in both directions.
    assertEquals(
      await callGemini("test-key", "p", { parseJson: false, responseMimeType: "application/json" }),
      answer,
    );
    assertEquals(await callGemini("test-key", "p", { parseJson: true }), { type: "new_patient" });
    assertEquals(await callGemini("test-key", "p", { responseMimeType: "application/json" }), {
      type: "new_patient",
    });
  });
});

Deno.test("callGemini treats a missing answer as empty text or an empty object", async () => {
  const noCandidates = () =>
    new Response(JSON.stringify({ candidates: [] }), { status: 200 });
  await withFetch(noCandidates, async () => {
    assertEquals(await callGemini("test-key", "p", { parseJson: false }), "");
    assertEquals(await callGemini("test-key", "p", { parseJson: true }), {});
  });
});

Deno.test("callGemini throws 'Invalid JSON:' with at most 200 characters of the answer", async () => {
  await withFetch(() => geminiAnswer("x".repeat(300)), async () => {
    const error = await assertRejects(() => callGemini("test-key", "p", { parseJson: true }), Error);
    assertEquals(error.message, `Invalid JSON: ${"x".repeat(200)}`);
  });
});

Deno.test("callGemini throws with the status and at most 500 characters of Gemini's error", async () => {
  await withFetch(() => new Response("e".repeat(600), { status: 500 }), async () => {
    const error = await assertRejects(() => callGemini("test-key", "p"), Error);
    assertEquals(error.message, `Gemini API error: 500 ${"e".repeat(500)}`);
  });
  await withFetch(() => new Response("", { status: 503 }), async () => {
    const error = await assertRejects(() => callGemini("test-key", "p"), Error);
    assertEquals(error.message, "Gemini API error: 503");
  });
});

// ── auth-utils.ts ──

Deno.test("timingSafeEqual is true only for identical strings", async () => {
  assertEquals(await timingSafeEqual("shared-secret", "shared-secret"), true);
  assertEquals(await timingSafeEqual("", ""), true);
  assertEquals(await timingSafeEqual("秘密の合言葉", "秘密の合言葉"), true);
  assertEquals(await timingSafeEqual("shared-secret", "shared-secreT"), false);
  assertEquals(await timingSafeEqual("shared-secret", "shared-secret "), false);
  assertEquals(await timingSafeEqual("shared-secret", ""), false);
  assertEquals(await timingSafeEqual("a", "b"), false);
});

Deno.test("generateHmacSignature is HMAC-SHA256 in base64", async () => {
  // RFC 4231, test case 2.
  const hex = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
  const expected = btoa(String.fromCharCode(...hex.match(/../g)!.map((byte) => parseInt(byte, 16))));
  assertEquals(await generateHmacSignature("what do ya want for nothing?", "Jefe"), expected);

  const body = '{"source":"line","name":"山田太郎"}';
  assertEquals(
    await generateHmacSignature(`1765681445.${body}`, "test-secret"),
    await hmacBase64("test-secret", `1765681445.${body}`),
  );
  // A different secret, body or timestamp gives a different signature.
  const base = await generateHmacSignature("1.a", "k");
  for (const [payload, secret] of [["1.a", "K"], ["1.b", "k"], ["2.a", "k"]]) {
    assertEquals(await generateHmacSignature(payload, secret) === base, false);
  }
});
