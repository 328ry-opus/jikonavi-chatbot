/**
 * LINE Webhook Edge Function
 * Receives LINE message events, accumulates conversation per user,
 * and auto-registers patients in CRM when enough info is gathered.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  isOverIdentifiedLimit,
  LINE_TALK_AI_LIMITS,
} from "../_shared/public-entry-guard.ts";
import { isMedicineFallback } from "../_shared/site-form-fallback.ts";
import {
  extractionText,
  isChatHandoff,
  latestChatHandoff,
  mayHoldPhone,
} from "../_shared/chat-handoff.ts";
import { linkChatHandoff } from "../_shared/chat-handoff-link.ts";
import {
  acknowledgeChatHandoff,
  findOrOpenLog,
  type HandoffState,
  REPLY_TIMEOUT_MS,
} from "./chat-handoff-intake.ts";

import { timingSafeEqual } from "../_shared/auth-utils.ts";
import {
  buildLineFollowupNote,
  normalizeEventId,
  recordLineFollowup,
} from "../_shared/line-followup.ts";
import { HANDOFF_RECEIVED_FLEX, replyFormGuidance, replyLineMessages } from "./line-reply.ts";
import { handleMedicineFallback } from "./medicine-fallback.ts";
import { HANDOFF_AI_TIMEOUT_MS, registerPatient, tryExtractPatientInfo } from "./patient-intake.ts";
import { notifyStaff } from "./staff-notice.ts";
import {
  appendLineMessageToLog,
  findTalkLog,
  isFallbackOnlyLog,
  messagesWith,
} from "./talk-log.ts";
import type { LineWebhookPayload, TalkLogMessage } from "./types.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Line-Signature",
};
const MAX_PAYLOAD_BYTES = 256 * 1024;

// Keep in sync with SUBMIT_NOTICE_TEXT in liff-form.html. The LIFF form sends
// this as the user's own message (liff.sendMessages) purely so the user shows
// up in the OA Manager chat list; the patient is already registered by
// line-form, so it must not reach extraction, guidance replies, or notes.
const FORM_SUBMIT_NOTICE_TEXT = "相談フォームを送信しました";

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: CORS_HEADERS,
    });
  }

  const headers = { ...CORS_HEADERS, "Content-Type": "application/json" };

  try {
    const channelSecret = Deno.env.get("LINE_CHANNEL_SECRET");
    const channelAccessToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
    if (!channelSecret || !channelAccessToken) {
      throw new Error("LINE credentials not set");
    }

    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
        return new Response(JSON.stringify({ error: "Payload too large" }), {
          status: 413,
          headers,
        });
      }
    }

    // ── Signature verification ──
    const body = await req.text();
    const bodySize = new TextEncoder().encode(body).length;
    if (bodySize > MAX_PAYLOAD_BYTES) {
      return new Response(JSON.stringify({ error: "Payload too large" }), {
        status: 413,
        headers,
      });
    }

    const signature = req.headers.get("X-Line-Signature") || "";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(channelSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(body),
    );
    const expectedSig = btoa(String.fromCharCode(...new Uint8Array(sig)));

    if (!(await timingSafeEqual(signature, expectedSig))) {
      console.error("Signature mismatch");
      return new Response(JSON.stringify({ error: "Invalid signature" }), {
        status: 401,
        headers,
      });
    }

    const payload = JSON.parse(body) as LineWebhookPayload;
    const events = payload.events || [];

    if (events.length === 0) {
      // Webhook verification request from LINE
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers,
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !supabaseKey) {
      throw new Error("Supabase credentials not set");
    }
    const supabase = createClient(supabaseUrl, supabaseKey);

    const apiKey = Deno.env.get("GEMINI_API_KEY");

    for (const event of events) {
      if (event.type !== "message" || event.message?.type !== "text") continue;

      const userId = event.source?.userId;
      const text = event.message.text;
      const timestamp = event.timestamp;

      if (!userId || !text) continue;

      if (text.trim() === FORM_SUBMIT_NOTICE_TEXT) {
        console.log("Form-submit notice received, skipping", {
          line_user_id: userId,
        });
        continue;
      }

      console.log("LINE message received:", {
        line_user_id: userId,
        text_length: text.length,
      });

      // A condolence application pasted from the site form after it could not be
      // sent. It is an application, not a consultation: store it the way the site
      // form does and keep it away from patient registration, the form guidance
      // reply and the patient notes below.
      if (isMedicineFallback(text)) {
        await handleMedicineFallback(supabase, channelAccessToken, event, userId, text);
        continue;
      }

      // Answers carried over from the site chat take the ordinary path below. The text is
      // stored first; then the sender and the staff are told once that it arrived.
      const chatHandoff = isChatHandoff(text);
      const handoffLog = chatHandoff
        ? await findOrOpenLog(supabase, userId, { text, timestamp, role: "user" })
        : null;
      const acknowledge = (messages: TalkLogMessage[], state: HandoffState) =>
        acknowledgeChatHandoff({
          supabase,
          userId,
          pepper: supabaseKey,
          channelAccessToken,
          replyToken: event.replyToken,
          text,
          messages,
          state,
        });

      // ── Atomic upsert: claim or get existing log for this user ──
      const { data: existing } = handoffLog ?? await findTalkLog(supabase, userId);

      if (chatHandoff && !existing) {
        // No log could be written or read: the staff notice is the only trace left.
        await acknowledge([], "unclear");
        continue;
      }

      if (existing?.status === "registered") {
        // Already registered — append message to log AND to patient notes.
        // The LINE event id and the patient the message was received for are
        // stored next to the message: the database compares them with the events
        // it has recorded, so a recontact that was missed (fallback below) can be
        // picked up later without guessing by time — also after the LINE user
        // registers again and this log row is re-linked to a new patient.
        const eventId = normalizeEventId(event.webhookEventId);
        const lineMessage = {
          text,
          timestamp,
          role: "user",
          ...(eventId && existing.patient_id
            ? { event_id: eventId, patient_id: existing.patient_id }
            : {}),
        };
        const appended = await appendLineMessageToLog(supabase, existing.id, lineMessage);
        if (chatHandoff) {
          await acknowledge(messagesWith(lineMessage, appended, existing.messages), "registered");
        }
        if (!appended) continue;

        // Append to patient notes so staff can see follow-up messages. When the
        // patient is already closed in the CRM (キャンセル / 完了 / ゴミ箱), the same
        // database call records it as an open "LINE recontact" for the dashboard.
        // The LINE event id makes the call safe to repeat (written once per event).
        let followup = null;
        if (existing.patient_id && text) {
          followup = await recordLineFollowup(
            (name, args) => supabase.rpc(name, args),
            existing.patient_id,
            buildLineFollowupNote(text),
            eventId,
          );
          if (!followup.saved) {
            // The message itself is in line_message_log (appended above); only the
            // note is missing. Kept at 200 so LINE does not redeliver the whole event.
            console.error(
              `Follow-up note was not saved for patient ${existing.patient_id}`,
            );
          }
        }

        console.log(
          `User ${userId} already registered as ${existing.patient_id}, appending message + notes`,
          followup
            ? {
              saved: followup.saved,
              recontact: followup.recontact,
              opened: followup.opened,
              duplicate: followup.duplicate,
              used_fallback: followup.usedFallback,
            }
            : {},
        );
        continue;
      }

      if (existing?.status === "registering") {
        if (chatHandoff) {
          const lineMessage = { text, timestamp, role: "user" };
          const appended = await appendLineMessageToLog(supabase, existing.id, lineMessage);
          await acknowledge(messagesWith(lineMessage, appended, existing.messages), "received");
        }
        // Another instance is currently processing — skip to avoid duplicates
        console.log(
          `User ${userId} is being registered by another instance, skipping`,
        );
        continue;
      }

      if (existing?.status === "collecting") {
        // Accumulating messages — add this one and re-evaluate
        const lineMessage = {
          text,
          timestamp,
          role: "user",
        };
        const appended = handoffLog?.stored
          ? existing
          : await appendLineMessageToLog(supabase, existing.id, lineMessage);
        const messages = messagesWith(lineMessage, appended, existing.messages);
        const allText = extractionText(messages);
        const handoff = latestChatHandoff(messages);
        // Nobody is registered without a phone number, so a handoff without one is answered at
        // once. With one, only the AI can tell whether the name is there too: the sender and
        // the staff then hear once, after it has looked.
        const answerLater = chatHandoff && !!appended && mayHoldPhone(allText);
        // Our reply to a handoff asks for a name and a number. Whoever then sends a number must
        // not be met with silence: not when something fails, nor when the AI finds no name.
        const contactSent = !chatHandoff && !!handoff && mayHoldPhone(allText);
        if (chatHandoff && !answerLater) {
          await acknowledge(messages, appended ? "missing" : "unclear");
        }
        if (!appended) {
          if (contactSent) await acknowledge(messages, "received");
          continue;
        }

        // A log that so far holds only pasted applications was never greeted:
        // this is the person's first consultation message, so guide them to
        // the form exactly as a new user would be.
        if (event.replyToken && isFallbackOnlyLog(existing.messages) && !chatHandoff) {
          await replyFormGuidance(channelAccessToken, event.replyToken);
        }

        // What the sender and the staff are told at the end. It stays set whatever fails, an
        // exception included; null means that there is nothing to tell.
        let state: HandoffState | null = answerLater ? "unclear" : contactSent ? "received" : null;
        try {
          // Try to extract patient info from accumulated messages. Past the limit the
          // message stays in the log for staff, and only the paid AI call is skipped.
          const overAiLimit = apiKey && await isOverIdentifiedLimit({
            consume: (args) => supabase.rpc("consume_public_entry_limit", args),
            subject: userId,
            scope: "line_talk",
            limits: LINE_TALK_AI_LIMITS,
            pepper: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
          });
          if (apiKey && !overAiLimit) {
            const result = await tryExtractPatientInfo(
              apiKey,
              allText,
              handoff ? HANDOFF_AI_TIMEOUT_MS : undefined,
            );

            if (
              result && result.has_enough_info === true && result.patient_name &&
              result.phone
            ) {
              if (answerLater) state = "received";
              // Claim: set status to 'registering' atomically
              const { data: claimed, error: claimError } = await supabase.from("line_message_log")
                .update({
                  status: "registering",
                  updated_at: new Date().toISOString(),
                })
                .eq("id", existing.id)
                .eq("status", "collecting")
                .select("id")
                .maybeSingle();

              if (claimed) {
                const patientId = await registerPatient(
                  supabase,
                  apiKey,
                  result,
                  userId,
                  handoff,
                );
                if (patientId) {
                  state = null;
                  await supabase.from("line_message_log").update({
                    status: "registered",
                    patient_id: patientId,
                    parsed_data: result,
                    updated_at: new Date().toISOString(),
                  }).eq("id", existing.id);
                  console.log(
                    `Registered patient ${patientId} from LINE user ${userId}`,
                  );
                  // They were asked for both, so tell them that both arrived.
                  if (handoff && event.replyToken && (answerLater || !chatHandoff)) {
                    await replyLineMessages(channelAccessToken, event.replyToken, [
                      HANDOFF_RECEIVED_FLEX,
                    ], REPLY_TIMEOUT_MS);
                  }
                  await notifyStaff(result, patientId, handoff);
                  if (handoff?.receipt) await linkChatHandoff(supabase, handoff.receipt, patientId);
                } else {
                  // Registration failed — revert to collecting
                  await supabase.from("line_message_log").update({
                    status: "collecting",
                    updated_at: new Date().toISOString(),
                  }).eq("id", existing.id);
                }
              } else if (contactSent && !claimError) {
                // Another message from the same person is registering and answers for itself.
                state = null;
              }
            } else if (contactSent && result && !mayHoldPhone(text)) {
              // Read, but still incomplete: the staff heard of the number when it came.
              state = null;
            }
          }
        } finally {
          if (state) await acknowledge(messages, state);
        }
        continue;
      }

      // ── New user — create log entry and evaluate first message ──
      const messages = [{ text, timestamp, role: "user" }];
      let logStatus = "collecting";
      let patientId = null;
      let parsedData = null;

      // Insert log entry first (claim this user)
      const { data: newLog } = await supabase.from("line_message_log").insert({
        line_user_id: userId,
        status: "collecting",
        messages,
      }).select("id").single();

      // First contact: guide to the LIFF form via reply message (free tier).
      // Sent before the Gemini call so the reply token stays fresh; existing
      // users (collecting/registered) are never nagged.
      if (newLog && event.replyToken) {
        await replyFormGuidance(channelAccessToken, event.replyToken);
      }

      const overFirstAiLimit = apiKey && newLog && await isOverIdentifiedLimit({
        consume: (args) => supabase.rpc("consume_public_entry_limit", args),
        subject: userId,
        scope: "line_talk",
        limits: LINE_TALK_AI_LIMITS,
        pepper: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      });
      if (apiKey && newLog && !overFirstAiLimit) {
        const result = await tryExtractPatientInfo(apiKey, text);
        if (
          result && result.has_enough_info === true && result.patient_name &&
          result.phone
        ) {
          // Claim for registration
          const { data: claimed } = await supabase.from("line_message_log")
            .update({ status: "registering" })
            .eq("id", newLog.id)
            .eq("status", "collecting")
            .select("id")
            .maybeSingle();

          if (claimed) {
            patientId = await registerPatient(supabase, apiKey, result, userId);
            if (patientId) {
              logStatus = "registered";
              parsedData = result;
              console.log(
                `Registered patient ${patientId} from first LINE message`,
              );
              await notifyStaff(result, patientId);
            } else {
              logStatus = "collecting";
            }
            await supabase.from("line_message_log").update({
              status: logStatus,
              patient_id: patientId,
              parsed_data: parsedData,
              updated_at: new Date().toISOString(),
            }).eq("id", newLog.id);
          }
        }
      }
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error("LINE webhook error:", errorMessage);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers,
    });
  }
});
