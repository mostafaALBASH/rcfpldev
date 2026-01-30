import http from "http";
import fs from "fs";
import path from "path";
import fetch from "node-fetch";

const PORT = 3001;
const FPL_BASE = "https://fantasy.premierleague.com/api";
const DATA_DIR = path.join(process.cwd(), "data");

const DEFAULTS = {
  delayMs: 200,
  maxPlayers: 0,
};

const SCHEMA = {
  fields: [
    { key: "id", type: "number" },
    { key: "web_name", type: "string" },
    { key: "team", type: "string" },
    { key: "element_type", type: "string" },
    { key: "matches_counted", type: "number" },
    { key: "returns_5plus_count", type: "number" },
    { key: "return_rate_raw", type: "number" },
    { key: "return_rate_smooth", type: "number" },
    { key: "blanks_le2_count", type: "number" },
    { key: "blanks_rate", type: "number" },
    { key: "points_avg", type: "number" },
    { key: "hauls_10plus_count", type: "number" },
    { key: "points_sd", type: "number" },
    { key: "consistency_score", type: "number" }
  ],
  csvFilename: "metrics_latest.csv",
  jsonFilename: "player-metrics.json",
  minMatchesForConsistency: 6,
  consistencyWeights: { return: 0.55, volatility: 0.25, blanks: 0.20 },
  thresholds: { return: 5, blank: 2, haul: 10 },
  smoothingParams: { alpha: 2, beta: 4 }
};

let jobInProgress = false;
let jobProgress = {
  startTime: null,
  fetched: 0,
  total: 0,
  currentId: null,
  error: null,
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanupOldArtifacts() {
  try {
    if (fs.existsSync(DATA_DIR)) {
      const entries = fs.readdirSync(DATA_DIR);
      for (const entry of entries) {
        const fullPath = path.join(DATA_DIR, entry);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else if (entry.endsWith('.json') || entry.endsWith('.csv')) {
          fs.unlinkSync(fullPath);
        }
      }
    }
    console.log("🧹 Cleaned old artifacts");
  } catch (err) {
    console.error("⚠️ Cleanup error:", err.message);
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function fetchWithRetry(url, maxRetries = 5) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, { timeout: 10000 });
      
      if (res.ok) {
        return res;
      }
      
      if (res.status === 429) {
        const retryAfter = res.headers.get("Retry-After");
        const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : Math.min(1000 * Math.pow(2, attempt), 60000);
        console.log(`[429] Waiting ${waitMs}ms...`);
        await delay(waitMs);
        lastError = new Error(`HTTP 429 (rate limited)`);
        continue;
      }
      
      if (res.status >= 500) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt), 30000);
        console.log(`[${res.status}] Server error. Backoff: ${backoffMs}ms`);
        lastError = new Error(`HTTP ${res.status}`);
        await delay(backoffMs);
        continue;
      }
      
      throw new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt), 30000);
        console.log(`[Attempt ${attempt + 1}/${maxRetries + 1}] ${err.message}. Backoff: ${backoffMs}ms`);
        await delay(backoffMs);
      }
    }
  }
  
  throw lastError || new Error(`Failed to fetch ${url} after ${maxRetries} retries`);
}

