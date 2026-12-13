/**
 * The per-user talk log (line_message_log.messages).
 */

// Marks a pasted site-form application inside line_message_log.messages.
export const FORM_FALLBACK_KIND = "form_fallback";

export function isFallbackOnlyLog(messages: unknown): boolean {
  return Array.isArray(messages) && messages.length > 0 &&
    messages.every((m: any) => m?.kind === FORM_FALLBACK_KIND);
}

export async function appendLineMessageToLog(
  supabase: any,
  logId: string,
  lineMessage: {
    text: string;
    timestamp: number;
    role: string;
    event_id?: string;
    patient_id?: string;
    kind?: string;
  },
): Promise<any | null> {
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
