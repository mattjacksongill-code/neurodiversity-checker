/**
 * HubSpot Neurodiversity Checker — Minimal Microservice (Node + Express)
 * ----------------------------------------------------------------------
 * What it does
 *  - Checks a company's public website for mentions of keywords like "neurodiversity"
 *    using Google Custom Search JSON API
 *  - Optionally searches common downloadable policy filetypes (PDF/DOC/PPT/XLS)
 *  - Can be called directly or from a HubSpot workflow webhook
 *  - Updates HubSpot company properties with the result (boolean, last-checked date, evidence URL)
 */

import express from "express";
import axios from "axios";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import morgan from "morgan";
import dotenv from "dotenv";

dotenv.config();

// --- Config & Defaults -----------------------------------------------------
const PORT = process.env.PORT || 3000;
const GOOGLE_CSE_ID = process.env.GOOGLE_CSE_ID;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const HUBSPOT_TOKEN = process.env.HUBSPOT_PRIVATE_APP_TOKEN;

// HubSpot property names (create these custom properties in HubSpot beforehand)
const HS_PROP_RESULT =
  process.env.HS_PROP_RESULT || "neurodiversity_mentions";
const HS_PROP_SCORE =
  process.env.HS_PROP_SCORE || "neurodiversity_signal_score";
const HS_PROP_EVIDENCE =
  process.env.HS_PROP_EVIDENCE || "neurodiversity_evidence_url";
const HS_PROP_UPDATED =
  process.env.HS_PROP_UPDATED || "neurodiversity_last_checked";

// Default keywords if none provided by caller
const DEFAULT_KEYWORDS = (
  process.env.DEFAULT_KEYWORDS ||
  "neurodiversity,neuro-diversity,autism,ADHD,accessibility,inclusion"
).split(",");

const MAX_PAGES = parseInt(process.env.MAX_PAGES || "2", 10);

// --- App Setup -------------------------------------------------------------
const app = express();
app.use(helmet());
app.use(express.json({ limit: "512kb" }));
app.use(morgan("tiny"));

const limiter = rateLimit({ windowMs: 60_000, max: 30 });
app.use(limiter);

// --- Helpers ---------------------------------------------------------------
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

function buildQuery(domain, keywords) {
  const termGroup = keywords.map((k) => `"${k}"`).join(" OR ");
  const q1 = `site:${domain} (${termGroup})`;
  const filetypes = ["pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx"];
  const q2 = filetypes
    .map((ft) => `site:${domain} (${termGroup}) filetype:${ft}`)
    .join(" OR ");
  return [q1, q2];
}

async function googleSearch(query, start = 1) {
  const url = "https://www.googleapis.com/customsearch/v1";
  const params = {
    key: GOOGLE_API_KEY,
    cx: GOOGLE_CSE_ID,
    q: query,
    start,
    safe: "active",
    fields: "items(title,link,snippet),searchInformation(totalResults)",
  };
  const { data } = await axios.get(url, { params, timeout: 15000 });
  return data;
}

function scoreItems(items = [], keywords = []) {
  let score = 0;
  const results = [];
  const kw = keywords.map((k) => k.toLowerCase());
  for (const it of items) {
    const blob = `${it.title} ${it.snippet}`.toLowerCase();
    let hits = 0;
    for (const k of kw) if (blob.includes(k)) hits++;
    if (hits > 0) {
      score += hits;
      results.push({
        title: it.title,
        url: it.link,
        snippet: it.snippet,
        hits,
      });
    }
  }
  return { score, results };
}

async function searchDomain(domain, keywords = DEFAULT_KEYWORDS) {
  if (!GOOGLE_API_KEY || !GOOGLE_CSE_ID) {
    throw new Error(
      "Missing Google CSE configuration (GOOGLE_API_KEY / GOOGLE_CSE_ID)."
    );
  }
  const queries = buildQuery(domain, keywords);
  let allItems = [];

  for (const q of queries) {
    let start = 1;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await googleSearch(q, start);
      if (data.items && data.items.length) {
        allItems = allItems.concat(data.items);
      }
      const total = parseInt(data?.searchInformation?.totalResults || "0", 10);
      if (start + 10 > Math.min(total, MAX_PAGES * 10)) break;
      start += 10;
      await delay(250);
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const it of allItems) {
    if (!seen.has(it.link)) {
      seen.add(it.link);
      deduped.push(it);
    }
  }

  const { score, results } = scoreItems(deduped, keywords);
  return {
    domain,
    keywords,
    found: results.length > 0,
    score,
    count: results.length,
    results,
  };
}

async function updateHubSpotCompany(companyId, payloadProps) {
  if (!HUBSPOT_TOKEN) throw new Error("Missing HUBSPOT_PRIVATE_APP_TOKEN");
  const url = `https://api.hubapi.com/crm/v3/objects/companies/${companyId}`;
  const body = { properties: payloadProps };
  const headers = { Authorization: `Bearer ${HUBSPOT_TOKEN}` };
  await axios.patch(url, body, { headers, timeout: 15000 });
}

function nowIso() {
  return new Date().toISOString();
}

// --- Routes ----------------------------------------------------------------
app.get("/health", (_req, res) => {
  res.json({ ok: true, time: nowIso() });
});

app.post("/check", async (req, res) => {
  try {
    const { domain, keywords } = req.body || {};
    if (!domain) return res.status(400).json({ error: "domain is required" });
    const list =
      Array.isArray(keywords) && keywords.length ? keywords : DEFAULT_KEYWORDS;
    const out = await searchDomain(domain, list);
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "search failed" });
  }
});

app.post("/hubspot/enrich", async (req, res) => {
  try {
    const { companyId, domain, keywords } = req.body || {};
    if (!companyId)
      return res.status(400).json({ error: "companyId is required" });

    let companyDomain = domain;
    if (!companyDomain) {
      if (!HUBSPOT_TOKEN) throw new Error("Missing HUBSPOT_PRIVATE_APP_TOKEN");
      const url = `https://api.hubapi.com/crm/v3/objects/companies/${companyId}`;
      const headers = { Authorization: `Bearer ${HUBSPOT_TOKEN}` };
      const { data } = await axios.get(url, { headers, timeout: 15000 });
      companyDomain = data?.properties?.domain;
      if (!companyDomain)
        return res
          .status(400)
          .json({ error: "domain is missing on company record" });
    }

    const list =
      Array.isArray(keywords) && keywords.length ? keywords : DEFAULT_KEYWORDS;
    const result = await searchDomain(companyDomain, list);

    const props = {
      [HS_PROP_RESULT]: result.found ? "true" : "false",
      [HS_PROP_SCORE]: String(result.score),
      [HS_PROP_EVIDENCE]: result.results?.[0]?.url || "",
      [HS_PROP_UPDATED]: nowIso(),
    };

    await updateHubSpotCompany(companyId, props);

    res.json({
      updated: true,
      companyId,
      domain: companyDomain,
      ...result,
      savedProperties: props,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "enrichment failed" });
  }
});

// --- Start -----------------------------------------------------------------
app.listen(PORT, () => {
  console.log(
    `Neurodiversity Checker listening on http://localhost:${PORT}`
  );
});
