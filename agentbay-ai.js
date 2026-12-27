// AgentBay Gemini query-understanding function
// Required Netlify environment variable: GEMINI_API_KEY
// Optional Netlify environment variable: GEMINI_MODEL
// Default model: gemini-3.8-flash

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
    console.error("AgentBay configuration error: GEMINI_API_KEY is not available to this function.");
    return respond(503, {
      error: "Gemini is not configured. Check GEMINI_API_KEY under Netlify Keys and secrets, then redeploy."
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

  if (!query) {
    return respond(400, { error: "Please enter what kind of agent you are looking for." });
  }
  if (query.length > 1200) {
    return respond(413, { error: "Please shorten your search to 1,200 characters or fewer." });
  }

  const model = process.env.GEMINI_MODEL || "gemini-3.8-flash";

  // Keep the task deliberately small: Gemini only extracts search filters.
  // LOW thinking and a small output limit reduce latency for this simple task.
  const prompt = [
    "You are AgentBay's real-estate search filter extractor for Dubai.",
    "The platform discovers real-estate agents, not property listings.",
    "Extract filters from the customer's message. Do not invent facts.",
    `Selected intent: ${selectedIntent}`,
    `Customer message: ${JSON.stringify(query)}`,
    "Return only JSON in this exact shape:",
    '{"filters":{"intent":"buy|rent|off-plan","location":"Dubai area or empty string","languages":["language names"],"budget":number_or_null},"assistant_message":"one short confirmation"}',
    "Use the selected intent unless the message clearly says otherwise.",
    "Recognise areas such as Dubai Marina, Business Bay, Downtown Dubai, JLT, JBR, DIFC, Palm Jumeirah, Dubai Hills and Arabian Ranches.",
    "Extract languages from phrases such as English-speaking or Arabic-speaking.",
    "Budget must be a numeric AED amount only when the customer states it. Do not treat bedroom counts as budget.",
    "If absent, use empty string, empty array, or null."
  ].join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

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
            responseMimeType: "application/json",
            maxOutputTokens: 256,
            thinkingConfig: {
              thinkingLevel: "LOW"
            }
          }
        }),
        signal: controller.signal
      }
    );

    const responseText = await response.text();
    let data = {};
    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch {
      console.error("Gemini returned a non-JSON HTTP response:", response.status);
      return respond(502, {
        error: "Gemini returned an unreadable response. Please try again."
      });
    }

    if (!response.ok) {
      const providerMessage = data?.error?.message || `Gemini API returned HTTP ${response.status}`;
      console.error("Gemini API request failed:", response.status, providerMessage);
      return respond(502, {
        error: `Gemini could not process the request (HTTP ${response.status}). Please try again.`
      });
    }

    const rawText = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("")
      .trim();

    if (!rawText) {
      const finishReason = data?.candidates?.[0]?.finishReason || "no response";
      console.error("Gemini returned no text. Finish reason:", finishReason);
      return respond(502, {
        error: "Gemini returned an empty response. Please try again."
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      console.error("Gemini response could not be parsed as JSON.");
      return respond(502, {
        error: "Gemini returned a response that could not be read. Please try again."
      });
    }

    const filters = parsed.filters || {};
    const validIntent = ["buy", "rent", "off-plan"].includes(filters.intent)
      ? filters.intent
      : selectedIntent;

    const location = typeof filters.location === "string"
      ? filters.location.slice(0, 100)
      : "";

    const languages = Array.isArray(filters.languages)
      ? filters.languages
          .filter((item) => typeof item === "string")
          .slice(0, 8)
          .map((item) => item.slice(0, 40))
      : [];

    const budget = typeof filters.budget === "number" && Number.isFinite(filters.budget)
      ? Math.max(0, filters.budget)
      : null;

    const assistantMessage = typeof parsed.assistant_message === "string"
      ? parsed.assistant_message.slice(0, 300)
      : "I have understood your search. Here are the matching profiles currently available.";

    return respond(200, {
      filters: {
        intent: validIntent,
        location,
        languages,
        budget
      },
      assistant_message: assistantMessage,
      provider: "Google Gemini",
      model
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      console.error("Gemini request timed out after 25 seconds.");
      return respond(504, {
        error: "Gemini took too long to respond. Please try again."
      });
    }

    console.error("AgentBay Gemini function failed:", error?.message || "Unknown error");
    return respond(502, {
      error: "Could not reach Gemini. Please try again shortly."
    });
  } finally {
    clearTimeout(timeout);
  }
};
