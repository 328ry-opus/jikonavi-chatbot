import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  type DbQuery,
  fakeSupabase,
  geminiAnswer,
  hasOp,
  opArgs,
  withConsole,
  withFetch,
} from "../_shared/test-support.ts";
import {
  geminiSelectClinic,
  matchClinic,
  sanitizeForPostgrest,
} from "./clinic-match.ts";

const promptOf = (body: string | null): string => JSON.parse(body ?? "").contents[0].parts[0].text;
const isSearch = (query: DbQuery) => hasOp(query, "or");
const SAKURA = { id: "n0001", clinic_name: "さくら整骨院", group_name: null };
const SAKURA_2 = { id: "n0002", clinic_name: "さくら整骨院 渋谷院", group_name: "さくらグループ" };

Deno.test("sanitizeForPostgrest removes the characters that have a meaning in a PostgREST filter", () => {
  assertEquals(sanitizeForPostgrest("さくら,整骨院(渋谷).%_\\"), "さくら整骨院渋谷");
  assertEquals(sanitizeForPostgrest("さくら整骨院"), "さくら整骨院");
  assertEquals(sanitizeForPostgrest("%_,()."), "");
  // Other punctuation, quotes and spaces are left in.
  assertEquals(sanitizeForPostgrest("A*B 'C' \"D\""), "A*B 'C' \"D\"");
});

Deno.test("matchClinic gives up without a query when nothing is left of the name", async () => {
  await withConsole((lines) =>
    withFetch(() => geminiAnswer("unused"), async (calls) => {
      const { client, queries } = fakeSupabase();
      assertEquals(await matchClinic(client, "test-key", "%_()"), null);
      assertEquals(queries.length, 0);
      assertEquals(calls.length, 0);
      assertEquals(lines.map((l) => l.args), [["Clinic name hint empty after sanitization:", "%_()"]]);
    })
  );
});

Deno.test("matchClinic phase 1: a single partial match among active clinics is the answer", async () => {
  await withConsole(() =>
    withFetch(() => geminiAnswer("unused"), async (calls) => {
      const { client, queries } = fakeSupabase(() => ({ data: [SAKURA], error: null }));
      assertEquals(await matchClinic(client, "test-key", "さくら(整骨院)"), "n0001");
      assertEquals(calls.length, 0);
      assertEquals(queries, [{
        from: "clinics",
        ops: [
          ["select", ["id, clinic_name, group_name"]],
          ["eq", ["status", "稼働中"]],
          ["or", ["clinic_name.ilike.%さくら整骨院%,group_name.ilike.%さくら整骨院%"]],
          ["limit", [10]],
        ],
      }]);
    })
  );
});

Deno.test("matchClinic phase 2: Gemini picks among several partial matches", async () => {
  await withConsole(() =>
    withFetch(() => geminiAnswer('"n0002"'), async (calls) => {
      const { client, queries } = fakeSupabase(() => ({ data: [SAKURA, SAKURA_2], error: null }));
      assertEquals(await matchClinic(client, "test-key", "さくら(渋谷)"), "n0002");
      assertEquals(queries.length, 1);

      assertEquals(calls.length, 1);
      assertEquals(calls[0].headers["x-goog-api-key"], "test-key");
      assertEquals(JSON.parse(calls[0].body ?? "").generationConfig, {
        temperature: 0,
        maxOutputTokens: 50,
        thinkingConfig: { thinkingBudget: 0 },
      });
      const prompt = promptOf(calls[0].body);
      // Gemini sees the name as it was said, not the sanitized search text.
      assert(prompt.startsWith("電話で伝えられた院名「さくら(渋谷)」に最も一致する院を"));
      assert(prompt.includes("院リスト:\nn0001: さくら整骨院\nn0002: さくら整骨院 渋谷院\n"));
    })
  );
});

