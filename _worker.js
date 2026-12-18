export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    if (path === '/api/screenshot' || path === '/.netlify/functions/screenshot') {
      return toResponse(await handleScreenshot(await asEvent(request), env));
    }
    if (path === '/api/odds' || path === '/.netlify/functions/odds') {
      return toResponse(await handleOdds(await asEvent(request), env));
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};

async function asEvent(request) {
  return { httpMethod: request.method, body: request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text() };
}

function toResponse(result) {
  return new Response(result.body || '', { status: result.statusCode, headers: result.headers });
}

const MODEL = 'gemini-3-flash-preview';

const PROMPT = `Extract the fantasy football matchup from this screenshot.
The user's team is usually on the left or top. The opponent is usually on the right or bottom.
Return JSON only with: leagueName, userTeam, userProj, oppTeam, oppProj, userStarters, oppStarters.
Each starter is {name, pos, team} where pos is QB, RB, WR, TE, K, or DEF and team is the NFL abbreviation.
If a projected score is missing, use null. Do not invent players who are not visible.`;

async function handleScreenshot(event, env) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: handleScreenshot_cors(), body: '' };
  if (event.httpMethod !== 'POST') return handleScreenshot_json(405, { error: 'Use POST.' });

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return handleScreenshot_json(503, { error: 'Screenshot import is not configured yet. Add GEMINI_API_KEY in Cloudflare.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return handleScreenshot_json(400, { error: 'Could not read the screenshot upload.' }); }

  const mimeType = String(body.mimeType || '');
  const data = String(body.data || '');
  if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType)) return handleScreenshot_json(400, { error: 'Upload a PNG, JPG, or WEBP screenshot.' });
  if (!data || data.length > 6_000_000) return handleScreenshot_json(400, { error: 'That screenshot is missing or too large.' });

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
    return handleScreenshot_json(res.status === 429 ? 429 : 502, { error: `Gemini could not read that screenshot (HTTP ${res.status}).`, detail: detail.slice(0, 300) });
  }
  const result = await res.json();
  const text = result?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) return handleScreenshot_json(502, { error: 'Gemini returned no matchup data.' });
  try {
    return handleScreenshot_json(200, JSON.parse(text));
  } catch {
    return handleScreenshot_json(502, { error: 'Gemini returned matchup data that could not be read.' });
  }
};

