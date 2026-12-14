/**
 * Phone Service Intake Edge Function
 * Receives parsed email data from GAS trigger, classifies via Gemini,
 * and creates patient records in CRM for new inquiries.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

import { timingSafeEqual } from "../_shared/auth-utils.ts";
import type { DuplicatePatient } from "../_shared/crm-types.ts";
import { parseAccidentDate, parseReceivedAt } from "../_shared/date-utils.ts";
import { callGemini } from "../_shared/gemini-client.ts";
import { cleanPatientName, resolveNameKana } from "../_shared/name-utils.ts";
import { normalizePhone } from "../_shared/phone-utils.ts";
import { insertClinicActivityLog } from "./clinic-activity.ts";
import { matchClinic } from "./clinic-match.ts";
import { logEntry } from "./intake-log.ts";
import {
  buildParsePrompt,
  buildPatientNotes,
  clipParsedFields,
  type ParsedPhoneIntake,
} from "./parsed-intake.ts";
import { notifyStaff } from "./staff-notice.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Shared-Secret",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: CORS_HEADERS,
    });
  }

  const headers = { ...CORS_HEADERS, "Content-Type": "application/json" };
  let supabase: SupabaseClient | null = null;
  let claimedMessageId: string | null = null;
  let cleanupReason: string | null = null;

  try {
    // ── Auth: shared secret ──
    const secret = Deno.env.get("PHONE_SERVICE_SECRET");
    if (!secret) {
      console.error("AUTH_SECRET_NOT_CONFIGURED: PHONE_SERVICE_SECRET");
      return new Response(
        JSON.stringify({ error: "Server configuration error" }),
        { status: 500, headers },
      );
    }
    const provided = req.headers.get("X-Shared-Secret") || "";
    if (!(await timingSafeEqual(provided, secret))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers,
      });
    }

    const body = await req.json();
    const { message_id, email_body, received_at, dry_run } = body;

    if (!message_id || !email_body) {
      return new Response(
        JSON.stringify({ error: "message_id and email_body are required" }),
        { status: 400, headers },
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !supabaseKey) {
      throw new Error("Supabase credentials not set");
    }

    supabase = createClient(supabaseUrl, supabaseKey);

    // ── Dedup check (only skip terminal success states) ──
    const { data: existing } = await supabase
      .from("phone_service_log")
      .select("id, status")
      .eq("message_id", message_id)
      .maybeSingle();

    if (existing && existing.status !== "parse_error") {
      return new Response(
        JSON.stringify({
          success: true,
          skipped: true,
          reason: "already_processed",
        }),
        { status: 200, headers },
      );
    }
    // If parse_error, delete old entry to allow reprocessing
    if (existing && existing.status === "parse_error") {
      await supabase.from("phone_service_log").delete().eq("id", existing.id);
    }

    // ── Claim message_id early to prevent race conditions ──
    const { error: claimError } = await supabase.from("phone_service_log")
      .insert({
        message_id,
        status: "processing",
        raw_body: email_body,
        processed_at: new Date().toISOString(),
      });
    if (claimError) {
      // Unique violation means another worker already claimed this message_id.
      const isConflict = claimError.code === "23505" ||
        claimError.message?.includes("duplicate") ||
        claimError.message?.includes("unique");
      if (isConflict) {
        return new Response(
          JSON.stringify({
            success: true,
            skipped: true,
            reason: "claimed_by_other",
          }),
          { status: 200, headers },
        );
      }
      // Unexpected DB error — not a race condition
      console.error("claim_error:", claimError);
      return new Response(
        JSON.stringify({ error: "Database error during claim" }),
        { status: 500, headers },
      );
    }
    claimedMessageId = message_id;

    // ── Gemini: parse email + classify ──
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) throw new Error("GEMINI_API_KEY not set");

    const parsePrompt = buildParsePrompt(email_body);

    let parsed: ParsedPhoneIntake;
    try {
      parsed = await callGemini<ParsedPhoneIntake>(apiKey, parsePrompt, {
        maxOutputTokens: 500,
        responseMimeType: "application/json",
      });
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      const isInvalidJson = errorMessage.startsWith("Invalid JSON:");
      console.error("Gemini parse error:", errorMessage);
      await logEntry(
        supabase,
        message_id,
        null,
        "parse_error",
        email_body,
        null,
        errorMessage,
      );
      await notifyStaff("parse_error", null, email_body);
      return new Response(
        JSON.stringify({
          success: false,
          error: isInvalidJson ? "Parse failed" : "Gemini parse failed",
        }),
        { status: 500, headers },
      );
    }

    // ── Sanitize Gemini output field lengths ──
    clipParsedFields(parsed);

    // ── Dry run: return parsed result without DB writes ──
    if (dry_run) {
      // Clean up the processing claim
      const { error: dryRunDeleteError, count: dryRunDeleteCount } = await supabase
        .from("phone_service_log")
        .delete({ count: "exact" })
        .eq("message_id", message_id)
        .eq("status", "processing");
      if (dryRunDeleteError || (dryRunDeleteCount ?? 0) === 0) {
        cleanupReason = "dry_run_claim_delete_failed";
        console.error("dry_run_claim_delete_issue:", {
          message_id,
          error: dryRunDeleteError?.message ?? null,
          deleted_count: dryRunDeleteCount ?? null,
        });
      }
      return new Response(
        JSON.stringify({ success: true, dry_run: true, parsed }),
        { status: 200, headers },
      );
    }

    // ── existing_inquiry: match clinic + log to activity_log ──
    if (parsed.type === "existing_inquiry") {
      let matchedClinicId: string | null = null;
      let matchError: string | null = null;
      let activityLinked = false;

      if (parsed.clinic_name_hint) {
        try {
          matchedClinicId = await matchClinic(
            supabase,
            apiKey,
            parsed.clinic_name_hint,
          );
        } catch (e) {
          matchError = e instanceof Error ? e.message : String(e);
          console.error("Clinic matching failed:", matchError);
        }
      }

      // Only mark as linked if activity_log INSERT also succeeds
      if (matchedClinicId) {
        activityLinked = await insertClinicActivityLog(
          supabase,
          matchedClinicId,
          parsed,
        );
      }

      const status = activityLinked ? "existing_linked" : "skipped_existing";

      await logEntry(
        supabase,
        message_id,
        null,
        status,
        email_body,
        { ...parsed, matched_clinic_id: matchedClinicId },
        matchError,
      );
      await notifyStaff("existing_inquiry", {
        ...parsed,
        matched_clinic_id: matchedClinicId,
      }, email_body);
      return new Response(
        JSON.stringify({
          success: true,
          type: "existing_inquiry",
          matched_clinic_id: matchedClinicId,
          notified: true,
        }),
        { status: 200, headers },
      );
    }

    // ── Reject unknown types (Gemini returned unexpected value) ──
    if (parsed.type !== "new_patient") {
      console.error("Unknown parse type:", parsed.type);
      await logEntry(
        supabase,
        message_id,
        null,
        "parse_error",
        email_body,
        parsed,
        `Unknown type: ${parsed.type}`,
      );
      await notifyStaff("parse_error", null, email_body);
      return new Response(
        JSON.stringify({ success: false, error: "Unknown type" }),
        { status: 500, headers },
      );
    }

    // ── new_patient: normalize + register ──
    const patientName = cleanPatientName(parsed.patient_name || "");
    const rawPhone = parsed.phone || "";

    // Normalize phone
    const phone = normalizePhone(rawPhone);

    // Resolve furigana via Gemini
    const { nameKana, nameKanji, kanaPredicted } = await resolveNameKana(
      apiKey,
      patientName,
    );

    // Parse received_at to date/time
    const { date: inquiryDate, time: inquiryTime } = parseReceivedAt(
      parsed.received_at || received_at,
    );

    // Parse accident date
    const accidentDate = parseAccidentDate(parsed.accident_date);

    // Duplicate check
    let dupNote = "";
    try {
      const { data: dups } = await supabase.rpc("find_duplicate_patients", {
        p_phone: phone || null,
        p_name_kana: nameKana || null,
        p_exclude_id: null,
      });
      if (dups && dups.length > 0) {
        dupNote = `\n【重複の可能性】既存患者: ${
          dups.map((d: DuplicatePatient) =>
            `${d.name_kanji || d.id}(${d.status})`
          ).join(
            ", ",
          )
        }`;
      }
    } catch (e) {
      console.error("Duplicate check failed:", e);
    }

    // Build notes
    const notes = buildPatientNotes({ parsed, kanaPredicted, nameKana, dupNote });

    // Insert patient
    const patientId = "p" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const { error: patientError } = await supabase.from("patients").insert({
      id: patientId,
      name_kanji: nameKanji || patientName || "",
      name_kana: nameKana || "",
      phone,
      address: parsed.preferred_area || "",
      channel: "phone-service",
      status: "問合せ受付",
      staff: "ボット",
      inquiry_date: inquiryDate,
      inquiry_time: inquiryTime,
      accident_date: accidentDate,
      next_date: inquiryDate,
      notes,
      check_permission: false,
      check_clinic: false,
      check_contacted: false,
      check_sent: false,
    });

    if (patientError) {
      console.error("Patient insert error:", patientError.message);
      await logEntry(
        supabase,
        message_id,
        null,
        "parse_error",
        email_body,
        parsed,
        patientError.message,
      );
      return new Response(
        JSON.stringify({ success: false, error: "Patient insert failed" }),
        { status: 500, headers },
      );
    }

    // Log success
    await logEntry(
      supabase,
      message_id,
      patientId,
      "success",
      email_body,
      parsed,
      null,
    );

    // Notify staff
    await notifyStaff("new_patient", {
      ...parsed,
      patient_id: patientId,
      name_kana: nameKana,
    }, email_body);

    return new Response(
      JSON.stringify({
        success: true,
        patient_id: patientId,
        type: "new_patient",
      }),
      { status: 200, headers },
    );
  } catch (err) {
    cleanupReason = err instanceof Error ? err.message : String(err);
    console.error("Phone service intake error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      },
    );
  } finally {
    if (supabase && claimedMessageId) {
      const finalCleanupReason = cleanupReason || "processing_aborted_before_status_update";
      const { data: cleanedRows, error: cleanupError } = await supabase
        .from("phone_service_log")
        .update({
          status: "parse_error",
          error_message: finalCleanupReason,
          processed_at: new Date().toISOString(),
        })
        .eq("message_id", claimedMessageId)
        .eq("status", "processing")
        .select("id");

      if (cleanupError) {
        console.error("processing_cleanup_failed:", {
          message_id: claimedMessageId,
          error: cleanupError.message,
        });
      } else if (cleanedRows && cleanedRows.length > 0) {
        console.error("processing_cleanup_applied:", {
          message_id: claimedMessageId,
          reason: finalCleanupReason,
        });
      }
    }
  }
});
