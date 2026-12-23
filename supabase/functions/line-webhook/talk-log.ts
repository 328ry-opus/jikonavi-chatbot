/**
 * The per-user talk log (line_message_log.messages).
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { TalkLogMessage } from "./types.ts";

// Marks a pasted site-form application inside line_message_log.messages.
export const FORM_FALLBACK_KIND = "form_fallback";

export function isFallbackOnlyLog(messages: unknown): boolean {
  return Array.isArray(messages) && messages.length > 0 &&
    messages.every((m: { kind?: unknown } | null | undefined) =>
      m?.kind === FORM_FALLBACK_KIND
    );
}

/** The newest talk log of this LINE user. */
export function findTalkLog(supabase: SupabaseClient, userId: string) {
  return supabase
    .from("line_message_log")
    .select("id, patient_id, status, messages")
    .eq("line_user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
}

export async function appendLineMessageToLog(
  supabase: SupabaseClient,
  logId: string,
  lineMessage: TalkLogMessage,
): Promise<{ messages?: unknown } | null> {
  const { data, error } = await supabase.rpc("append_to_array_column", {
    p_table_name: "line_message_log",
    p_row_id: logId,
    p_array_column: "messages",
    p_value: lineMessage,
  });
  if (error) {
    console.error(`append_to_array_column failed for log ${logId}:`, error.message);
    return null;
  }
  return data;
}

/** The whole talk including `message`, also when the append failed or did not return it. */
export function messagesWith(
  message: TalkLogMessage,
  appended: { messages?: unknown } | null,
  before: unknown,
): TalkLogMessage[] {
  if (Array.isArray(appended?.messages)) return appended.messages;
  return [...(Array.isArray(before) ? before : []), message];
}
