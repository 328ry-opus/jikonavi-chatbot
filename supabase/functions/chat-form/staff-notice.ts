/**
 * Staff e-mail for a new chat lead, sent through the GAS webhook.
 * A failure here never fails the submission: the patient is already stored.
 */

export async function notifyStaff(input: {
  form_data: Record<string, string>;
  phone: string;
  address: string;
  accidentSituation: string;
  accidentDate: string | null;
  rawAccidentDate: string;
  symptoms: string;
  page_url: unknown;
}): Promise<void> {
  const {
    form_data,
    phone,
    address,
    accidentSituation,
    accidentDate,
    rawAccidentDate,
    symptoms,
    page_url,
  } = input;
  const GAS_WEBHOOK_URL = Deno.env.get("GAS_NOTIFY_WEBHOOK_URL");
  const GAS_SECRET = Deno.env.get("GAS_WEBHOOK_SECRET");
  try {
    const gasBody = JSON.stringify({
      source: "chatbot",
      name: form_data.name || "",
      phone,
      area: address,
      inquiry_type: form_data.inquiry_type || "",
      accident_type: accidentSituation,
      accident_date: accidentDate || rawAccidentDate || "",
      symptoms: symptoms,
      contact_time: form_data.contact_time || "",
      page_url: page_url || "",
    });

    // HMAC signature for GAS webhook auth
    let gasUrl = GAS_WEBHOOK_URL!;
    if (GAS_SECRET) {
      const ts = Math.floor(Date.now() / 1000).toString();
      const signedPayload = ts + "." + gasBody;
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(GAS_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBuf = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(signedPayload),
      );
      const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
      gasUrl += (gasUrl.includes("?") ? "&" : "?") +
        `sig=${encodeURIComponent(sig)}&ts=${ts}`;
    }

    const gasRes = await fetch(gasUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "application/json",
      },
      redirect: "follow",
      body: gasBody,
    });
    const gasResBody = await gasRes.text();
    console.log("GAS webhook response:", {
      status: gasRes.status,
      body: gasResBody.slice(0, 300),
    });
    if (!gasRes.ok) {
      console.error("GAS webhook non-2xx:", gasRes.status);
    }
  } catch (e) {
    console.error("GAS notification failed:", e);
  }
}
