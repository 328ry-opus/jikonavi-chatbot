/**
 * Links the LINE user's talk log (line_message_log) to the new patient.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { latestChatHandoff } from "../_shared/chat-handoff.ts";
import { linkChatHandoff } from "../_shared/chat-handoff-link.ts";

export async function linkLineMessageLog(
  supabase: SupabaseClient,
  lineUserId: string,
  patientId: string,
): Promise<void> {
  const { data: existing, error: selectError } = await supabase
    .from("line_message_log")
    .select("id, messages")
    .eq("line_user_id", lineUserId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (selectError) throw selectError;

  if (existing) {
    const { error } = await supabase.from("line_message_log").update({
      status: "registered",
      patient_id: patientId,
      updated_at: new Date().toISOString(),
    }).eq("id", existing.id);
    if (error) throw error;
    const handoff = latestChatHandoff(existing.messages);
    if (handoff?.receipt) await linkChatHandoff(supabase, handoff.receipt, patientId);
    return;
  }

  const { error } = await supabase.from("line_message_log").insert({
    line_user_id: lineUserId,
    status: "registered",
    messages: [],
    patient_id: patientId,
  });
  if (error) throw error;
}
