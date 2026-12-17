import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import dotenv from "dotenv";
import admin from "firebase-admin";
import cron from "node-cron";
import path from "path";

dotenv.config();

const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
  : null;

if (serviceAccount) {
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
} else {
  console.warn("FIREBASE_SERVICE_ACCOUNT_JSON not found. Admin routes will fail.");
}

const app = express();
const PORT = 3000;
const db = new Database("rugby.db");

// Auth Middleware
const authenticateAdmin = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "No token provided" });
  }
  const idToken = authHeader.split("Bearer ")[1];
  const adminEmails = (process.env.ADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase());
  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    const email = decodedToken.email?.toLowerCase();
    if (email && adminEmails.includes(email)) {
      (req as any).user = decodedToken;
      next();
    } else {
      res.status(403).json({ error: "Forbidden: Not an admin" });
    }
  } catch (error) {
    console.error("Auth error:", error);
    res.status(401).json({ error: "Invalid token" });
  }
};

app.get("/health", (req, res) => res.send("OK"));

// ── Database Init ─────────────────────────────────────────
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS clubs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      logo TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ffse_event_id INTEGER,
      matchday INTEGER,
      division TEXT NOT NULL DEFAULT 'd3',
      date TEXT,
      time TEXT,
      location TEXT,
      home_team TEXT,
      away_team TEXT,
      score_home INTEGER,
      score_away INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  try {
    db.exec(`DROP INDEX IF EXISTS idx_matches_unique`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_matches_unique ON matches(matchday, division, home_team, away_team)`);
    console.log("Index idx_matches_unique (re)created with division");
  } catch (e) {
    console.warn("Index creation warning:", e);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS rankings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team TEXT,
      division TEXT NOT NULL DEFAULT 'd3',
      played INTEGER,
      won INTEGER,
      drawn INTEGER,
      lost INTEGER,
      bonus INTEGER DEFAULT 0,
      diff INTEGER DEFAULT 0,
      points INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(team, division)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS rankings_history (
      team TEXT,
      division TEXT,
      position INTEGER,
      points INTEGER,
      saved_at TEXT,
      PRIMARY KEY (team, division, saved_at)
    );
  `);

  // ── Archives de saison ─────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season TEXT NOT NULL,
      ffse_event_id INTEGER,
      matchday INTEGER,
      division TEXT NOT NULL,
      date TEXT,
      time TEXT,
      location TEXT,
      home_team TEXT,
      away_team TEXT,
      score_home INTEGER,
      score_away INTEGER,
      bonus_off_home INTEGER DEFAULT 0,
      bonus_def_home INTEGER DEFAULT 0,
      bonus_off_away INTEGER DEFAULT 0,
      bonus_def_away INTEGER DEFAULT 0,
      tries_home INTEGER DEFAULT 0,
      tries_away INTEGER DEFAULT 0,
      yellow_home INTEGER DEFAULT 0,
      yellow_away INTEGER DEFAULT 0,
      red_home INTEGER DEFAULT 0,
      red_away INTEGER DEFAULT 0
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_rankings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season TEXT NOT NULL,
      team TEXT,
      division TEXT NOT NULL,
      played INTEGER,
      won INTEGER,
      drawn INTEGER,
      lost INTEGER,
      bonus INTEGER DEFAULT 0,
      diff INTEGER DEFAULT 0,
      points INTEGER
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_playoffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season TEXT NOT NULL,
      division TEXT NOT NULL,
      ffse_event_id INTEGER,
      date TEXT,
      time TEXT,
      location TEXT,
      home_team TEXT,
      away_team TEXT,
      home_logo TEXT,
      away_logo TEXT,
      score_home INTEGER,
      score_away INTEGER,
      winner TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS archived_seasons (
      season TEXT PRIMARY KEY,
      archived_at TEXT
    );
  `);

  // Migration — colonnes bonus
  try {
    db.exec(`ALTER TABLE matches ADD COLUMN bonus_off_home INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN bonus_def_home INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN bonus_off_away INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN bonus_def_away INTEGER DEFAULT 0`);
    console.log("[migration] colonnes bonus ajoutées");
  } catch (e) {
    // colonnes déjà présentes, normal
  }

  // Migration — colonnes tries/cartons
  try {
    db.exec(`ALTER TABLE matches ADD COLUMN tries_home INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN tries_away INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN yellow_home INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN yellow_away INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN red_home INTEGER DEFAULT 0`);
    db.exec(`ALTER TABLE matches ADD COLUMN red_away INTEGER DEFAULT 0`);
    console.log("[migration] colonnes tries/cartons ajoutées");
  } catch (e) {
    // colonnes déjà présentes, normal
  }

  // Migration — colonne manual
  try {
    db.exec(`ALTER TABLE matches ADD COLUMN manual INTEGER DEFAULT 0`);
    console.log("[migration] colonne manual ajoutée");
  } catch (e) {
    // déjà présente
  }

  console.log("Database initialized successfully");

} catch (err) {
  console.error("Database initialization/migration failed:", err);
}

app.use(express.json());
app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

// ── API REST SportsPress ──────────────────────────────────
const FFSE_BASE = "https://www.rugby-ffse.fr/wp-json";
// Saison actuellement affichée en direct sur le site.
const CURRENT_SEASON_LABEL = "2026-2027";
const SEASON_ID = 221;

const DIVISIONS = {
  d1: { leagueId: 161, tableId: 13105, finalesLeagueId: null  },
  d2: { leagueId: 162, tableId: 12696, finalesLeagueId: null  },
  d3: { leagueId: 163, tableId: 13652, finalesLeagueId: 205 },
  d4: { leagueId: 164, tableId: 12823, finalesLeagueId: null  },
} as const;

type Division = keyof typeof DIVISIONS;

// Nom provisoire écrit quand l'API FFSE n'a pas donné le nom d'une équipe.
const isPlaceholderName = (name?: string | null) => !name || /^Team#\d+$/.test(name);

// Configuration des saisons passées — conservée uniquement pour permettre
// de récupérer un instantané des phases finales au moment de l'archivage
// automatique (voir archiveSeasonIfNeeded). Ajouter une entrée ici à chaque
// bascule de saison, avant de remplacer SEASON_ID/DIVISIONS ci-dessus.
const SEASON_ARCHIVES: Record<string, {
  seasonId: number;
  divisions: Record<Division, { leagueId: number; tableId: number; finalesLeagueId: number | null }>;
}> = {
  "2025-2026": {
    seasonId: 217,
    divisions: {
      d1: { leagueId: 161, tableId: 11798, finalesLeagueId: null },
      d2: { leagueId: 162, tableId: 11659, finalesLeagueId: null },
      d3: { leagueId: 163, tableId: 11807, finalesLeagueId: 205 },
      d4: { leagueId: 164, tableId: 11809, finalesLeagueId: null },
    },
  },
};

const normalizeText = (str: string) =>
  str.replace(/&rsquo;/g, "'").replace(/&amp;/g, "&").replace(/&#8211;/g, "–").replace(/&#038;/g, "&").replace(/&[a-z0-9#]+;/gi, "");

const FFSE_HEADERS = {
  Accept: "application/json",
  "Accept-Language": "fr-FR,fr;q=0.9",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
};

// Un fetch FFSE peut renvoyer 200 avec une page HTML (anti-bot / rate-limit)
// au lieu du JSON attendu — res.json() leve alors une exception qui, si elle
// n'est pas rattrapee, fait planter TOUTE la division (le Promise.all dans
// refreshDivision) au lieu de juste manquer une page. fetchJson() rattrape
// ca, retente une fois avec un leger delai, et ne renvoie jamais qu'un objet
// deja parse ou null — jamais une exception.
async function fetchJson(url: string, retries = 1): Promise<any | null> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: FFSE_HEADERS });
      if (!res.ok) {
        console.error(`[api] HTTP ${res.status} — ${url}`);
      } else {
        try {
          return await res.json();
        } catch (parseErr: any) {
          console.error(`[api] Reponse non-JSON (probable anti-bot/rate-limit) — ${url}: ${parseErr.message}`);
        }
      }
    } catch (fetchErr: any) {
      console.error(`[api] Fetch echoue — ${url}: ${fetchErr.message}`);
    }
    if (attempt < retries) await new Promise(r => setTimeout(r, 700));
  }
  return null;
}

async function fetchAllPages<T>(url: string): Promise<T[]> {
  const results: T[] = [];
  let page = 1;
  while (true) {
    const sep = url.includes("?") ? "&" : "?";
    const data = await fetchJson(`${url}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(data) || data.length === 0) break;
    results.push(...(data as T[]));
    if (data.length < 100) break; // derniere page (pas d'en-tete X-WP-TotalPages via fetchJson)
    page++;
  }
  return results;
}

