// Netlify Function: AgentBay Gemini query understanding
// Required environment variable: GEMINI_API_KEY
// Optional: GEMINI_MODEL (defaults to gemini-3.8-flash)

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  const respond = (statusCode, payload) => ({
    statusCode,
    headers,
    body: JSON.stringify(payload)
  });

  if (event.httpMethod !== "POST") {
    return respond(405, { error: "Method not allowed. Use POST." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return respond(503, {
      error: "Gemini is not configured yet. Add GEMINI_API_KEY in Netlify environment variables and redeploy."
    });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return respond(400, { error: "Request body must be valid JSON." });
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  const selectedIntent = ["buy", "rent", "off-plan"].includes(body.selectedIntent)
    ? body.selectedIntent
    : "buy";

  if (!query) return respond(400, { error: "Please enter what kind of agent you are looking for." });
  if (query.length > 1200) return respond(413, { error: "Please shorten your search to 1,200 characters or fewer." });

  const model = process.env.GEMINI_MODEL || "gemini-3.8-flash";
  const prompt = `
You are the search-understanding assistant for AgentBay, a Dubai real-estate agent discovery platform.
The platform lists agents, not properties. Your task is ONLY to interpret the customer's request into search filters.
Do not invent agent names, agencies, contact details, listings, availability, prices or facts.
The customer selected this intent button: ${selectedIntent}
Customer's message: ${JSON.stringify(query)}

Return ONLY valid JSON with exactly this shape:
{
  "filters": {
    "intent": "buy" | "rent" | "off-plan",
    "location": "normalised Dubai area name or empty string",
    "languages": ["language names"],
    "budget": number or null
  },
  "assistant_message": "A short, friendly sentence confirming what you understood. Ask for a missing useful detail if appropriate."
}

Rules:
- Use the selected intent unless the customer clearly states a different one.
- Recognise Dubai areas such as Business Bay, Downtown Dubai, Dubai Marina, Jumeirah, Palm Jumeirah, JLT, DIFC, Dubai Creek, Dubai Hills, Arabian Ranches, Dubai Silicon Oasis, JBR, Emirates Hills and Jebel Ali.
- Recognise language names even if written naturally (for example Arabic-speaking, Urdu speaker).
- Extract a budget only when the customer states a numeric amount. Do not guess a currency conversion. The website currently displays budgets as AED.
- If the customer gives a range, use the upper limit as budget and mention the range in assistant_message.
- If a detail is absent, use an empty string, empty array or null.
- Do not mistake a number of bedrooms or years of experience for a budget.
`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json"
          }
        })
      }
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error?.message || `Gemini API returned HTTP ${response.status}`;
      return respond(502, { error: message });
    }

    const rawText = data?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!rawText) return respond(502, { error: "Gemini returned an empty response. Please try again." });

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return respond(502, { error: "Gemini returned a response that could not be read as JSON." });
    }

    const f = parsed.filters || {};
    const validIntent = ["buy", "rent", "off-plan"].includes(f.intent) ? f.intent : selectedIntent;
    const location = typeof f.location === "string" ? f.location.slice(0, 100) : "";
    const languages = Array.isArray(f.languages)
      ? f.languages.filter(x => typeof x === "string").slice(0, 8).map(x => x.slice(0, 40))
      : [];
    const budget = Number.isFinite(Number(f.budget)) && f.budget !== null
      ? Math.max(0, Number(f.budget))
      : null;
    const assistantMessage = typeof parsed.assistant_message === "string"
      ? parsed.assistant_message.slice(0, 500)
      : "I have understood your search. Here are the matching profiles currently available.";

    return respond(200, {
      filters: { intent: validIntent, location, languages, budget },
      assistant_message: assistantMessage,
      provider: "Google Gemini",
      model
    });
  } catch (error) {
    return respond(500, { error: "Could not reach Gemini. Please try again shortly." });
  }
};
