# Hedge Your Matchup

Static site plus two Netlify Functions. API keys stay on the server.

## Deploy

1. Push this folder to GitHub.
2. In Netlify, import that repository. The publish directory is the repository root, and functions live in `netlify/functions`.
3. Add environment variables:
   - `GEMINI_API_KEY` for screenshot import
   - `ODDS_API_KEY` for live player props from The Odds API
4. Redeploy after adding the variables.

Visitors do not paste keys. Screenshot upload calls `/.netlify/functions/screenshot`. Live odds call `/.netlify/functions/odds`. If a key is missing, that feature says it is not configured and the rest of the app still works, including demo odds and the Sleeper import.

Opening `index.html` directly from a computer will not run the functions. Use the Netlify URL.
