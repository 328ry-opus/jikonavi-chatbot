/**
 * Finds the clinic an existing inquiry is about, from the name said on the phone.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { callGemini } from "../_shared/gemini-client.ts";

// Sanitize input for PostgREST filter expressions
export function sanitizeForPostgrest(input: string): string {
  return input.replace(/[,().%_\\]/g, "");
}

// ── Helper: match clinic by name (3-phase: ILIKE → Gemini select → Gemini full) ──
export async function matchClinic(
  supabase: SupabaseClient,
  apiKey: string,
  clinicNameHint: string,
): Promise<string | null> {
  const sanitized = sanitizeForPostgrest(clinicNameHint);
  if (!sanitized) {
    console.warn("Clinic name hint empty after sanitization:", clinicNameHint);
    return null;
  }

  // Phase 1: ILIKE partial match
  const { data: candidates, error: searchError } = await supabase
    .from("clinics")
    .select("id, clinic_name, group_name")
    .eq("status", "稼働中")
    .or(
      `clinic_name.ilike.%${sanitized}%,group_name.ilike.%${sanitized}%`,
    )
    .limit(10);

  if (searchError) {
    console.error("Clinic ILIKE search error:", searchError.message);
  }

  if (candidates && candidates.length === 1) {
    console.log(`Clinic matched (Phase 1 ILIKE): ${candidates[0].id}`);
    return candidates[0].id;
  }

  if (candidates && candidates.length > 1) {
    // Phase 2: Gemini selects from ILIKE candidates
    const selected = await geminiSelectClinic(apiKey, clinicNameHint, candidates);
    if (selected) console.log(`Clinic matched (Phase 2 Gemini select): ${selected}`);
    else console.log(`Clinic not matched (Phase 2): ${candidates.length} candidates, none selected`);
    return selected;
  }

  // Phase 3: ILIKE miss → Gemini full list fuzzy match
  const PAGE_SIZE = 1000;
  let from = 0;
  const allClinics: Array<{ id: string; clinic_name: string }> = [];

  while (true) {
    const { data, error } = await supabase
      .from("clinics")
      .select("id, clinic_name")
      .eq("status", "稼働中")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      console.error("Clinic full-list fetch error:", error.message);
      return null;
    }

    if (!data || data.length === 0) break;
    allClinics.push(...data);
    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  if (allClinics.length === 0) return null;

  const selected = await geminiSelectClinic(apiKey, clinicNameHint, allClinics);
  if (selected) console.log(`Clinic matched (Phase 3 Gemini full): ${selected}`);
  else console.log(`Clinic not matched (Phase 3): ${allClinics.length} clinics scanned`);
  return selected;
}

// ── Helper: Gemini picks best clinic from list ──
export async function geminiSelectClinic(
  apiKey: string,
  hint: string,
  clinics: Array<{ id: string; clinic_name: string }>,
): Promise<string | null> {
  const clinicList = clinics
    .map((c) => `${c.id}: ${c.clinic_name}`)
    .join("\n");

  const prompt =
    `電話で伝えられた院名「${hint}」に最も一致する院を以下のリストから選んでください。
表記揺れ（ひらがな/カタカナ/漢字の違い、「院」の省略等）を考慮してください。
一致するものがなければ "none" と回答してください。

院リスト:
${clinicList}

回答はIDのみ（例: "n0001"）または "none" で。他の文字は不要です。`;

  try {
    const result = await callGemini(apiKey, prompt, {
      maxOutputTokens: 50,
      temperature: 0,
      parseJson: false,
    });

    const trimmed = (result || "").trim().replace(/"/g, "");
    if (trimmed === "none" || !clinics.find((c) => c.id === trimmed)) {
      return null;
    }
    return trimmed;
  } catch (e) {
    console.error("Gemini clinic select error:", e);
    return null;
  }
}
