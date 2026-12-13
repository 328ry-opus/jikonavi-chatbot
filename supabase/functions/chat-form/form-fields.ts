/**
 * Turns the widget's form fields into the values stored on the patient record.
 * `form_data` is the output of sanitizeFormData (public-entry-guard).
 */

export const PREFECTURES = new Set<string>([
  "北海道",
  "青森県",
  "岩手県",
  "宮城県",
  "秋田県",
  "山形県",
  "福島県",
  "茨城県",
  "栃木県",
  "群馬県",
  "埼玉県",
  "千葉県",
  "東京都",
  "神奈川県",
  "新潟県",
  "富山県",
  "石川県",
  "福井県",
  "山梨県",
  "長野県",
  "岐阜県",
  "静岡県",
  "愛知県",
  "三重県",
  "滋賀県",
  "京都府",
  "大阪府",
  "兵庫県",
  "奈良県",
  "和歌山県",
  "鳥取県",
  "島根県",
  "岡山県",
  "広島県",
  "山口県",
  "徳島県",
  "香川県",
  "愛媛県",
  "高知県",
  "福岡県",
  "佐賀県",
  "長崎県",
  "熊本県",
  "大分県",
  "宮崎県",
  "鹿児島県",
  "沖縄県",
]);

export function validatePrefecture(value: unknown): string | null {
  return typeof value === "string" && PREFECTURES.has(value) ? value : null;
}

// Area as typed, and the address shown to staff (prefecture + area).
export function normalizeArea(
  form_data: Record<string, string>,
  pref: string | null,
): { area: string; address: string } {
  const rawArea = typeof form_data.area === "string" ? form_data.area : "";
  // Trim always; the station-suffix heuristic below only applies to legacy
  // submissions that lack a validated prefecture.
  let area = rawArea.trim();
  // Add "駅" suffix if it looks like a station name without it
  if (
    !pref && area && !area.endsWith("駅") && !area.endsWith("市") &&
    !area.endsWith("区") && !area.endsWith("町") && !area.endsWith("村") &&
    !area.endsWith("県") && !area.endsWith("府") && !area.endsWith("都") &&
    !area.endsWith("道") && area.length <= 15
  ) {
    // Check if it's likely a station name (short text without address-like suffixes)
    if (!/[0-9０-９丁目番地号]/.test(area)) {
      area = area + "駅";
    }
  }
  const address = pref ? pref + area : area;
  return { area, address };
}

// Hyphenated phone number as stored on the patient record.
export function formatPhone(form_data: Record<string, string>): string {
  let phone = (form_data.phone || "").replace(
    /[\s\-‐-―−－]/g,
    "",
  ).replace(
    /[０-９]/g,
    (c: string) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0),
  );
  if (/^0[789]0\d{8}$/.test(phone)) {
    // Mobile: 090-1234-5678
    phone = phone.slice(0, 3) + "-" + phone.slice(3, 7) + "-" +
      phone.slice(7);
  } else if (/^0120\d{6}$/.test(phone)) {
    // Toll-free: 0120-123-456
    phone = phone.slice(0, 4) + "-" + phone.slice(4, 7) + "-" +
      phone.slice(7);
  } else if (/^0\d{9}$/.test(phone)) {
    // Landline: detect area code length by prefix
    // 2-digit area: 03, 06
    // 3-digit area: 011, 022, 025, 027, 028, 029, 042, 043, 044, 045, 046, 047, 048, 052, 053, 054, 055, 058, 072, 073, 075, 076, 077, 078, 079, 082, 083, 084, 086, 087, 088, 089, 092, 093, 095, 096, 097, 098, 099
    const prefix2 = phone.slice(0, 2);
    if (prefix2 === "03" || prefix2 === "06") {
      phone = phone.slice(0, 2) + "-" + phone.slice(2, 6) + "-" +
        phone.slice(6);
    } else {
      // 3-digit area code (most common for landlines)
      phone = phone.slice(0, 3) + "-" + phone.slice(3, 6) + "-" +
        phone.slice(6);
    }
  }
  return phone;
}

export function parseAccidentDate(form_data: Record<string, string>): {
  rawAccidentDate: string;
  accidentDate: string | null;
  accidentDateNote: string;
} {
  // Browsers without <input type="date"> support (e.g. Nintendo Switch)
  // fall back to free text. Reject non-dates to avoid Postgres date-cast
  // errors (insert would 500 and lose the lead); keep raw text in notes.
  const rawAccidentDate = String(form_data.accident_date || "").trim();
  const accidentDate = /^\d{4}-\d{2}-\d{2}$/.test(rawAccidentDate) &&
      !isNaN(Date.parse(rawAccidentDate))
    ? rawAccidentDate
    : null;
  const accidentDateNote = !accidentDate && rawAccidentDate
    ? `事故日(入力原文): ${rawAccidentDate}`
    : "";
  return { rawAccidentDate, accidentDate, accidentDateNote };
}

// Notes shown to staff on the patient record.
export function buildPatientNotes(input: {
  form_data: Record<string, string>;
  accidentSituation: string;
  symptoms: string;
  injuryStatus: string;
  accidentDateNote: string;
  address: string;
  kanaPredicted: boolean;
  nameKana: string;
  dupNote: string;
}): string {
  const {
    form_data,
    accidentSituation,
    symptoms,
    injuryStatus,
    accidentDateNote,
    address,
    kanaPredicted,
    nameKana,
    dupNote,
  } = input;
  const notes = [
    "【チャットbot経由】",
    form_data.inquiry_type ? `相談内容: ${form_data.inquiry_type}` : "",
    accidentSituation ? `事故状況: ${accidentSituation}` : "",
    symptoms ? `症状: ${symptoms}` : "",
    injuryStatus ? `けがの状況: ${injuryStatus}` : "",
    accidentDateNote,
    address ? `希望エリア: ${address}` : "",
    form_data.contact_time ? `連絡希望: ${form_data.contact_time}` : "",
    kanaPredicted ? `ふりがな「${nameKana}」はAI予測です（要確認）` : "",
  ].filter(Boolean).join("\n") + dupNote;
  return notes;
}
