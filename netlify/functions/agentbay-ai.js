// AgentBay live matching endpoint: Gemini-assisted filter extraction + Supabase source-of-truth matching.
// Required Netlify environment variables:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (server-side only; never put this in browser code)
//   GEMINI_API_KEY             (optional; deterministic extraction is used if Gemini is unavailable)
// Optional: GEMINI_MODEL (defaults to gemini-3.8-flash)

const INTENTS = ["buy", "rent", "off-plan"];
const AREA_MAP = [
  ["dubai marina", "Dubai Marina"], ["business bay", "Business Bay"],
  ["downtown dubai", "Downtown Dubai"], ["downtown", "Downtown"],
  ["palm jumeirah", "Palm Jumeirah"], ["arabian ranches", "Arabian Ranches"],
  ["dubai hills", "Dubai Hills"], ["dubai creek", "Dubai Creek"],
  ["dubai silicon oasis", "Dubai Silicon Oasis"], ["emirates hills", "Emirates Hills"],
  ["jumeirah", "Jumeirah"], ["jlt", "JLT"], ["jbr", "JBR"], ["difc", "DIFC"],
  ["jebel ali", "Jebel Ali"]
];
const LANGUAGES = ["English", "Arabic", "Hindi", "Urdu", "Russian", "French", "Spanish", "Korean", "Bengali", "Swahili", "Igbo", "Yoruba", "Tagalog", "Mandarin", "Chinese", "Persian", "Farsi", "German", "Italian", "Portuguese"];

