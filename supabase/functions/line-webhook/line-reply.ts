/**
 * Replies sent back to the LINE user through the reply API.
 */

// ── Reply with LIFF form guidance (first contact only) ──
// Buttons instead of raw URLs: bare links look like scam DMs (house rule).
export const FORM_GUIDANCE_FLEX = {
  type: "flex",
  altText: "事故なび｜無料相談のご案内",
  contents: {
    type: "bubble",
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [
        {
          type: "text",
          text: "メッセージありがとうございます😊",
          weight: "bold",
          size: "md",
          wrap: true,
        },
        {
          type: "text",
          text: "ご相談は下のボタンのフォームからがかんたんです（入力は約2分）。",
          size: "sm",
          color: "#555555",
          wrap: true,
        },
        {
          type: "text",
          text: "もちろん、このままメッセージでのご相談もOKです。担当者よりご返信いたします。",
          size: "xs",
          color: "#888888",
          wrap: true,
        },
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#1148c4",
          height: "sm",
          action: {
            type: "uri",
            label: "相談フォームを開く",
            uri: "https://liff.line.me/2011041230-1Cb2lg53",
          },
        },
        {
          type: "button",
          style: "secondary",
          height: "sm",
          action: {
            type: "uri",
            label: "電話で相談（24時間・無料）",
            uri: "tel:0120911427",
          },
        },
      ],
    },
  },
};

// ── Replies to answers carried over from the site chat ──
function handoffCard(title: string, text: string, example = "") {
  const line = (text: string, size: string, color: string) => ({
    type: "text",
    text,
    size,
    color,
    wrap: true,
  });
  return {
    type: "flex",
    altText: `事故なび｜${title}`,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: title, weight: "bold", size: "md", wrap: true },
          line(text, "sm", "#555555"),
          ...(example ? [line(example, "xs", "#888888")] : []),
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [{
          type: "button",
          style: "secondary",
          height: "sm",
          action: {
            type: "uri",
            label: "電話で相談（24時間・無料）",
            uri: "tel:0120911427",
          },
        }],
      },
    },
  };
}

export const CONTACT_REQUEST_FLEX = handoffCard(
  "チャットの内容を受け取りました",
  "担当者がご案内するために、お名前とお電話番号の両方を、このトークに送ってください。",
  "例：山田 太郎 090-1234-5678",
);

export const HANDOFF_RECEIVED_FLEX = handoffCard(
  "ご相談の内容を受け取りました",
  "担当者からご連絡します。相談フォームに入力する必要はありません。",
);

export async function replyFormGuidance(
  channelAccessToken: string,
  replyToken: string,
): Promise<void> {
  await replyLineMessages(channelAccessToken, replyToken, [FORM_GUIDANCE_FLEX]);
}

export async function replyLineMessages(
  channelAccessToken: string,
  replyToken: string,
  messages: unknown[],
  timeoutMs?: number,
): Promise<void> {
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/reply", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${channelAccessToken}`,
      },
      body: JSON.stringify({
        replyToken,
        messages,
      }),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    if (!res.ok) {
      console.error("LINE reply failed:", res.status, await res.text());
    }
  } catch (e) {
    // A failed reply must never break patient registration or an intake.
    const msg = e instanceof Error ? e.message : String(e);
    console.error("LINE reply error:", msg);
  }
}
