/**
 * Jikonavi LIFF consultation form Edge Function.
 * Receives structured LINE form submissions and registers patients in CRM.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

import { FORM_SUBMIT_LIMITS, isOverEntryLimit } from "../_shared/public-entry-guard.ts";
import { resolveNameKana, sanitizeKana } from "../_shared/name-utils.ts";
import { normalizePhone } from "../_shared/phone-utils.ts";
import { corsHeaders, jsonResponse } from "./http.ts";
import { notifyStaff } from "./staff-notice.ts";
import { linkLineMessageLog } from "./talk-log-link.ts";
import { type LineFormPayload, validatePayload } from "./validation.ts";

const MAX_PAYLOAD_BYTES = 32 * 1024;

const BLOCKED_PHONE_DIGITS = new Set(
  (Deno.env.get("CHAT_FORM_BLOCKED_PHONES") || "")
    .split(",")
    .map((value) => value.replace(/\D/g, ""))
    .filter(Boolean),
);

serve(async (request) => {
  const origin = request.headers.get("origin") || "";
  const headers = corsHeaders(origin);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, headers);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
    return jsonResponse({ error: "Payload too large" }, 413, headers);
  }

  let rawBody = "";
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse({ error: "Unable to read request body" }, 400, headers);
  }

  if (new TextEncoder().encode(rawBody).byteLength > MAX_PAYLOAD_BYTES) {
    return jsonResponse({ error: "Payload too large" }, 413, headers);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, headers);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse({ error: "Invalid payload" }, 400, headers);
  }

  const validated = validatePayload(parsed as LineFormPayload);
  if (!validated.data) {
    return jsonResponse(
      { success: false, error: validated.error },
      400,
      headers,
    );
  }

  const payload = validated.data;
  if (BLOCKED_PHONE_DIGITS.has(payload.phoneDigits)) {
    // Silent block, same intent as chat-form: the sender sees the normal
    // completion screen so they do not retry; nothing is registered.
    console.warn("Blocked line-form submission (phone blocklist):", {
      phone: payload.phoneDigits,
      has_line_user_id: Boolean(payload.lineUserId),
    });
    return jsonResponse(
      { success: true, patient_id: null, blocked: true },
      200,
      headers,
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !supabaseKey) {
    console.error("Supabase credentials not set");
    return jsonResponse(
      { success: false, error: "Internal server error" },
      500,
      headers,
    );
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const overLimit = await isOverEntryLimit({
    consume: (args) => supabase.rpc("consume_public_entry_limit", args),
    req: request,
    scope: "line_form",
    limits: FORM_SUBMIT_LIMITS,
    pepper: supabaseKey,
    whenUnavailable: "allow",
  });
  if (overLimit) {
    // The form answers any failure with its "try again or call us" message.
    return jsonResponse(
      { success: false, error: "Too many requests" },
      429,
      headers,
    );
  }

  const formattedPhone = normalizePhone(payload.phoneDigits);
  const address = payload.pref + payload.area;
  const geminiApiKey = Deno.env.get("GEMINI_API_KEY") || "";
  const resolvedName = geminiApiKey
    ? await resolveNameKana(geminiApiKey, payload.name)
    : {
      nameKana: sanitizeKana(payload.name),
      nameKanji: "",
      kanaPredicted: false,
    };

  let duplicateNote = "";
  try {
    const { data: duplicates, error } = await supabase.rpc(
      "find_duplicate_patients",
      {
        p_phone: formattedPhone || null,
        p_name_kana: resolvedName.nameKana || null,
        p_exclude_id: null,
      },
    );
    if (error) {
      console.warn("Duplicate check failed:", error.message);
    } else if (duplicates?.length) {
      duplicateNote = `\n【重複の可能性】既存患者: ${
        duplicates.map((
          duplicate: { name_kanji?: string; id: string; status?: string },
        ) =>
          `${duplicate.name_kanji || duplicate.id}(${duplicate.status || ""})`
        ).join(", ")
      }`;
    }
  } catch (error) {
    console.warn("Duplicate check failed:", error);
  }

  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const today = jst.toISOString().slice(0, 10);
  const time = jst.toISOString().slice(11, 16);
  const symptomText = payload.symptoms.join("、");
  const notes = [
    "【LINE経由・フォーム】",
    `事故状況: ${payload.accidentSituation}`,
    `症状: ${symptomText}`,
    `希望エリア: ${address}`,
    `連絡希望: ${payload.contactTime}`,
    payload.lineUserId ? `LINE User ID: ${payload.lineUserId}` : "",
    payload.liffContextType ? `LIFF Context: ${payload.liffContextType}` : "",
    resolvedName.kanaPredicted
      ? `ふりがな「${resolvedName.nameKana}」はAI予測です（要確認）`
      : "",
  ].filter(Boolean).join("\n") + duplicateNote;

  const patientId = "p" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const { error: patientError } = await supabase.from("patients").insert({
    id: patientId,
    name_kanji: resolvedName.nameKanji || payload.name,
    name_kana: resolvedName.nameKana || "",
    phone: formattedPhone,
    pref: payload.pref || null,
    area: payload.area,
    address,
    channel: "line",
    status: "問合せ受付",
    staff: "ボット",
    inquiry_date: today,
    inquiry_time: time,
    accident_date: payload.accidentDate,
    injury_part: symptomText,
    next_date: today,
    notes,
    check_permission: false,
    check_clinic: false,
    check_contacted: false,
    check_sent: false,
  });

  if (patientError) {
    console.error("Patient insert error:", patientError.message);
    return jsonResponse(
      { success: false, error: "Patient registration failed" },
      500,
      headers,
    );
  }

  if (payload.lineUserId) {
    // This value is client-provided and is not authenticated. The risk is
    // equivalent to the existing unauthenticated public chat form.
    try {
      await linkLineMessageLog(supabase, payload.lineUserId, patientId);
    } catch (error) {
      console.error("LINE message log link failed:", error);
    }
  }

  await notifyStaff(payload, formattedPhone, address, patientId);

  return jsonResponse({ success: true, patient_id: patientId }, 200, headers);
});
