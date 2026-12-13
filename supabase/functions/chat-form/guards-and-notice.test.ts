import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  hmacBase64,
  withConsole,
  withEnv,
  withFetch,
} from "../_shared/test-support.ts";
import { ALLOWED_ORIGINS, corsHeaders, isAllowedOrigin } from "./cors.ts";
import { notifyStaff } from "./staff-notice.ts";
import {
  isNintendoSwitchBrowser,
  normalizePhoneDigits,
  UNSUPPORTED_BROWSER_MESSAGE,
} from "./submission-guards.ts";

// ── cors.ts ──

Deno.test("chat-form CORS allows the site, the GitHub Pages preview and any local port", () => {
  for (
    const origin of [
      "https://jiko-navi.jp",
      "https://www.jiko-navi.jp",
      "http://jiko-navi.sakura.ne.jp",
      "https://328ry-opus.github.io",
      "http://localhost",
      "http://localhost:5173",
      "https://localhost:8443",
      "http://127.0.0.1:8080",
    ]
  ) {
    assertEquals(isAllowedOrigin(origin), true, origin);
    assertEquals(corsHeaders(origin)["Access-Control-Allow-Origin"], origin);
  }
});

Deno.test("chat-form CORS answers any other origin with the site's own origin", () => {
  for (
    const origin of [
      "",
      "null",
      "not a url",
      "http://jiko-navi.jp",
      "https://jiko-navi.jp.example.com",
      "https://example.com",
      "https://jiko-navi.jp:8443",
    ]
  ) {
    assertEquals(isAllowedOrigin(origin), false, origin);
    assertEquals(corsHeaders(origin), {
      "Access-Control-Allow-Origin": "https://jiko-navi.jp",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
  }
  assertEquals(ALLOWED_ORIGINS[0], "https://jiko-navi.jp");
});

// ── submission-guards.ts ──

Deno.test("normalizePhoneDigits keeps digits only, full-width ones included", () => {
  assertEquals(normalizePhoneDigits("090-1234-5678"), "09012345678");
  assertEquals(normalizePhoneDigits("０９０ １２３４ ５６７８"), "09012345678");
  assertEquals(normalizePhoneDigits("+81 (90) 1234-5678"), "819012345678");
  assertEquals(normalizePhoneDigits(9012345678), "9012345678");
  assertEquals(normalizePhoneDigits(null), "");
  assertEquals(normalizePhoneDigits(undefined), "");
  assertEquals(normalizePhoneDigits("電話なし"), "");
});

Deno.test("isNintendoSwitchBrowser spots the Switch browser in any of the given user agents", () => {
  const SWITCH =
    "Mozilla/5.0 (Nintendo Switch; WifiWebAuthApplet) AppleWebKit/606.4 (KHTML, like Gecko) NF/6.0.1.15.4 NintendoBrowser/5.1.0.20393";
  const IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  assertEquals(isNintendoSwitchBrowser(SWITCH), true);
  assertEquals(isNintendoSwitchBrowser(IPHONE, SWITCH), true);
  assertEquals(isNintendoSwitchBrowser("nintendo switch"), true);
  assertEquals(isNintendoSwitchBrowser("Something NintendoBrowser/1.0"), true);
  assertEquals(isNintendoSwitchBrowser("WifiWebAuthApplet nintendo"), true);
  assertEquals(isNintendoSwitchBrowser("WifiWebAuthApplet"), false);
  assertEquals(isNintendoSwitchBrowser(IPHONE), false);
  assertEquals(isNintendoSwitchBrowser(null, undefined, ""), false);
  assertEquals(isNintendoSwitchBrowser(), false);
  assert(UNSUPPORTED_BROWSER_MESSAGE.includes("0120-911-427"));
});

Deno.test("the phone blocklist is read once from CHAT_FORM_BLOCKED_PHONES, digits only", async () => {
  // Made-up numbers. The module reads the variable when it is first loaded,
  // so each case loads its own copy.
  const load = (tag: string) =>
    import(`./submission-guards.ts?case=${tag}`) as Promise<
      { BLOCKED_PHONE_DIGITS: Set<string> }
    >;

  await withEnv({ CHAT_FORM_BLOCKED_PHONES: "090-0000-0001, 0300000002,,abc, ０９０" }, async () => {
    const { BLOCKED_PHONE_DIGITS } = await load("set");
    assertEquals([...BLOCKED_PHONE_DIGITS], ["09000000001", "0300000002"]);
  });
  await withEnv({ CHAT_FORM_BLOCKED_PHONES: null }, async () => {
    const { BLOCKED_PHONE_DIGITS } = await load("unset");
    assertEquals(BLOCKED_PHONE_DIGITS.size, 0);
  });
});

// ── staff-notice.ts ──

const NOTICE = {
  form_data: {
    name: "山田太郎",
    inquiry_type: "通院先を探したい",
    contact_time: "平日の夕方",
  },
  phone: "090-1234-5678",
  address: "東京都渋谷",
  accidentSituation: "車同士",
  accidentDate: "2026-12-01",
  rawAccidentDate: "2026-12-01",
  symptoms: "首の痛み",
  page_url: "https://jiko-navi.jp/clinic/1",
};
const GAS = "https://script.example.test/exec";
const okResponse = () => new Response('{"ok":true}', { status: 200 });

Deno.test("chat-form staff notice posts the lead to the GAS webhook, signed as sig then ts", async () => {
  await withConsole(() =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await notifyStaff(NOTICE);

        assertEquals(calls.length, 1);
        const call = calls[0];
        assertEquals(call.method, "POST");
        assertEquals(call.headers["content-type"], "application/json; charset=utf-8");
        assertEquals(call.headers["accept"], "application/json");
        assertEquals(JSON.parse(call.body ?? ""), {
          source: "chatbot",
          name: "山田太郎",
          phone: "090-1234-5678",
          area: "東京都渋谷",
          inquiry_type: "通院先を探したい",
          accident_type: "車同士",
          accident_date: "2026-12-01",
          symptoms: "首の痛み",
          contact_time: "平日の夕方",
          page_url: "https://jiko-navi.jp/clinic/1",
        });

        const match = call.url.match(/^https:\/\/script\.example\.test\/exec\?sig=([^&]+)&ts=(\d+)$/);
        assert(match, call.url);
        const [, sig, ts] = match;
        assertEquals(
          decodeURIComponent(sig),
          await hmacBase64("test-secret", `${ts}.${call.body}`),
        );
        assert(Math.abs(Number(ts) - Date.now() / 1000) < 5);
      }))
  );
});