Deno.test("matchClinic phase 2: no clinic when Gemini says none or names an id that was not offered", async () => {
  await withConsole(async () => {
    for (const answer of ["none", '"none"', "n9999", "n0001 です", ""]) {
      await withFetch(() => geminiAnswer(answer), async () => {
        const { client } = fakeSupabase(() => ({ data: [SAKURA, SAKURA_2], error: null }));
        assertEquals(await matchClinic(client, "test-key", "さくら"), null, answer);
      });
    }
  });
});

Deno.test("matchClinic phase 3: with no partial match Gemini reads the whole active list, page by page", async () => {
  await withConsole(() =>
    withFetch(() => geminiAnswer("n1500"), async (calls) => {
      const page = (start: number, size: number) =>
        Array.from({ length: size }, (_, i) => ({
          id: `n${String(start + i).padStart(4, "0")}`,
          clinic_name: `院${start + i}`,
        }));
      const { client, queries } = fakeSupabase((query) => {
        if (isSearch(query)) return { data: [], error: null };
        const [from] = opArgs(query, "range") as [number, number];
        return { data: from === 0 ? page(0, 1000) : page(1000, 600), error: null };
      });

      assertEquals(await matchClinic(client, "test-key", "さくら"), "n1500");
      assertEquals(queries.length, 3);
      assertEquals(queries[1], {
        from: "clinics",
        ops: [
          ["select", ["id, clinic_name"]],
          ["eq", ["status", "稼働中"]],
          ["order", ["id", { ascending: true }]],
          ["range", [0, 999]],
        ],
      });
      assertEquals(opArgs(queries[2], "range"), [1000, 1999]);

      assertEquals(calls.length, 1);
      const listed = promptOf(calls[0].body).split("院リスト:\n")[1].split("\n\n")[0].split("\n");
      assertEquals(listed.length, 1600);
      assertEquals(listed[0], "n0000: 院0");
      assertEquals(listed[1599], "n1599: 院1599");
    })
  );
});

Deno.test("matchClinic phase 3: no clinic, and no Gemini call, when the list is empty or cannot be read", async () => {
  await withConsole(async (lines) => {
    await withFetch(() => geminiAnswer("unused"), async (calls) => {
      const empty = fakeSupabase(() => ({ data: [], error: null }));
      assertEquals(await matchClinic(empty.client, "test-key", "さくら"), null);
      assertEquals(empty.queries.length, 2);

      const unreadable = fakeSupabase((query) =>
        isSearch(query) ? { data: [], error: null } : { data: null, error: { message: "list failed" } }
      );
      assertEquals(await matchClinic(unreadable.client, "test-key", "さくら"), null);
      assertEquals(calls.length, 0);
    });
    assertEquals(lines.map((l) => l.args), [["Clinic full-list fetch error:", "list failed"]]);
  });
});

Deno.test("matchClinic falls through to the full list when the partial search itself fails", async () => {
  await withConsole((lines) =>
    withFetch(() => geminiAnswer("n0001"), async (calls) => {
      const { client, queries } = fakeSupabase((query) =>
        isSearch(query)
          ? { data: null, error: { message: "search failed" } }
          : { data: [{ id: "n0001", clinic_name: "さくら整骨院" }], error: null }
      );
      assertEquals(await matchClinic(client, "test-key", "さくら"), "n0001");
      assertEquals(queries.length, 2);
      assertEquals(calls.length, 1);
      assertEquals(lines[0].args, ["Clinic ILIKE search error:", "search failed"]);
    })
  );
});

Deno.test("geminiSelectClinic returns null when Gemini cannot be reached", async () => {
  await withConsole(async (lines) => {
    await withFetch(() => new Response("quota", { status: 429 }), async () => {
      assertEquals(await geminiSelectClinic("test-key", "さくら", [SAKURA]), null);
    });
    await withFetch(() => {
      throw new Error("network down");
    }, async () => {
      assertEquals(await geminiSelectClinic("test-key", "さくら", [SAKURA]), null);
    });
    assertEquals(lines.map((l) => l.args[0]), [
      "Gemini clinic select error:",
      "Gemini clinic select error:",
    ]);
  });
});
