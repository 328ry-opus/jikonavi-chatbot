import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { linkLineMessageLog } from "../line-form/talk-log-link.ts";
import { CHAT_HANDOFF_HEADER } from "./chat-handoff.ts";
import { linkChatHandoff } from "./chat-handoff-link.ts";
import { fakeSupabase, hasOp, opArgs, withClock, withConsole } from "./test-support.ts";

const now = "2026-12-23T01:00:00.000Z";
const receipt = "C-1A2B3C4D";
const session_id = "1a2b3c4d-0000-4000-8000-000000000000";
const meta = { variant: "b", experiment_id: "line_continue", scenario_version: "line-continue-draft" };
const event = { session_id, ...meta };
const conversion = { patient_id: "p-new", converted: true, ...meta };

Deno.test("a receipt finds only the latest matching LINE navigation within 30 days and inserts a mobile conversion", async () => {
  const db = fakeSupabase((q) => ({ data: q.from === "chat_events" ? event : { session_id } }));
  await withClock(now, () => linkChatHandoff(db.client, receipt, "p-new"));
  assertEquals(db.queries, [
    {
      from: "chat_events",
      ops: [
        ["select", ["session_id, variant, experiment_id, scenario_version"]],
        ["eq", ["event", "navigate"]], ["eq", ["node", "line_continue"]],
        ["like", ["session_id", "1a2b3c4d-%"]],
        ["gte", ["created_at", "2026-11-23T01:00:00.000Z"]],
        ["order", ["created_at", { ascending: false }]], ["limit", [1]], ["maybeSingle", []],
      ],
    },
    {
      from: "chat_sessions",
      ops: [
        ["upsert", [{
          session_id, user_name: "", started_at: now, message_count: 0, used_ai: false,
          device_type: "mobile", ...conversion,
        }, { onConflict: "session_id", ignoreDuplicates: true }]],
        ["select", ["session_id"]], ["maybeSingle", []],
      ],
    },
  ]);
});

Deno.test("a conflicting session can only gain a patient when the previous patient id is empty", async () => {
  for (const patient_id of [null, "", "p-existing"]) {
    const existing = { session_id, patient_id, user_name: "TEST", variant: "a", message_count: 7 };
    const row = { ...existing };
    const db = fakeSupabase((q) => {
      if (q.from === "chat_events") return { data: event };
      if (hasOp(q, "upsert")) return { data: null };
      if (hasOp(q, "update") && !row.patient_id) Object.assign(row, opArgs(q, "update")![0]);
    });
    await linkChatHandoff(db.client, receipt, "p-new");
    assertEquals(opArgs(db.queries[1], "upsert")![1], { onConflict: "session_id", ignoreDuplicates: true });
    assertEquals(db.queries[2], {
      from: "chat_sessions",
      ops: [
        ["update", [conversion]], ["eq", ["session_id", session_id]],
        ["or", ['patient_id.is.null,patient_id.eq.""']],
      ],
    });
    assertEquals(row, patient_id ? existing : { ...existing, ...conversion });
  }
});

Deno.test("invalid or absent receipts never query, no event never writes, failures log codes only", async () => {
  const db = fakeSupabase();
  for (const invalid of ["", "C-1234abcd", "C-%%%"]) {
    await linkChatHandoff(db.client, invalid, "p-new");
  }
  assertEquals(db.queries.length, 0);
  await withConsole(async (lines) => {
    await linkChatHandoff(db.client, receipt, "p-new");
    assertEquals(db.queries.length, 1);
    for (const failAt of [1, 2, 3, -1]) {
      const failed = fakeSupabase((_, n) => {
        if (failAt === -1) throw new Error(receipt);
        if (n === failAt) return { error: { message: receipt } };
        return { data: n === 1 ? event : null };
      });
      await linkChatHandoff(failed.client, receipt, "p-new");
      assertEquals(failed.queries.length, Math.abs(failAt));
    }
    assertEquals(lines.map((line) => line.args), [
      ["handoff_event_missing"], ["handoff_event_read"], ["handoff_session_insert"],
      ["handoff_session_update"], ["handoff_link"],
    ]);
  });
});

Deno.test("LIFF uses the latest handoff only after linking the log; session failure cannot undo registration", async () => {
  for (const fail of [false, true]) {
    const db = fakeSupabase((q) => {
      if (q.from === "line_message_log" && hasOp(q, "select")) {
        return { data: { id: "log", messages: [
          { role: "user", text: CHAT_HANDOFF_HEADER + "\n受付番号：C-00000000" },
          { role: "user", text: CHAT_HANDOFF_HEADER + "\n受付番号：" + receipt },
          { role: "user", text: "追記" },
        ] } };
      }
      if (q.from === "chat_events") {
        if (fail) throw new Error(receipt);
        return { data: event };
      }
      if (q.from === "chat_sessions") return { data: { session_id } };
    });
    await withConsole(() => linkLineMessageLog(db.client, "U-test", "p-new"));
    assertEquals(db.queries.length, fail ? 3 : 4);
    assert(hasOp(db.queries[1], "update"));
    assertEquals(opArgs(db.queries[2], "like"), ["session_id", "1a2b3c4d-%"]);
    if (!fail) {
      assertEquals((opArgs(db.queries[3], "upsert")![0] as typeof conversion).patient_id, "p-new");
    }
  }
});
