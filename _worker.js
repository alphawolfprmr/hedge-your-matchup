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
const FALLBACK_MODELS = ['gemini-2.5-flash'];
// Faster timeout per try so slow calls fail fast and move straight to the backup model.
const GEMINI_TIMEOUT_MS = 15000;

const PROMPT = `Extract the fantasy football matchup from this screenshot. It shows two fantasy teams playing each other.
The first team (usually on the left or top) goes in teamA. The second team (usually on the right or bottom) goes in teamB.
Return JSON only with: leagueName, teamA, teamB.
Each team is {name, proj, starters}. "name" is the fantasy team name (or owner name) shown for that side.
"proj" is that team's projected score as a number, or null if not shown.
"starters" is the list of that team's starting players only (skip bench players). Each starter is {name, pos, team} where pos is QB, RB, WR, TE, K, or DEF and team is the NFL abbreviation.
Do not invent players who are not visible. If the image is not a fantasy matchup, return {"teamA": null, "teamB": null, "reason": "short explanation"}.`;

const STARTER_SCHEMA = { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, pos: { type: 'STRING' }, team: { type: 'STRING' } } } };
const TEAM_SCHEMA = { type: 'OBJECT', nullable: true, properties: { name: { type: 'STRING' }, proj: { type: 'NUMBER', nullable: true }, starters: STARTER_SCHEMA } };

function geminiRequestBody(model, mimeType, data, withSchema) {
  const generationConfig = {
    responseMimeType: 'application/json',
    temperature: 0,
    maxOutputTokens: 2048,
  };
  // Disable deep "thinking" so OCR returns in ~2-4 seconds instead of timing out.
  if (model.startsWith('gemini-3')) {
    generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (model.startsWith('gemini-2.5')) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  if (withSchema) {
    generationConfig.responseSchema = {
      type: 'OBJECT',
      properties: { leagueName: { type: 'STRING' }, teamA: TEAM_SCHEMA, teamB: TEAM_SCHEMA, reason: { type: 'STRING' } },
    };
  }
  return JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: PROMPT }, { inlineData: { mimeType, data } }] }],
    generationConfig,
  });
}

async function callGemini(model, apiKey, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, timedOut: false };
  } catch (err) {
    return { status: 0, ok: false, text: String((err && err.message) || err), timedOut: true };
  } finally {
    clearTimeout(timer);
  }
}

const TRANSIENT = [408, 500, 502, 503, 504, 520, 522, 524];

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

  // Streamlined attempt plan: main model with schema, then immediately try fallback model.
  const attempts = [
    { model: MODEL, schema: true },
    ...FALLBACK_MODELS.map((model) => ({ model, schema: true })),
    { model: FALLBACK_MODELS[0], schema: false },
  ];
  let lastError = null;
  let sawTimeout = false;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const res = await callGemini(attempt.model, apiKey, geminiRequestBody(attempt.model, mimeType, data, attempt.schema));

    if (res.timedOut) {
      sawTimeout = true;
      lastError = { status: 504, body: { error: 'Gemini took too long to read that screenshot. Try cropping it to just the starting lineups.' } };
      continue;
    }

    if (!res.ok) {
      const detail = res.text.slice(0, 300);
      if (res.status === 429) return handleScreenshot_json(429, { error: 'Gemini is rate limiting requests right now. Wait a minute and try again.', detail });
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(res.text))) {
        return handleScreenshot_json(502, { error: `Gemini rejected the API key (HTTP ${res.status}). Check GEMINI_API_KEY in Cloudflare.`, detail });
      }
      if (res.status === 404) {
        lastError = { status: 502, body: { error: `The Gemini model ${attempt.model} is not available (HTTP 404).`, detail } };
        while (i + 1 < attempts.length && attempts[i + 1].model === attempt.model) i++;
        continue;
      }
      if (res.status === 400 && attempt.schema) {
        lastError = { status: 502, body: { error: 'Gemini could not read that screenshot (HTTP 400).', detail } };
        continue;
      }
      if (TRANSIENT.includes(res.status)) {
        if ([408, 504, 522, 524].includes(res.status)) sawTimeout = true;
        lastError = { status: 504, body: { error: `Gemini could not read that screenshot in time (HTTP ${res.status}). Try again in a moment.`, detail } };
        continue;
      }
      return handleScreenshot_json(502, { error: `Gemini could not read that screenshot (HTTP ${res.status}).`, detail });
    }

    let result;
    try { result = JSON.parse(res.text); }
    catch { lastError = { status: 502, body: { error: 'Gemini sent back a response that could not be read.' } }; continue; }

    const candidate = result?.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
    if (!text) {
      const block = result?.promptFeedback?.blockReason;
      const finish = candidate?.finishReason;
      const why = block ? `blocked: ${block}` : finish ? `finish reason: ${finish}` : 'empty response';
      lastError = { status: 502, body: { error: `Gemini returned no matchup data (${why}).` } };
      continue;
    }

    const parsed = parseLooseJson(text);
    if (parsed === undefined) {
      lastError = { status: 502, body: { error: 'Gemini returned matchup data that could not be read.', detail: text.slice(0, 300) } };
      continue;
    }

    const matchup = normalizeMatchup(parsed);
    if (!matchup) {
      const reason = findReason(parsed);
      lastError = { status: 422, body: { error: `No fantasy matchup was found in that screenshot${reason ? ' (' + reason + ')' : ''}. Make sure both starting lineups are visible.`, detail: text.slice(0, 300) } };
      continue;
    }
    return handleScreenshot_json(200, matchup);
  }

  const out = lastError || { status: 502, body: { error: 'Gemini could not read that screenshot.' } };
  if (sawTimeout) out.body.retryable = true;
  return handleScreenshot_json(out.status, out.body);
}

