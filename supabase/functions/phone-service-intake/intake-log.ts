/**
 * phone_service_log: one row per e-mail, keyed by its message id.
 */

// ── Helper: log to phone_service_log (upsert to update claimed row) ──
export async function logEntry(
  supabase: any,
  messageId: string,
  patientId: string | null,
  status: string,
  rawBody: string,
  parsedData: any,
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
