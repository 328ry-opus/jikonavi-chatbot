/**
 * Jikonavi Chat Form Edge Function
 * Receives form submissions from the chat widget and stores them in Supabase.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  EntryBodyError,
  FORM_SUBMIT_LIMITS,
  isOverEntryLimit,
  isValidSessionId,
  readEntryJson,
  sanitizeFormData,
} from "../_shared/public-entry-guard.ts";
import type { DuplicatePatient } from "../_shared/crm-types.ts";
import { corsHeaders } from "./cors.ts";
import { safeError, withSingleDbRetry } from "./db-retry.ts";
import {
  buildPatientNotes,
  formatPhone,
  normalizeArea,
  parseAccidentDate,
  validatePrefecture,
} from "./form-fields.ts";
import { resolveFormNameKana } from "./name-kana.ts";
import { notifyStaff } from "./staff-notice.ts";
import {
  BLOCKED_PHONE_DIGITS,
  isNintendoSwitchBrowser,
  normalizePhoneDigits,
  UNSUPPORTED_BROWSER_MESSAGE,
} from "./submission-guards.ts";

// ── Main handler ──────────────────────────────────────────
serve(async (req) => {
  const origin = req.headers.get("origin") || "";
  const headers = corsHeaders(origin);
  const requestUserAgent = req.headers.get("user-agent") || "";

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers });
  }

  try {
    const body = await readEntryJson(req);
    const {
      session_id,
      form_data: rawFormData,
      variant,
      experiment_id,
      scenario_version,
      page_url,
      user_agent,
      device_type,
    } = body;

    const form_data = sanitizeFormData(rawFormData);
    if (!isValidSessionId(session_id) || !form_data) {
      return new Response(
        JSON.stringify({ error: "session_id and form_data are required" }),
        {
          status: 400,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    if (isNintendoSwitchBrowser(requestUserAgent, typeof user_agent === "string" ? user_agent : null)) {
      console.warn("Blocked chat-form submission from unsupported browser:", {
        session_id,
        user_agent: requestUserAgent.slice(0, 160),
        reported_user_agent: String(user_agent || "").slice(0, 160),
      });
      return new Response(
        JSON.stringify({
          success: false,
          code: "unsupported_browser",
          message: UNSUPPORTED_BROWSER_MESSAGE,
        }),
        {
          status: 403,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !supabaseKey) {
      throw new Error("Supabase credentials not set");
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    const overLimit = await isOverEntryLimit({
      consume: (args) => supabase.rpc("consume_public_entry_limit", args),
      req,
      scope: "chat_form",
      limits: FORM_SUBMIT_LIMITS,
      pepper: supabaseKey,
      whenUnavailable: "allow",
    });
    if (overLimit) {
      // The widget answers any non-2xx response with its phone guidance.
      return new Response(
        JSON.stringify({ success: false, code: "rate_limited" }),
        {
          status: 429,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }
    const pref = validatePrefecture(form_data.pref);

    // Update session with form data
    const { error: sessionError } = await supabase.from("chat_sessions").upsert(
      {
        session_id,
        user_name: form_data.name || "",
        started_at: new Date().toISOString(),
        message_count: 0,
        used_ai: false,
        user_agent: user_agent || null,
        device_type: device_type || null,
      },
      { onConflict: "session_id", ignoreDuplicates: false },
    );
    if (sessionError) {
      console.error("Session upsert error:", sessionError.message);
    }

    // Store form submission as a message
    const { error: msgError } = await supabase.from("chat_messages").insert({
      session_id,
      role: "system",
      content: JSON.stringify({
        type: "form_submission",
        inquiry_type: form_data.inquiry_type || "",
        accident_type: form_data.accident_type || "",
        name: form_data.name || "",
        phone: form_data.phone || "",
        pref: pref || "",
        area: form_data.area || "",
        contact_time: form_data.contact_time || "",
        page_url: page_url || "",
        submitted_at: new Date().toISOString(),
      }),
      message_type: "form_submission",
    });
    if (msgError) console.error("Message insert error:", msgError.message);

    // ── Silent phone blocklist ───────────────────────────
    // Return the same success response the widget expects (it only checks
    // response.ok), so the sender sees the normal completion screen.
    if (BLOCKED_PHONE_DIGITS.has(normalizePhoneDigits(form_data.phone))) {
      console.warn("Blocked chat-form submission (phone blocklist):", {
        session_id,
        phone: normalizePhoneDigits(form_data.phone),
        page_url: page_url || "",
      });
      return new Response(
        JSON.stringify({ success: true, patient_id: null, blocked: true }),
        {
          status: 200,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    // ── Normalize area input ─────────────────────────────
    const { area, address } = normalizeArea(form_data, pref);

    // ── Normalize phone number ──────────────────────────
    const phone = formatPhone(form_data);

    // ── Resolve furigana (name_kana) — always katakana ────
    const { nameKana, kanaPredicted, nameKanjiFormatted } =
      await resolveFormNameKana(form_data);

    // ── Check for duplicate patients ────────────────────
    let dupNote = "";
    try {
      const { data: dups, error: dupError } = await withSingleDbRetry(
        "find_duplicate_patients",
        { session_id },
        () =>
          supabase.rpc("find_duplicate_patients", {
            p_phone: phone || null,
            p_name_kana: null,
            p_exclude_id: null,
          }),
      );
      if (dupError) {
        console.warn("Duplicate check skipped after retry failure", {
          session_id,
          error: safeError(dupError),
        });
      } else if (dups && dups.length > 0) {
        dupNote = `\n【重複の可能性】既存患者: ${
          dups.map((d: DuplicatePatient) =>
            `${d.name_kanji || d.id}(${d.status})`
          ).join(
            ", ",
          )
        }`;
      }
    } catch (e) {
      console.warn("Duplicate check skipped after retry exception", {
        session_id,
        error: safeError(e),
      });
    }

    // ── Create patient record in CRM ──────────────────────
    const now = new Date();
    const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const todayStr = jst.toISOString().slice(0, 10);
    const timeStr = jst.toISOString().slice(11, 16);
    const patientId = "p" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);

    // Normalize fields across A/B scenario variants
    const accidentSituation = form_data.accident_situation ||
      form_data.accident_type || "";
    const symptoms = form_data.symptoms || "";
    const injuryStatus = form_data.injury_status || "";
    const { rawAccidentDate, accidentDate, accidentDateNote } =
      parseAccidentDate(form_data);

    const notes = buildPatientNotes({
      form_data,
      accidentSituation,
      symptoms,
      injuryStatus,
      accidentDateNote,
      address,
      kanaPredicted,
      nameKana,
      dupNote,
    });

    let patientError: unknown = null;
    try {
      const insertResult = await withSingleDbRetry(
        "patients insert",
        { session_id },
        () =>
          supabase.from("patients").insert({
            id: patientId,
            name_kanji: nameKanjiFormatted || form_data.name || "",
            name_kana: nameKana,
            phone,
            pref,
            area,
            address,
            channel: "chat",
            status: "問合せ受付",
            staff: "ボット",
            inquiry_date: todayStr,
            inquiry_time: timeStr,
            accident_date: accidentDate,
            injury_part: symptoms,
            next_date: todayStr,
            notes,
            check_permission: false,
            check_clinic: false,
            check_contacted: false,
            check_sent: false,
          }),
        {
          knownId: patientId,
          verifyExisting: () =>
            supabase
              .from("patients")
              .select("id")
              .eq("id", patientId)
              .maybeSingle(),
        },
      );
      patientError = insertResult.error;
    } catch (error) {
      patientError = error;
    }

    if (patientError) {
      console.error("Patient insert error after retry:", {
        session_id,
        error: safeError(patientError),
      });
      return new Response(
        JSON.stringify({
          success: false,
          error: "Patient registration failed",
        }),
        {
          status: 500,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }

    // Link patient to chat session (include A/B variant)
    const { error: linkError } = await supabase.from("chat_sessions").update({
      patient_id: patientId,
      converted: true,
      variant: variant || "a",
      experiment_id: experiment_id || null,
      scenario_version: scenario_version || null,
    }).eq("session_id", session_id);
    if (linkError) console.error("Session link error:", linkError.message);

    // ── Send email notification via GAS webhook ─────────
    await notifyStaff({
      form_data,
      phone,
      address,
      accidentSituation,
      accidentDate,
      rawAccidentDate,
      symptoms,
      page_url,
    });

    return new Response(
      JSON.stringify({ success: true, patient_id: patientId }),
      {
        status: 200,
        headers: { ...headers, "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    if (err instanceof EntryBodyError) {
      return new Response(
        JSON.stringify({ error: err.message }),
        {
          status: err.status,
          headers: { ...headers, "Content-Type": "application/json" },
        },
      );
    }
    console.error("Chat form error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      {
        status: 500,
        headers: { ...headers, "Content-Type": "application/json" },
      },
    );
  }
});
