import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  throw new Error("Missing GEMINI_API_KEY secret.");
}

const ESPN_LEAGUES = [
  { sport: "soccer", slug: "eng.1", label: "Premier League" },
  { sport: "soccer", slug: "uefa.champions", label: "UEFA Champions League" },
  { sport: "soccer", slug: "esp.1", label: "LaLiga" },
  { sport: "soccer", slug: "ita.1", label: "Serie A" },
  { sport: "soccer", slug: "ger.1", label: "Bundesliga" },
  { sport: "basketball", slug: "nba", label: "NBA" },
  { sport: "football", slug: "nfl", label: "NFL" },
  { sport: "cricket", slug: "8048", label: "IPL" }
];

const PLAYLIST_URL = "https://iptv-org.github.io/iptv/categories/sports.m3u";
const DOCS_DIR = path.resolve("docs");
fs.mkdirSync(DOCS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callGeminiJson(systemText, userPrompt) {
  const models = [
    { name: "gemini-4-hydrogen", level: "LOW" },
    { name: "gemini-3.5-flash-lite", level: "MINIMAL" }
  ];

  let lastErr;
  for (const m of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${m.name}:generateContent?key=${API_KEY}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            maxOutputTokens: 8192,
            thinkingConfig: { thinkingLevel: m.level }
          }
        })
      });
      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`${m.name} HTTP ${res.status}: ${errBody}`);
      }
      const data = await res.json();
      const raw = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join("")
        .trim()
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/, "")
        .replace(/```$/, "")
        .trim();
      return JSON.parse(raw);
    } catch (e) {
      lastErr = e;
      await sleep(1200);
    }
  }
  throw lastErr;
}

async function fetchFixtures() {
  const out = [];
  for (const lg of ESPN_LEAGUES) {
    try {
      const res = await fetch(
        `https://site.api.espn.com/apis/site/v2/sports/${lg.sport}/${lg.slug}/scoreboard`
      );
      if (!res.ok) continue;
      const json = await res.json();
      for (const ev of (json.events || []).slice(0, 6)) {
        const comp = ev.competitions?.[0];
        const home = comp?.competitors?.find((c) => c.homeAway === "home") || comp?.competitors?.[0];
        const away = comp?.competitors?.find((c) => c.homeAway === "away") || comp?.competitors?.[1];
        if (!home || !away) continue;
        const broadcasts = (comp?.broadcasts || [])
          .flatMap((b) => b.names || [])
          .filter(Boolean)
          .join(", ");
        out.push({
          matchId: String(ev.id),
          leagueLabel: lg.label,
          homeTeam: home.team?.displayName || home.team?.name || "Home",
          awayTeam: away.team?.displayName || away.team?.name || "Away",
          state: ev.status?.type?.state || "pre",
          statusDetail: ev.status?.type?.shortDetail || ev.date || "Scheduled",
          kickoffIso: ev.date || "",
          broadcasts
        });
      }
    } catch {
      // Skip failing league without aborting whole run
    }
  }
  return out;
}

