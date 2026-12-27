# AgentBay Gemini AI connection package

## What this package changes
- Replaces the browser-only query interpretation with a server-side Google Gemini request.
- Keeps the Google AI Studio API key on Netlify's server, not in public HTML.
- Uses Gemini to interpret the customer's intent, Dubai area, languages and stated budget.
- Uses the sample agent profiles already inside the HTML to show matching results.

## Important current limitation
This connects Gemini to the search-understanding step. The matching results still come from the 15 sample profiles embedded in the HTML. Agent registration is still a demo and does not save profiles to a live database. Before public launch, connect the search and registration workflows to the production Supabase database and use verified agent records. Do not present the sample profiles as real or verified agents.

## Files
- `index.html` — updated AgentBay page.
- `netlify/functions/agentbay-ai.js` — secure Gemini serverless function.
- `netlify.toml` — Netlify build/function configuration.

## Deploy
1. Extract this ZIP.
2. In your Netlify site, open **Project configuration / Site configuration → Environment variables**.
3. Add `GEMINI_API_KEY` with your Google AI Studio API key as the value. Do not put the key in `index.html`, GitHub source, or chat.
4. Optional: add `GEMINI_MODEL` with value `gemini-3.8-flash` if you want to set the model explicitly.
5. Deploy the extracted project folder to the same Netlify site (or push the files to the GitHub repository connected to that site).
6. Trigger a fresh deploy after adding the environment variable.
7. Test with: `I want to rent an apartment in Business Bay and need an Arabic-speaking agent. My budget is AED 90,000.`

## Expected behaviour
The AI badge should show `GEMINI AI CONNECTED` after a successful request. If the key is missing or the API returns an error, the page will show an error message without exposing the key.

## API key safety
If the key has ever been pasted into a public HTML file, committed to a public repository, or shared in a chat, revoke it in Google AI Studio and create a replacement. Store the replacement only in Netlify environment variables.
