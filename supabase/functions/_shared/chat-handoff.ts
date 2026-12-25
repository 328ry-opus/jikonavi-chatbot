import { PREFECTURES } from "../chat-form/form-fields.ts";
import { FORM_FALLBACK_KIND } from "../line-webhook/talk-log.ts";
import type { TalkLogMessage } from "../line-webhook/types.ts";

// First line of the text the widget prepares. Only the title identifies it: the request in
// front of it may be reworded, and some people delete it before they send the message.
export const CHAT_HANDOFF_REQUEST = "【最後にお名前と電話番号を書いて送信してください】";
export const CHAT_HANDOFF_TITLE = "事故なびのチャットの続き";
// Same order as in the prepared text.
export const CHAT_HANDOFF_FIELDS = {
  inquiry_type: "相談内容",
  accident_situation: "事故の状況",
  accident_date: "事故にあった日",
  symptoms: "症状",
  address: "希望エリア",
  receipt: "受付番号",
} as const;
// The last line, left blank for the sender. Anything written there is the sender's own words.
export const CHAT_HANDOFF_CONTACT = "お名前と電話番号";
// The extraction prompt takes this many characters.
export const EXTRACTION_CHARS = 2000;

type Message = Pick<TalkLogMessage, "text" | "role" | "kind">;
type Field = keyof typeof CHAT_HANDOFF_FIELDS;
const fields = Object.keys(CHAT_HANDOFF_FIELDS) as Field[];
const RECEIPT = "[CcＣｃ][-－][0-9A-Fa-f０-９Ａ-Ｆａ-ｆ]{8}";
const receiptStart = new RegExp(`^${RECEIPT}`, "u");
const receiptField = new RegExp(`${CHAT_HANDOFF_FIELDS.receipt}[：:][ 　]*${RECEIPT}`, "gu");
const label = `(?:${[...Object.values(CHAT_HANDOFF_FIELDS), CHAT_HANDOFF_CONTACT].join("|")})[：:]`;
const anyLabel = new RegExp(label, "u");
const beforeLabel = new RegExp(`(?=${label})`, "u");
const heading = new RegExp(`(?:${CHAT_HANDOFF_REQUEST}\\s*)?${CHAT_HANDOFF_TITLE}`, "gu");
const contactLabel = new RegExp(`^\\s*${CHAT_HANDOFF_CONTACT}[：:]`, "u");
const blankContact = new RegExp(`${CHAT_HANDOFF_CONTACT}[：:][^\\S\\r\\n\\u2028\\u2029]*$`, "gmu");
const lines = (text: string) => text.split(/\r\n?|\n|\u2028|\u2029/);
const joinLines = (parts: string[]) =>
  parts.flatMap(lines).map((line) => line.trim()).filter(Boolean).join("\n");

// Quoting the title alone is no handoff: at least one line of the prepared text must follow.
function titleIndex(text: string): number {
  const at = typeof text === "string" ? text.indexOf(CHAT_HANDOFF_TITLE) : -1;
  return at >= 0 && anyLabel.test(text.slice(at)) ? at : -1;
}

export function isChatHandoff(text: string): boolean {
  return titleIndex(text) >= 0;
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
  const at = titleIndex(text);
  const before = at < 0 ? "" : text.slice(0, at + CHAT_HANDOFF_TITLE.length).replace(heading, "");
  const after = at < 0 ? text : text.slice(at + CHAT_HANDOFF_TITLE.length);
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
      extra.push(line.replace(contactLabel, ""));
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

// The AI reads what the sender answered and wrote, without the heading, the number and a
// contact line that was left blank.
export function extractionText(messages: Message[]): string {
  const sent = messages.filter(isConsultation).map(({ text }) => text);
  if (!sent.some(isChatHandoff)) return sent.join("\n");
  const read = sent.map((text) =>
    isChatHandoff(text)
      ? joinLines([
        text.replace(heading, "\n").replace(receiptField, "\n").replace(blankContact, "\n"),
      ])
      : text
  ).join("\n");
  // The contact line comes last: a talk that is too long loses its oldest words, not its newest.
  return read.slice(-EXTRACTION_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
}

/** Whether a line has enough digits for a phone number, however they are written. */
export function mayHoldPhone(text: string): boolean {
  return lines(text.normalize("NFKC")).some((line) => line.replace(/\D/g, "").length >= 9);
}

function messageHandoff(message: Message): ChatHandoff | null {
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