function respond(statusCode, payload) {
  return { statusCode, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, body: JSON.stringify(payload) };
}
function normalise(value) { return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " "); }
function asArray(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  const s = value.trim();
  if (s.startsWith("{") && s.endsWith("}")) return s.slice(1, -1).split(",").map(x => x.replace(/^"|"$/g, "").trim()).filter(Boolean);
  return s.split(/[,;|]/).map(x => x.trim()).filter(Boolean);
}
function parseBudget(q) {
  const m = q.toLowerCase().match(/(?:aed|dhs?|dirhams?)\s*(\d[\d,]*(?:\.\d+)?)\s*(k|m)?|\b(\d[\d,]*(?:\.\d+)?)\s*(k|m)?\s*(?:aed|dhs?|dirhams?)\b/);
  if (!m) return null;
  let n = Number((m[1] || m[3]).replace(/,/g, ""));
  const suffix = (m[2] || m[4] || "").toLowerCase();
  if (suffix === "k") n *= 1000;
  if (suffix === "m") n *= 1000000;
  return Number.isFinite(n) ? n : null;
}
function deterministicFilters(query, selectedIntent) {
  const q = normalise(query);
  let intent = selectedIntent;
  if (/\b(off[ -]?plan|new development|under construction)\b/.test(q)) intent = "off-plan";
  else if (/\b(rent|rental|renting|lease|tenant)\b/.test(q)) intent = "rent";
  else if (/\b(buy|buying|purchase|purchasing|buyer|sales)\b/.test(q)) intent = "buy";
  const foundArea = AREA_MAP.find(([key]) => q.includes(key));
  const languages = LANGUAGES.filter(lang => new RegExp(`\\b${lang.toLowerCase()}\\b`, "i").test(q));
  return { intent, location: foundArea ? foundArea[1] : "", languages, budget: parseBudget(query) };
}
async function geminiFilters(query, selectedIntent) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  const model = process.env.GEMINI_MODEL || "gemini-3.8-flash";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const prompt = `Extract AgentBay search filters from this customer request. Return JSON only: {"intent":"buy|rent|off-plan","location":"area or empty","languages":["exact language names"],"budget":number or null}. Selected button: ${selectedIntent}. Customer request: ${JSON.stringify(query)}. Do not infer a budget from bedroom counts. Keep selected intent unless request clearly specifies another.`;
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 180 } }), signal: controller.signal
    });
    if (!r.ok) return null;
    const data = await r.json();
    const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!INTENTS.includes(parsed.intent)) return null;
    return {
      intent: parsed.intent,
      location: typeof parsed.location === "string" ? parsed.location.slice(0, 100) : "",
      languages: Array.isArray(parsed.languages) ? parsed.languages.filter(x => typeof x === "string").slice(0, 8) : [],
      budget: typeof parsed.budget === "number" && Number.isFinite(parsed.budget) ? parsed.budget : null
    };
  } catch (_) { return null; }
  finally { clearTimeout(timer); }
}
function serviceMatches(row, intent) {
  const declared = asArray(row.service_types).map(normalise);
  if (declared.length) return declared.includes(intent) || (intent === "buy" && declared.includes("buying"));
  // Legacy specialization values are accepted only when they explicitly name the requested service.
  const legacy = asArray(row.specialization ?? row.specialties).map(normalise);
  return legacy.some(v => {
    if (intent === "rent") return /\b(rent|rental|rentals|leasing|letting)\b/.test(v);
    if (intent === "off-plan") return /\b(off[ -]?plan)\b/.test(v);
    return /\b(buy|buying|sale|sales|purchase)\b/.test(v);
  });
}
function areaMatch(value, wanted) { return normalise(value) === normalise(wanted); }
function agentView(row) {
  return {
    id: row.id ?? null,
    name: row.name ?? "",
    role: row.role ?? "Real Estate Agent",
    agency: row.agency ?? "",
    location: row.location ?? "",
    specialization: row.specialization ?? row.specialties ?? "",
    languages: asArray(row.languages),
    primaryArea: row.primary_area ?? "",
    secondaryAreas: asArray(row.secondary_areas),
    serviceTypes: asArray(row.service_types),
    isVerified: row.is_verified === true,
    isDemo: row.is_demo !== false
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return respond(405, { error: "Method not allowed. Use POST." });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (_) { return respond(400, { error: "Request body must be valid JSON." }); }
  const query = typeof body.query === "string" ? body.query.trim() : "";
  const selectedIntent = INTENTS.includes(body.selectedIntent) ? body.selectedIntent : "buy";
  if (!query) return respond(400, { error: "Please describe the agent you need." });
  if (query.length > 1200) return respond(413, { error: "Please shorten your search to 1,200 characters or fewer." });

  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return respond(503, { error: "Database connection is not configured. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify environment variables." });

  try {
    const [aiFilters, dbResponse] = await Promise.all([
      geminiFilters(query, selectedIntent),
      fetch(`${supabaseUrl}/rest/v1/agents?select=*&limit=1000`, { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: "application/json" } })
    ]);
    if (!dbResponse.ok) {
      const detail = await dbResponse.text();
      console.error("Supabase agents query failed:", dbResponse.status, detail.slice(0, 500));
      return respond(502, { error: `Supabase could not return agent records (HTTP ${dbResponse.status}). Check the table and server-side database key.` });
    }
    const rows = await dbResponse.json();
    const fallback = deterministicFilters(query, selectedIntent);
    const filters = aiFilters ? {
      intent: aiFilters.intent,
      location: aiFilters.location || fallback.location,
      languages: aiFilters.languages.length ? aiFilters.languages : fallback.languages,
      budget: aiFilters.budget ?? fallback.budget
    } : fallback;
    const wantedArea = normalise(filters.location);
    const eligible = rows.filter(row => {
      if (row.is_active === false) return false;
      if (!serviceMatches(row, filters.intent)) return false;
      const spoken = asArray(row.languages).map(normalise);
      if (filters.languages.length && !filters.languages.every(lang => spoken.includes(normalise(lang)))) return false;
      return true;
    });
    const primaryMatches = [];
    const secondaryMatches = [];
    for (const row of eligible) {
      const p = normalise(row.primary_area);
      const secondary = asArray(row.secondary_areas);
      if (!wantedArea || (p && areaMatch(p, filters.location))) primaryMatches.push(agentView(row));
      else if (secondary.some(a => areaMatch(a, filters.location))) secondaryMatches.push(agentView(row));
    }
    const sortByName = (a, b) => a.name.localeCompare(b.name);
    primaryMatches.sort(sortByName); secondaryMatches.sort(sortByName);
    const total = primaryMatches.length + secondaryMatches.length;
    return respond(200, {
      filters,
      assistant_message: `I checked ${rows.length} agent records in the AgentBay database. ${total} profile${total === 1 ? "" : "s"} met the stated service, language and area requirements.`,
      primaryMatches,
      secondaryMatches,
      databaseCount: rows.length,
      provider: aiFilters ? "Google Gemini + Supabase" : "AgentBay filter engine + Supabase",
      budgetNote: filters.budget ? "Budget was understood, but agent profiles do not yet have verified budget-range fields. It has not been used to claim budget compatibility." : null
    });
  } catch (error) {
    console.error("AgentBay matching failed:", error?.message || error);
    return respond(502, { error: "AgentBay could not complete the database search. Please try again." });
  }
};
