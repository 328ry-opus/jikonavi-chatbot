import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// Attribution is best effort. Never replace an existing conversion or its metadata.
export async function linkChatHandoff(
  supabase: SupabaseClient,
  receipt: string,
  patientId: string,
): Promise<void> {
  if (!/^C-[0-9A-F]{8}$/.test(receipt)) return;
  try {
    const now = new Date();
    const since = new Date(now.getTime() - 30 * 86400_000).toISOString();
    const { data: event, error } = await supabase.from("chat_events")
      .select("session_id, variant, experiment_id, scenario_version")
      .eq("event", "navigate")
      .eq("node", "line_continue")
      .like("session_id", receipt.slice(2).toLowerCase() + "-%")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !event) {
      console.error(error ? "handoff_event_read" : "handoff_event_missing");
      return;
    }
    const conversion = {
      patient_id: patientId,
      converted: true,
      variant: event.variant,
      experiment_id: event.experiment_id,
      scenario_version: event.scenario_version,
    };
    const { data: inserted, error: insertError } = await supabase.from("chat_sessions").upsert({
      session_id: event.session_id,
      user_name: "",
      started_at: now.toISOString(),
      message_count: 0,
      used_ai: false,
      device_type: "mobile",
      ...conversion,
    }, { onConflict: "session_id", ignoreDuplicates: true }).select("session_id").maybeSingle();
    if (insertError) {
      console.error("handoff_session_insert");
      return;
    }
    if (inserted) return;

    const { error: updateError } = await supabase.from("chat_sessions")
      .update(conversion)
      .eq("session_id", event.session_id)
      .or('patient_id.is.null,patient_id.eq.""');
    if (updateError) console.error("handoff_session_update");
  } catch {
    console.error("handoff_link");
  }
}
