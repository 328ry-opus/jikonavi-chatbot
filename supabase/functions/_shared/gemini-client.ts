export type CallGeminiOptions = {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: string;
  thinkingBudget?: number;
  parseJson?: boolean;
};

// Text answer: `parseJson: false` returns Gemini's text as it is.
export async function callGemini(
  apiKey: string,
  prompt: string,
  options: CallGeminiOptions & { parseJson: false },
): Promise<string>;
// JSON answer. T names the shape the prompt asks for; the answer is parsed but
// not checked against it, so callers must not rely on T beyond what they clip.
export async function callGemini<T = unknown>(
  apiKey: string,
  prompt: string,
  options?: CallGeminiOptions,
): Promise<T>;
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
