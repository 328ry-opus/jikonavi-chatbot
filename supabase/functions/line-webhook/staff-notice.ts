/**
 * Staff notices sent through the GAS webhook.
 */
import { generateHmacSignature } from "../_shared/auth-utils.ts";
import { type ChatHandoff, handoffArea } from "../_shared/chat-handoff.ts";
import type { ExtractedPatientInfo } from "./types.ts";

export const NOTICE_TIMEOUT_MS = 10_000;

// ── Notify staff via GAS webhook ──
export async function notifyStaff(
  info: ExtractedPatientInfo,
  patientId: string,
  handoff?: ChatHandoff | null,
) {
  const sent = await postStaffNotice({
    source: "line",
    type: "new_patient",
    name: info.patient_name || "",
    phone: info.phone || "",
    area: handoff ? handoffArea(handoff, info.preferred_area).address : info.preferred_area || "",
    ...(handoff ? {
      accident_date: handoff.accident_date || info.accident_date || "",
      inquiry_type: handoff.inquiry_type,
    } : {}),
    accident_detail: info.accident_detail || "",
    patient_id: patientId,
  }, handoff ? NOTICE_TIMEOUT_MS : undefined);
  // For most chat handoffs this is the only e-mail, so a lost one has to leave a trace.
  if (handoff && !sent) console.error("handoff_notice");
}

// With a timeout the answer is also read: the receiver returns 200 even when it could not
// send the e-mail, and only `success: true` means that it did.
export async function postStaffNotice(
  payload: Record<string, string>,
  timeoutMs?: number,
): Promise<boolean> {
  const GAS_WEBHOOK_URL = Deno.env.get("GAS_NOTIFY_WEBHOOK_URL");
  const webhookSecret = Deno.env.get("GAS_WEBHOOK_SECRET");
  if (!GAS_WEBHOOK_URL) return false;

  try {
    const bodyStr = JSON.stringify(payload);
    // Build URL with HMAC signature as query params (GAS can't read custom headers)
    let fetchUrl = GAS_WEBHOOK_URL;
    if (webhookSecret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signedPayload = `${timestamp}.${bodyStr}`;
      const sig = await generateHmacSignature(signedPayload, webhookSecret);
      const sep = GAS_WEBHOOK_URL.includes("?") ? "&" : "?";
      fetchUrl =
        `${GAS_WEBHOOK_URL}${sep}ts=${timestamp}&sig=${encodeURIComponent(sig)}`;
    }

    const res = await fetch(fetchUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      redirect: "follow",
      body: bodyStr,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    if (!timeoutMs || !res.ok) return res.ok;
    const answer = await res.json().catch(() => null);
    return answer?.success === true;
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error("GAS notification failed:", errorMessage);
    return false;
  }
}
