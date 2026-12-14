/**
 * Validation of the LIFF form payload.
 */
import { cleanPatientName } from "../_shared/name-utils.ts";

export const PREFECTURES = new Set([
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

export const ACCIDENT_SITUATIONS = new Set([
  "追突（被害者）",
  "出合い頭",
  "加害者",
  "不明",
]);
export const SYMPTOMS = new Set([
  "首・肩",
  "腰・背中",
  "頭痛・めまい",
  "手足",
  "症状なし",
  "その他",
]);
export const CONTACT_TIMES = new Set([
  "午前",
  "午後",
  "夕方以降",
  "いつでもOK",
]);

export type LineFormPayload = {
  accident_situation?: unknown;
  accident_date?: unknown;
  symptoms?: unknown;
  pref?: unknown;
  area?: unknown;
  name?: unknown;
  phone?: unknown;
  contact_time?: unknown;
  line_user_id?: unknown;
  liff_context_type?: unknown;
};

export type ValidatedPayload = {
  accidentSituation: string;
  accidentDate: string;
  symptoms: string[];
  pref: string;
  area: string;
  name: string;
  phoneDigits: string;
  contactTime: string;
  lineUserId: string | null;
  liffContextType: string | null;
};

export function normalizePhoneDigits(value: unknown): string {
  return String(value ?? "")
    .replace(
      /[０-９]/g,
      (character) => String.fromCharCode(character.charCodeAt(0) - 0xFEE0),
    )
    .replace(/\D/g, "");
}

export function stringValue(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

export function validatePayload(payload: LineFormPayload):
  | { data: ValidatedPayload; error: null }
  | { data: null; error: string } {
  const accidentSituation = stringValue(payload.accident_situation, 50);
  const accidentDate = stringValue(payload.accident_date, 10);
  const area = stringValue(payload.area, 100);
  const name = cleanPatientName(stringValue(payload.name, 100));
  const phoneDigits = normalizePhoneDigits(payload.phone);
  const contactTime = stringValue(payload.contact_time, 30);
  const prefValue = stringValue(payload.pref, 10);
  const pref = PREFECTURES.has(prefValue) ? prefValue : "";
  const lineUserId = stringValue(payload.line_user_id, 255) || null;
  const liffContextType = stringValue(payload.liff_context_type, 50) || null;
  const symptoms = Array.isArray(payload.symptoms)
    ? [...new Set(payload.symptoms.map((value) => stringValue(value, 30)))]
    : [];

  if (name.length < 2) return { data: null, error: "Invalid name" };
  if (!/^0\d{9,10}$/.test(phoneDigits)) {
    return { data: null, error: "Invalid phone number" };
  }
  if (!ACCIDENT_SITUATIONS.has(accidentSituation)) {
    return { data: null, error: "Invalid accident situation" };
  }
  if (!isValidDate(accidentDate)) {
    return { data: null, error: "Invalid accident date" };
  }
  if (symptoms.length === 0 || symptoms.some((value) => !SYMPTOMS.has(value))) {
    return { data: null, error: "Invalid symptoms" };
  }
  if (!area) return { data: null, error: "Invalid area" };
  if (!CONTACT_TIMES.has(contactTime)) {
    return { data: null, error: "Invalid contact time" };
  }

  return {
    data: {
      accidentSituation,
      accidentDate,
      symptoms,
      pref,
      area,
      name,
      phoneDigits,
      contactTime,
      lineUserId,
      liffContextType,
    },
    error: null,
  };
}