async function fetchStandingsFromAPI(tableId: number): Promise<any[]> {
  console.log(`[api] Fetching standings (table ${tableId})...`);
  const table = await fetchJson(`${FFSE_BASE}/sportspress/v2/tables/${tableId}`);
  if (!table) { console.error(`[api] standings indisponibles (table ${tableId})`); return []; }
  const data: Record<string, any> = table.data || {};
  return Object.entries(data)
    .filter(([teamId, row]) => teamId !== "0" && row.name)
    .map(([teamId, row]) => ({
      id:     Number(teamId),
      team:   normalizeText(String(row.name).trim()),
      played: Number(row.j)       || 0,
      won:    Number(row.g)       || 0,
      drawn:  Number(row.n)       || 0,
      lost:   Number(row.p)       || 0,
      bonus:  (Number(row.pb) || 0) + (Number(row.pp) || 0),
      diff:   Number(row.twofive) || 0,
      points: Number(row.pts)     || 0,
    }))
    .sort((a, b) => a.points !== b.points ? b.points - a.points : b.diff - a.diff);
}

async function fetchTeamsFromAPI(leagueId: number, seasonId: number): Promise<Map<number, { name: string; logo: string | null }>> {
  console.log(`[api] Fetching teams (league ${leagueId}, season ${seasonId})...`);
  const teams = await fetchAllPages<any>(
    `${FFSE_BASE}/sportspress/v2/teams?leagues=${leagueId}&seasons=${seasonId}`
  );
  console.log(`[api] ${teams.length} teams found (league ${leagueId})`);

  const mediaIds = teams.filter(t => t.featured_media > 0).map(t => t.featured_media as number);
  const logoMap = new Map<number, string>();

  if (mediaIds.length > 0) {
    const items = await fetchJson(`${FFSE_BASE}/wp/v2/media?include=${mediaIds.join(",")}&per_page=100`);
    if (Array.isArray(items)) {
      for (const item of items) {
        const url = item.media_details?.sizes?.thumbnail?.source_url || item.source_url;
        if (url) logoMap.set(item.id, url);
      }
    }
  }

  const teamMap = new Map<number, { name: string; logo: string | null }>();
  for (const t of teams) {
    teamMap.set(t.id, {
      name: normalizeText((t.title?.rendered || t.slug || "").trim()),
      logo: t.featured_media ? (logoMap.get(t.featured_media) ?? null) : null,
    });
  }
  return teamMap;
}

async function fetchMatchesFromAPI(leagueId: number, seasonId: number): Promise<any[]> {
  console.log(`[api] Fetching events (league ${leagueId}, season ${seasonId})...`);
  const events = await fetchAllPages<any>(
    `${FFSE_BASE}/sportspress/v2/events?leagues=${leagueId}&seasons=${seasonId}`
  );
  console.log(`[api] ${events.length} events found (league ${leagueId})`);

  return events
    .filter(e => Array.isArray(e.teams) && e.teams.length >= 2 && e.format !== "tournament")
    .map(e => {
      const dateStr: string = e.date || "";
      const date = dateStr.split("T")[0] || "";
      const timePart = dateStr.split("T")[1] || "";
      const timeMatch = timePart.match(/^(\d{2}:\d{2})/);
      const time = timeMatch ? timeMatch[1] : "15:00";

      const homeId: number = e.teams[0];
      const awayId: number = e.teams[1];

      let score_home: number | null = null;
      let score_away: number | null = null;
      if (e.results && e.status !== "future") {
        const h = e.results[String(homeId)]?.points;
        const a = e.results[String(awayId)]?.points;
        if (h !== "" && h != null) score_home = Number(h);
        if (a !== "" && a != null) score_away = Number(a);
      }

      const venueClass = (e.class_list || []).find((c: string) => c.startsWith("sp_venue-"));
      const location = venueClass
        ? venueClass.replace("sp_venue-", "").split("-").map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")
        : "Terrain FFSE";

      const tries_home = Number(e.results?.[String(homeId)]?.tries) || 0;
      const tries_away = Number(e.results?.[String(awayId)]?.tries) || 0;
      const yellow_home = Number(e.results?.[String(homeId)]?.cj) || 0;
      const yellow_away = Number(e.results?.[String(awayId)]?.cj) || 0;
      const red_home = Number(e.results?.[String(homeId)]?.cr) || 0;
      const red_away = Number(e.results?.[String(awayId)]?.cr) || 0;

      return {
        ffse_event_id: e.id,
        matchday: parseInt(e.day, 10) || 999,
        date,
        time,
        location,
        home_team_id: homeId,
        away_team_id: awayId,
        score_home,
        score_away,
        tries_home,
        tries_away,
        yellow_home,
        yellow_away,
        red_home,
        red_away,
      };
    })
    .sort((a, b) => a.matchday !== b.matchday ? a.matchday - b.matchday : a.date.localeCompare(b.date));
}

