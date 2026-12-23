export type CallGeminiOptions = {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: string;
  thinkingBudget?: number;
  parseJson?: boolean;
  timeoutMs?: number;
};

// Text answer: `parseJson: false` always returns Gemini's text as it is.
export async function callGemini(
  apiKey: string,
  prompt: string,
  options: CallGeminiOptions & { parseJson: false },
): Promise<string>;
// JSON answer: `parseJson: true` or `responseMimeType: "application/json"`
// (unless `parseJson: false` matched above) returns JSON.parse'd data.
// T names the shape the caller's prompt asks for. It is not checked here, so
// callers must not rely on it beyond what they clip or test themselves.
export async function callGemini<T = unknown>(
  apiKey: string,
  prompt: string,
  options: CallGeminiOptions & (
    | { parseJson: true }
    | { responseMimeType: "application/json"; parseJson?: true }
  ),
): Promise<T>;
// Default text answer when neither JSON option is provided.
export async function callGemini(
  apiKey: string,
  prompt: string,
  options?: Omit<CallGeminiOptions, "parseJson" | "responseMimeType"> & {
    parseJson?: undefined;
    responseMimeType?: undefined;
  },
): Promise<string>;
// Fallback for callers passing dynamic CallGeminiOptions.
export async function callGemini(
  apiKey: string,
  prompt: string,
  options?: CallGeminiOptions,
): Promise<unknown>;
export async function callGemini(
  apiKey: string,
  prompt: string,
  options: CallGeminiOptions = {},
): Promise<unknown> {
  const {
    model = "gemini-2.5-flash",
    temperature = 0,
    maxOutputTokens = 500,
    responseMimeType,
    thinkingBudget = 0,
    parseJson,
    timeoutMs,
  } = options;

  const generationConfig: Record<string, unknown> = {
    temperature,
    maxOutputTokens,
    thinkingConfig: { thinkingBudget },
  };
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
      }),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    },
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `Gemini API error: ${response.status}${
        errText ? ` ${errText.slice(0, 500)}` : ""
      }`,
    );
  }

  const geminiJson = await response.json();
  const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text
    ?.trim();

  const shouldParseJson = typeof parseJson === "boolean"
    ? parseJson
    : responseMimeType === "application/json";
  if (!shouldParseJson) {
    return rawText || "";
  }

  try {
    return JSON.parse(rawText || "{}");
  } catch {
    throw new Error(`Invalid JSON: ${rawText?.slice(0, 200)}`);
  }
}