function handleScreenshot_cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };
}
function handleScreenshot_json(statusCode, body) {
  return { statusCode, headers: { ...handleScreenshot_cors(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

const SPORT = 'americanfootball_nfl';
const BASE = 'https://api.the-odds-api.com/v4';
const CACHE_MS = 30 * 60 * 1000;
const cache = new Map();

const TEAMS = {
  ARI: 'Arizona Cardinals', ATL: 'Atlanta Falcons', BAL: 'Baltimore Ravens', BUF: 'Buffalo Bills',
  CAR: 'Carolina Panthers', CHI: 'Chicago Bears', CIN: 'Cincinnati Bengals', CLE: 'Cleveland Browns',
  DAL: 'Dallas Cowboys', DEN: 'Denver Broncos', DET: 'Detroit Lions', GB: 'Green Bay Packers',
  HOU: 'Houston Texans', IND: 'Indianapolis Colts', JAX: 'Jacksonville Jaguars', JAC: 'Jacksonville Jaguars',
  KC: 'Kansas City Chiefs', LV: 'Las Vegas Raiders', LAC: 'Los Angeles Chargers', LAR: 'Los Angeles Rams',
  MIA: 'Miami Dolphins', MIN: 'Minnesota Vikings', NE: 'New England Patriots', NO: 'New Orleans Saints',
  NYG: 'New York Giants', NYJ: 'New York Jets', PHI: 'Philadelphia Eagles', PIT: 'Pittsburgh Steelers',
  SF: 'San Francisco 49ers', SEA: 'Seattle Seahawks', TB: 'Tampa Bay Buccaneers', TEN: 'Tennessee Titans',
  WAS: 'Washington Commanders', WSH: 'Washington Commanders',
};

async function handleOdds(event, env) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: handleOdds_cors(), body: '' };
  if (event.httpMethod !== 'POST') return handleOdds_json(405, { error: 'Use POST.' });

  const apiKey = env.ODDS_API_KEY;
  if (!apiKey) return handleOdds_json(503, { error: 'Live odds are not configured yet. Add ODDS_API_KEY in Cloudflare.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return handleOdds_json(400, { error: 'Could not read the odds request.' }); }

  const players = Array.isArray(body.players) ? body.players.slice(0, 8) : [];
  if (!players.length) return handleOdds_json(400, { error: 'No players to look up.' });
  const book = String(body.bookmaker || 'best');

  const cacheKey = JSON.stringify({ book, players: players.map((p) => [p.id, p.name, p.pos, p.team]) });
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return handleOdds_json(200, hit.payload);

  const eventsRes = await fetch(`${BASE}/sports/${SPORT}/events?apiKey=${encodeURIComponent(apiKey)}`);
  if (!eventsRes.ok) return handleOdds_json(502, { error: `The Odds API events request failed (HTTP ${eventsRes.status}).` });
  const events = await eventsRes.json();
  let quota = handleOdds_quotaFrom(eventsRes);

  const wantedTeams = new Set(players.map((p) => TEAMS[String(p.team || '').toUpperCase()]).filter(Boolean));
  const relevant = (Array.isArray(events) ? events : []).filter((ev) => {
    if (!wantedTeams.size) return true;
    return wantedTeams.has(ev.home_team) || wantedTeams.has(ev.away_team);
  });

  const markets = handleOdds_marketsFor(players);
  const bookmakerParam = book && book !== 'best' ? `&bookmakers=${encodeURIComponent(book)}` : '&regions=us';
  const boards = [];
  for (const ev of relevant.slice(0, 8)) {
    const url = `${BASE}/sports/${SPORT}/events/${ev.id}/odds?${bookmakerParam.replace(/^&/, '')}&markets=${markets.join(',')}&oddsFormat=american&apiKey=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    quota = handleOdds_quotaFrom(res) || quota;
    if (!res.ok) continue;
    boards.push(await res.json());
  }

  const props = {};
  for (const player of players) props[player.id] = handleOdds_propsForPlayer(player, boards, book);

  const payload = { props, quota, eventsChecked: relevant.length };
  cache.set(cacheKey, { at: Date.now(), payload });
  return handleOdds_json(200, payload);
};

function handleOdds_marketsFor(players) {
  const set = new Set(['player_anytime_td']);
  for (const p of players) {
    const pos = String(p.pos || '').toUpperCase();
    if (pos === 'QB') { set.add('player_pass_yds'); set.add('player_pass_yds_alternate'); }
    else if (pos === 'RB') { set.add('player_rush_yds'); set.add('player_rush_yds_alternate'); set.add('player_reception_yds'); }
    else { set.add('player_reception_yds'); set.add('player_reception_yds_alternate'); }
  }
  return [...set];
}

function handleOdds_propsForPlayer(player, boards, book) {
  const name = handleOdds_norm(player.name);
  const pos = String(player.pos || '').toUpperCase();
  const found = [];
  for (const board of boards) {
    for (const bm of board.bookmakers || []) {
      for (const market of bm.markets || []) {
        for (const outcome of market.outcomes || []) {
          const who = handleOdds_norm(outcome.description || outcome.name);
          if (who !== name) continue;
          found.push({ book: bm.title || bm.key, key: bm.key, market: market.key, outcome });
        }
      }
    }
  }
  const pick = (pred) => {
    const matches = found.filter(pred);
    if (!matches.length) return null;
    if (book && book !== 'best') return matches[0];
    return matches.sort((a, b) => Number(b.outcome.price) - Number(a.outcome.price))[0];
  };

  const td = pick((row) => row.market === 'player_anytime_td' && /^yes$/i.test(row.outcome.name));
  const yardMarket = pos === 'QB' ? 'player_pass_yds' : pos === 'RB' ? 'player_rush_yds' : 'player_reception_yds';
  const altMarket = pos === 'QB' ? 'player_pass_yds_alternate' : pos === 'RB' ? 'player_rush_yds_alternate' : 'player_reception_yds_alternate';
  const yardLabel = pos === 'QB' ? 'Pass Yds' : pos === 'RB' ? 'Rush Yds' : 'Rec Yds';
  const over = pick((row) => row.market === yardMarket && /^over$/i.test(row.outcome.name));
  const alts = found.filter((row) => row.market === altMarket && (/^over$/i.test(row.outcome.name) || /^yes$/i.test(row.outcome.name)));
  const alt = alts.sort((a, b) => Number(b.outcome.point || 0) - Number(a.outcome.point || 0)).find((row) => !over || Number(row.outcome.point) > Number(over.outcome.point)) || alts[0];

  const legs = [];
  if (td) legs.push(handleOdds_leg(player, 'td', 'Anytime TD', `${player.name} Anytime TD`, '0.5', td));
  if (over) legs.push(handleOdds_leg(player, 'yds', yardLabel, `${player.name} Over ${over.outcome.point} ${yardLabel}`, String(over.outcome.point), over));
  if (alt) {
    const point = alt.outcome.point;
    legs.push(handleOdds_leg(player, 'alt', `Alt ${yardLabel}`, `${player.name} ${point}+ ${yardLabel}`, `${point}+`, alt));
  }
  return legs;
}

function handleOdds_leg(player, suffix, market, label, line, row) {
  return {
    id: `${player.id}_${suffix}`,
    playerId: player.id,
    playerName: player.name,
    market,
    label,
    line,
    odds: Number(row.outcome.price),
    source: 'LIVE',
    book: row.book,
  };
}

function handleOdds_norm(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
function handleOdds_quotaFrom(res) {
  const remaining = res.headers.get('x-requests-remaining');
  const used = res.headers.get('x-requests-used');
  if (remaining == null && used == null) return null;
  return { remaining: remaining ?? '--', used: used ?? '--' };
}
function handleOdds_cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };
}
function handleOdds_json(statusCode, body) {
  return { statusCode, headers: { ...handleOdds_cors(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