Deno.test("chat-form staff notice appends the signature with & when the URL already has a query", async () => {
  await withConsole(() =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: `${GAS}?v=2`, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await notifyStaff(NOTICE);
        assert(/^https:\/\/script\.example\.test\/exec\?v=2&sig=[^&]+&ts=\d+$/.test(calls[0].url));
      }))
  );
});

Deno.test("chat-form staff notice goes out unsigned when no secret is set", async () => {
  await withConsole(() =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
      withFetch(okResponse, async (calls) => {
        await notifyStaff(NOTICE);
        assertEquals(calls.map((c) => c.url), [GAS]);
      }))
  );
});

Deno.test("chat-form staff notice sends the typed date when it was not a real date, and empty strings for missing fields", async () => {
  await withConsole(() =>
    withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, () =>
      withFetch(okResponse, async (calls) => {
        await notifyStaff({
          form_data: {},
          phone: "",
          address: "",
          accidentSituation: "",
          accidentDate: null,
          rawAccidentDate: "先週の金曜日",
          symptoms: "",
          page_url: undefined,
        });
        assertEquals(JSON.parse(calls[0].body ?? ""), {
          source: "chatbot",
          name: "",
          phone: "",
          area: "",
          inquiry_type: "",
          accident_type: "",
          accident_date: "先週の金曜日",
          symptoms: "",
          contact_time: "",
          page_url: "",
        });
      }))
  );
});

Deno.test("chat-form staff notice never throws: a failed, refused or unconfigured webhook is only logged", async () => {
  await withConsole(async (lines) => {
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: GAS, GAS_WEBHOOK_SECRET: null }, async () => {
      await withFetch(() => new Response("denied", { status: 403 }), () => notifyStaff(NOTICE));
      await withFetch(() => {
        throw new Error("network down");
      }, () => notifyStaff(NOTICE));
    });
    await withEnv({ GAS_NOTIFY_WEBHOOK_URL: null, GAS_WEBHOOK_SECRET: "test-secret" }, () =>
      withFetch(okResponse, async (calls) => {
        await notifyStaff(NOTICE);
        assertEquals(calls.length, 0);
      }));

    assertEquals(lines.map((l) => [l.level, l.args[0]]), [
      ["log", "GAS webhook response:"],
      ["error", "GAS webhook non-2xx:"],
      ["error", "GAS notification failed:"],
      ["error", "GAS notification failed:"],
    ]);
  });
});