async function fetchJson(url) {
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function writeCSV(filePath, rows) {
  const headers = SCHEMA.fields.map(f => f.key);
  let csv = headers.join(",") + "\r\n";
  
  for (const row of rows) {
    const values = SCHEMA.fields.map(field => {
      const value = row[field.key];
      if (field.type === "string") {
        return `"${String(value || "").replace(/"/g, '""')}"`;
      }
      return value || 0;
    });
    csv += values.join(",") + "\r\n";
  }
  
  const csvData = "\ufeff" + csv;
  fs.writeFileSync(filePath, csvData, "utf-8");
  console.log(`✅ CSV written: ${filePath}`);
}

async function runJob({ delayMs, maxPlayers }) {
  jobInProgress = true;
  jobProgress = {
    startTime: Date.now(),
    fetched: 0,
    total: 0,
    currentId: null,
    error: null,
  };

  try {
    cleanupOldArtifacts();
    
    console.log("📥 Fetching bootstrap-static...");
    const bootstrapUrl = `${FPL_BASE}/bootstrap-static/`;
    const bootstrap = await fetchJson(bootstrapUrl);
    
    const playerIds = bootstrap.elements.map((p) => p.id);
    const ids = maxPlayers && maxPlayers > 0 ? playerIds.slice(0, maxPlayers) : playerIds;
    
    jobProgress.total = ids.length;
    
    console.log(`✅ Bootstrap loaded: ${ids.length} players (of ${playerIds.length} total)`);
    
    const playersDir = path.join(DATA_DIR, "players");
    fs.mkdirSync(playersDir, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, "bootstrap.json"), JSON.stringify(bootstrap, null, 2));
    
    console.log(`📥 Fetching element-summary for ${ids.length} players...`);
    
    let consecutiveErrors = 0;
    
    for (const id of ids) {
      jobProgress.currentId = id;
      const url = `${FPL_BASE}/element-summary/${id}/`;
      
      try {
        const data = await fetchJson(url);
        
        fs.writeFileSync(
          path.join(playersDir, `${id}.json`),
          JSON.stringify(data, null, 2)
        );
        
        jobProgress.fetched++;
        consecutiveErrors = 0;
        console.log(`✅ [${jobProgress.fetched}/${ids.length}] Player ${id}`);
      } catch (err) {
        consecutiveErrors++;
        console.error(`❌ Player ${id}: ${err.message}`);
        
        if (consecutiveErrors > 5) {
          throw new Error(`Too many consecutive errors. Last: ${err.message}`);
        }
      }
      
      if (delayMs > 0) await delay(delayMs);
    }
    
    jobProgress.error = null;
    jobProgress.currentId = null;
    return {
      ok: true,
      playersTotal: playerIds.length,
      fetched: jobProgress.fetched,
      failureCount: ids.length - jobProgress.fetched,
      delayMs,
      maxPlayers,
      durationSeconds: Math.round((Date.now() - jobProgress.startTime) / 1000),
    };
  } catch (err) {
    jobProgress.error = err.message;
    throw err;
  } finally {
    jobInProgress = false;
  }
}

function analyzeLocalPlayer(playerData) {
  const history = playerData.history || [];
  const appearances = history.filter((h) => (h.minutes || 0) > 0);

  if (appearances.length === 0) {
    return {
      matches_counted: 0,
      returns_5plus_count: 0,
      return_rate_raw: 0,
      return_rate_smooth: 0,
      blanks_le2_count: 0,
      blanks_rate: 0,
      hauls_10plus_count: 0,
      points_avg: 0,
      points_sd: 0,
      consistency_score: 0,
    };
  }

  const points = appearances.map((h) => h.total_points || 0);
  const n = points.length;
  const { thresholds, smoothingParams } = SCHEMA;

  const returns_5plus_count = points.filter((p) => p >= thresholds.return).length;
  const blanks_le2_count = points.filter((p) => p <= thresholds.blank).length;
  const hauls_10plus_count = points.filter((p) => p >= thresholds.haul).length;

  const return_rate_raw = returns_5plus_count / n;
  const return_rate_smooth = (returns_5plus_count + smoothingParams.alpha) / (n + smoothingParams.beta);
  const blanks_rate = blanks_le2_count / n;

  const sum = points.reduce((a, b) => a + b, 0);
  const points_avg = sum / n;
  const variance = points.reduce((sum, p) => sum + Math.pow(p - points_avg, 2), 0) / n;
  const points_sd = Math.sqrt(variance);

  return {
    matches_counted: n,
    returns_5plus_count,
    return_rate_raw: Math.round(return_rate_raw * 10000) / 100,
    return_rate_smooth: Math.round(return_rate_smooth * 10000) / 100,
    blanks_le2_count,
    blanks_rate: Math.round(blanks_rate * 10000) / 100,
    hauls_10plus_count,
    points_avg: Math.round(points_avg * 100) / 100,
    points_sd: Math.round(points_sd * 100) / 100,
    consistency_score: 0,
  };
}