// Helper : parse stats détaillées depuis un event FFSE
function parseEventStats(event: any) {
  const homeId = String(event.teams?.[0]);
  const awayId = String(event.teams?.[1]);
  const results = event.results || {};

  const parseStats = (teamId: string) => {
    const r = results[teamId];
    if (!r) return null;
    return {
      tries:       r.tries       !== "" ? Number(r.tries)       : null,
      conversions: r.conversions !== "" ? Number(r.conversions) : null,
      penalties:   r.p           !== "" ? Number(r.p)           : null,
      drops:       r.d           !== "" ? Number(r.d)           : null,
      yellow:      r.cj          !== "" ? Number(r.cj)          : null,
      red:         r.cr          !== "" ? Number(r.cr)          : null,
      bonus_def:   r.bd          !== "" ? Number(r.bd)          : null,
      bonus_off:   r.bp          !== "" ? Number(r.bp)          : null,
    };
  };

  return { home: parseStats(homeId), away: parseStats(awayId) };
}

// ── API Routes ────────────────────────────────────────────

app.get("/api/data", (req, res) => {
  try {
    const getRankings = (division: string) => {
      const rows = db.prepare(`
        SELECT r.*, c.logo
        FROM rankings r
        LEFT JOIN clubs c ON r.team = c.name
        WHERE r.division = ?
        ORDER BY r.points DESC, r.diff DESC
      `).all(division) as any[];

      return rows.map((r, idx) => {
        const prev = db.prepare(`
          SELECT position FROM rankings_history
          WHERE team = ? AND division = ?
          ORDER BY saved_at DESC LIMIT 1
        `).get(r.team, division) as any;

        let trend: "up" | "down" | "equal" | null = null;
        if (prev) {
          const currentPos = idx + 1;
          if (currentPos < prev.position) trend = "up";
          else if (currentPos > prev.position) trend = "down";
          else trend = "equal";
        }
        return { ...r, trend };
      });
    };

    const getMatches = (division: string) => db.prepare(`
      SELECT m.*, c_home.logo AS home_logo, c_away.logo AS away_logo
      FROM matches m
      LEFT JOIN clubs c_home ON m.home_team = c_home.name
      LEFT JOIN clubs c_away ON m.away_team = c_away.name
      WHERE m.division = ?
      ORDER BY m.matchday ASC, m.date ASC
    `).all(division);

    const lastUpdate = db.prepare("SELECT value FROM metadata WHERE key = 'last_update'").get() as { value: string } | undefined;

    res.json({
      d1: { rankings: getRankings("d1"), matches: getMatches("d1") },
      d2: { rankings: getRankings("d2"), matches: getMatches("d2") },
      d3: { rankings: getRankings("d3"), matches: getMatches("d3") },
      d4: { rankings: getRankings("d4"), matches: getMatches("d4") },
      lastUpdate: lastUpdate?.value,
    });
  } catch (error) {
    console.error("Database query error:", error);
    res.status(500).json({ error: "Failed to fetch data" });
  }
});