// Parse JSON that may be wrapped in code fences or surrounded by prose.
function parseLooseJson(text) {
  const cleaned = String(text).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try { return JSON.parse(cleaned); } catch {}
  const starts = [cleaned.indexOf('{'), cleaned.indexOf('[')].filter((n) => n >= 0);
  if (!starts.length) return undefined;
  const start = Math.min(...starts);
  const open = cleaned[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(cleaned.slice(start, i + 1)); } catch { return undefined; }
      }
    }
  }
  return undefined;
}

const keyNorm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

function pick(obj, names) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const map = {};
  for (const k of Object.keys(obj)) map[keyNorm(k)] = obj[k];
  for (const n of names) {
    const v = map[keyNorm(n)];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

const A_NAMES = ['teamA', 'userTeam', 'myTeam', 'yourTeam', 'homeTeam', 'leftTeam', 'topTeam', 'team1', 'user', 'me', 'my', 'you', 'home', 'left', 'top'];
const B_NAMES = ['teamB', 'oppTeam', 'opponentTeam', 'opponent', 'opp', 'awayTeam', 'rightTeam', 'bottomTeam', 'team2', 'away', 'right', 'bottom'];
const A_STARTERS = ['teamAStarters', 'userStarters', 'myStarters', 'yourStarters', 'homeStarters', 'leftStarters', 'topStarters', 'team1Starters', 'userLineup', 'myLineup', 'userPlayers', 'myPlayers'];
const B_STARTERS = ['teamBStarters', 'oppStarters', 'opponentStarters', 'awayStarters', 'rightStarters', 'bottomStarters', 'team2Starters', 'oppLineup', 'opponentLineup', 'oppPlayers', 'opponentPlayers'];
const STARTER_KEYS = ['starters', 'startingLineup', 'lineup', 'players', 'startingPlayers', 'roster'];
const NAME_KEYS = ['name', 'teamName', 'fantasyTeam', 'owner', 'ownerName', 'team'];
const PROJ_KEYS = ['proj', 'projection', 'projected', 'projectedScore', 'projectedPoints', 'projectedTotal', 'projScore'];

function toNumber(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'object') return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

const POS_WORDS = { QB: 'QB', RB: 'RB', WR: 'WR', TE: 'TE', K: 'K', PK: 'K', DEF: 'DEF', DST: 'DEF', D: 'DEF' };

function normalizeStarter(p) {
  if (typeof p === 'string') {
    const name = p.trim();
    return name ? { name, pos: '', team: '' } : null;
  }
  if (!p || typeof p !== 'object') return null;
  let name = pick(p, ['name', 'playerName', 'player', 'fullName']);
  if (name && typeof name === 'object') name = pick(name, ['name', 'fullName']);
  name = String(name || '').trim();
  if (!name) return null;
  let pos = String(pick(p, ['pos', 'position', 'slot']) || '').toUpperCase().trim();
  if (pos === 'D/ST') pos = 'DEF';
  pos = POS_WORDS[pos] || pos.replace(/[^A-Z]/g, '');
  if (/^(FLEX|WRRB|RBWR|WRT|SUPERFLEX|SF|OP|UTIL)$/.test(pos)) pos = 'FLEX';
  if (pos === 'BN' || pos === 'BE' || pos === 'BENCH' || pos === 'IR') pos = 'BN';
  let team = pick(p, ['nflTeam', 'proTeam', 'teamAbbr', 'team', 'nfl']);
  if (team && typeof team === 'object') team = pick(team, ['abbr', 'abbreviation', 'name']);
  team = String(team || '').toUpperCase().trim();
  if (team.length > 4) team = '';
  return { name, pos, team };
}

function startersFrom(value) {
  if (!value) return [];
  if (typeof value === 'object' && !Array.isArray(value)) {
    const inner = pick(value, STARTER_KEYS);
    return inner ? startersFrom(inner) : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map(normalizeStarter).filter((p) => p && p.pos !== 'BN');
}

function teamFrom(value, fallbackName, fallbackProj, fallbackStarters) {
  let name = fallbackName || '';
  let proj = fallbackProj;
  let starters = startersFrom(fallbackStarters);
  if (typeof value === 'string') {
    if (!name) name = value;
  } else if (Array.isArray(value)) {
    if (!starters.length) starters = startersFrom(value);
  } else if (value && typeof value === 'object') {
    const n = pick(value, NAME_KEYS);
    if (!name && typeof n === 'string') name = n;
    if (proj === undefined || proj === null) proj = pick(value, PROJ_KEYS);
    if (!starters.length) starters = startersFrom(value);
  }
  return { name: String(name || '').trim(), proj: toNumber(proj), starters };
}

function findReason(value) {
  const r = pick(value, ['reason', 'error', 'message', 'note']);
  if (typeof r === 'string') return r.slice(0, 160);
  if (r && typeof r === 'object' && typeof r.message === 'string') return r.message.slice(0, 160);
  return '';
}

function normalizeMatchup(input, depth = 0) {
  const value = input;
  if (typeof value === 'string' && depth < 3) {
    const inner = parseLooseJson(value);
    if (inner === undefined) return null;
    return normalizeMatchup(inner, depth + 1);
  }
  if (!value || typeof value !== 'object') return null;

  let leagueName = '';
  let teamA = null;
  let teamB = null;

  if (Array.isArray(value)) {
    if (value.length === 1 && value[0] && typeof value[0] === 'object') return normalizeMatchup(value[0], depth + 1);
    if (value.length >= 2 && value.every((t) => t && typeof t === 'object' && !Array.isArray(t))) {
      teamA = teamFrom(value[0]);
      teamB = teamFrom(value[1]);
    } else {
      return null;
    }
  } else {
    const lg = pick(value, ['leagueName', 'league', 'league_name']);
    leagueName = typeof lg === 'string' ? lg.trim() : (lg && typeof lg === 'object' ? String(pick(lg, ['name']) || '').trim() : '');

    const direct = pick(value, [...A_NAMES, ...B_NAMES, ...A_STARTERS, ...B_STARTERS, 'teams', 'players', 'starters']) !== undefined;
    if (!direct && depth < 3) {
      const container = pick(value, ['matchup', 'data', 'result', 'response', 'output', 'json']);
      if (container && typeof container === 'object') {
        const inner = normalizeMatchup(container, depth + 1);
        if (inner) {
          if (!inner.leagueName && leagueName) inner.leagueName = leagueName;
          return inner;
        }
      }
    }

    const teamsList = pick(value, ['teams', 'matchupTeams', 'sides']);
    if (Array.isArray(teamsList) && teamsList.length >= 2) {
      teamA = teamFrom(teamsList[0]);
      teamB = teamFrom(teamsList[1]);
    } else if (teamsList && typeof teamsList === 'object' && !Array.isArray(teamsList)) {
      const a = pick(teamsList, A_NAMES);
      const b = pick(teamsList, B_NAMES);
      if (a || b) { teamA = teamFrom(a); teamB = teamFrom(b); }
    }

    if (!teamA && !teamB) {
      const aVal = pick(value, A_NAMES);
      const bVal = pick(value, B_NAMES);
      const aStart = pick(value, A_STARTERS);
      const bStart = pick(value, B_STARTERS);
      const aName = typeof aVal === 'string' ? aVal : pick(value, ['teamAName', 'userTeamName', 'myTeamName']);
      const bName = typeof bVal === 'string' ? bVal : pick(value, ['teamBName', 'oppTeamName', 'opponentTeamName']);
      const aProj = pick(value, ['teamAProj', 'userProj', 'myProj', 'userProjection', 'homeProj', 'leftProj']);
      const bProj = pick(value, ['teamBProj', 'oppProj', 'opponentProj', 'oppProjection', 'awayProj', 'rightProj']);
      teamA = teamFrom(aVal, typeof aName === 'string' ? aName : '', aProj, aStart);
      teamB = teamFrom(bVal, typeof bName === 'string' ? bName : '', bProj, bStart);

      if (!teamA.starters.length && !teamB.starters.length) {
        const flat = pick(value, ['players', 'starters', 'lineup']);
        if (Array.isArray(flat)) {
          const groups = new Map();
          for (const p of flat) {
            const side = p && typeof p === 'object' ? String(pick(p, ['side', 'fantasyTeam', 'teamName', 'owner', 'belongsTo']) || '') : '';
            if (!groups.has(side)) groups.set(side, []);
            groups.get(side).push(p);
          }
          const keys = [...groups.keys()].filter(Boolean);
          if (keys.length >= 2) {
            teamA = { name: teamA.name || keys[0], proj: teamA.proj, starters: startersFrom(groups.get(keys[0])) };
            teamB = { name: teamB.name || keys[1], proj: teamB.proj, starters: startersFrom(groups.get(keys[1])) };
          }
        }
      }
    }
  }

  if (!teamA) teamA = { name: '', proj: null, starters: [] };
  if (!teamB) teamB = { name: '', proj: null, starters: [] };
  if (!teamA.starters.length && !teamB.starters.length) return null;

  return {
    leagueName,
    teamA,
    teamB,
    userTeam: teamA.name,
    userProj: teamA.proj,
    userStarters: teamA.starters,
    oppTeam: teamB.name,
    oppProj: teamB.proj,
    oppStarters: teamB.starters,
  };
}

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

const PLAYER_NAME_ALIASES = {
  gabedavis: 'gabrieldavis',
  camward: 'cameronward',
  hollywoodbrown: 'marquisebrown',
  chigokonkwo: 'chigoziemokonkwo',
  tjhockenson: 'tjockenson',
  kenwalker: 'kennethwalker',
  joshpalmer: 'joshuapalmer',
  deandrehopkins: 'deandrehopkins',
  bamknight: 'zonovanknight',
  tankdell: 'nathanieldell',
  mikedavis: 'mikedavis',
};

function handleOdds_norm(value) {
  let clean = String(value || '')
    // 1. Convert accented letters (e.g. é -> e)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // 2. Lowercase and turn curly/straight apostrophes and hyphens into nothing or spaces
    .toLowerCase()
    .replace(/[\u2018\u2019'`]/g, '')
    .replace(/[-]/g, ' ')
    // 3. Remove periods (A.J. -> AJ, D.J. -> DJ) and extra symbols
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 4. Strip common name suffixes at the end (jr, sr, ii, iii, iv, v)
  clean = clean.replace(/\b(jr|sr|ii|iii|iv|v)\b$/g, '').trim();

  // 5. Collapse spaces and check common nickname/spelling aliases
  const compact = clean.replace(/\s+/g, '');
  return PLAYER_NAME_ALIASES[compact] || compact;
}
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
