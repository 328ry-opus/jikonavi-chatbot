/**
 * Submissions the form endpoint answers without registering a patient:
 * unsupported browsers and the silent phone blocklist.
 */

export const UNSUPPORTED_BROWSER_MESSAGE =
  "このブラウザからはチャット送信を受け付けていません。お手数ですが、お電話（0120-911-427）でご相談ください。";

// Silent phone blocklist: known non-inquiry senders. Submissions are kept in
// chat_messages for audit, but no patient record / no notification is created,
// and the sender still sees the normal success screen.
// Numbers live in the CHAT_FORM_BLOCKED_PHONES secret (comma-separated,
// digits only) — never hardcode them here (this repo is public).
export const BLOCKED_PHONE_DIGITS = new Set(
  (Deno.env.get("CHAT_FORM_BLOCKED_PHONES") || "")
    .split(",")
    .map((v) => v.replace(/\D/g, ""))
    .filter(Boolean),
);

export function normalizePhoneDigits(value: unknown): string {
  return String(value ?? "")
    .replace(
      /[０-９]/g,
      (c: string) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0),
    )
    .replace(/\D/g, "");
}

export function isNintendoSwitchBrowser(
  ...userAgents: Array<string | null | undefined>
): boolean {
  return userAgents.some((ua) => {
    const value = ua || "";
    return /Nintendo Switch|NintendoBrowser/i.test(value) ||
      (/WifiWebAuthApplet/i.test(value) && /Nintendo/i.test(value));
  });
}
