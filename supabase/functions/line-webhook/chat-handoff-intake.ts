import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isChatHandoff, latestChatHandoff, parseChatHandoff } from "../_shared/chat-handoff.ts";
import {
  isOverIdentifiedLimit,
  LINE_CHAT_HANDOFF_LIMITS,
} from "../_shared/public-entry-guard.ts";
import { CONTACT_REQUEST_FLEX, HANDOFF_RECEIVED_FLEX, replyLineMessages } from "./line-reply.ts";
import { NOTICE_TIMEOUT_MS, postStaffNotice } from "./staff-notice.ts";
import { findTalkLog } from "./talk-log.ts";
import type { TalkLogMessage } from "./types.ts";

export const REPLY_TIMEOUT_MS = 10_000;

/**
 * Finds the talk log a handoff goes into. The log of a first-time sender is opened with the
 * answers already in it: `stored` says that they need not be appended.
 */
export async function findOrOpenLog(
  supabase: SupabaseClient,
  userId: string,
  message: TalkLogMessage,
) {
  // Look again when a read fails, or when another message from the same person opens the log
  // first (unique index). The answers must not get lost over either.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: found, error } = await findTalkLog(supabase, userId);
    if (found) return { data: found, stored: false };
    if (error) {
      console.error("handoff_log_read");
      continue;
    }
    const { data: opened } = await supabase.from("line_message_log").insert({
      line_user_id: userId,
      status: "collecting",
      messages: [message],
    }).select("id, patient_id, status, messages").single();
    if (opened) return { data: opened, stored: true };
    console.error("handoff_log_insert");
  }
  return { data: null, stored: false };
}

// Stands in for the name and the number in the staff e-mail, which never carries what was typed.
const CONTACT_IN_NOTICE = {
  /** No phone number in the talk yet: the reply asks for both. */
  missing: "（自動返信で確認中）",
  /** The details may be in the talk, but they could not be read or stored: the reply asks, too. */
  unclear: "（LINEのトークを確認）",
  /** The details were sent, but this message did not register the patient. */
  received: "（LINEのトークを確認）",
  registered: "（CRMに登録済み）",
} as const;
export type HandoffState = keyof typeof CONTACT_IN_NOTICE;

/**
 * Tells the sender and then the staff that the answers, or the name and number asked for in
 * return, arrived. Call it only after trying to store them, so that a slow reply or mail
 * server cannot cost the consultation.
 * `messages` is the talk log including this text.
 */
export async function acknowledgeChatHandoff(input: {
  supabase: SupabaseClient;
  userId: string;
  pepper: string;
  channelAccessToken: string;
  replyToken?: string;
  text: string;
  messages: TalkLogMessage[];
  state: HandoffState;
}): Promise<void> {
  const { state } = input;
  if (input.replyToken) {
    const asks = state === "missing" || state === "unclear";
    await replyLineMessages(input.channelAccessToken, input.replyToken, [
      asks ? CONTACT_REQUEST_FLEX : HANDOFF_RECEIVED_FLEX,
    ], REPLY_TIMEOUT_MS);
  }

  // The same answers sent again. With a name or number added to them, the staff should hear of it.
  const own = isChatHandoff(input.text) ? parseChatHandoff(input.text) : null;
  if (own && input.messages.filter((message) => message?.text === input.text).length > 1) return;

  // The limit only protects the staff mailbox. A broken counter must not hide a consultation.
  const overLimit = await isOverIdentifiedLimit({
    consume: (args) => input.supabase.rpc("consume_public_entry_limit", args),
    subject: input.userId,
    scope: "line_chat_handoff",
    limits: LINE_CHAT_HANDOFF_LIMITS,
    pepper: input.pepper,
    whenUnavailable: "allow",
  });
  if (overLimit) return;

  // A name and number sent on their own say nothing about the case: the answers are in the talk.
  const handoff = own ?? latestChatHandoff(input.messages) ?? parseChatHandoff("");
  const sent = await postStaffNotice({
    source: "line",
    type: "chat_handoff",
    name: CONTACT_IN_NOTICE[state],
    phone: CONTACT_IN_NOTICE[state],
    area: handoff.pref + handoff.area,
    accident_date: handoff.accident_date,
    inquiry_type: handoff.inquiry_type,
    accident_type: handoff.accident_situation,
    patient_id: "",
  }, NOTICE_TIMEOUT_MS);
  if (!sent) console.error("handoff_notice");
}
