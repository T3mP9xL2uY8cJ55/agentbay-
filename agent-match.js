// AgentBay live database matching endpoint.
// Required Netlify environment variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// This function reads real rows from public.agents. It never substitutes demo profiles.

const normalise = (value) => String(value ?? "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const asArray = (value) => {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value.trim()) {
    // Supabase text[] normally arrives as JSON arrays. This also handles comma/pipe text.
    return value.split(/[,|;]/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
};

const containsIntent = (agent, intent) => {
  const wanted = intent === "off-plan" ? ["off plan", "offplan"] : [intent];
  const serviceTypes = asArray(agent.service_types).map(normalise);
  const specialisation = normalise(agent.specialization ?? agent.specialisation ?? "");
  const combined = [...serviceTypes, specialisation];
  if (combined.length === 0 || combined.every((v) => !v)) return false;
  return wanted.some((term) => combined.some((v) => v === term || v.includes(term)));
};

const locationTier = (agent, requestedArea) => {
  if (!requestedArea) return 1;
  const wanted = normalise(requestedArea);
  const primary = normalise(agent.primary_area ?? "");
  const location = normalise(agent.location ?? "");
  const secondary = asArray(agent.secondary_areas).map(normalise);
  if (primary && (primary === wanted || primary.includes(wanted) || wanted.includes(primary))) return 0;
  if (secondary.some((area) => area && (area === wanted || area.includes(wanted) || wanted.includes(area)))) return 1;
  // Existing records may only have the original location column. Treat it as a lower-priority area.
  if (location && (location === wanted || location.includes(wanted) || wanted.includes(location))) return 1;
  return -1;
};

const languageMatches = (agent, requestedLanguages) => {
  if (!requestedLanguages.length) return true;
  const available = asArray(agent.languages).map(normalise);
  return requestedLanguages.every((language) => available.some((item) => item === normalise(language)));
};

const extractFilters = (query, selectedIntent) => {
  const text = normalise(query);
  const knownAreas = [
    "Business Bay", "Dubai Marina", "Downtown Dubai", "Jumeirah Lake Towers", "JLT",
    "Jumeirah Beach Residence", "JBR", "DIFC", "Palm Jumeirah", "Dubai Hills Estate",
    "Arabian Ranches", "Jumeirah", "Al Barsha", "Deira", "Dubai Creek Harbour",
    "Bluewaters Island", "City Walk", "Motor City", "Sports City", "Mirdif", "Dubai Silicon Oasis"
  ];
  const location = knownAreas.find((area) => text.includes(normalise(area))) || "";
  const languageNames = ["English", "Arabic", "Urdu", "Hindi", "Russian", "French", "Spanish", "German", "Chinese", "Mandarin", "Tagalog", "Filipino", "Bengali", "Tamil", "Malayalam", "Igbo", "Yoruba", "Swahili", "Korean", "Japanese", "Persian", "Farsi"];
  const languages = languageNames.filter((language) => text.includes(normalise(language)));
  const budgetMatch = query.match(/(?:aed|dh|dhs)\s*([\d,]+)|([\d,]+)\s*(?:aed|dirhams?)/i);
  const budget = budgetMatch ? Number((budgetMatch[1] || budgetMatch[2]).replace(/,/g, "")) : null;
  return { intent: selectedIntent, location, languages, budget };
};

exports.handler = async (event) => {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  const respond = (statusCode, payload) => ({ statusCode, headers, body: JSON.stringify(payload) });
  if (event.httpMethod !== "POST") return respond(405, { error: "Use POST." });

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return respond(400, { error: "Request body must be valid JSON." }); }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  const intent = ["buy", "rent", "off-plan"].includes(body.intent)
    ? body.intent
    : (["buy", "rent", "off-plan"].includes(body.selectedIntent) ? body.selectedIntent : "buy");
  if (!query) return respond(400, { error: "Please describe the agent you need." });
  if (query.length > 1200) return respond(413, { error: "Please shorten your search." });

  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
    return respond(503, { error: "Database connection is not configured. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify environment variables." });
  }

  try {
    const dbResponse = await fetch(`${supabaseUrl}/rest/v1/agents?select=*&limit=1000`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: "application/json" }
    });
    if (!dbResponse.ok) {
      const detail = await dbResponse.text();
      console.error("Supabase query failed:", dbResponse.status, detail.slice(0, 500));
      return respond(502, { error: "AgentBay could not read the agents table. Check the Supabase project URL, service-role key and public.agents table." });
    }
    const rows = await dbResponse.json();
    if (!Array.isArray(rows)) return respond(502, { error: "Supabase returned an unexpected agents response." });

    const filters = extractFilters(query, intent);
    const activeRows = rows.filter((agent) => agent.is_active !== false);
    const intentRows = activeRows.filter((agent) => containsIntent(agent, intent));
    const languageRows = intentRows.filter((agent) => languageMatches(agent, filters.languages));
    const areaRows = languageRows
      .map((agent) => ({ agent, tier: locationTier(agent, filters.location) }))
      .filter((item) => item.tier >= 0)
      .sort((a, b) => a.tier - b.tier || String(a.agent.name || "").localeCompare(String(b.agent.name || "")));

    const matches = areaRows.slice(0, 30).map(({ agent, tier }) => ({
      id: agent.id ?? null,
      name: agent.name ?? "Unnamed agent",
      role: agent.specialization ?? "Real Estate Agent",
      specialization: agent.specialization ?? "",
      agency: agent.agency ?? "",
      location: agent.location ?? "",
      primaryArea: agent.primary_area ?? "",
      secondaryAreas: asArray(agent.secondary_areas),
      languages: asArray(agent.languages),
      serviceTypes: asArray(agent.service_types),
      isDemo: agent.is_demo === true,
      isVerified: agent.is_verified === true,
      areaMatch: tier === 0 ? "Primary area" : "More options"
    }));

    const answer = matches.length
      ? `Found ${matches.length} matching agent${matches.length === 1 ? "" : "s"} in the live AgentBay database. Primary-area matches are shown first; other coverage follows under More Options.`
      : "No agents in the live database match all the selected requirements. Try another area, language or service type.";
    const note = filters.budget !== null
      ? "Your stated budget was recognised, but this database currently has no confirmed budget field, so it was not used to exclude agents."
      : "Results are drawn only from the live public.agents table. No demo profiles were added.";

    return respond(200, { answer, filters, matches, note, source: "supabase-live-database" });
  } catch (error) {
    console.error("AgentBay database matching failed:", error?.message || error);
    return respond(502, { error: "The live database search failed. Please try again shortly." });
  }
};