function computeConsistencyScores(metricsRows) {
  const { minMatchesForConsistency, consistencyWeights } = SCHEMA;
  const eligible = metricsRows.filter((r) => r.matches_counted >= minMatchesForConsistency);

  if (eligible.length === 0) {
    return metricsRows.map((r) => ({ ...r, consistency_score: 0 }));
  }

  const toPercentile = (value, arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted.filter((v) => v < value).length / sorted.length;
  };

  const returnRates = eligible.map((r) => r.return_rate_smooth);
  const volatilities = eligible.map((r) => r.points_sd);
  const blanksRates = eligible.map((r) => r.blanks_rate);

  return metricsRows.map((row) => {
    if (row.matches_counted < minMatchesForConsistency) {
      return { ...row, consistency_score: 0 };
    }

    const R_pct = toPercentile(row.return_rate_smooth, returnRates);
    const V_pct = toPercentile(row.points_sd, volatilities);
    const B_pct = toPercentile(row.blanks_rate, blanksRates);

    const score = 100 * (
      consistencyWeights.return * R_pct +
      consistencyWeights.volatility * (1 - V_pct) +
      consistencyWeights.blanks * (1 - B_pct)
    );

    return {
      ...row,
      consistency_score: Math.round(score * 100) / 100,
    };
  });
}

function processPlayerData(playerData, element, teams, elementTypes) {
  const metrics = analyzeLocalPlayer(playerData);
  
  const team = teams.find((t) => t.id === element.team);
  const teamName = team ? team.short_name : "?";
  
  const et = elementTypes.find((e) => e.id === element.element_type);
  const elementTypeName = et ? et.singular_name_short : "?";
  
  return {
    id: element.id,
    web_name: element.web_name || "",
    team: teamName,
    element_type: elementTypeName,
    ...metrics,
  };
}

function getProcessedPlayerMetrics() {
  const bootstrapPath = path.join(DATA_DIR, "bootstrap.json");
  if (!fs.existsSync(bootstrapPath)) {
    throw new Error("bootstrap.json not found. Run Fetch Data first.");
  }

  const bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf-8"));
  const teams = bootstrap.teams;
  const elementTypes = bootstrap.element_types;
  const playersDir = path.join(DATA_DIR, "players");

  if (!fs.existsSync(playersDir)) {
    throw new Error("Players directory not found. Run Fetch Data first.");
  }

  const metricsRows = [];
  const playerFiles = fs.readdirSync(playersDir).filter((f) => f.endsWith(".json"));

  for (const file of playerFiles) {
    const playerId = parseInt(path.basename(file, ".json"), 10);
    const element = bootstrap.elements.find((e) => e.id === playerId);

    if (!element) continue;

    try {
      const playerData = JSON.parse(
        fs.readFileSync(path.join(playersDir, file), "utf-8")
      );
      const processed = processPlayerData(playerData, element, teams, elementTypes);
      metricsRows.push(processed);
    } catch (err) {
      console.error(`Error processing player ${playerId}: ${err.message}`);
    }
  }

  return computeConsistencyScores(metricsRows);
}

