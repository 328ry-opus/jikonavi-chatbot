/**
 * Records an existing inquiry on the clinic's activity log.
 */

// ── Helper: record existing inquiry in clinic activity_log (returns success) ──
export async function insertClinicActivityLog(
  supabase: any,
  clinicId: string,
  parsed: any,
): Promise<boolean> {
  const description = [
    "【電話代行】既存問い合わせ",
    parsed.patient_name ? `発信者: ${parsed.patient_name}` : "",
    parsed.requirement ? `要件: ${parsed.requirement}` : "",
    parsed.phone ? `TEL: ${parsed.phone}` : "",
    parsed.callback_time ? `折り返し希望: ${parsed.callback_time}` : "",
    parsed.extra_notes ? `備考: ${parsed.extra_notes}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const { error } = await supabase.from("activity_log").insert({
      patient_id: null,
      clinic_id: clinicId,
      action_type: "phone_inquiry",
      description,
      performed_by: "システム（電話代行）",
    });
    if (error) {
      console.error("Activity log insert error:", error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error("Activity log insert failed:", e);
    return false;
  }
}
