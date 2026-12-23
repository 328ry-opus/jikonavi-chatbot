import { PREFECTURES } from "../chat-form/form-fields.ts";
import { FORM_FALLBACK_KIND } from "../line-webhook/talk-log.ts";
import type { TalkLogMessage } from "../line-webhook/types.ts";

export const CHAT_HANDOFF_HEADER = "【このまま送信してください】事故なびのチャットの続き";
// Same order as the text the widget prepares. The number comes last: its length is fixed,
// so a name or phone number typed at the end of the message can be told apart from it.
export const CHAT_HANDOFF_FIELDS = {
  inquiry_type: "相談内容",
  accident_situation: "事故の状況",
  accident_date: "事故にあった日",
  symptoms: "症状",
  address: "希望エリア",
  receipt: "受付番号",
} as const;

type Message = Pick<TalkLogMessage, "text" | "role" | "kind">;
type Field = keyof typeof CHAT_HANDOFF_FIELDS;
const fields = Object.keys(CHAT_HANDOFF_FIELDS) as Field[];
const RECEIPT = "[CcＣｃ][-－][0-9A-Fa-f０-９Ａ-Ｆａ-ｆ]{8}";
const receiptStart = new RegExp(`^${RECEIPT}`, "u");
const receiptField = new RegExp(`${CHAT_HANDOFF_FIELDS.receipt}[：:][ 　]*${RECEIPT}`, "gu");
const headerLine = new RegExp(`^[^\\S\\r\\n\\u2028\\u2029]*${CHAT_HANDOFF_HEADER}`, "mu");
const beforeLabel = new RegExp(`(?=(?:${Object.values(CHAT_HANDOFF_FIELDS).join("|")})[：:])`, "u");
const lines = (text: string) => text.split(/\r\n?|\n|\u2028|\u2029/);
const joinLines = (parts: string[]) =>
  parts.flatMap(lines).map((line) => line.trim()).filter(Boolean).join("\n");

function headerIndex(text: string): number {
  if (typeof text !== "string") return -1;
  const line = headerLine.exec(text);
  if (line) return text.indexOf(CHAT_HANDOFF_HEADER, line.index);
  // Something was typed in front of the header. Require the number after it, so that
  // quoting the header alone is not taken for a handoff.
  const at = text.indexOf(CHAT_HANDOFF_HEADER);
  return at >= 0 && text.slice(at).search(receiptField) >= 0 ? at : -1;
}

export function isChatHandoff(text: string): boolean {
  return headerIndex(text) >= 0;
}

function readField(line: string) {
  const match = /^([^：:]+)[：:](.*)$/u.exec(line.trim());
  if (!match) return null;
  const key = fields.find((field) => CHAT_HANDOFF_FIELDS[field] === match[1].trim());
  return key ? { key, value: match[2].trim() } : null;
}

// Each reader returns the value to store and the words that would otherwise be lost.
type Read = [value: string, unread: string];

function readReceipt(text: string): Read {
  const number = receiptStart.exec(text)?.[0] ?? "";
  return [number.normalize("NFKC").toUpperCase(), text.slice(number.length)];
}

function readAccidentDate(text: string): Read {
  const match = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text);
  if (!match) return ["", text];
  const iso = [match[1], match[2].padStart(2, "0"), match[3].padStart(2, "0")].join("-");
  const date = new Date(iso);
  const exists = Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso;
  const todayInJapan = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  if (!exists || iso < "2000-01-01" || iso > todayInJapan) return ["", text];
  return [iso, match[0] === text ? "" : text];
}

function readAnswer(text: string): Read {
  const value = Array.from(text).slice(0, 200).join("").trimEnd();
  return [value, value === text ? "" : text];
}

function splitHandoffArea(address: string) {
  const pref = Array.from(PREFECTURES).find((name) => address.startsWith(name)) ?? "";
  return { pref, area: address.slice(pref.length).trim() };
}

export function parseChatHandoff(text: string) {
  const at = headerIndex(text);
  const before = at < 0 ? "" : text.slice(0, at);
  const after = at < 0 ? text : text.slice(at + CHAT_HANDOFF_HEADER.length);
  const values: Record<Field, string> = {
    inquiry_type: "",
    accident_situation: "",
    accident_date: "",
    symptoms: "",
    address: "",
    receipt: "",
  };
  const extra = [before];
  // A client that drops line breaks leaves several answers on one line.
  for (const line of lines(after).flatMap((line) => line.split(beforeLabel))) {
    const field = readField(line);
    if (field && !field.value) continue;
    if (!field || values[field.key]) {
      extra.push(line);
      continue;
    }
    const read = field.key === "receipt"
      ? readReceipt
      : field.key === "accident_date"
      ? readAccidentDate
      : readAnswer;
    const [value, unread] = read(field.value);
    values[field.key] = value;
    extra.push(value ? unread : line);
  }
  const { address, ...answers } = values;
  return { ...answers, ...splitHandoffArea(address), extra: joinLines(extra) };
}

export type ChatHandoff = ReturnType<typeof parseChatHandoff>;

// Fills the missing half of the area from the talk, unless the talk names another place.
export function handoffArea(handoff: ChatHandoff, preferredArea = "") {
  const talk = splitHandoffArea(typeof preferredArea === "string" ? preferredArea.trim() : "");
  const samePlace = (!handoff.pref || !talk.pref || handoff.pref === talk.pref) &&
    (!handoff.area || talk.area.includes(handoff.area));
  const pref = handoff.pref || (samePlace ? talk.pref : "");
  const area = handoff.area || (samePlace ? talk.area : "");
  return { pref, area, address: pref + area };
}

function isConsultation(message: Message): boolean {
  return message?.role === "user" && message.kind !== FORM_FALLBACK_KIND;
}

// Every word the sender typed reaches the AI; only the header and the number are taken out.
export function extractionText(messages: Message[]): string {
  return messages.filter(isConsultation).map(({ text }) =>
    isChatHandoff(text)
      ? joinLines([text.replaceAll(CHAT_HANDOFF_HEADER, "\n").replace(receiptField, "\n")])
      : text
  ).join("\n");
}

export function messageHandoff(message: Message): ChatHandoff | null {
  return isConsultation(message) && isChatHandoff(message.text)
    ? parseChatHandoff(message.text)
    : null;
}

/** The answers sent last. `extra` holds everything else the person wrote in the same talk. */
export function latestChatHandoff(messages: Message[]): ChatHandoff | null {
  if (!Array.isArray(messages)) return null;
  const sent = messages.filter(isConsultation)
    .map((message) => ({ text: message.text, handoff: messageHandoff(message) }));
  const latest = sent.findLast(({ handoff }) => handoff)?.handoff;
  if (!latest) return null;
  return { ...latest, extra: joinLines(sent.map(({ text, handoff }) => handoff?.extra ?? text)) };
}
