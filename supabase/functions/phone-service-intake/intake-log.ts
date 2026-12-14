/**
 * phone_service_log: one row per e-mail, keyed by its message id.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// ── Helper: log to phone_service_log (upsert to update claimed row) ──
export async function logEntry(
  supabase: SupabaseClient,
  messageId: string,
  patientId: string | null,
  status: string,
  rawBody: string,
  parsedData: Record<string, unknown> | null,
  errorMessage: string | null,
) {
  try {
    await supabase.from("phone_service_log").upsert({
      message_id: messageId,
      patient_id: patientId,
      status,
      raw_body: rawBody,
      parsed_data: parsedData,
      error_message: errorMessage,
      processed_at: new Date().toISOString(),
    }, { onConflict: "message_id" });
  } catch (e) {
    console.error("Log entry failed:", e);
  }
}
