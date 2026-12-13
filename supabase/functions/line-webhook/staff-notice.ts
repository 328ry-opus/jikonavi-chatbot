/**
 * Staff notices sent through the GAS webhook.
 */
import { generateHmacSignature } from "../_shared/auth-utils.ts";
import type { ExtractedPatientInfo } from "./types.ts";

// ── Notify staff via GAS webhook ──
export async function notifyStaff(
  info: ExtractedPatientInfo,
  patientId: string,
) {
  await postStaffNotice({
    source: "line",
    type: "new_patient",
    name: info.patient_name || "",
    phone: info.phone || "",
    area: info.preferred_area || "",
    accident_detail: info.accident_detail || "",
    patient_id: patientId,
  });
}

export async function postStaffNotice(payload: Record<string, string>): Promise<boolean> {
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
    });
    // The receiver answers 200 only once the staff e-mail has been sent.
    return res.ok;
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error("GAS notification failed:", errorMessage);
    return false;
  }
}
