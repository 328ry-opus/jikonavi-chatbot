import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { messageHandoff, parseChatHandoff } from "../_shared/chat-handoff.ts";
import {
  isOverIdentifiedLimit,
  LINE_CHAT_HANDOFF_LIMITS,
} from "../_shared/public-entry-guard.ts";
import { chatHandoffFlex, replyLineMessages } from "./line-reply.ts";
import { postStaffNotice } from "./staff-notice.ts";
import { findTalkLog } from "./talk-log.ts";
import type { TalkLogMessage } from "./types.ts";

const NOTICE_TIMEOUT_MS = 10_000;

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

/**
 * Tells the sender and then the staff that the answers arrived. Call it only after trying to
 * store them, so that a slow reply or mail server cannot cost the consultation.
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
  registered: boolean;
}): Promise<void> {
  if (input.replyToken) {
    await replyLineMessages(input.channelAccessToken, input.replyToken, [
      chatHandoffFlex(input.registered),
    ]);
  }

  const handoff = parseChatHandoff(input.text);
  const copies = input.messages.filter((message) =>
    handoff.receipt && messageHandoff(message)?.receipt === handoff.receipt
  );
  if (copies.length > 1) return;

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

  const contact = input.registered ? "（CRMに登録済み）" : "（LINEで確認中）";
  const sent = await postStaffNotice({
    source: "line",
    type: "chat_handoff",
    name: contact,
    phone: contact,
    area: handoff.pref + handoff.area,
    accident_date: handoff.accident_date,
    inquiry_type: handoff.inquiry_type,
    accident_type: handoff.accident_situation,
    patient_id: "",
  }, NOTICE_TIMEOUT_MS);
  if (!sent) console.error("handoff_notice");
}