async function fetchChannels() {
  const res = await fetch(PLAYLIST_URL);
  if (!res.ok) return [];
  const text = await res.text();
  const lines = text.split(/\r?\n/);
  const channels = [];
  let meta = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#EXTINF")) {
      const tvgMatch = trimmed.match(/tvg-id="([^"]*)"/i);
      const commaIdx = trimmed.lastIndexOf(",");
      const title = commaIdx >= 0 ? trimmed.slice(commaIdx + 1).trim() : "";
      meta = {
        tvgId: tvgMatch ? tvgMatch[1].trim() : "",
        title
      };
    } else if (trimmed.startsWith("http") && meta?.title) {
      channels.push(meta);
      meta = null;
    }
  }
  const seen = new Set();
  return channels.filter((c) => {
    const k = `${c.tvgId}|${c.title}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function main() {
  const nowMs = Date.now();
  const dateIso = new Date().toISOString().slice(0, 10);
  const [fixtures, channels] = await Promise.all([fetchFixtures(), fetchChannels()]);

  // 1. Daily Predictions (5 Power Games + 7 Other Predictions)
  const fixtureLines = fixtures.slice(0, 30)
    .map((f) => `- [${f.leagueLabel}] ${f.homeTeam} vs ${f.awayTeam} | status=${f.state} (${f.statusDetail})`)
    .join("\n");

  const predJson = await callGeminiJson(
    "You are a senior quantitative sports analyst. Return valid JSON ONLY with keys: highlightSummary (string), powerGames (array of 5 objects), otherPredictions (array of 7 objects). Each object must have: leagueLabel, homeTeam, awayTeam, predictionType, confidencePct (int: 86-96 for powerGames, 72-85 for otherPredictions), analysisNote (1-2 sentences), kickoffTimeDisplay.",
    `Date: ${dateIso}\nFixtures:\n${fixtureLines || "Top global football & basketball matches today"}\nGenerate 5 distinct Power Games and 7 distinct value Other Predictions.`
  );

  fs.writeFileSync(
    path.join(DOCS_DIR, "predictions.json"),
    JSON.stringify({
      dateIso,
      generatedAtMs: nowMs,
      highlightSummary: predJson.highlightSummary || "",
      powerGames: (predJson.powerGames || []).slice(0, 5),
      otherPredictions: (predJson.otherPredictions || []).slice(0, 7)
    }, null, 2)
  );

  await sleep(1500);

  // 2. Channel Overviews (Top 35 bundled sports channels)
  const topChannels = channels.slice(0, 35);
  if (topChannels.length > 0) {
    const chLines = topChannels
      .map((c) => `- tvgId="${c.tvgId}" | title="${c.title}"`)
      .join("\n");
    const ovJson = await callGeminiJson(
      "You are a live TV sports guide editor. Return valid JSON ONLY: { \"items\": [ { \"tvgId\": string, \"title\": string, \"brief\": \"8-14 word summary\", \"expanded\": \"2-3 sentence live sports programming overview\" } ] }. Preserve exact tvgId and title values.",
      `Current UTC: ${new Date().toUTCString()}\nChannels:\n${chLines}`
    );
    fs.writeFileSync(
      path.join(DOCS_DIR, "channel_overviews.json"),
      JSON.stringify({ generatedAtMs: nowMs, items: ovJson.items || [] }, null, 2)
    );
  }

  await sleep(1500);

  // 3. Live & Upcoming Game-to-Channel Matches
  const activeFixtures = fixtures.filter((f) => f.state !== "post").slice(0, 18);
  if (activeFixtures.length > 0 && channels.length > 0) {
    const mLines = activeFixtures
      .map((f) => `- matchId="${f.matchId}" | game="${f.homeTeam} vs ${f.awayTeam}" | league="${f.leagueLabel}" | broadcasts="${f.broadcasts || "unknown"}"`)
      .join("\n");
    const cLines = channels.slice(0, 60)
      .map((c) => `- tvgId="${c.tvgId}" | channelTitle="${c.title}"`)
      .join("\n");

    const mcJson = await callGeminiJson(
      "You are a sports TV broadcast router. Return valid JSON ONLY: { \"matches\": { \"<matchId>\": [ { \"tvgId\": string, \"channelTitle\": string, \"reason\": \"3-7 word note\" } ] } }. Only use channelTitle/tvgId from Candidate Channels, up to 2 channels per matchId.",
      `Matches:\n${mLines}\n\nCandidate Channels:\n${cLines}`
    );
    fs.writeFileSync(
      path.join(DOCS_DIR, "match_channels.json"),
      JSON.stringify({ generatedAtMs: nowMs, matches: mcJson.matches || {} }, null, 2)
    );
  }

  fs.writeFileSync(
    path.join(DOCS_DIR, "index.html"),
    `<!doctype html><html><body><h3>PitchLive AI Feed</h3><p>Updated: ${new Date(nowMs).toISOString()}</p></body></html>`
  );
  console.log("Generated docs/*.json successfully.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