async function analyzeLocalDataStream(res) {
  console.log("[analyze] Analysis started");
  
  const sendEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const bootstrapPath = path.join(DATA_DIR, "bootstrap.json");
    if (!fs.existsSync(bootstrapPath)) {
      sendEvent({ type: "error", error: "bootstrap.json not found. Run Fetch Data first." });
      res.end();
      return;
    }

    const bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf-8"));
    const playersDir = path.join(DATA_DIR, "players");

    if (!fs.existsSync(playersDir)) {
      sendEvent({ type: "error", error: "Players directory not found. Run Fetch Data first." });
      res.end();
      return;
    }

    const playerFiles = fs.readdirSync(playersDir).filter((f) => f.endsWith(".json"));
    const totalPlayers = playerFiles.length;

    sendEvent({ 
      type: "start",
      message: "Analysis started",
      totalPlayers,
      timestamp: new Date().toISOString()
    });

    for (let idx = 0; idx < playerFiles.length; idx++) {
      const element = bootstrap.elements.find((e) => e.id === parseInt(path.basename(playerFiles[idx], ".json"), 10));
      if (element) {
        const progressPercent = Math.round(((idx + 1) / totalPlayers) * 100);
        sendEvent({
          type: "progress",
          playerCount: idx + 1,
          totalPlayers,
          playerName: element.web_name,
          progressPercent,
          timestamp: new Date().toISOString()
        });
      }
    }

    const metricsWithScores = getProcessedPlayerMetrics();
    const csvPath = path.join(DATA_DIR, SCHEMA.csvFilename);
    writeCSV(csvPath, metricsWithScores);

    sendEvent({
      type: "complete",
      message: "Analysis complete",
      playersAnalyzed: metricsWithScores.length,
      csvPath: csvPath,
      timestamp: new Date().toISOString()
    });

    res.end();
  } catch (e) {
    console.error("[analyze] Error:", e.message);
    sendEvent({ type: "error", error: e.message });
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });

    if (req.url === "/health") {
      return sendJson(res, 200, { ok: true, version: "1.0" });
    }

  if (req.url === "/status") {
    const elapsed = jobProgress.startTime ? Date.now() - jobProgress.startTime : 0;
    const progress = jobInProgress ? (jobProgress.fetched / Math.max(jobProgress.total, 1)) * 100 : 0;
    
    return sendJson(res, 200, {
      jobInProgress,
      ...jobProgress,
      elapsedSeconds: Math.round(elapsed / 1000),
      progressPercent: Math.round(progress),
    });
  }

  if (req.url === "/analyze" && req.method === "GET") {
    console.log("[/analyze] Request received");
    
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    res.write(": streaming analysis\n\n");
    
    analyzeLocalDataStream(res).catch(err => {
      console.error("[/analyze] Unhandled error:", err);
      res.write(`data: ${JSON.stringify({ type: "error", error: err.message })}\n\n`);
      res.end();
    });
    return;
  }

  if (req.url === "/run" && req.method === "POST") {
    if (jobInProgress) {
      return sendJson(res, 409, { ok: false, error: "Job already in progress" });
    }

    try {
      const body = await readBody(req);

      const delayMs = Number.isFinite(body.delayMs) ? Math.max(0, body.delayMs) : DEFAULTS.delayMs;
      const maxPlayers = Number.isFinite(body.maxPlayers) ? Math.max(0, body.maxPlayers) : DEFAULTS.maxPlayers;

      const result = await runJob({ delayMs, maxPlayers });
      return sendJson(res, 200, result);
    } catch (e) {
      console.error("Job error:", e);
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.url === "/export-json" && req.method === "GET") {
    try {
      const metricsWithScores = getProcessedPlayerMetrics();
      const jsonData = JSON.stringify(metricsWithScores, null, 2);
      
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename=${SCHEMA.jsonFilename}`,
        "Access-Control-Allow-Origin": "*",
        "Content-Length": Buffer.byteLength(jsonData, "utf-8"),
      });
      res.end(jsonData);
      return;
    } catch (err) {
      console.error("Export JSON error:", err);
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.url === "/download" && req.method === "GET") {
    const csvPath = path.join(DATA_DIR, SCHEMA.csvFilename);
    if (!fs.existsSync(csvPath)) {
      return sendJson(res, 404, { ok: false, error: `${SCHEMA.csvFilename} not found. Run analysis first.` });
    }
    const csv = fs.readFileSync(csvPath, "utf-8");
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename=${SCHEMA.csvFilename}`,
      "Access-Control-Allow-Origin": "*",
      "Content-Length": Buffer.byteLength(csv, "utf-8"),
    });
    res.end(csv);
    return;
  }

  if (req.url === "/" || req.url === "/index.html") {
    const htmlPath = path.join(process.cwd(), "index.html");
    if (fs.existsSync(htmlPath)) {
      const html = fs.readFileSync(htmlPath, "utf-8");
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
      return;
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("404 Not Found");
  } catch (err) {
    console.error("Request handler error:", err);
    try {
      sendJson(res, 500, { ok: false, error: err.message });
    } catch (e) {
      // Response already sent
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n✅ Server running at http://localhost:${PORT}`);
  console.log(`📖 Safe defaults: delayMs=${DEFAULTS.delayMs}, maxPlayers=${DEFAULTS.maxPlayers}`);
  console.log(`📁 Data will be saved to ./data/\n`);
});

server.on("error", (err) => {
  console.error(`❌ Server error: ${err.message}`);
  process.exit(1);
});
