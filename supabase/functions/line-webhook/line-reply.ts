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

export function chatHandoffFlex(registered: boolean) {
  const replyNote = {
    type: "text",
    text: "通院先をご紹介するときに、お名前とお電話番号をお聞きします。",
    size: "xs",
    color: "#888888",
    wrap: true,
  };
  return {
    type: "flex",
    altText: "事故なび｜チャットの内容を受け取りました",
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          {
            type: "text",
            text: "チャットの内容を受け取りました",
            weight: "bold",
            size: "md",
            wrap: true,
          },
          {
            type: "text",
            text: "担当者がこのトークで返信します。相談フォームに入力する必要はありません。",
            size: "sm",
            color: "#555555",
            wrap: true,
          },
          ...(registered ? [] : [replyNote]),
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
