const MODEL = 'gemini-3-flash-preview';

const PROMPT = `Extract the fantasy football matchup from this screenshot.
The user's team is usually on the left or top. The opponent is usually on the right or bottom.
Return JSON only with: leagueName, userTeam, userProj, oppTeam, oppProj, userStarters, oppStarters.
Each starter is {name, pos, team} where pos is QB, RB, WR, TE, K, or DEF and team is the NFL abbreviation.
If a projected score is missing, use null. Do not invent players who are not visible.`;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors(), body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Use POST.' });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return json(503, { error: 'Screenshot import is not configured yet. Add GEMINI_API_KEY in Netlify.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { error: 'Could not read the screenshot upload.' }); }

  const mimeType = String(body.mimeType || '');
  const data = String(body.data || '');
  if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType)) return json(400, { error: 'Upload a PNG, JPG, or WEBP screenshot.' });
  if (!data || data.length > 6_000_000) return json(400, { error: 'That screenshot is missing or too large.' });

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: PROMPT }, { inlineData: { mimeType, data } }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            leagueName: { type: 'STRING' },
            userTeam: { type: 'STRING' },
            userProj: { type: 'NUMBER' },
            oppTeam: { type: 'STRING' },
            oppProj: { type: 'NUMBER' },
            userStarters: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, pos: { type: 'STRING' }, team: { type: 'STRING' } } } },
            oppStarters: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, pos: { type: 'STRING' }, team: { type: 'STRING' } } } },
          },
        },
      },
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    return json(res.status === 429 ? 429 : 502, { error: `Gemini could not read that screenshot (HTTP ${res.status}).`, detail: detail.slice(0, 300) });
  }
  const result = await res.json();
  const text = result?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) return json(502, { error: 'Gemini returned no matchup data.' });
  try {
    return json(200, JSON.parse(text));
  } catch {
    return json(502, { error: 'Gemini returned matchup data that could not be read.' });
  }
};

function cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };
}
function json(statusCode, body) {
  return { statusCode, headers: { ...cors(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
