/**
 * A condolence application pasted into the LINE talk after the site form
 * could not be sent. Wires the shared intake (site-form-fallback.ts) to the
 * database, the talk log, the staff notice and the LINE reply.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeEventId } from "../_shared/line-followup.ts";
import {
  isOverIdentifiedLimit,
  LINE_FORM_FALLBACK_LIMITS,
} from "../_shared/public-entry-guard.ts";
import { intakeMedicineFallback } from "../_shared/site-form-fallback.ts";
import { replyLineMessages } from "./line-reply.ts";
import { postStaffNotice } from "./staff-notice.ts";
import { appendLineMessageToLog, FORM_FALLBACK_KIND } from "./talk-log.ts";
import type { LineWebhookEvent } from "./types.ts";

export async function handleMedicineFallback(
  supabase: SupabaseClient,
  channelAccessToken: string,
  event: LineWebhookEvent,
  userId: string,
  text: string,
): Promise<void> {
  // Keeps the message in the talk log for staff, flagged so it is never read as
  // a consultation. The log row's status and patient link are left untouched.
  const keepMessage = async () => {
    const lineMessage = { text, timestamp: event.timestamp, role: "user", kind: FORM_FALLBACK_KIND };
    const { data: existing } = await supabase
      .from("line_message_log")
      .select("id")
      .eq("line_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existing) {
      await appendLineMessageToLog(supabase, existing.id, lineMessage);
      return;
    }
    const { error } = await supabase.from("line_message_log").insert({
      line_user_id: userId,
      status: "collecting",
      messages: [lineMessage],
    });
    if (error) console.error("Fallback message was not logged:", error.code || "unknown");
  };

  const receivedAt = Number.isFinite(event.timestamp) ? new Date(event.timestamp) : new Date();
  const result = await intakeMedicineFallback(
    text,
    // The message id identifies the same message when the event id is missing.
    normalizeEventId(event.webhookEventId) ??
      (/^\d{1,40}$/.test(String(event.message?.id ?? "")) ? `message:${event.message!.id}` : null),
    receivedAt,
    {
      insertSubmission: (row) => supabase.from("site_form_submissions").insert(row),
      route: (requestId) => supabase.rpc("route_site_form_submission", { p_request_id: requestId }),
      overLimit: () =>
        isOverIdentifiedLimit({
          consume: (args) => supabase.rpc("consume_public_entry_limit", args),
          subject: userId,
          scope: "line_form_fallback",
          limits: LINE_FORM_FALLBACK_LIMITS,
          pepper: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
        }),
      keepMessage,
      notifyStaff: (payload) => postStaffNotice(payload),
      findStored: async (requestId) => {
        const { data } = await supabase.from("site_form_submissions")
          .select("notified_at").eq("request_id", requestId).maybeSingle();
        return data ? { announced: Boolean(data.notified_at) } : null;
      },
      markAnnounced: async (requestId) => {
        const { error } = await supabase.from("site_form_submissions")
          .update({ notified_at: new Date().toISOString() }).eq("request_id", requestId);
        if (error) console.error("notified_at was not saved:", error.code || "unknown");
      },
      reply: (replyText) =>
        event.replyToken
          ? replyLineMessages(channelAccessToken, event.replyToken, [{ type: "text", text: replyText }])
          : Promise.resolve(),
    },
  );
  console.log("Condolence fallback handled:", { line_user_id: userId, outcome: result.outcome });
}