async function refreshDivision(division: Division) {
  const { leagueId, tableId } = DIVISIONS[division];
  const [rawMatches, teamMap, allRankings] = await Promise.all([
    fetchMatchesFromAPI(leagueId, SEASON_ID),
    fetchTeamsFromAPI(leagueId, SEASON_ID),
    fetchStandingsFromAPI(tableId),
  ]);

  const rankingNameMap = new Map<number, string>();
  for (const r of allRankings) rankingNameMap.set((r as any).id, r.team);

  // Noms déjà enregistrés pour chaque match FFSE. Si l'API ne donne pas le nom d'une équipe
  // (classement ou liste des équipes vide ce jour-là), on garde celui qu'on connaît déjà
  // au lieu d'écrire un nom provisoire « Team#1234 », qui créait un match en double.
  const knownNames = new Map<number, { home?: string; away?: string }>();
  const knownRows = db.prepare(
    "SELECT ffse_event_id, home_team, away_team FROM matches WHERE division = ? AND ffse_event_id IS NOT NULL ORDER BY id DESC"
  ).all(division) as { ffse_event_id: number; home_team: string; away_team: string }[];
  for (const row of knownRows) {
    const known = knownNames.get(row.ffse_event_id) ?? {};
    if (!known.home && !isPlaceholderName(row.home_team)) known.home = row.home_team;
    if (!known.away && !isPlaceholderName(row.away_team)) known.away = row.away_team;
    knownNames.set(row.ffse_event_id, known);
  }
  const teamName = (teamId: number, apiName: string | undefined, knownName: string | undefined) =>
    [rankingNameMap.get(teamId), apiName, knownName].find(n => !isPlaceholderName(n)) ?? `Team#${teamId}`;

  const allMatches = rawMatches.map(m => {
    const home = teamMap.get(m.home_team_id);
    const away = teamMap.get(m.away_team_id);
    const known = knownNames.get(m.ffse_event_id);
    return {
      ffse_event_id: m.ffse_event_id,
      matchday:    m.matchday,
      division,
      date:        m.date,
      time:        m.time,
      location:    m.location || "Terrain FFSE",
      home_team:   teamName(m.home_team_id, home?.name, known?.home),
      away_team:   teamName(m.away_team_id, away?.name, known?.away),
      home_logo:   home?.logo ?? null,
      away_logo:   away?.logo ?? null,
      score_home:  m.score_home,
      score_away:  m.score_away,
      tries_home:  m.tries_home,
      tries_away:  m.tries_away,
      yellow_home: m.yellow_home,
      yellow_away: m.yellow_away,
      red_home:    m.red_home,
      red_away:    m.red_away,
    };
  });

  const upsertMatch = db.prepare(`
    INSERT INTO matches (ffse_event_id, matchday, division, date, time, location, home_team, away_team, score_home, score_away, bonus_off_home, bonus_def_home, bonus_off_away, bonus_def_away, tries_home, tries_away, yellow_home, yellow_away, red_home, red_away, manual, updated_at)
    VALUES (@ffse_event_id, @matchday, @division, @date, @time, @location, @home_team, @away_team, @score_home, @score_away, @bonus_off_home, @bonus_def_home, @bonus_off_away, @bonus_def_away, @tries_home, @tries_away, @yellow_home, @yellow_away, @red_home, @red_away, 0, CURRENT_TIMESTAMP)
    ON CONFLICT(matchday, division, home_team, away_team) DO UPDATE SET
      ffse_event_id  = excluded.ffse_event_id,
      score_home     = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.score_home ELSE matches.score_home END,
      score_away     = CASE WHEN excluded.score_away IS NOT NULL THEN excluded.score_away ELSE matches.score_away END,
      manual         = CASE WHEN excluded.score_home IS NOT NULL THEN 0 ELSE matches.manual END,
      bonus_off_home = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.bonus_off_home ELSE matches.bonus_off_home END,
      bonus_def_home = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.bonus_def_home ELSE matches.bonus_def_home END,
      bonus_off_away = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.bonus_off_away ELSE matches.bonus_off_away END,
      bonus_def_away = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.bonus_def_away ELSE matches.bonus_def_away END,
      tries_home     = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.tries_home ELSE matches.tries_home END,
      tries_away     = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.tries_away ELSE matches.tries_away END,
      yellow_home    = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.yellow_home ELSE matches.yellow_home END,
      yellow_away    = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.yellow_away ELSE matches.yellow_away END,
      red_home       = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.red_home ELSE matches.red_home END,
      red_away       = CASE WHEN excluded.score_home IS NOT NULL THEN excluded.red_away ELSE matches.red_away END,
      date           = excluded.date,
      time           = excluded.time,
      location       = excluded.location,
      updated_at     = CURRENT_TIMESTAMP
  `);

  // Un match FFSE = une seule ligne. Les lignes laissées par un ancien nom d'équipe
  // ou une ancienne journée (non saisies à la main) sont supprimées.
  const deleteStaleDuplicates = db.prepare(`
    DELETE FROM matches
    WHERE division = @division AND ffse_event_id = @ffse_event_id AND manual = 0
      AND NOT (matchday = @matchday AND home_team = @home_team AND away_team = @away_team)
  `);

  const insertRanking = db.prepare(`
    INSERT INTO rankings (team, division, played, won, drawn, lost, bonus, diff, points, updated_at)
    VALUES (@team, @division, @played, @won, @drawn, @lost, @bonus, @diff, @points, CURRENT_TIMESTAMP)
  `);

  const upsertClub = db.prepare(`
    INSERT INTO clubs (name, logo) VALUES (?, ?)
    ON CONFLICT(name) DO UPDATE SET
      logo = excluded.logo
    WHERE (clubs.logo IS NULL OR clubs.logo = '') AND excluded.logo IS NOT NULL AND excluded.logo != ''
  `);

  db.transaction(() => {
    // Sauvegarder positions actuelles avant MAJ
    const currentRankings = db.prepare(
      "SELECT team, points FROM rankings WHERE division = ? ORDER BY points DESC, diff DESC"
    ).all(division) as any[];

    if (currentRankings.length > 0) {
      const savedAt = new Date().toISOString();
      const saveHistory = db.prepare(`
        INSERT OR REPLACE INTO rankings_history (team, division, position, points, saved_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      currentRankings.forEach((r, idx) => {
        saveHistory.run(r.team, division, idx + 1, r.points, savedAt);
      });
    } else {
      // Première MAJ — initialiser depuis J-1
      const allMatchesInDb = db.prepare(
        "SELECT * FROM matches WHERE division = ? AND score_home IS NOT NULL ORDER BY matchday ASC"
      ).all(division) as any[];

      if (allMatchesInDb.length > 0) {
        const maxMatchday = Math.max(...allMatchesInDb.map((m: any) => m.matchday));
        const prevMatches = allMatchesInDb.filter((m: any) => m.matchday < maxMatchday);

        if (prevMatches.length > 0) {
          const pointsMap = new Map<string, number>();
          for (const m of prevMatches) {
            const home = m.home_team;
            const away = m.away_team;
            if (!pointsMap.has(home)) pointsMap.set(home, 0);
            if (!pointsMap.has(away)) pointsMap.set(away, 0);

            if (m.score_home > m.score_away) {
              pointsMap.set(home, pointsMap.get(home)! + 4);
            } else if (m.score_away > m.score_home) {
              pointsMap.set(away, pointsMap.get(away)! + 4);
            } else {
              pointsMap.set(home, pointsMap.get(home)! + 2);
              pointsMap.set(away, pointsMap.get(away)! + 2);
            }
          }

          const sorted = Array.from(pointsMap.entries()).sort((a, b) => b[1] - a[1]);
          const savedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
          const saveHistory = db.prepare(`
            INSERT OR REPLACE INTO rankings_history (team, division, position, points, saved_at)
            VALUES (?, ?, ?, ?, ?)
          `);
          sorted.forEach(([team, pts], idx) => {
            saveHistory.run(team, division, idx + 1, pts, savedAt);
          });
          console.log(`[history] ${division.toUpperCase()} initialisé depuis J${maxMatchday - 1}`);
        }
      }
    }

    for (const [id, team] of teamMap) {
      const canonicalName = rankingNameMap.get(id) ?? team.name;
      if (canonicalName && team.logo) upsertClub.run(canonicalName, team.logo);
    }

    for (const m of allMatches) {
      const { home_logo, away_logo, ...matchData } = m;
      const th = matchData.tries_home ?? 0;
      const ta = matchData.tries_away ?? 0;
      const sh = matchData.score_home;
      const sa = matchData.score_away;
      const played = sh !== null && sa !== null;

      upsertMatch.run({
        ...matchData,
        tries_home:    th,
        tries_away:    ta,
        yellow_home:   matchData.yellow_home ?? 0,
        yellow_away:   matchData.yellow_away ?? 0,
        red_home:      matchData.red_home ?? 0,
        red_away:      matchData.red_away ?? 0,
        bonus_off_home: played && (th - ta) >= 3 ? 1 : 0,
        bonus_off_away: played && (ta - th) >= 3 ? 1 : 0,
        bonus_def_home: played && sh! < sa! && (sa! - sh!) <= 7 ? 1 : 0,
        bonus_def_away: played && sa! < sh! && (sh! - sa!) <= 7 ? 1 : 0,
      });

      if (matchData.ffse_event_id != null) {
        deleteStaleDuplicates.run({
          division,
          ffse_event_id: matchData.ffse_event_id,
          matchday:      matchData.matchday,
          home_team:     matchData.home_team,
          away_team:     matchData.away_team,
        });
      }
    }

    if (allRankings.length > 0) {
      db.prepare("DELETE FROM rankings WHERE division = ?").run(division);
      for (const r of allRankings) insertRanking.run({ ...r, division });
    }
    db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('last_update', CURRENT_TIMESTAMP)").run();
  })();

  // Fetcher les stats détaillées pour les matchs joués sans essais/cartons
  const matchesMissingStats = db.prepare(`
    SELECT ffse_event_id FROM matches
    WHERE division = ?
    AND score_home IS NOT NULL
    AND tries_home = 0
    AND tries_away = 0
    AND ffse_event_id IS NOT NULL
  `).all(division) as any[];

  console.log(`[refresh] ${division.toUpperCase()} — ${matchesMissingStats.length} matches missing stats, fetching...`);

  for (const m of matchesMissingStats) {
    try {
      const res = await fetch(`${FFSE_BASE}/sportspress/v2/events/${m.ffse_event_id}`, {
        headers: { Accept: "application/json" }
      });
      if (!res.ok) continue;
      const event = await res.json();
      const homeId = String(event.teams?.[0]);
      const awayId = String(event.teams?.[1]);
      const results = event.results || {};

      const th = Number(results[homeId]?.tries) || 0;
      const ta = Number(results[awayId]?.tries) || 0;
      const matchRow = db.prepare(`SELECT score_home, score_away FROM matches WHERE ffse_event_id = ?`).get(m.ffse_event_id) as any;
      const sh = matchRow?.score_home ?? null;
      const sa = matchRow?.score_away ?? null;
      const played = sh !== null && sa !== null;

      db.prepare(`
        UPDATE matches SET
          tries_home     = @tries_home,
          tries_away     = @tries_away,
          yellow_home    = @yellow_home,
          yellow_away    = @yellow_away,
          red_home       = @red_home,
          red_away       = @red_away,
          bonus_off_home = @bonus_off_home,
          bonus_off_away = @bonus_off_away,
          bonus_def_home = @bonus_def_home,
          bonus_def_away = @bonus_def_away
        WHERE ffse_event_id = @ffse_event_id
      `).run({
        ffse_event_id:  m.ffse_event_id,
        tries_home:     th,
        tries_away:     ta,
        yellow_home:    Number(results[homeId]?.cj) || 0,
        yellow_away:    Number(results[awayId]?.cj) || 0,
        red_home:       Number(results[homeId]?.cr) || 0,
        red_away:       Number(results[awayId]?.cr) || 0,
        bonus_off_home: played && (th - ta) >= 3 ? 1 : 0,
        bonus_off_away: played && (ta - th) >= 3 ? 1 : 0,
        bonus_def_home: played && sh < sa && (sa - sh) <= 7 ? 1 : 0,
        bonus_def_away: played && sa < sh && (sh - sa) <= 7 ? 1 : 0,
      });
    } catch (e) {
      console.warn(`[refresh] Failed to fetch stats for event ${m.ffse_event_id}:`, e);
    }
  }

  // Réappliquer les scores manuels sur le classement fraîchement mis à jour
  const manualMatches = db.prepare(`
    SELECT * FROM matches WHERE division = ? AND manual = 1
  `).all(division) as any[];

  for (const m of manualMatches) {
    if (m.score_home !== null && m.score_away !== null) {
      if (m.score_home !== m.score_away) {
        const winner = m.score_home > m.score_away ? m.home_team : m.away_team;
        const loser = m.score_home > m.score_away ? m.away_team : m.home_team;
        db.prepare(`UPDATE rankings SET points = points + 4, played = played + 1, won = won + 1 WHERE team = ? AND division = ?`).run(winner, division);
        db.prepare(`UPDATE rankings SET played = played + 1, lost = lost + 1 WHERE team = ? AND division = ?`).run(loser, division);
      } else {
        db.prepare(`UPDATE rankings SET points = points + 2, played = played + 1, drawn = drawn + 1 WHERE team = ? AND division = ?`).run(m.home_team, division);
        db.prepare(`UPDATE rankings SET points = points + 2, played = played + 1, drawn = drawn + 1 WHERE team = ? AND division = ?`).run(m.away_team, division);
      }
    }
  }

  if (manualMatches.length > 0) {
    console.log(`[refresh] ${division.toUpperCase()} — ${manualMatches.length} scores manuels réappliqués`);
  }

  console.log(`[refresh] ${division.toUpperCase()} done — ${allMatches.length} matches, ${allRankings.length} teams`);
  return { allMatches, allRankings };
}

// Enchaine les divisions au lieu de tirer 4x3 requetes FFSE en meme temps :
// observe en prod que les requetes tirees en rafale se font parfois repondre
// une page anti-bot (HTML) plutot que le JSON attendu, ce qui vidait le
// classement de D3/D4 alors que les donnees existent bien cote FFSE.
async function refreshAllDivisions() {
  const results: Record<Division, { allMatches: any[]; allRankings: any[] }> = {} as any;
  for (const division of Object.keys(DIVISIONS) as Division[]) {
    results[division] = await refreshDivision(division);
    await new Promise(r => setTimeout(r, 600));
  }
  return results;
}

app.post("/admin/refresh", authenticateAdmin, async (req, res) => {
  try {
    const { d1: d1Result, d2: d2Result, d3: d3Result, d4: d4Result } = await refreshAllDivisions();

    if ([d1Result, d2Result, d3Result, d4Result].every(r => r.allMatches.length === 0 && r.allRankings.length === 0)) {
      return res.status(500).json({ error: "API returned no data" });
    }

    res.json({
      success: true,
      count: {
        d1: { matches: d1Result.allMatches.length, rankings: d1Result.allRankings.length },
        d2: { matches: d2Result.allMatches.length, rankings: d2Result.allRankings.length },
        d3: { matches: d3Result.allMatches.length, rankings: d3Result.allRankings.length },
        d4: { matches: d4Result.allMatches.length, rankings: d4Result.allRankings.length },
      },
    });
  } catch (error: any) {
    console.error("[refresh] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/admin/debug-fetch", authenticateAdmin, async (req, res) => {
  const targetUrl = req.query.url as string;
  if (!targetUrl) return res.status(400).json({ error: "Missing url parameter" });
  try {
    const response = await fetch(targetUrl, {
      headers: { "Accept": "application/json, text/html", "Accept-Language": "fr-FR,fr;q=0.9" },
    });
    const contentType = response.headers.get("content-type") || "";
    const body = contentType.includes("application/json")
      ? await response.json()
      : { raw: (await response.text()).substring(0, 600) };
    res.json({ status: response.status, finalUrl: targetUrl, body });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/admin/manual-score", authenticateAdmin, async (req, res) => {
  try {
    const { team1, team2, score1, score2, yellow1, yellow2, red1, red2 } = req.body;

    if (!team1 || !team2 || score1 === undefined || score2 === undefined) {
      return res.status(400).json({ error: "Paramètres manquants" });
    }

    const match = db.prepare(`
      SELECT * FROM matches
      WHERE ((home_team = ? AND away_team = ?) OR (home_team = ? AND away_team = ?))
      AND score_home IS NULL
    `).get(team1, team2, team2, team1) as any;

    if (!match) return res.status(404).json({ error: "Match non trouvé ou déjà joué" });

    const isNormal = match.home_team === team1;
    const sh = Number(isNormal ? score1 : score2);
    const sa = Number(isNormal ? score2 : score1);
    const yh = Number(isNormal ? yellow1 : yellow2) || 0;
    const ya = Number(isNormal ? yellow2 : yellow1) || 0;
    const rh = Number(isNormal ? red1 : red2) || 0;
    const ra = Number(isNormal ? red2 : red1) || 0;

    db.prepare(`
      UPDATE matches SET
        score_home  = ?,
        score_away  = ?,
        yellow_home = ?,
        yellow_away = ?,
        red_home    = ?,
        red_away    = ?,
        manual      = 1,
        updated_at  = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(sh, sa, yh, ya, rh, ra, match.id);

    // Mettre à jour le classement provisoire
    const division = match.division;
    if (sh !== sa) {
      const winner = sh > sa ? match.home_team : match.away_team;
      const loser = sh > sa ? match.away_team : match.home_team;
      db.prepare(`
        UPDATE rankings SET
          points = points + 4,
          played = played + 1,
          won    = won + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE team = ? AND division = ?
      `).run(winner, division);
      db.prepare(`
        UPDATE rankings SET
          played = played + 1,
          lost   = lost + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE team = ? AND division = ?
      `).run(loser, division);
    } else {
      db.prepare(`
        UPDATE rankings SET
          points = points + 2,
          played = played + 1,
          drawn  = drawn + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE team = ? AND division = ?
      `).run(match.home_team, division);
      db.prepare(`
        UPDATE rankings SET
          points = points + 2,
          played = played + 1,
          drawn  = drawn + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE team = ? AND division = ?
      `).run(match.away_team, division);
    }

    res.json({
      success: true,
      matchId: match.id,
      home_team: match.home_team,
      away_team: match.away_team,
      score: `${sh}-${sa}`,
    });
  } catch (error: any) {
    console.error("[manual-score] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/admin/clear-manual", authenticateAdmin, async (req, res) => {
  try {
    const manualMatches = db.prepare(`SELECT * FROM matches WHERE manual = 1`).all() as any[];

    for (const m of manualMatches) {
      if (m.score_home !== null && m.score_away !== null) {
        if (m.score_home !== m.score_away) {
          const winner = m.score_home > m.score_away ? m.home_team : m.away_team;
          const loser = m.score_home > m.score_away ? m.away_team : m.home_team;
          db.prepare(`
            UPDATE rankings SET points = points - 4, played = played - 1, won = won - 1
            WHERE team = ? AND division = ?
          `).run(winner, m.division);
          db.prepare(`
            UPDATE rankings SET played = played - 1, lost = lost - 1
            WHERE team = ? AND division = ?
          `).run(loser, m.division);
        } else {
          db.prepare(`
            UPDATE rankings SET points = points - 2, played = played - 1, drawn = drawn - 1
            WHERE team = ? AND division = ?
          `).run(m.home_team, m.division);
          db.prepare(`
            UPDATE rankings SET points = points - 2, played = played - 1, drawn = drawn - 1
            WHERE team = ? AND division = ?
          `).run(m.away_team, m.division);
        }
      }
    }

    const result = db.prepare(`
      UPDATE matches SET
        score_home  = NULL,
        score_away  = NULL,
        yellow_home = 0,
        yellow_away = 0,
        red_home    = 0,
        red_away    = 0,
        manual      = 0,
        updated_at  = CURRENT_TIMESTAMP
      WHERE manual = 1
    `).run();
    res.json({ success: true, cleared: result.changes });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ── Match détail (saison régulière) ──────────────────────
app.get("/api/match/:eventId", async (req, res) => {
  try {
    const { eventId } = req.params;

    const match = db.prepare(`
      SELECT m.*, c_home.logo AS home_logo, c_away.logo AS away_logo
      FROM matches m
      LEFT JOIN clubs c_home ON m.home_team = c_home.name
      LEFT JOIN clubs c_away ON m.away_team = c_away.name
      WHERE m.ffse_event_id = ?
    `).get(eventId) as any;

    if (!match) return res.status(404).json({ error: "Match not found" });

    const eventRes = await fetch(`${FFSE_BASE}/sportspress/v2/events/${eventId}`, {
      headers: { Accept: "application/json" },
    });
    if (!eventRes.ok) return res.status(500).json({ error: "Failed to fetch event" });
    const event = await eventRes.json();

    let venue = null;
    if (event.venues?.length > 0) {
      const venueRes = await fetch(`${FFSE_BASE}/sportspress/v2/venues/${event.venues[0]}`, {
        headers: { Accept: "application/json" },
      });
      if (venueRes.ok) venue = await venueRes.json();
    }

    res.json({
      match,
      venue: venue ? { id: venue.id, name: venue.name, slug: venue.slug } : null,
      stats: parseEventStats(event),
      ffse_url: event.link,
    });
  } catch (error: any) {
    console.error("[match] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// ── Playoffs ──────────────────────────────────────────────
// Logique partagée entre la route live (/api/playoffs/:division) et
// l'archivage de saison, qui doit pouvoir rejouer la même requête avec
// les identifiants d'une saison passée (voir SEASON_ARCHIVES).
async function buildPlayoffMatches(seasonId: number, leagueId: number, finalesLeagueId: number | null, tableId: number) {
    const playoffsLeague = finalesLeagueId ?? leagueId;

    // Fetch tous les events de la division (inclut format=tournament)
    const events = await fetchAllPages<any>(
      `${FFSE_BASE}/sportspress/v2/events?leagues=${playoffsLeague}&seasons=${seasonId}`
    );

    // Filtrer les matchs de phases finales
    const playoffEvents = events.filter((e: any) =>
      e.format === "tournament" &&
      Array.isArray(e.teams) &&
      e.teams.length >= 2
    );

    if (playoffEvents.length === 0) {
      return [];
    }

    // Résoudre les noms d'équipes : standings d'abord (noms canoniques), puis teams API
    const [standings, teamMap] = await Promise.all([
      fetchStandingsFromAPI(tableId),
      fetchTeamsFromAPI(leagueId, seasonId),
    ]);
    const rankingNameMap = new Map<number, string>();
    for (const r of standings) rankingNameMap.set((r as any).id, r.team);

    const result = await Promise.all(playoffEvents.map(async (e: any) => {
      const homeId: number = e.teams[0];
      const awayId: number = e.teams[1];

      const homeName = rankingNameMap.get(homeId) ?? teamMap.get(homeId)?.name ?? `Team#${homeId}`;
      const awayName = rankingNameMap.get(awayId) ?? teamMap.get(awayId)?.name ?? `Team#${awayId}`;

      const homeClub = db.prepare("SELECT logo FROM clubs WHERE name = ?").get(homeName) as any;
      const awayClub = db.prepare("SELECT logo FROM clubs WHERE name = ?").get(awayName) as any;

      // Score depuis main_results (ordre = ordre de e.teams)
      let score_home: number | null = null;
      let score_away: number | null = null;
      if (Array.isArray(e.main_results) && e.main_results.length === 2) {
        const sh = e.main_results[0];
        const sa = e.main_results[1];
        if (sh !== "" && sh != null) score_home = Number(sh);
        if (sa !== "" && sa != null) score_away = Number(sa);
      }

      const winnerId: number | null = e.winner ?? null;
      const winnerName = winnerId
        ? (rankingNameMap.get(winnerId) ?? teamMap.get(winnerId)?.name ?? null)
        : null;

      const dateStr: string = e.date || "";
      const date = dateStr.split("T")[0] || "";
      const timePart = dateStr.split("T")[1] || "";
      const timeMatch = timePart.match(/^(\d{2}:\d{2})/);
      const time = timeMatch ? timeMatch[1] : null;

      const venueClass = (e.class_list || []).find((c: string) => c.startsWith("sp_venue-"));
      const location = venueClass
        ? venueClass.replace("sp_venue-", "").split("-").map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")
        : null;

      // Stats détaillées si le match est joué
      let stats: { home: any; away: any } | null = null;
      if (score_home !== null && score_away !== null) {
        // Les stats sont déjà dans l'event fetché en masse — on les parse directement
        stats = parseEventStats(e);

        // Si les stats sont vides (tries = null), fetch individuel pour avoir le détail complet
        if (stats.home?.tries === null && stats.away?.tries === null) {
          try {
            const detailRes = await fetch(`${FFSE_BASE}/sportspress/v2/events/${e.id}`, {
              headers: { Accept: "application/json" },
            });
            if (detailRes.ok) {
              const detailEvent = await detailRes.json();
              stats = parseEventStats(detailEvent);
            }
          } catch (err) {
            console.warn(`[playoffs] Failed to fetch detail for event ${e.id}:`, err);
          }
        }
      }

      return {
        id:         e.id,
        date,
        time,
        location,
        home_team:  homeName,
        away_team:  awayName,
        home_logo:  homeClub?.logo ?? null,
        away_logo:  awayClub?.logo ?? null,
        score_home,
        score_away,
        winner:     winnerName,
        stats,
        ffse_url:   e.link ?? null,
      };
    }));

    // Trier par date
    result.sort((a, b) => a.date.localeCompare(b.date));

    const deduped = result.reduce((acc: any[], match: any) => {
      const existing = acc.find(m => m.home_team === match.home_team && m.away_team === match.away_team);
      if (!existing) {
        acc.push(match);
      } else if (match.score_home !== null && existing.score_home === null) {
        const idx = acc.indexOf(existing);
        acc[idx] = match;
      }
      return acc;
    }, []);

    return deduped;
}

app.get("/api/playoffs/:division", async (req, res) => {
  try {
    const division = req.params.division as Division;
    if (!DIVISIONS[division]) return res.status(400).json({ error: "Division invalide" });
    const { leagueId, tableId, finalesLeagueId } = DIVISIONS[division];
    const deduped = await buildPlayoffMatches(SEASON_ID, leagueId, finalesLeagueId, tableId);
    res.json(deduped);
  } catch (error: any) {
    console.error("[playoffs] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// ── Match détail playoffs (par event ID FFSE) ─────────────
app.get("/api/playoffs/:division/match/:eventId", async (req, res) => {
  try {
    const { eventId } = req.params;
    const division = req.params.division as Division;
    if (!DIVISIONS[division]) return res.status(400).json({ error: "Division invalide" });

    const eventRes = await fetch(`${FFSE_BASE}/sportspress/v2/events/${eventId}`, {
      headers: { Accept: "application/json" },
    });
    if (!eventRes.ok) return res.status(500).json({ error: "Failed to fetch event" });
    const event = await eventRes.json();

    // Vérifier que c'est bien un match playoff de cette division
    const finalesClass = `sp_league-finales-${division}`;
    if (!event.class_list?.includes(finalesClass)) {
      return res.status(400).json({ error: "Ce match n'est pas un match de phases finales de cette division" });
    }

    // Résoudre les noms
    const { leagueId: divLeagueId, tableId: divTableId } = DIVISIONS[division];
    const [standings, teamMap] = await Promise.all([
      fetchStandingsFromAPI(divTableId),
      fetchTeamsFromAPI(divLeagueId, SEASON_ID),
    ]);
    const rankingNameMap = new Map<number, string>();
    for (const r of standings) rankingNameMap.set((r as any).id, r.team);

    const homeId: number = event.teams?.[0];
    const awayId: number = event.teams?.[1];
    const homeName = rankingNameMap.get(homeId) ?? teamMap.get(homeId)?.name ?? `Team#${homeId}`;
    const awayName = rankingNameMap.get(awayId) ?? teamMap.get(awayId)?.name ?? `Team#${awayId}`;

    const homeClub = db.prepare("SELECT logo FROM clubs WHERE name = ?").get(homeName) as any;
    const awayClub = db.prepare("SELECT logo FROM clubs WHERE name = ?").get(awayName) as any;

    let score_home: number | null = null;
    let score_away: number | null = null;
    if (Array.isArray(event.main_results) && event.main_results.length === 2) {
      const sh = event.main_results[0];
      const sa = event.main_results[1];
      if (sh !== "" && sh != null) score_home = Number(sh);
      if (sa !== "" && sa != null) score_away = Number(sa);
    }

    const winnerId: number | null = event.winner ?? null;
    const winnerName = winnerId
      ? (rankingNameMap.get(winnerId) ?? teamMap.get(winnerId)?.name ?? null)
      : null;

    let venue = null;
    if (event.venues?.length > 0) {
      try {
        const venueRes = await fetch(`${FFSE_BASE}/sportspress/v2/venues/${event.venues[0]}`, {
          headers: { Accept: "application/json" },
        });
        if (venueRes.ok) {
          const v = await venueRes.json();
          venue = { id: v.id, name: v.name, slug: v.slug };
        }
      } catch (e) {
        console.warn("[playoffs/match] venue fetch failed");
      }
    }

    const dateStr: string = event.date || "";
    const date = dateStr.split("T")[0] || "";
    const timePart = dateStr.split("T")[1] || "";
    const timeMatch = timePart.match(/^(\d{2}:\d{2})/);
    const time = timeMatch ? timeMatch[1] : null;

    res.json({
      id:        Number(eventId),
      date,
      time,
      home_team: homeName,
      away_team: awayName,
      home_logo: homeClub?.logo ?? null,
      away_logo: awayClub?.logo ?? null,
      score_home,
      score_away,
      winner:    winnerName,
      venue,
      stats:     parseEventStats(event),
      ffse_url:  event.link ?? null,
    });
  } catch (error: any) {
    console.error("[playoffs/match] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// ── Archives de saison ────────────────────────────────────
app.get("/api/archive", (req, res) => {
  try {
    const seasons = db.prepare(
      "SELECT season, archived_at FROM archived_seasons ORDER BY season DESC"
    ).all();
    res.json(seasons);
  } catch (error: any) {
    console.error("[archive] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/archive/:season", (req, res) => {
  try {
    const { season } = req.params;
    const exists = db.prepare("SELECT 1 FROM archived_seasons WHERE season = ?").get(season);
    if (!exists) return res.status(404).json({ error: "Saison non archivée" });

    const getRankings = (division: string) => db.prepare(`
      SELECT r.team, r.division, r.played, r.won, r.drawn, r.lost, r.bonus, r.diff, r.points, c.logo
      FROM archive_rankings r
      LEFT JOIN clubs c ON r.team = c.name
      WHERE r.season = ? AND r.division = ?
      ORDER BY r.points DESC, r.diff DESC
    `).all(season, division);

    const getMatches = (division: string) => db.prepare(`
      SELECT m.*, c_home.logo AS home_logo, c_away.logo AS away_logo
      FROM archive_matches m
      LEFT JOIN clubs c_home ON m.home_team = c_home.name
      LEFT JOIN clubs c_away ON m.away_team = c_away.name
      WHERE m.season = ? AND m.division = ?
      ORDER BY m.matchday ASC, m.date ASC
    `).all(season, division);

    const getPlayoffs = (division: string) => db.prepare(`
      SELECT * FROM archive_playoffs WHERE season = ? AND division = ? ORDER BY date ASC
    `).all(season, division);

    res.json({
      season,
      d1: { rankings: getRankings("d1"), matches: getMatches("d1"), playoffs: getPlayoffs("d1") },
      d2: { rankings: getRankings("d2"), matches: getMatches("d2"), playoffs: getPlayoffs("d2") },
      d3: { rankings: getRankings("d3"), matches: getMatches("d3"), playoffs: getPlayoffs("d3") },
      d4: { rankings: getRankings("d4"), matches: getMatches("d4"), playoffs: getPlayoffs("d4") },
    });
  } catch (error: any) {
    console.error("[archive] Error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API route not found: ${req.url}` });
});

// Lundi à 12h GMT+1
cron.schedule("0 12 * * 1", async () => {
  console.log("[cron] MAJ automatique du lundi...");
  try {
    await refreshAllDivisions();
    console.log("[cron] MAJ terminée avec succès");
  } catch (err) {
    console.error("[cron] Erreur lors de la MAJ:", err);
  }
}, { timezone: "Europe/Paris" });

// Bascule automatiquement et une seule fois vers une nouvelle saison :
// archive la saison précédente (matchs + classements + instantané des
// phases finales) puis vide les tables live pour repartir sur
// CURRENT_SEASON_LABEL. Idempotent — ne fait rien si déjà à jour.
async function archiveSeasonIfNeeded() {
  const row = db.prepare("SELECT value FROM metadata WHERE key = 'current_season'").get() as { value: string } | undefined;
  // Avant l'introduction de ce mécanisme, le site affichait la 2025-2026 —
  // c'est donc la valeur par défaut à considérer en l'absence de métadonnée.
  const storedSeason = row?.value ?? "2025-2026";

  if (storedSeason !== CURRENT_SEASON_LABEL) {
    const already = db.prepare("SELECT 1 FROM archived_seasons WHERE season = ?").get(storedSeason);
    if (!already) {
      console.log(`[archive] Bascule de saison détectée : ${storedSeason} → ${CURRENT_SEASON_LABEL}. Archivage en cours...`);
      try {
        db.transaction(() => {
          db.prepare(`
            INSERT INTO archive_matches (season, ffse_event_id, matchday, division, date, time, location, home_team, away_team, score_home, score_away, bonus_off_home, bonus_def_home, bonus_off_away, bonus_def_away, tries_home, tries_away, yellow_home, yellow_away, red_home, red_away)
            SELECT ?, ffse_event_id, matchday, division, date, time, location, home_team, away_team, score_home, score_away, bonus_off_home, bonus_def_home, bonus_off_away, bonus_def_away, tries_home, tries_away, yellow_home, yellow_away, red_home, red_away
            FROM matches
          `).run(storedSeason);

          db.prepare(`
            INSERT INTO archive_rankings (season, team, division, played, won, drawn, lost, bonus, diff, points)
            SELECT ?, team, division, played, won, drawn, lost, bonus, diff, points
            FROM rankings
          `).run(storedSeason);

          db.prepare("INSERT OR REPLACE INTO archived_seasons (season, archived_at) VALUES (?, ?)")
            .run(storedSeason, new Date().toISOString());

          db.exec("DELETE FROM matches");
          db.exec("DELETE FROM rankings");
          db.exec("DELETE FROM rankings_history");
        })();
        console.log(`[archive] Saison ${storedSeason} archivée (classement + résultats) et base repartie à zéro.`);
      } catch (e) {
        console.error("[archive] Échec de l'archivage — abandon, nouvelle tentative au prochain démarrage:", e);
        return; // ne pas mettre à jour metadata.current_season : on réessaiera
      }

      // Instantané des phases finales — best-effort, ne bloque jamais le démarrage.
      const archiveConfig = SEASON_ARCHIVES[storedSeason];
      if (archiveConfig) {
        for (const div of Object.keys(archiveConfig.divisions) as Division[]) {
          const { leagueId, tableId, finalesLeagueId } = archiveConfig.divisions[div];
          if (!finalesLeagueId) continue;
          try {
            const playoffMatches = await buildPlayoffMatches(archiveConfig.seasonId, leagueId, finalesLeagueId, tableId);
            const insertPlayoff = db.prepare(`
              INSERT INTO archive_playoffs (season, division, ffse_event_id, date, time, location, home_team, away_team, home_logo, away_logo, score_home, score_away, winner)
              VALUES (@season, @division, @ffse_event_id, @date, @time, @location, @home_team, @away_team, @home_logo, @away_logo, @score_home, @score_away, @winner)
            `);
            for (const m of playoffMatches as any[]) {
              insertPlayoff.run({
                season: storedSeason,
                division: div,
                ffse_event_id: m.id,
                date: m.date,
                time: m.time,
                location: m.location,
                home_team: m.home_team,
                away_team: m.away_team,
                home_logo: m.home_logo,
                away_logo: m.away_logo,
                score_home: m.score_home,
                score_away: m.score_away,
                winner: m.winner,
              });
            }
            console.log(`[archive] Phases finales ${div.toUpperCase()} ${storedSeason} archivées (${playoffMatches.length} match(s)).`);
          } catch (e) {
            console.warn(`[archive] Échec de la récupération des phases finales ${div.toUpperCase()} pour ${storedSeason}:`, e);
          }
        }
      }
    }
  }

  db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('current_season', ?)").run(CURRENT_SEASON_LABEL);
}

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
    app.get("*", (req, res) => {
      res.sendFile(path.join(process.cwd(), "dist", "index.html"));
    });
  }

  app.listen(PORT, "127.0.0.1", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().then(async () => {
  console.log("[startup] Vérification de la saison...");
  await archiveSeasonIfNeeded();
  console.log("[startup] MAJ automatique au démarrage...");
  try {
    await refreshAllDivisions();
    console.log("[startup] MAJ automatique terminée");
  } catch (err) {
    console.error("[startup] MAJ automatique échouée:", err);
  }
});
