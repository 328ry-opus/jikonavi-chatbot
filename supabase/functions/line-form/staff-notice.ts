/**
 * Staff notice for a new LIFF form lead, sent through the GAS webhook.
 */
import { generateHmacSignature } from "../_shared/auth-utils.ts";
import { type ValidatedPayload } from "./validation.ts";

export async function notifyStaff(
  payload: ValidatedPayload,
  formattedPhone: string,
  address: string,
  patientId: string,
): Promise<void> {
  const webhookUrl = Deno.env.get("GAS_NOTIFY_WEBHOOK_URL");
  const webhookSecret = Deno.env.get("GAS_WEBHOOK_SECRET");
  if (!webhookUrl) return;

  // source must be "line": the GAS notifier rejects unknown sources
  // (fail-closed allowlist), and its LINE branch reads accident_type /
  // accident_detail / contact_time for the mail body.
  const body = JSON.stringify({
    source: "line",
    type: "new_patient",
    name: payload.name,
    phone: formattedPhone,
    area: address,
    accident_type: payload.accidentSituation,
    accident_date: payload.accidentDate,
    accident_detail: `症状: ${payload.symptoms.join("、")}`,
    contact_time: payload.contactTime,
    patient_id: patientId,
  });

  try {
    let fetchUrl = webhookUrl;
    if (webhookSecret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = await generateHmacSignature(
        `${timestamp}.${body}`,
        webhookSecret,
      );
      const separator = webhookUrl.includes("?") ? "&" : "?";
      fetchUrl = `${webhookUrl}${separator}ts=${timestamp}&sig=${
        encodeURIComponent(signature)
      }`;
    }

    const response = await fetch(fetchUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "application/json",
      },
      redirect: "follow",
      body,
    });
    const responseBody = await response.text();
    console.log("GAS webhook response:", {
      status: response.status,
      body: responseBody.slice(0, 300),
    });
    if (!response.ok) {
      console.error("GAS webhook non-2xx:", response.status);
    }
  } catch (error) {
    console.error("GAS notification failed:", error);
  }
}
