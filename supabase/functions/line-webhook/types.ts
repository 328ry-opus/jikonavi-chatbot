/**
 * Shapes the LINE webhook works with. They describe what LINE, the talk log
 * and Gemini are expected to hold; nothing here is checked at runtime.
 */

// A webhook event, limited to the fields this function reads.
export type LineWebhookEvent = {
  type?: string;
  timestamp: number;
  replyToken?: string;
  webhookEventId?: string;
  source?: { userId?: string };
  message?: { type?: string; id?: string; text?: string };
};

// The request body, read only after its signature has been verified.
export type LineWebhookPayload = { events?: LineWebhookEvent[] };

// One entry of line_message_log.messages.
export type TalkLogMessage = {
  text: string;
  timestamp: number;
  role: string;
  event_id?: string;
  patient_id?: string;
  kind?: string;
};

// The JSON the extraction prompt asks Gemini for (patient-intake.ts).
export type ExtractedPatientInfo = {
  has_enough_info?: boolean;
  patient_name?: string;
  phone?: string;
  accident_date?: string;
  accident_detail?: string;
  preferred_area?: string;
  injury_parts?: string;
  extra_notes?: string;
};
