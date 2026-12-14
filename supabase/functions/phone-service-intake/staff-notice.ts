/**
 * Staff notices sent through the GAS webhook.
 */
import { generateHmacSignature } from "../_shared/auth-utils.ts";
import type { ParsedPhoneIntake } from "./parsed-intake.ts";

// The parsed e-mail plus what the handler adds to it before notifying.
export type NoticeIntake = ParsedPhoneIntake & {
  patient_id?: string;
  name_kana?: string;
  matched_clinic_id?: string | null;
};

// ── Helper: GAS webhook notification ──
export async function notifyStaff(
  type: string,
  parsed: NoticeIntake | null,
  rawBody: string,
) {
  const GAS_WEBHOOK_URL = Deno.env.get("GAS_NOTIFY_WEBHOOK_URL");
  const webhookSecret = Deno.env.get("GAS_WEBHOOK_SECRET");
  if (!GAS_WEBHOOK_URL) {
    console.error("GAS_NOTIFY_WEBHOOK_URL not set");
    return;
  }

  try {
    const payload: Record<string, string> = { source: "phone-service", type };

    if (type === "new_patient" && parsed) {
      payload.name = parsed.patient_name || "";
      payload.phone = parsed.phone || "";
      payload.area = parsed.preferred_area || "";
      payload.requirement = parsed.requirement || "";
      payload.accident_detail = parsed.accident_detail || "";
      payload.callback_time = parsed.callback_time || "";
      payload.patient_id = parsed.patient_id || "";
    } else if (type === "existing_inquiry" && parsed) {
      payload.name = parsed.patient_name || "";
      payload.phone = parsed.phone || "";
      payload.requirement = parsed.requirement || "";
      payload.raw_body = rawBody;
    } else {
      // parse_error
      payload.raw_body = rawBody;
    }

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
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      redirect: "follow",
      body: bodyStr,
    });
    console.log("GAS notify:", { status: res.status });
  } catch (e) {
    console.error("GAS notification failed:", e);
  }
}
