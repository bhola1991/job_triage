// Job Triage — the one place the app's own API keys live.
//
// The browser sends its Supabase session; this checks it, takes credits, and
// makes the DeepSeek / Apify / Razorpay call with keys stored as Supabase
// secrets. Nothing secret is ever returned to the browser.
//
// Secrets (supabase secrets set ...):
//   DEEPSEEK_API_KEY, TYPESAFE_API_KEY, APIFY_TOKEN, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
//   MANTIKS_API_KEY (contact finder)
//   optional job sources: JSEARCH_API_KEY (OpenWeb Ninja — NOT a RapidAPI key, see below),
//     ADZUNA_APP_ID, ADZUNA_APP_KEY, JOOBLE_API_KEY, CAREERJET_API_KEY
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import { createClient } from "npm:@supabase/supabase-js@2";
import { JUDGE_EXEMPLAR_CAP, judge } from "../_shared/judge.ts";
// Reads the text out of an exam or fellowship's PDF notice (page_text). Pinned:
// unpdf wraps pdf.js for serverless runtimes and has no dependencies of its own.
import { extractText, getDocumentProxy } from "npm:unpdf@1.8.1";
// The rules a closing date must pass; the same rules as index.html's, tested side by side.
import { EVENTS as SIGNAL_EVENTS, FEEDS as SIGNAL_FEEDS, cleanEvents, extractPrompt, parseRss, sectorScores } from "../../../src/signals.mjs";
import { FLOOR as PATHS_FLOOR, cleanResearch, findPaths, isRepeatMessage, linkStrength, nextTask, pickPages, placeMatch, rankLeads, researchQueries } from "../../../src/paths.mjs";
import { closedOk as examClosedOk, dateOk as examDateOk, dateWindows as examWindows, daysTo as examDaysTo } from "../_shared/deadline.js";

// Prices are server-side only; the browser sends just the pack id. paise: ₹1 = 100.
// A credit sells for ₹0.80 (Pro) to ₹0.99 (Starter).
const PACKS: Record<string, { credits: number; paise: number; label: string }> = {
  starter: { credits: 100, paise: 9900, label: "Starter" },
  pro: { credits: 500, paise: 39900, label: "Pro" },
};
// Credits per action. These are no longer estimates: the figures below are
// measured from usage_events over 9 searches, 2026-09-14..23.
//   llm          1 DeepSeek call                                        ~₹1.15-1.21
//                Was ~₹0.07. Reasoning plus TOK_CAP 16000 took output from ~310
//                to ~3300 tokens a call, an 18x jump on 2026-09-22. A credit
//                sells for ₹0.80-0.99, so this action now runs at a LOSS. Left
//                at 1 deliberately: repricing is a product call, not a cleanup.
//   boardSearch  flat: Adzuna/Jooble/Careerjet/Remotive/RemoteOK (free),
//                up to 14 Google queries (~₹0.30 each, specialist boards + fallback),
//                5 Apify scrapers, new-since-last-search only, $0.15 max each,
//                plus scoring every new job.
//                Ledger: ₹0.36-17.69 a search, median ₹1.87. The two most recent,
//                with every source live, were ₹17.69 and ₹15.59 -- of which
//                LinkedIn alone was ₹13.20, which is why it is a probe below.
//   apifyQuery   per Google query, for everything else (HR lookup = 3)  ~₹0.30
const COST = { llm: 1, boardSearch: 25, apifyQuery: 3 };
/* One price for two models that differ 4x was the actual defect, not the price
   being low. Measured over 38 calls on usage_events, 2026-09-22..26:

     deepseek-v4-pro    median ₹1.368  mean ₹1.680  p90 ₹2.750
     deepseek-flash     median ₹0.291  mean ₹0.425  p90 ₹1.038

   A credit sells for ₹0.798 (Pro pack) to ₹0.99 (Starter). So flash at one
   credit already carries ~47% margin and does not move. Pro at one credit sold
   ₹1.68 of DeepSeek for ₹0.99, and goes to three: ₹2.39-2.97 against a mean of
   ₹1.68, which is ~30-43% -- the same band boardSearch runs at. Not four: that
   would be 90% margin on the median, and pro is the deliberate "score this
   properly" path rather than the bulk one, which is flash.

   COST.llm stays 1 and is now only the Jev actions. A judge_batch of fifty
   costs ₹0.22 of TypeSafe, so one credit there is ~72% margin already.

   Raising this was blocked on the meter, not on the decision: the live
   spend_llm decremented the free pot by a hardcoded 1 and refund_free had no
   amount at all, so any price above 1 would have undercharged free users and
   under-refunded failures. Both were fixed in the database first. */
const LLM_COST: Record<string, number> = { pro: 3, flash: 1 };
/* What one contact lookup costs the user. Expressed as the Google path's own
   price -- three queries -- so that routing the question to Mantiks instead
   changes what WE pay and not what THEY pay. The app prints this same
   arithmetic in its credits dialog; keep the two in step. */
const CONTACT_COST = COST.apifyQuery * 3;

/* The ceiling on one hosted LLM call, reasoning included. deepseek-v4-pro
   thinks before it answers and those tokens come out of this same number, so
   this is not "how long may the reply be" -- it is the whole budget. It must
   equal TOK_CAP in index.html: the browser sends max_tokens and this clamps it,
   so if this were the smaller of the two every hosted call would be quietly
   trimmed below what the app asked for and the only symptom would be truncated
   JSON. scripts/pipeline-map.js asserts the two agree; keep the name, it is
   read out of this file by that check.

   Raised 4000 -> 8000 -> 16000. The ledger cannot be used to size this: a
   truncated reply is refunded above before logUsage runs, so only calls that
   fit are ever recorded. At 4000 that made the pro path look like it was
   using 97% of its budget; lifting the ceiling to 8000 immediately produced
   replies of 7229, 5574 and 7353, all of which had been failing invisibly.

   Sized on what the model generates instead: ~1000-1200 output tokens per job
   on pro at SIZE 6 with reasoning, ~150 on flash without it. deepseek-v4-pro
   accepts max_tokens up to 65536, and a ceiling is not a reservation. */
const LLM_TOK_CAP = 16000;

const secret = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`server is missing the ${k} secret`);
  return v;
};
/* Two clients, and which one a query uses is a security decision rather than a
   style one.

   `admin` holds the service role, so it bypasses row-level security entirely.
   That is correct for exactly three kinds of work and nothing else: the shared,
   non-personal corpus (job_index); the tables a user must never be able to write
   or read directly, however well-behaved the browser is (apify_runs, orders,
   usage_events); and the credit RPCs, whose whole point is that a balance cannot
   be moved from DevTools.

   `asCaller` carries the caller's own JWT against the anon key, so every policy
   in schema.sql and billing.sql applies to it exactly as it would in the
   browser. Anything scoped to one person that RLS already covers belongs here,
   because then a mistake in a WHERE clause is caught by the database instead of
   being the only thing standing between two users.

   What is NOT here, and is the reason this file touches so few per-user tables:
   jobs, profiles and user_state are never read or written from this function at
   all. The browser reaches them through PostgREST directly with the anon key and
   its own session, already under the policies at schema.sql:24-38 and 328-370.
   The boundary for a person's own data is the database, not this broker. */
const admin = createClient(secret("SUPABASE_URL"), secret("SUPABASE_SERVICE_ROLE_KEY"));

const asCaller = (token: string) =>
  createClient(secret("SUPABASE_URL"), secret("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: `Bearer ${token}` } },
    // A server handling many callers must never keep one caller's session
    // around to be picked up by the next request.
    auth: { persistSession: false, autoRefreshToken: false },
  });

/* APP_ORIGIN is a comma-separated list, because the app answers on two
   origins while it moves from workers.dev to jobtriage.in. The first is the
   default; Deno.serve at the bottom swaps in the caller's own Origin when it
   is on the list, per response -- never by mutating this object, which every
   concurrent request shares. */
const ORIGINS = (Deno.env.get("APP_ORIGIN") ?? "*").split(",").map((s) => s.trim()).filter(Boolean);
/* Cloudflare's per-branch previews (<branch>-jobtriage.reachbhola.workers.dev),
   so a PR can be tried end to end before it is merged (2026-10-26). Only
   workers on the owner's own workers.dev subdomain can carry these names. */
const PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+-jobtriage\.reachbhola\.workers\.dev$/;
const cors = {
  "Access-Control-Allow-Origin": ORIGINS[0],
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
class Http extends Error { constructor(public status: number, msg: string) { super(msg); } }

/* Jev takes one state per request, so a batch of postings cannot share a call --
   and should not: unrelated postings in one state act as distractors for every
   question the model is asked. So a batch fans out into one call per posting,
   which is what these bound. MAX_JUDGE_BATCH must equal JUDGE_BATCH in
   index.html, or the browser sends batches this rejects; pipeline-map asserts
   it. JUDGE_FANOUT is well under the published 1,200 requests/minute; it exists
   to keep one user's batch from being the whole rate limit. */
const MAX_JUDGE_BATCH = 50;
const JUDGE_FANOUT = 8;
const JUDGE_BATCH_CHARS = 400_000;

/** Runs `fn` over `xs` at most `n` at a time, answers in input order. */
async function mapLimit<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (i < xs.length) { const k = i++; out[k] = await fn(xs[k]); }
  }));
  return out;
}

const APIFY = "https://api.apify.com/v2";
// The only actor the app uses. Anything else would let a user run arbitrary
// (and arbitrarily expensive) actors on your Apify account.
const ACTOR = "apify~google-search-scraper";
const MAX_QUERIES = 16;
// How long after a search its yield report is still accepted.
const REPORT_WINDOW_MS = 15 * 60_000;
const FREE_REGISTRY_QUERIES = 6;   // the same run for a free search, at half the size
const MAX_REGISTRY_QUERIES = 12;  // the specialist boards a board search adds to the Google run

/* How many of a track's titles one search fans out over, for the sources that
   take one query per title (JSearch, Adzuna, Jooble, Careerjet) and for the
   OR-ed query the scrapers are given. Each JSearch title is one request against
   its monthly quota, so this is also the per-search cost of that source. */
const MAX_TITLES = 4;

/* JSearch reads Google for Jobs, so one request covers LinkedIn, Indeed,
   Glassdoor, ZipRecruiter, Monster, CareerBuilder and SimplyHired at once, with
   the FULL description rather than a snippet -- which is what keeps those rows
   off the `thin` flag. It is here to make the LinkedIn scraper redundant: the
   same postings, read from Google instead of from a site that does not want to
   be read, at a fraction of the price.

   It does NOT cover Naukri. The vendor's coverage list never names it, so
   Naukri stays a scraper; do not let this source be the reason it is dropped.

   Host is the vendor direct (api.openwebninja.com, `x-api-key`), not the
   RapidAPI listing, which fronts the same endpoints for roughly 30% more.
   JSEARCH_API_KEY must therefore be an OpenWeb Ninja key: an old RapidAPI key
   will 401 here. Unset, the source is skipped like any other optional one.

   Rewritten 2026-09-24 after the old /search call died. Its two failures are
   worth keeping in mind because they are the two ways this breaks: `429 Too
   many requests` when the plan's quota is spent (free tier is 200 requests a
   MONTH, and one page is one request), and `404 Endpoint '/search' does not
   exist` when the vendor retires a path under you. Both land in usage_events
   as error rows rather than anywhere a user sees. */
const JSEARCH_API = "https://api.openwebninja.com/jsearch";
/* Truncate without splitting an emoji. String.slice counts UTF-16 code units, so
   a cut at 4,000 can land BETWEEN a surrogate pair and leave a lone high
   surrogate at the end. JSON.stringify emits that quite happily -- it is legal
   JSON syntax -- but a lone surrogate has no UTF-8 encoding, so the request body
   goes out with replacement bytes and the far end rejects the whole thing.
   Found 2026-10-04: one Ashby posting ending "corsi di lingua con Preply - \ud83c"
   made PostgREST answer `400 PGRST102 Empty or invalid json` and took all 500
   rows of its batch down with it, reproducibly, through three retries and a
   split. Any description whose cut falls inside an emoji does the same. */
function cut(s: string, n: number) {
  const t = s.slice(0, n);
  const last = t.charCodeAt(t.length - 1);
  return (last >= 0xD800 && last <= 0xDBFF) ? t.slice(0, -1) : t;
}
async function jsearch(title: string, where: string, country: string, since: number): Promise<Job[] | null> {
  if (!env("JSEARCH_API_KEY")) return null;
  const q = new URLSearchParams({
    // The vendor asks for title and location in one free-form string.
    query: where ? `${title} in ${where}` : title,
    // One page is one request against the quota, so this is deliberately 1.
    // /search-v2 paginates by `cursor`, not by page number; more pages would
    // mean threading that cursor through and paying per page for it.
    num_pages: "1",
    date_posted: since <= 1 ? "today" : since <= 3 ? "3days" : since <= 7 ? "week" : "month",
  });
  // Defaults to `us` if unset, which would quietly return the wrong country's jobs.
  if (/^[a-z]{2}$/i.test(country)) q.set("country", country.toLowerCase());
  const d = await getJson(`${JSEARCH_API}/search-v2?${q}`, { headers: { "x-api-key": env("JSEARCH_API_KEY") } });
  /* v1 returned the jobs as a bare `data` array. v2's docs describe `data.cursor`
     for pagination, which leaves it ambiguous whether `data` is still the array
     or now an object wrapping one -- and the failure mode of guessing wrong is a
     source that silently returns nothing, which is exactly how this spent ten
     days broken. So accept either, and let the ledger say which it was. */
  const rows: Any[] = Array.isArray(d.data) ? d.data : (d.data?.jobs || d.data?.results || d.jobs || []);
  return rows.map((x: Any): Job => ({
    title: x.job_title || "",
    company: x.employer_name || "",
    url: x.job_apply_link || x.job_google_link || "",
    location: [x.job_city, x.job_state, x.job_country].filter(Boolean).join(", ") + (x.job_is_remote ? " (remote)" : ""),
    description: cut(String(x.job_description || ""), 4000),
    posted: isoDay(x.job_posted_at_datetime_utc),
    // The site the posting actually lives on -- LinkedIn, Monster, a careers
    // page. `origin` stays "jsearch" for the ledger, so source_yield keeps one
    // row for this source while the user still sees where the job came from.
    publisher: x.job_publisher || "JSearch",
  }));
}
/* ═══ more job sources ═══
   Every source returns the same Job shape, so the app treats them alike.
   A source whose key isn't set is skipped, not an error: each one is optional.
   All are free; none changes what a search costs the user. */
// publisher: the site the posting is on (shown to the user). origin: which of
// our sources delivered it (for the ledger), e.g. the Google run can deliver a LinkedIn posting.
type Job = { title: string; company: string; url: string; location: string; description: string; posted: string; publisher: string; origin?: string };
// deno-lint-ignore no-explicit-any
type Any = any;
const PER_SOURCE = 50;   // free APIs: take a full page (Adzuna and Jooble cap a page at 50)
const env = (k: string) => Deno.env.get(k) || "";
const countryCode = (c: string) => (/^[a-z]{2}$/i.test(c.trim()) ? c.trim().toLowerCase() : "in");
/* Some sources want their key in the URL rather than a header: Jooble takes it
   as a path segment, Adzuna as query parameters. A failure message that quotes
   the request URL therefore quotes the key, and those messages travel — into
   the board_search response as sourceErrors, into usage_events.note, and into
   the logs. So nothing derived from a request may leave here unredacted. */
const SECRETS_IN_URLS = ["JOOBLE_API_KEY", "ADZUNA_APP_ID", "ADZUNA_APP_KEY"];
const redact = (s: string) => SECRETS_IN_URLS
  .map((k) => env(k))
  .filter((v) => v.length > 3)
  .reduce((acc, v) => acc.split(v).join("<redacted>"), String(s));
// Dates arrive as ISO strings, RFC dates, or epoch seconds/milliseconds (as numbers or digit strings).
const isoDay = (v: unknown) => {
  const s = String(v ?? "").trim();
  const d = /^\d{13}$/.test(s) ? new Date(+s) : /^\d{10}$/.test(s) ? new Date(+s * 1000) : new Date(s);
  return s && !isNaN(+d) ? d.toISOString().slice(0, 10) : "";
};
const plain = (h: unknown) => String(h || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const getJson = async (url: string, init: RequestInit = {}) => {
  // The host is named, never the URL: a transport-level failure (DNS, TLS,
  // reset, proxy) rejects out of fetch with a message that embeds the whole
  // request URL, credentials included.
  const host = new URL(url).hostname;
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) })
    .catch(() => { throw new Error(`${host}: network error`); });
  if (!r.ok) throw new Error(`${host} ${r.status}: ${redact((await r.text()).slice(0, 100))}`);
  return r.json();
};
/* ── company_pulse: reading a company's own public pages ─────────────────────
   Only a public http(s) site on a normal name and port: never an IP address,
   localhost or an internal name, so a caller cannot point this server at
   anything but the open web. */
const PULSE_PER_DAY = 40;
function safeSite(raw: string): string {
  let s = raw.trim(); if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return "";
    const h = u.hostname.toLowerCase();
    if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(h)) return "";
    return `${u.protocol}//${h}/`;
  } catch { return ""; }
}
/* A whole page address (path kept) on the same terms as safeSite: the open
   web only. For reading one official page, such as an exam's notice. */
function safeUrl(raw: string): string {
  const site = safeSite(raw); if (!site) return "";
  try { const u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : "https://" + raw.trim()); u.hash = ""; return u.href; } catch { return ""; }
}
const PAGES_PER_DAY = 60;
/* One official page as text: HTML through textOf, a PDF through unpdf. Its
   likeliest notice links come back too, so the caller can follow them.
   ponytail: a scanned PDF (an image of text) gives no text; that needs OCR. */
async function pageText(url: string): Promise<{ url: string; text: string; links: { href: string; text: string; pdf: boolean }[] } | null> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; jobtriage/1.0)", Accept: "text/html,application/pdf;q=0.9,*/*;q=0.5" },
      redirect: "follow", signal: AbortSignal.timeout(15000) });
    if (!r.ok || !r.body || !safeSite(r.url)) return null;
    const reader = r.body.getReader(); const parts: Uint8Array[] = []; let n = 0; const MAX = 4_000_000;
    while (n < MAX) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
    reader.cancel().catch(() => {});
    const buf = new Uint8Array(Math.min(n, MAX)); let o = 0;
    for (const p of parts) { const take = Math.min(p.length, buf.length - o); buf.set(p.subarray(0, take), o); o += take; if (o >= buf.length) break; }
    if (new TextDecoder().decode(buf.subarray(0, 5)).startsWith("%PDF")) {
      const { text } = await extractText(await getDocumentProxy(buf), { mergePages: true });
      return { url: r.url, text: String(text || "").replace(/\s+/g, " ").trim(), links: [] };
    }
    const h = new TextDecoder().decode(buf.subarray(0, 800_000));
    const links = [...h.matchAll(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi)].map((m) => {
      let href = ""; try { href = new URL(m[1], r.url).href; } catch { /* not a link */ }
      return { href, text: textOf(m[2]).slice(0, 120), pdf: /\.pdf($|\?)/i.test(m[1]) };
    }).filter((l) => l.href && safeUrl(l.href));
    return { url: r.url, text: textOf(h), links };
  } catch { return null; }
}
/* Which links on an official page are its notice: a PDF, or one that says
   notification / advertisement / how to apply / last date, this year or next
   scoring higher. The best two, so a page and its notice cost three fetches. */
function noticeLinks(page: { url: string; links: { href: string; text: string; pdf: boolean }[] }) {
  const y = new Date().getFullYear(), KEY = /notif|notice|advertis|recruit|how[ -_]?to[ -_]?apply|apply|deadline|last[ -_]?date|eligib|brochure|guideline|call[ -_]?for|prospectus|bulletin|calendar|tentative|schedule/i;
  const seen = new Set([page.url]);
  // The words are required; a PDF is only a bonus (an annual report is a PDF too).
  // The words that name the notice itself outrank the ones around it (SBI's
  // "Scribe guidelines" PDF once beat its own advertisement).
  const STRONG = /notif|advertis|recruit|detailed|last[ -_]?date|deadline|calendar/i;
  return page.links.filter((l) => KEY.test(l.text + " " + l.href))
    // Next year's calendar or notice outranks this year's (UPSC lists both).
    .map((l) => ({ ...l, score: (STRONG.test(l.text + " " + l.href) ? 3 : 0) + (l.pdf ? 2 : 0) + (String(l.text + l.href).includes(String(y + 1)) ? 2 : String(l.text + l.href).includes(String(y)) ? 1 : 0) }))
    .filter((l) => !seen.has(l.href) && seen.add(l.href)).sort((a, b) => b.score - a.score).slice(0, 2);
}
/* Google Maps places near the person, for the local route (2026-10-24).
   compass's actor bills per place scraped ($0.004 at our tier) with a $0.50
   floor it insists on as the run's ceiling; 30 places is about $0.12. */
const PLACES_ACTOR = "compass~crawler-google-places";
const PLACES_OFF = true;   // see places_start
/* A real browser for the official pages a plain fetch cannot read: IBPS, WBPSC
   and WBPRB refuse the connection, SSC is a script-built app (2026-10-24).
   apify~rag-web-browser bills per page fetched ($0.00228 at our tier); run
   synchronously, so it answers inside the edge function's 150s wall clock. */
const RENDER_ACTOR = "apify~rag-web-browser";
async function renderPage(url: string, secs: number): Promise<{ url: string; text: string; links: { href: string; text: string; pdf: boolean }[] } | null> {
  const r = await apify(`/acts/${RENDER_ACTOR}/run-sync-get-dataset-items?timeout=${secs}&maxTotalChargeUsd=0.05`, {
    method: "POST", signal: AbortSignal.timeout((secs + 10) * 1000),
    body: JSON.stringify({ query: url, maxResults: 1, outputFormats: ["markdown"], scrapingTool: "browser-playwright",
      // nav and footer are kept: a notice board is often a menu.
      removeElementsCssSelector: "script, style, noscript, svg", requestTimeoutSecs: Math.max(20, secs - 10), dynamicContentWaitSecs: 8,
      /* From India. IBPS, WBPSC and WBPRB answered nothing to Apify's overseas
         browsers but load in full from an Indian address (tested 2026-10-24).
         Residential is the group that offers IN; ~$8/GB, so about $0.02 a page. */
      proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"], apifyProxyCountry: "IN" } }),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const it = ((await r.json().catch(() => [])) as Any[])[0];
  const md = String(it?.markdown || "");
  if (!md) return null;
  const base = String(it?.metadata?.url || url);
  const links = [...md.matchAll(/\[([^\]]{0,160})\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g)].map((m) => {
    let href = ""; try { href = new URL(m[2], base).href; } catch { /* not a link */ }
    return { href, text: m[1].replace(/\s+/g, " ").trim().slice(0, 120), pdf: /\.pdf($|\?)/i.test(m[2]) };
  }).filter((l) => l.href && safeUrl(l.href));
  return { url: base, text: md.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#*_>|`]+/g, " ").replace(/\s+/g, " ").trim(), links };
}
const PLACES_MAX = 30;

async function fetchText(url: string, max: number): Promise<{ text: string; url: string } | null> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; jobtriage/1.0)", Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5" },
      redirect: "follow", signal: AbortSignal.timeout(10000) });
    if (!r.ok || !r.body) return null;
    if (!safeSite(r.url)) return null;               // a redirect off the open web is not followed into
    const reader = r.body.getReader(); const parts: Uint8Array[] = []; let n = 0;
    while (n < max) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
    reader.cancel().catch(() => {});
    const buf = new Uint8Array(Math.min(n, max)); let o = 0;
    for (const p of parts) { const take = Math.min(p.length, buf.length - o); buf.set(p.subarray(0, take), o); o += take; if (o >= buf.length) break; }
    return { text: new TextDecoder().decode(buf), url: r.url };
  } catch { return null; }
}
const textOf = (h: string) => String(h || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim();
function attr(h: string, tag: RegExp, name: string): string {
  const t = tag.exec(h)?.[0] || ""; return textOf((new RegExp(`${name}=["']([^"']*)["']`, "i").exec(t) || [])[1] || "");
}
/* RSS items or Atom entries: title, date and a little text. */
function feedItems(xml: string, n: number) {
  return [...String(xml).matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)].slice(0, n).map((m) => {
    const x = m[0], g = (re: RegExp) => textOf((re.exec(x) || [])[1] || "");
    return { title: g(/<title[^>]*>([\s\S]*?)<\/title>/), date: (g(/<(?:pubDate|published|updated)>([\s\S]*?)<\//) || "").slice(0, 25),
      source: g(/<source[^>]*>([\s\S]*?)<\/source>/), text: g(/<(?:description|summary|media:description)[^>]*>([\s\S]*?)<\//).slice(0, 240) };
  }).filter((i) => i.title);
}
const ADZUNA_COUNTRIES = new Set(["gb", "us", "ca", "au", "de", "fr", "es", "it", "nl", "at", "be", "br", "in", "mx", "nz", "pl", "sg", "za"]);

async function adzuna(title: string, where: string, country: string, since: number): Promise<Job[] | null> {
  const cc = country.toLowerCase();
  if (!env("ADZUNA_APP_ID") || !ADZUNA_COUNTRIES.has(cc)) return null;
  const q = new URLSearchParams({ app_id: env("ADZUNA_APP_ID"), app_key: env("ADZUNA_APP_KEY"), what: title,
    results_per_page: String(PER_SOURCE), max_days_old: String(since), sort_by: "date", "content-type": "application/json" });
  if (where && !/^remote$/i.test(where)) q.set("where", where.split(",")[0]);
  const d = await getJson(`https://api.adzuna.com/v1/api/jobs/${cc}/search/1?${q}`);
  return (d.results || []).map((x: Any): Job => ({ title: plain(x.title), company: x.company?.display_name || "",
    url: x.redirect_url || "", location: x.location?.display_name || "", description: plain(x.description),
    posted: isoDay(x.created), publisher: "Adzuna" }));
}

async function jooble(title: string, where: string): Promise<Job[] | null> {
  if (!env("JOOBLE_API_KEY")) return null;
  const d = await getJson(`https://jooble.org/api/${env("JOOBLE_API_KEY")}`, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keywords: title, location: /^remote$/i.test(where) ? "" : where, page: "1", ResultOnPage: String(PER_SOURCE) }) });
  return (d.jobs || []).map((x: Any): Job => ({ title: plain(x.title), company: x.company || "", url: x.link || "",
    location: x.location || "", description: plain(x.snippet), posted: isoDay(x.updated), publisher: x.source || "Jooble" }));
}

// Careerjet requires the end user's IP and user agent on every call.
async function careerjet(title: string, where: string, country: string, req: Request): Promise<Job[] | null> {
  if (!env("CAREERJET_API_KEY")) return null;
  const q = new URLSearchParams({ keywords: title, locale_code: `en_${(country || "GB").toUpperCase()}`, page_size: String(PER_SOURCE), sort: "date",
    user_ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "0.0.0.0",
    user_agent: req.headers.get("user-agent") || "JobTriage" });
  if (where && !/^remote$/i.test(where)) q.set("location", where.split(",")[0]);
  const d = await getJson(`https://search.api.careerjet.net/v4/query?${q}`, { headers: { Authorization: "Basic " + btoa(env("CAREERJET_API_KEY") + ":") } });
  return (d.jobs || []).map((x: Any): Job => ({ title: plain(x.title), company: x.company || "", url: x.url || "",
    location: x.locations || "", description: plain(x.description), posted: isoDay(x.date), publisher: "Careerjet" }));
}

/* Remotive and RemoteOK are free public feeds of remote jobs that ask callers
   not to poll them often. So each feed is fetched whole at most once per
   6 hours per server instance and matched against titles here.
   ponytail: cache is per edge-function instance, not shared; move it to a DB
   table if their rate limits are ever hit. */
const feedCache = new Map<string, { at: number; jobs: Job[] }>();
async function cachedFeed(key: string, load: () => Promise<Job[]>) {
  const hit = feedCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.jobs;
  const jobs = await load();
  feedCache.set(key, { at: Date.now(), jobs });
  return jobs;
}
const remotive = () => cachedFeed("remotive", async () =>
  ((await getJson("https://remotive.com/api/remote-jobs")).jobs || []).map((x: Any): Job => ({ title: plain(x.title),
    company: x.company_name || "", url: x.url || "", location: `${x.candidate_required_location || "Anywhere"} (remote)`,
    description: cut(plain(x.description), 4000), posted: isoDay(x.publication_date), publisher: "Remotive" })));
// RemoteOK's terms: link back to them and name them as the source. url and publisher do both.
const remoteok = () => cachedFeed("remoteok", async () =>
  ((await getJson("https://remoteok.com/api", { headers: { "User-Agent": "JobTriage (jobtriage.reachbhola.workers.dev)" } })) as Any[])
    .filter((x) => x && x.position).map((x: Any): Job => ({ title: plain(x.position), company: x.company || "",
      url: x.url || "", location: `${x.location || "Anywhere"} (remote)`, description: cut(plain(x.description), 4000),
      posted: isoDay(x.date), publisher: "Remote OK" })));

/* More free remote/regional feeds, same shape and same cache as the two above.
   Keyless: arbeitnow, workingnomads, jobicy. Keyed (skipped, not failed, until
   the secret is set): reliefweb needs an approved appname, usajobs a key + the
   email it was issued to. Field names are from each site's public docs and were
   NOT run against the live service from here -- check source_errors after the
   first search and fix the mapping of whichever one comes back empty. */
const EU_CC = /^(de|at|ch|nl|be|fr|es|it|pl|lu|dk|se|cz|ie)$/i;
const arbeitnow = () => cachedFeed("arbeitnow", async () =>
  ((await getJson("https://www.arbeitnow.com/api/job-board-api")).data || []).map((x: Any): Job => ({ title: plain(x.title),
    company: x.company_name || "", url: x.url || "", location: x.location || "", description: cut(plain(x.description), 4000),
    posted: isoDay(x.created_at), publisher: "Arbeitnow" })));
const workingnomads = () => cachedFeed("workingnomads", async () =>
  ((await getJson("https://www.workingnomads.com/api/exposed_jobs/")) as Any[]).map((x: Any): Job => ({ title: plain(x.title),
    company: x.company_name || "", url: x.url || "", location: `${x.location || "Anywhere"} (remote)`,
    description: cut(plain(x.description), 4000), posted: isoDay(x.pub_date), publisher: "Working Nomads" })));
const jobicy = () => cachedFeed("jobicy", async () =>
  ((await getJson("https://jobicy.com/api/v2/remote-jobs?count=100")).jobs || []).map((x: Any): Job => ({ title: plain(x.jobTitle),
    company: x.companyName || "", url: x.url || "", location: `${x.jobGeo || "Anywhere"} (remote)`,
    description: cut(plain(x.jobDescription), 4000), posted: isoDay(x.pubDate), publisher: "Jobicy" })));
async function reliefweb(title: string): Promise<Job[] | null> {
  const app = env("RELIEFWEB_APPNAME"); if (!app) return null;
  const q = new URLSearchParams({ appname: app, limit: "50", "query[value]": title, "query[operator]": "OR", "sort[]": "date.created:desc" });
  for (const f of ["title", "url", "source.name", "country.name", "date.created", "body"]) q.append("fields[include][]", f);
  const d = await getJson(`https://api.reliefweb.int/v2/jobs?${q}`);
  return (d.data || []).map((r: Any): Job => { const x = r.fields || {}; return { title: plain(x.title), company: x.source?.[0]?.name || "",
    url: x.url || "", location: (x.country || []).map((c: Any) => c.name).join(", "), description: cut(plain(x.body), 4000),
    posted: isoDay(x.date?.created), publisher: "ReliefWeb" }; });
}
async function usajobs(title: string, country: string): Promise<Job[] | null> {
  const key = env("USAJOBS_KEY"), email = env("USAJOBS_EMAIL");
  if (!key || !email || (country && !/^us$/i.test(country))) return null;
  const d = await getJson(`https://data.usajobs.gov/api/search?${new URLSearchParams({ Keyword: title, ResultsPerPage: "50", SortField: "opendate", SortDirection: "desc" })}`,
    { headers: { Host: "data.usajobs.gov", "User-Agent": email, "Authorization-Key": key } });
  return (d.SearchResult?.SearchResultItems || []).map((r: Any): Job => { const x = r.MatchedObjectDescriptor || {}; return {
    title: plain(x.PositionTitle), company: x.OrganizationName || "", url: x.PositionURI || "", location: x.PositionLocationDisplay || "",
    description: cut(plain(x.UserArea?.Details?.JobSummary || x.QualificationSummary), 4000),
    posted: isoDay(x.PublicationStartDate), publisher: "USAJobs" }; });
}
/* Workable's OWN aggregated board -- every customer of theirs at once, keyless,
   searchable. Measured 2026-10-03: 170,321 postings, with descriptions averaging
   ~4,200 characters, which is the judgeable kind the corpus is short of (it held
   8,082 full rows against 340,907 thin). This is the discovery route the
   slug-guessing prober in scripts/index/probe-ats.js cannot reach: no company
   name needed, because the platform enumerates its own customers.

   Queried per title rather than pulled as a feed, and `location` is honoured --
   `query=data engineer&location=India` came back 184 strong, every row in a real
   Indian city -- so this reaches the one region the ATS prober measured at 0%.

   One page per title. The page size caps at TEN whatever `limit` says: 50, 100
   and 200 all return an empty array, which would have looked like a dead source
   rather than a capped one. Paging further is possible via nextPageToken and
   deliberately not done here, because a search should not become a crawl; the
   deposit banks whatever it finds for the next person instead. */
async function workable(title: string, where: string): Promise<Job[] | null> {
  const q = new URLSearchParams({ query: title, limit: "10" });
  if (where && !/^remote$/i.test(where)) q.set("location", where);
  const d = await getJson(`https://jobs.workable.com/api/v1/jobs?${q}`);
  return ((d?.jobs || []) as Any[]).map((x: Any): Job => ({
    title: plain(x.title),
    company: (x.company && x.company.title) || "",
    url: x.url || "",
    location: (Array.isArray(x.locations) && x.locations[0]) ||
      [x.location?.city, x.location?.countryName].filter(Boolean).join(", ") || "",
    description: cut(plain(x.description), 4000),
    posted: isoDay(x.created),
    publisher: "Workable",
  })).filter((j: Job) => j.title && j.url);
}
function titleMatches(jobs: Job[], titles: string[]) {
  const words = [...new Set(titles.join(" ").toLowerCase().split(/[^a-z+#]+/).filter((w) => w.length >= 4))];
  return jobs.filter((j) => words.some((w) => j.title.toLowerCase().includes(w)));
}

/* ═══ Apify scrapers for sites with no API ═══
   LinkedIn, Indeed, Naukri, Instahyre/CutShort/Foundit and Upwork publish no
   job API, so these run Apify Store actors on APIFY_TOKEN. Each is a
   pay-per-result actor, capped twice: maxItems (how many rows) and
   maxTotalChargeUsd (a hard dollar ceiling per run, whatever the actor charges).
   Runs are started here and polled by the browser like the Google run.
   Prices seen on the Apify Store, Sep 2026 (per 1,000 results): Indeed $3,
   India tech boards $4, Naukri from $1 + start fee, Upwork $0.14, LinkedIn not
   published. Actor ids and inputs were read from their Store pages. If one
   changes its input, that source just returns nothing. */
/* Every site runs on every search, so a job posted only on Naukri or Instahyre
   is never missed. What keeps that affordable is asking each one only for what
   is NEW since this user last searched this track (`since`, in days, 1-30),
   newest first, and capping each at SCRAPE_ROWS. A daily searcher pays for a
   day or two of postings per site, not a month. Queries use the track's titles
   plus the CV's hard skills where the site's search supports it, so the rows
   we pay for are relevant ones. */
const SCRAPE_ROWS = 30;
/* A source the track's mode does not centre on still runs, at a quarter of the
   rows. That keeps the property the comment above defends -- a job posted only
   on one site is never missed -- while paying a quarter of the price for the
   sites this track was unlikely to want. Cutting them to zero would buy a
   little more, and would be the first time this app silently stopped looking
   somewhere; a thin read is recoverable, a blind spot is not. */
const PROBE_ROWS = 8;
const MIN_WINDOW_DAYS = 7;
// direction_fill: how many new directions one person can have filled in a day.
const FILL_PER_DAY = 6;
/* The default ceiling on one scraper run. It is a CAP, not a spend: the actor
   bills what it bills and this stops it running away. Apify rejects a run whose
   cap is below the actor's own minimum, which is how naukri failed every run
   from 2026-09-14 to 2026-09-24 -- `Apify 400 Maximum cost per run is less than
   the allowed minimum of $0.40` -- while FREE_SCRAPERS and pricing.html both
   sold the free tier as "LinkedIn, Indeed and Naukri". A source that cannot
   start is worse than an expensive one: it costs nothing and finds nothing.
   So the cap is per-scraper, and a source whose floor is higher says so. */
const SCRAPE_MAX_USD = 0.15;
/* mode: the shape of work the TRACK is after (see PORTALS_BY_MODE in the app).
   A track with no mode -- every profile extracted before the field existed --
   runs every scraper at full rows, which is what all of them did before. */
type Mode = "permanent" | "freelance" | "gig";
type Tier = "core" | "probe" | "off";
type Ctx = { titles: string[]; skills: string[]; city: string; cc: string; since: number; mode: string };
const TIER_ROWS: Record<Tier, number> = { core: SCRAPE_ROWS, probe: PROBE_ROWS, off: 0 };
/* A track whose mode is missing or unrecognised used to run EVERY scraper at
   full rows, which quietly made the `modes` table below advisory. Measured
   2026-09-24: a real profile carries four tracks and not one of them has a
   `mode` -- the field postdates them -- so LinkedIn billed 30 rows and ₹13.20
   on a search where it had just been demoted to a probe. The demotion was real
   code that no real data reached.
   The fallback now takes the BEST tier that scraper gets in any mode. Nothing
   goes dark that was not already off everywhere, so the blind-spot rule the
   comment above defends still holds -- but a demotion binds even when the mode
   is unknown, which is the only reason to write one down. */
const rowsFor = (modes: Partial<Record<Mode, Tier>> | undefined, mode: string) => {
  if (!modes) return SCRAPE_ROWS;                       // no table at all: as before
  const t = modes[mode as Mode];
  if (t) return TIER_ROWS[t];
  return Object.values(modes).reduce((n, tier) => Math.max(n, TIER_ROWS[tier as Tier] ?? 0), 0);
};
const orTerms = (xs: string[]) => xs.length > 1 ? `(${xs.map((x) => `"${x}"`).join(" OR ")})` : xs[0] ? `"${xs[0]}"` : "";
// Round `since` up to the nearest value a site accepts.
const bucket = (since: number, steps: number[]) => steps.find((s) => s >= since) ?? steps[steps.length - 1];
const INDEED_HOST: Record<string, string> = { in: "in.indeed.com", us: "www.indeed.com", gb: "uk.indeed.com" };

/* `modes` is the routing table, and it is meant to be edited from the ledger
   rather than from taste: source_yield reports inr_per_exclusive_50 per source
   per mode, so a probe that keeps returning jobs nothing else found is asking
   to be promoted, and a core that does not is asking to be demoted. */
const SCRAPERS: Record<string, {
  actor: string; label: string; india?: boolean; maxUsd?: number;
  modes: Record<Mode, Tier>;
  input: (c: Ctx, rows: number) => object;
}> = {
  /* No linkedin actor, removed 2026-10-03. It was the worst row in the ledger
     and the last argument for keeping it has gone.
       cost     ₹7.66 per exclusive 50+ posting, against ₹0.81 for Indeed and
                ₹0.14 for Upwork -- and ₹0.44/row was a GUESS, because bebity
                publishes no price, so the real figure could only be worse.
       kept for 5 jobs at 50+ that no other source found. Deleting it would have
                left a blind spot, which is why 2026-09-24 demoted it core ->
                probe instead of removing it.
       now      JSearch covers it. Measured 2026-10-03, the day the key went in:
                LinkedIn was the LARGEST publisher it returned, 13 of 40 rows,
                with descriptions, at ~$0.0025 a request against ₹7.66 a row.
                The blind spot closed itself.
     And scraping LinkedIn directly is against their terms in a way reading
     Google for Jobs is not, which settles it even where the price does not. */
  // A search URL rather than position/location, because only the URL carries
  // Indeed's fromage (days) and sort=date. Titles only: adding skills as a second
  // required term returned nothing for a real niche search.
  // ponytail: startUrls with fromage is untested with this actor; if it returns
  // nothing, switch back to position/location and let the age filter cut old rows.
  // The one portal that carries both ends: salaried posts and the driver,
  // delivery and warehouse listings that are the only advertised gig work.
  indeed: { actor: "misceres~indeed-scraper", label: "Indeed",
    modes: { permanent: "core", freelance: "probe", gig: "core" },
    // Safe to build a host from cc: countryCode() has already constrained it to
    // exactly two ASCII letters, so it cannot carry a dot, slash, @ or colon.
    // ca/au/de/fr etc. genuinely live at <cc>.indeed.com.
    input: (c, rows) => ({ startUrls: [{ url: `https://${INDEED_HOST[c.cc] || `${c.cc}.indeed.com`}/jobs?` + new URLSearchParams({
      q: orTerms(c.titles), l: c.city, sort: "date",
      fromage: String(bucket(c.since, [1, 3, 7, 14])) }) }], maxItemsPerSearch: rows, parseCompanyDetails: false, saveOnlyUniqueItems: true }) },
  // Naukri treats comma-separated keywords as any-of.
  // maxUsd 0.40 is this actor's own floor, not what a run costs: it charges a
  // start fee plus ~$1/1,000 results, so 30 rows is cents. The cap has to clear
  // the floor or Apify refuses to start the run at all, which it did every time
  // for ten days. Read the real charge off usage_events before assuming more.
  naukri: { actor: "memo23~naukri-scraper", label: "Naukri", india: true, maxUsd: 0.40,
    modes: { permanent: "core", freelance: "probe", gig: "probe" },
    input: (c, rows) => ({ platform: "naukri", searchQuery: c.titles.slice(0, 3).join(", "), location: c.city, maximumJobs: rows,
      freshnessDays: bucket(c.since, [1, 3, 7, 15, 30]), sortBy: "date" }) },
  // No date filter on this actor: capped rows, and the app's 30-day age filter drops old ones.
  // Salaried tech hiring only: none of the three lists project or task work.
  indiatech: { actor: "seemuapps~india-tech-jobs-scraper", label: "Instahyre / CutShort / Foundit", india: true,
    modes: { permanent: "core", freelance: "off", gig: "off" },
    input: (c, rows) => ({ keywords: c.titles[0], location: c.city, boards: ["instahyre", "cutshort", "foundit"], maxItems: rows }) },
  // Upwork gigs are found by tool/skill more than by job title.
  // Nothing salaried is posted here, and platform gig work is signed up for
  // rather than applied to, so only a freelance track has anything to gain.
  upwork: { actor: "valig~upwork-jobs-scraper", label: "Upwork",
    modes: { permanent: "off", freelance: "core", gig: "off" },
    input: (c, rows) => ({ keywords: c.skills[0] || c.titles[0], sort: "recency", limit: rows }) },
};

/* A scraper that fails to START (actor needs renting, input rejected, Apify
   out of credit) is reported back like any other failed source; before, it
   vanished silently and the search just looked thin. */
/* A FREE search runs only these, the paid sources that matter most per rupee.
   Paid and unlimited searches run every scraper. Sources that cost us nothing
   (Adzuna, Jooble, Careerjet, Remotive, Remote OK, company feeds) run either way;
   the Google run costs per request, so a free search skips it. */
// linkedin is gone (see SCRAPERS). pricing.html must not promise it.
const FREE_SCRAPERS = ["indeed", "naukri"];
/* Stopped 2026-11-02, by the owner's rule: no scraping a site whose terms forbid
   it. Each of these reads a board that says no (Indeed, Naukri, Instahyre /
   Cutshort / Foundit, Upwork). They stay defined so a run already started can
   still be collected; none starts again. Permission was asked of the Indian
   boards; one that says yes comes back through what it offers (a feed, an API),
   not through these actors. */
const STOPPED = new Set(["indeed", "naukri", "indiatech", "upwork"]);

async function startScrapers(user: string, c: Ctx, only?: string[], maxRows?: number) {
  const errors: string[] = [];
  const started = await Promise.all(Object.entries(SCRAPERS)
    .map(([source, s]) => [source, s,
      !STOPPED.has(source) && (!s.india || c.cc === "in") && (!only || only.includes(source))
        ? Math.min(rowsFor(s.modes, c.mode), maxRows ?? Infinity) : 0] as const)
    // rows 0 = wrong country, a site this track's mode has nothing to find on,
    // or a free search. Not an error and not a failed source: it was never asked.
    .filter(([, , rows]) => rows > 0)
    .map(async ([source, s, rows]) => {
      const r = await apify(`/acts/${s.actor}/runs?timeout=300&maxItems=${rows}&maxTotalChargeUsd=${s.maxUsd ?? SCRAPE_MAX_USD}`, {
        method: "POST", body: JSON.stringify(s.input(c, rows)),
      }).catch((e) => { errors.push(`${source}: ${(e as Error).message}`); return null; });
      if (!r) return null;
      if (!r.ok) {
        const body = await r.text().catch(() => "");
        const msg = (() => { try { return JSON.parse(body).error?.message; } catch { return ""; } })() || body.slice(0, 140);
        errors.push(`${source}: Apify ${r.status} ${msg}`);
        return null;
      }
      // A 2xx whose body is truncated or not JSON must be reported like any
      // other failed source, not thrown: this runs inside a Promise.all that
      // the caller has already paid for.
      const run = await r.json().then((d) => d?.data).catch(() => null);
      if (!run?.id) { errors.push(`${source}: Apify returned no run`); return null; }
      await admin.from("apify_runs").insert({ run_id: run.id, user_id: user, dataset_id: run.defaultDatasetId, source });
      return { id: run.id, source, label: s.label };
    }));
  if (errors.length) console.error("scraper start failed:", errors);
  return { scrapers: started.filter(Boolean), errors };
}

/* ═══ usage ledger (usage_events in billing.sql) ═══
   ₹ figures are ESTIMATES: units × list price. DeepSeek token counts are exact
   (from its response); only the ₹ per token is a list price. Check these
   against your real bills and update. Logging never fails a request. */
const USD_INR = 88;
const PRICE_USD: Record<string, number> = {
  // Per request, and one page is one request. Set this to the plan actually in
  // use: free tier (200/month) is 0, vendor-direct Pro is ~0.0025, RapidAPI
  // pay-as-you-go is 0.005. Left at the Pro rate so the ledger errs high rather
  // than reporting a source that looks free because nobody updated a constant.
  jsearch: 0.0025,
  google: 0.0035,          // per Google query page (Apify google-search-scraper)
  linkedin: 0.005,         // per row; bebity doesn't publish a price, so this is a cautious guess
  indeed: 0.003, naukri: 0.001, indiatech: 0.004, upwork: 0.00014,   // per row, Apify Store
  adzuna: 0, jooble: 0, careerjet: 0, remotive: 0, remoteok: 0, workable: 0, arbeitnow: 0, workingnomads: 0, jobicy: 0, reliefweb: 0, usajobs: 0,
  // The shared corpus. Zero because the row was acquired once by a crawl
  // nobody paid per-search for -- but it is listed rather than omitted so
  // search_report accepts it and source_yield can rank the index against the
  // sources that do cost money. A free source with no yield is still worth
  // knowing about.
  index: 0,
};
/* Per tier, because the browser can now ask for either and they are not close:
   flash is ~4x cheaper in, ~7x cheaper on a cache hit, ~3x cheaper out. Pricing
   one at the other's rate would not fail anything -- it would just quietly make
   every ₹ figure in the ledger wrong, which is the number this whole table
   exists to get right. Peak list price, as before: DeepSeek halves these
   off-peak (01:00-04:00 and 06:00-10:00 UTC Mon-Fri are peak), so a real bill
   lands at or under what this records. Verify against yours. */
const DEEPSEEK_USD_PER_M: Record<string, { in: number; in_cached: number; out: number }> = {
  "deepseek-v4-pro": { in: 1.32, in_cached: 0.044, out: 3.96 },   // V4-Pro-0813
  "deepseek-flash":  { in: 0.30, in_cached: 0.006, out: 1.20 },   // V4.1-Flash
};

/* The browser sends a tier name and never a model id -- our key pays for this
   call, so the model is chosen here. An unknown or missing tier is pro: the
   fallback has to be the one that answers well, because the failure mode of
   guessing wrong is a worse score, not an error anyone sees. */
const LLM_MODELS: Record<string, string> = { pro: "deepseek-v4-pro", flash: "deepseek-flash" };
const inr = (usd: number) => Math.round(usd * USD_INR * 1000) / 1000;
async function logUsage(rows: Record<string, unknown>[]) {
  if (!rows.length) return;
  const { error } = await admin.from("usage_events").insert(rows);
  if (error) console.error("usage log:", error.message);
}

/* Actors disagree on field names, so take the first one present. */
const pick = (x: Any, ...keys: string[]) => { for (const k of keys) { const v = k.split(".").reduce((o, p) => o?.[p], x); if (v !== undefined && v !== null && v !== "") return v; } return ""; };
/* ── the flywheel ───────────────────────────────────────────────────────────
   Every posting a paid search touches, deposited into the shared corpus.

   Until now job_index was written ONLY by scripts/index/push-index.js, the
   offline crawler. A user spent 25 credits, the rows went to their own
   public.jobs, and the corpus learned nothing -- so acquisition was paid for
   once and used once, by one person. That is the opposite of why the table is
   shared: a posting costs ~16x more to acquire than to decide about, so a row
   bought once and served to everyone is the only one that scales.

   These are also the rows the corpus is short of. It holds 8,082 `full` rows
   against 340,907 `thin` ones, and a thin row carries no description, so it can
   never be judged -- only shortlisted. Search rows come from Adzuna, Jooble,
   Careerjet, JSearch and the scrapers WITH their descriptions, which is exactly
   the scarce kind.

   Deposited BEFORE the caller's own scoring. scoreAndCut drops anything under
   MIN_FIT for that person, and a role wrong for them is not wrong for everyone
   -- cutting first would make this a shared shortlist instead of a shared
   corpus.

   Two writes, not one, and the split is the point: a `full` row upserts, because
   newer full data should win; a `thin` row is inserted only when the key is
   ABSENT. Without that split a short search snippet would overwrite a crawler
   row that had a real description -- a silent downgrade of the corpus by the
   feature meant to enrich it.

   Best-effort throughout, like logUsage: the user has already paid for this
   search and a corpus write must never be able to fail it. index.html holds the
   same rule from the other side, where index_search is wrapped so the
   optimisation can never stop a search someone paid for. */
const INDEX_MAX_AGE_DAYS = 35;   // as scripts/index/push-index.js: do not store
const INDEX_DESC_CAP = 4000;     // the deposit cap, and what index_search returns at
                                 // (it used to say "what search_index could never return
                                 // anyway" -- it returns it as of 2026-10-06)
const INDEX_DEPOSIT_CAP = 600;
/* TODO (product/legal, not a code question — do not "fix" this in passing).
   Everything below is deposited into public.job_index, which is the SHARED
   corpus: readable by every signed-in user ("shared: select", schema.sql:573).
   One person pays for a search and the rows it returns become everybody's.
   That is the deliberate economics of the corpus and it is what makes
   index_search free — but where a row came FROM is not all alike, and two of
   these arrive by scraping sites whose terms are their own matter.

   What currently reaches this function, exhaustively:

     via board_search (searchAll) — API sources, queried under our own keys:
       jsearch, adzuna, jooble, careerjet, remotive, remoteok

     via apify_items — site scrapers, gated on SCRAPERS membership:
       linkedin    (bebity~linkedin-jobs-scraper)
       indeed      (misceres~indeed-scraper)
       naukri      (memo23~naukri-scraper)
       indiatech   (seemuapps~india-tech-jobs-scraper — Instahyre/CutShort/Foundit)
       upwork      (valig~upwork-jobs-scraper)

   What does NOT reach it: the Google search-scraper run. apify_items only
   deposits when b.source is a known SCRAPERS key, and "google" is not one, so
   those rows go to the caller and nowhere else.

   The question this TODO exists to raise, and which is the owner's to answer:
   LinkedIn and Indeed rows are scraped, and they are redistributed here to
   every user of the product rather than only to the person whose search paid
   for them. Retaining them for the searcher is one posture; pooling them is a
   different one. If the answer is that they should not pool, the change is to
   filter by source in this function — the deposit already happens in one
   place, deliberately, so that it can be. Nothing here is changed by the
   commit that added this note. */
async function depositIndex(jobs: Job[]) {
  try {
    const clean = (v: unknown, n: number) => { const t = String(v ?? "").trim(); return t ? t.slice(0, n) : null; };
    const seen = new Map<string, Record<string, unknown>>();
    for (const j of jobs) {
      // keyOf() in index.html, mirrored: the identity public.jobs and
      // public.job_checks already use, so all three join without translation.
      const u = String(j?.url || "").trim();
      if (!j || !String(j.title || "").trim() || !u || u === "nan") continue;
      const posted = /^\d{4}-\d{2}-\d{2}$/.test(String(j.posted || "")) ? String(j.posted) : null;
      if (posted && (Date.now() - Date.parse(posted)) / 864e5 > INDEX_MAX_AGE_DAYS) continue;
      const desc = String(j.description || "");
      const tier = desc.length > 200 ? "full" : "thin";
      seen.set("u:" + u.toLowerCase(), {
        job_key: "u:" + u.toLowerCase(),
        source: clean(j.publisher, 80) || "search",
        title: clean(j.title, 300) || "(untitled)",
        company: clean(j.company, 200),
        location: clean(j.location, 200),
        posted,
        description: tier === "full" ? cut(desc, INDEX_DESC_CAP) : null,
        tier,
        publisher: clean(j.publisher, 120),
        updated_at: new Date().toISOString(),
      });
    }
    const rows = [...seen.values()].slice(0, INDEX_DEPOSIT_CAP);
    if (!rows.length) return;
    const full = rows.filter((r) => r.tier === "full");
    const thin = rows.filter((r) => r.tier === "thin");
    if (full.length) {
      const { error } = await admin.from("job_index").upsert(full, { onConflict: "job_key" });
      if (error) console.error("index deposit (full):", error.message);
    }
    if (thin.length) {
      const { error } = await admin.from("job_index")
        .upsert(thin, { onConflict: "job_key", ignoreDuplicates: true });
      if (error) console.error("index deposit (thin):", error.message);
    }
  } catch (e) {
    // Never the user's problem: they paid for a search, not for a corpus write.
    console.error("index deposit:", (e as Error).message);
  }
}

function scrapedJob(x: Any, source: string): Job {
  let url = String(pick(x, "jobUrl", "url", "link", "staticUrl", "JdURL", "applyUrl", "externalApplyLink"));
  if (source === "naukri" && url && !/^https?:/.test(url)) url = "https://www.naukri.com/" + url.replace(/^\//, "");
  const loc = pick(x, "location", "locations", "jobLocation", "city", "formattedLocation");
  return {
    title: plain(pick(x, "title", "positionName", "jobTitle", "Designation", "position", "name")),
    company: plain(pick(x, "companyName", "company", "companyDetail.name", "Company.Name", "company_name", "employer")),
    url,
    location: (Array.isArray(loc) ? loc.map((l: Any) => l?.label || l?.name || l).join(", ") : String(loc)) + (source === "upwork" ? " (remote)" : ""),
    description: cut(plain(pick(x, "description", "descriptionText", "jobDescription", "snippet")), 4000),
    posted: isoDay(pick(x, "publishedAt", "postedAt", "datePosted", "createdDate", "createdOn", "publishedOn", "date")),
    publisher: SCRAPERS[source].label,
    origin: source,
  };
}

/* Every API source at once. Returns the jobs (deduped by link, each tagged
   with the origin that delivered it), one error line per source that failed,
   and how many requests each origin made, for the ledger. The remote feeds
   are cached, so they carry no date filter; the app's age filter covers them. */
async function searchAll(titles: string[], where: string, country: string, since: number, req: Request) {
  // A source whose key isn't set resolves to null: skipped, not a request, not logged.
  // JSearch is NOT gated on a paid search the way it used to be. It costs about
  // a quarter of what the LinkedIn scraper did and covers more sites, so making
  // a free search skip it would be cutting the cheap source to protect the
  // expensive one -- and a free search already skips the Google run, so this is
  // the only thing reaching the big portals for it.
  const named: [string, Promise<Job[] | null>][] = [
    ...titles.map((t) => ["jsearch", jsearch(t, where, country, since)] as [string, Promise<Job[] | null>]),
    ...titles.map((t) => ["adzuna", adzuna(t, where, country, since)] as [string, Promise<Job[] | null>]),
    ...titles.map((t) => ["jooble", jooble(t, where)] as [string, Promise<Job[] | null>]),
    ...titles.map((t) => ["careerjet", careerjet(t, where, country, req)] as [string, Promise<Job[] | null>]),
    ...titles.map((t) => ["workable", workable(t, where)] as [string, Promise<Job[] | null>]),
    ["remotive", remotive().then((j) => titleMatches(j, titles))],
    ["remoteok", remoteok().then((j) => titleMatches(j, titles))],
    // German/EU board: noise for anyone searching elsewhere (0 of 58 kept for a Kolkata user).
    ...(!country || EU_CC.test(country) ? [["arbeitnow", arbeitnow().then((j) => titleMatches(j, titles))] as [string, Promise<Job[] | null>]] : []),
    ["workingnomads", workingnomads().then((j) => titleMatches(j, titles))],
    ["jobicy", jobicy().then((j) => titleMatches(j, titles))],
    ...titles.map((t) => ["reliefweb", reliefweb(t)] as [string, Promise<Job[] | null>]),
    ...titles.map((t) => ["usajobs", usajobs(t, country)] as [string, Promise<Job[] | null>]),
  ];
  const settled = await Promise.allSettled(named.map(([, p]) => p));
  const seen = new Set<string>(), jobs: Job[] = [], errors = new Map<string, string>(), requests: Record<string, number> = {};
  settled.forEach((s, i) => {
    const origin = named[i][0];
    if (s.status === "rejected") { errors.set(origin, redact(String((s.reason as Error)?.message || s.reason)).slice(0, 140)); return; }
    if (s.value === null) return;
    requests[origin] = (requests[origin] || 0) + 1;
    for (const j of s.value) {
      const k = j.url.toLowerCase();
      if (!j.title || !j.url || seen.has(k)) continue;
      seen.add(k); jobs.push({ ...j, origin });
    }
  });
  return { jobs, requests, errors: [...errors].map(([src, msg]) => `${src}: ${msg}`) };
}

// What the browser gets back after any spend: enough to redraw the credits button.
type Spent = { used: "free" | "paid" | "unlimited"; balance: number; free_search: number; free_tier: boolean; unlimited?: boolean };
const wallet = (s: Spent) => ({ balance: s.balance, free_search: s.free_search, free_tier: s.free_tier, unlimited: !!s.unlimited });

// spend_llm / spend_search in billing.sql: free pot first, then paid credits.
async function spend(fn: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw error;
  if (!data) throw new Http(402, "NEEDCREDITS");
  return data as Spent;
}
// Our upstream call failed, so it shouldn't cost them: put it back where it came from.
/* Every refund is a failure, so this is also where the failure gets WRITTEN
   DOWN. It did not used to be, and the consequence was bigger than it sounds:
   usage_events recorded successes only, so absence of a row meant failure
   rather than absence of a call. That is how 52 lost jobs once looked like four
   successful scoring calls, and why every average taken from the table was
   survivorship bias -- at a 4,000-token ceiling the ledger showed pro replies
   of 3,874 and 3,552, which reads as "97% of budget, holding", when those were
   simply the only calls that fit.

   Proven live on 2026-10-03: a real search logged 8 yield rows, 5 api, 4 scrape
   and 1 error, and NOT ONE llm or judge row. Scoring produced nothing and there
   was no way to tell from the data whether it had failed or never been
   attempted. One query should have answered that.

   Logging here rather than at the six call sites is deliberate: a path that
   refunds and forgets to log is exactly the bug being fixed, and there is no
   way to add one by accident if the refund itself does it. `why` is required
   for the same reason -- an untyped optional would quietly default to nothing.
   logUsage swallows its own errors, so this can never turn a refund into a
   failure. */
async function refund(user: string, s: Spent, kind: "llm" | "search", n: number, why: string, searchId?: string) {
  if (s.used === "unlimited") return;          // nothing was taken
  // p_n matters now that a call can cost more than one. free_llm counts
  // credits so it gets p_n back; free_search counts searches, and refund_free
  // returns exactly one of those however many credits the search cost.
  if (s.used === "free") await admin.rpc("refund_free", { p_user: user, p_what: kind, p_n: n });
  else await admin.rpc("add_credits", { p_user: user, p_n: n });
  // units 0 and a null cost: nothing was delivered and nothing was kept, which
  // is the same shape the source-failure rows already use.
  await logUsage([{ user_id: user, search_id: /^[0-9a-f-]{36}$/i.test(String(searchId)) ? searchId : null,
    kind: "error", source: kind, units: 0, note: `refunded ${n}: ${why}`.slice(0, 300) }]);
}
// Service role, and the .eq("user_id") below is therefore the whole check rather
// than a belt over RLS's braces. apify_runs has row-level security ON and NO
// policies at all (billing.sql:54), which is the deny: the caller's own client
// could not read this row, so ownership has to be asserted here or nowhere.
async function ownRun(user: string, id: string) {
  const { data } = await admin.from("apify_runs").select("dataset_id").eq("run_id", String(id)).eq("user_id", user).maybeSingle();
  if (!data) throw new Http(404, "run not found");
  return data.dataset_id as string;
}
/* One Google run, paid for by the caller's spend s: started, recorded as this
   user's (ownRun), or refunded if it does not start. */
async function startGoogle(user: string, s: Spent, cost: number, queries: string[], timeout: number, countryCode = "", perPage = 10) {
  try {
    const r = await apify(`/acts/${ACTOR}/runs?timeout=${timeout}`, {
      method: "POST",
      body: JSON.stringify({ queries: queries.join("\n"), countryCode, languageCode: "en",
        maxPagesPerQuery: 1, resultsPerPage: Math.min(perPage, 10), mobileResults: false }),
    }).catch(() => null);
    const run = r && r.ok ? await r.json().then((d) => d?.data).catch(() => null) : null;
    if (!run?.id) {
      await refund(user, s, "search", cost, "apify: no run started");
      throw new Http(502, "Search couldn't start. No credits were used.");
    }
    await admin.from("apify_runs").insert({ run_id: run.id, user_id: user, dataset_id: run.defaultDatasetId, source: "google" });
    return run.id as string;
  } catch (e) {
    // The Http paths above refund themselves; anything else has to put the credit back here.
    if (!(e instanceof Http)) await refund(user, s, "search", cost, `apify: ${String((e as Error)?.message || e).slice(0, 110)}`);
    throw e;
  }
}
const apify = (path: string, init: RequestInit = {}) =>
  fetch(APIFY + path, { ...init, headers: { Authorization: "Bearer " + secret("APIFY_TOKEN"), "Content-Type": "application/json" } });

async function hmacHex(key: string, msg: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const sameString = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/* ═══ Mantiks: who to contact about one posting ═══
   The app's own HR finder spends three Google queries guessing at LinkedIn
   profiles and then asks a model which of them matters. Mantiks answers the
   question directly -- it knows who at the company owns the req -- so this runs
   first and the Google path stays as the fallback for everything it misses.

   The awkward part: `best-fitting` is keyed on a MANTIKS job id, and our rows
   come from scrapers that have never heard of Mantiks. So a lookup is two
   calls: find the posting in their index (`/searches/preview`, free), then ask
   who to talk to about it (1 credit). The free half is what makes the paid half
   worth attempting rather than a gamble.

   Matching is by company WEBSITE where the app has one, because a name match on
   "Acme" finds four companies and a domain match finds one. Without a domain it
   falls back to title + name comparison, which is weaker and allowed to miss:
   a miss costs the user nothing (the credit is refunded) and drops through to
   the Google roster that was there before. */
const MANTIKS = "https://dashboard.mantiks.io/api/v2";
const mantiksHeaders = () => ({ "X-API-KEY": env("MANTIKS_API_KEY"), "Content-Type": "application/json" });
const bareDomain = (u: string) =>
  String(u || "").trim().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].toLowerCase();

/* Their validator rejects a partial body -- every field below is required, with
   no optionals -- so this builds a complete search and narrows it, rather than
   sending only what we care about. Recovered from the 400s; see CLAUDE.md §10. */
function mantiksSearch(website: string, title: string) {
  return {
    job: { locations: [], job_title_query: title.slice(0, 120),
      job_title_include: [], job_title_exclude: [],
      description_include: [], description_exclude: [], description_query: "",
      // Widest window their enum allows. A req that is open now may have been
      // posted months ago, and we are identifying a posting, not judging it.
      published_date_window_days: 360,
      volume: { gte: 1, lte: 1_000_000 }, is_reposting: false },
    company: { size: { gte: 1, lte: 1_000_000 }, sectors: [], sectors_excluded: [],
      websites: website ? [website] : [], websites_excluded: [],
      exclude_consulting_recruiting: false },
    people: { has_valid_email: false, allow_missing_people: true, persona_strategy: "best", phone: false },
  };
}

type MantiksHit = { jobId: string; domain: string };
async function mantiksFindJob(company: string, website: string, title: string): Promise<MantiksHit | null> {
  const r = await fetch(`${MANTIKS}/searches/preview`, {
    method: "POST", headers: mantiksHeaders(), body: JSON.stringify(mantiksSearch(website, title)),
    signal: AbortSignal.timeout(30000),
  }).catch(() => null);
  if (!r?.ok) return null;
  const rows = await r.json().catch(() => null) as Any[] | null;
  if (!Array.isArray(rows) || !rows.length) return null;
  // With a domain the filter already did the work and the first row is the
  // company. Without one, every row is a different employer, so the name has
  // to be checked -- loosely, because "Acme, Inc." and "Acme" are one company.
  const norm = (x: string) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const want = norm(company);
  const hit = website ? rows[0] : rows.find((x) => want && norm(x?.company?.name) === want);
  const jobId = hit?.job?.id;
  return jobId ? { jobId: String(jobId), domain: bareDomain(hit?.company?.website || website) } : null;
}

/* ── exam_refresh: exam closing dates, read once for everyone ──────────────
   An exam's dates are a fact about the exam, not about anybody applying, so
   they are read here every few days (.github/workflows/exams.yml) into
   public.exam_deadlines, and the app reads the table instead of spending each
   person's page reads on the same pages (2026-10-24). One body per call, to
   stay inside the 150s wall clock. The read pages are index.html's EXAM_SITES;
   scripts/selfcheck-routes.js asserts the two lists agree. */
const EXAM_BODIES: Record<string, string> = {
  ssc: "https://ssc.gov.in/api/general-website/portal/ssc-calendar?page=1&limit=40&contentType=ssc-calendar&key=startDate&order=ASC&isAttachment=true&isPaginationRequired=false&language=english&attributes=id,headline,examYear,content,startDate,endDate",
  upsc: "https://www.upsc.gov.in/examinations/exam-calendar",
  ibps: "https://www.ibps.in/index.php/recruitment/",
  wbpsc: "https://psc.wb.gov.in/",
  wbprb: "https://prb.wb.gov.in/recruitments",
  rrb: "https://www.rrbapply.gov.in/",
  sbi: "https://sbi.co.in/web/careers/current-openings",
  nabard: "https://www.nabard.org/careers-notices1.aspx?cid=693&id=26",
  rbi: "https://opportunities.rbi.org.in/",
  wbssc: "https://www.westbengalssc.com/",
};
async function readFollowing(url: string, render: boolean) {
  // Inside the 150s wall clock even through the browser: the page (<=50s), its two notice links in
  // parallel (<=35s each, plus one PDF), then the model (<=50s).
  const page = render ? await renderPage(url, 50) : await pageText(url);
  if (!page) return { text: "", followed: [] as string[] };
  const subs = await Promise.all(noticeLinks(page).map(async (l) => {
    const sub = (await pageText(l.href)) || (render && !l.pdf ? await renderPage(l.href, 35) : null);
    const pdf = sub ? noticeLinks(sub).find((x) => x.pdf) : null;
    return [sub, pdf ? await pageText(pdf.href) : null];
  }));
  let text = page.text.slice(0, 40_000); const followed: string[] = [];
  for (const doc of subs.flat()) if (doc && doc.text.length > 100 && !followed.includes(doc.url) && doc.url !== page.url) {
    followed.push(doc.url); text += `\n--- from ${doc.url} ---\n` + doc.text.slice(0, 40_000); }
  return { text, followed };
}
/* ── signal_refresh: the news, read once a night for everyone (2026-12-18) ──
   One feed per call (.github/workflows/signals.yml loops them), so each fits
   the function's wall clock. Articles already stored are skipped; the rest go
   to one flash call, and cleanEvents keeps only events that point at an
   article we sent. An article with no event is stored as 'none' so it is not
   asked about again; if the model fails, nothing is stored and tomorrow retries. */
async function signalRefresh(id: string) {
  if (!id) return { feeds: Object.keys(SIGNAL_FEEDS) };
  const url = (SIGNAL_FEEDS as Record<string, string>)[id]; if (!url) throw new Http(400, "unknown feed");
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTriageBot/1.0; +https://jobtriage.in)" } }).catch(() => null);
  const items = r && r.ok ? (parseRss(await r.text()) as Any[]).slice(0, 60) : [];
  if (!items.length) return { feed: id, read: 0, kept: 0, note: "feed not readable" };
  // In tens: Google News links run to ~300 characters, and sixty of them in one query string is "URI too long".
  const known = new Set<string>();
  await chunked(items.map((a) => a.url), 10, async (urls) => {
    for (const x of ok(await admin.from("signal").select("url").in("url", urls)) as Any[]) known.add(x.url);
  });
  const fresh = items.filter((a) => !known.has(a.url));
  if (!fresh.length) return { feed: id, read: items.length, fresh: 0, kept: 0 };
  const today = new Date().toISOString().slice(0, 10);
  /* Fifteen headlines a call, in parallel: flash reasons for ~330 tokens a
     headline before it answers, and sixty in one call ran out before writing
     anything (2026-12-18). A batch whose answer does not parse stores nothing. */
  const batches: Any[][] = [];
  for (let k = 0; k < fresh.length; k += 15) batches.push(fresh.slice(k, k + 15));
  const done = await Promise.all(batches.map(async (batch) => {
    const m = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST", signal: AbortSignal.timeout(110_000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret("DEEPSEEK_API_KEY") },
      body: JSON.stringify({ model: LLM_MODELS.flash, max_tokens: 12000, messages: [{ role: "user", content: extractPrompt(batch, today) }] }),
    }).catch(() => null);
    const d = m && m.ok ? await m.json().catch(() => null) : null;
    const u = d?.usage || {};
    if (d) await logUsage([{ user_id: null, kind: "llm", source: "deepseek", units: 1, tokens_in: u.prompt_tokens || 0, tokens_out: u.completion_tokens || 0,
      cost_inr: inr(((u.prompt_tokens || 0) * (DEEPSEEK_USD_PER_M[LLM_MODELS.flash]?.in || 0) + (u.completion_tokens || 0) * (DEEPSEEK_USD_PER_M[LLM_MODELS.flash]?.out || 0)) / 1e6),
      note: `signal_refresh ${id}` }]);
    const out = String(d?.choices?.[0]?.message?.content || "");
    let j: Any = null; try { j = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)); } catch { /* retried tomorrow */ }
    if (!j || !Array.isArray(j.e)) return null;
    const events = new Map((cleanEvents(j, batch) as Any[]).map((e) => [e.url, e]));
    return batch.map((a) => ({ ...(events.get(a.url) || { url: a.url, title: a.title, source: a.source, event: "none" }), published: a.published || null, feed: id }));
  }));
  const rows = done.filter(Boolean).flat() as Any[];
  if (rows.length) ok(await admin.from("signal").upsert(rows, { onConflict: "url", ignoreDuplicates: true }));
  return { feed: id, read: items.length, fresh: fresh.length, batches: batches.length, answered: done.filter(Boolean).length,
    kept: rows.filter((r) => r.event !== "none").length };
}

async function examRefresh(id: string) {
  if (!id) return { bodies: Object.keys(EXAM_BODIES) };
  const url = EXAM_BODIES[id]; if (!url) throw new Http(400, "unknown body");
  const today = new Date().toISOString().slice(0, 10);
  let read = await readFollowing(url, false), rendered = false;
  if (read.text.length < 300) { read = await readFollowing(url, true); rendered = true; }
  if (read.text.length < 300) return { body: id, read: read.text.length, rendered, kept: 0, note: "page not readable" };
  const shown = read.text.length <= 30_000 ? read.text : examWindows(read.text, 30_000);
  const r = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST", signal: AbortSignal.timeout(50_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret("DEEPSEEK_API_KEY") },
    body: JSON.stringify({ model: LLM_MODELS.flash, max_tokens: LLM_TOK_CAP, messages: [{ role: "user", content:
`This is the official text of an exam or recruitment body. Today is ${today}.
List every examination, recruitment or intake it names whose application window is open now, opens later, or closed in the last 120 days.
Return ONLY a JSON object, no preamble, no markdown fences:
{"r":[{"title":"its name as the text gives it, with the year","closes":"YYYY-MM-DD, the LAST DATE to apply, or empty","quote":"the exact words stating that date, copied character for character","closed":false,"closed_quote":""}]}
"closes" is the last date to APPLY or REGISTER -- never a notification date or an exam date. If the text does not state it, leave it empty. Never work a date out from a pattern or from memory.
"closed": true only if the text shows applying for it is over (registration closed, admit cards or call letters out, results declared); then "closed_quote" is the exact words that show it, and they must name it.

TEXT:
${shown}` }] }),
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => null) : null;
  const out = String(d?.choices?.[0]?.message?.content || "");
  let list: Any[] = [];
  try { const j = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)); list = Array.isArray(j?.r) ? j.r : []; } catch { /* no list */ }
  const u = d?.usage || {};
  await logUsage([{ user_id: null, kind: "llm", source: "deepseek", units: 1, tokens_in: u.prompt_tokens || 0, tokens_out: u.completion_tokens || 0,
    cost_inr: inr(((u.prompt_tokens || 0) * (DEEPSEEK_USD_PER_M[LLM_MODELS.flash]?.in || 0) + (u.completion_tokens || 0) * (DEEPSEEK_USD_PER_M[LLM_MODELS.flash]?.out || 0)) / 1e6),
    note: `exam_refresh ${id}` }]);
  const rows: Any[] = [];
  for (const x of list) {
    const title = String(x?.title || "").trim().slice(0, 200); if (!title) continue;
    const words = title.split(/[^A-Za-z0-9]+/);
    const base = { key: `${id}|${title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`, body: id, title, source_url: url, checked_on: today };
    if (examDateOk(read.text, x.closes, x.quote) && (examDaysTo(x.closes, today) ?? -1) >= 0) rows.push({ ...base, state: "open", closes: x.closes, quote: String(x.quote).slice(0, 300) });
    // A closed cycle named for an earlier year is history, not a verdict on this one.
    else if (x.closed && examClosedOk(read.text, x.closed_quote, words, today) && !((title.match(/\b20\d\d\b/g) || []).map(Number).every((y) => y < Number(today.slice(0, 4))) && /\b20\d\d\b/.test(title))) rows.push({ ...base, state: "closed", closes: null, quote: String(x.closed_quote).slice(0, 300) });
  }
  if (rows.length) { const { error } = await admin.from("exam_deadlines").upsert(rows, { onConflict: "key" }); if (error) throw new Error("exam_deadlines: " + error.message); }
  return { body: id, read: read.text.length, rendered, followed: read.followed.length, named: list.length, kept: rows.length };
}

/* The signed-out search's limit: ANON_PER_MIN searches a minute from one
   address, counted in usage_events (source 'anon_search'). It was kept in
   this function's memory until 2026-10-29, and in production that counted
   nothing: 25 searches in a row were all answered, because requests do not
   come back to the same running copy. The address is stored only as a salted
   hash (the salt is the service key, which never leaves the server).
   Supabase passes it as cf-connecting-ip / x-real-ip; there is no
   x-forwarded-for, which is the other half of why the first version saw every
   caller as "unknown". */
const ANON_PER_MIN = 10;
async function anonAllowed(req: Request) {
  const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret("SUPABASE_SERVICE_ROLE_KEY") + "|" + ip));
  const who = Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
  const since = new Date(Date.now() - 60_000).toISOString();
  const { count, error } = await admin.from("usage_events").select("id", { count: "exact", head: true })
    .eq("source", "anon_search").eq("note", who).gte("created_at", since);
  if (error) return true;                 // a ledger hiccup must not take the landing's search down
  if ((count || 0) >= ANON_PER_MIN) return false;
  await logUsage([{ user_id: null, kind: "api", source: "anon_search", units: 1, cost_inr: 0, note: who }]);
  return true;
}

/* One DeepSeek call, metered: spend first, refund on no answer, a truncated
   answer or any throw, a ledger row on success. The `llm` action and
   paths_dossier both go through here. */
async function llmText(user: string, prompt: string, tier: string, maxTokens: number, searchId?: Any) {
  tier = LLM_MODELS[tier] ? tier : "pro";
  const model = LLM_MODELS[tier];
  const cost = LLM_COST[tier] ?? LLM_COST.pro;
  /* Reasoning on the pro tier only, and it has to be conditional rather
     than always-on. Reasoning tokens come out of the same max_tokens
     budget as the answer, so a flash batch of twelve jobs plus high
     effort overruns LLM_TOK_CAP, finish_reason comes back "length", and
     the refund below throws the whole batch away unscored -- twelve rows
     at a time, with no ledger row to show for it because the refund
     happens before logUsage. That is what the bulk search path was
     quietly losing.

     flash is only ever asked for a score against a fixed rubric, which is
     the one job reasoning does not help with. pro answers the questions
     anybody reads, and keeps it. */
  const think = model === LLM_MODELS.pro;
  const s = await spend("spend_llm", { p_user: user, p_n: cost });
  try {
    const r = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret("DEEPSEEK_API_KEY") },
      body: JSON.stringify({
        model,
        ...(think ? { reasoning_effort: "high", thinking: { type: "enabled" } } : {}),
        max_tokens: Math.min(maxTokens || LLM_TOK_CAP, LLM_TOK_CAP),
        messages: [{ role: "user", content: prompt }],
      }),
    }).catch(() => null);
    // A truncated or non-JSON 200 rejected here, after the credit was
    // taken, and the outer handler refunds nothing -- so it fell through to
    // "Server error" having charged for nothing. Fail soft into the !text
    // branch below, which refunds.
    const d = r && r.ok ? await r.json().catch(() => null) : null;
    const text = (d?.choices?.[0]?.message?.content || "").trim();
    if (!text) {                       // their call failed, so it shouldn't cost them
      await refund(user, s, "llm", cost, `${model}: no answer`, searchId);
      throw new Http(502, "The model didn't answer. No credit was used — try again.");
    }
    // Hit the ceiling: the reply is real but cut off mid-token, so its JSON
    // will not parse and the caller keeps the batch unscored. That is the
    // same worthless outcome as no answer at all, and it used to be the
    // expensive one -- 200 OK, credit kept, nothing scored, and the only
    // trace a grabJSON throw in the browser. Refund it and say so.
    if (d?.choices?.[0]?.finish_reason === "length") {
      await refund(user, s, "llm", cost, `${model}: truncated at ${LLM_TOK_CAP} tokens`, searchId);
      throw new Http(502, `The model ran past its ${LLM_TOK_CAP}-token ceiling and the answer was cut off. No credit was used — try again, or score fewer jobs at once.`);
    }
    // DeepSeek reports cached prompt tokens separately; they're what a stable prompt start saves.
    const u = d.usage || {}, cached = u.prompt_cache_hit_tokens || 0, tin = u.prompt_tokens || 0, tout = u.completion_tokens || 0;
    // No price for a model is a gap in the table above, not a reason to fail
    // a call the user already paid a credit for: record the tokens with a
    // null ₹ so the hole is visible in the ledger instead of being filled
    // with another model's rate.
    const px = DEEPSEEK_USD_PER_M[model];
    // source stays "deepseek" so source_yield keeps one row for it rather
    // than one per tier; which model ran goes in note, which is otherwise
    // only written on error rows and is free here. A real `model` column
    // would be cleaner, but adding one means logUsage inserts a column a
    // not-yet-migrated database does not have -- and logUsage swallows its
    // own errors, so the ledger would stop recording llm calls silently.
    await logUsage([{ user_id: user, search_id: /^[0-9a-f-]{36}$/i.test(String(searchId)) ? searchId : null,
      kind: "llm", source: "deepseek", units: 1, tokens_in: tin, tokens_cached: cached, tokens_out: tout, note: model,
      cost_inr: px ? inr(((tin - cached) * px.in + cached * px.in_cached + tout * px.out) / 1e6) : null }]);
    // The model goes back to the caller so a scored row can say which one
    // produced it. Nothing could before: usage_events.note had the model,
    // public.jobs had the score, and no column joined them -- so "is pro
    // worth 4.9x flash" was unanswerable from the data we were collecting.
    return { text, model, s };
  } catch (e) {
    // Anything that throws after the credit was taken has to put it back.
    // The outer handler collapses a non-Http error into "Server error" and
    // refunds nothing, so an unexpected failure here used to be charged
    // for silently. The Http paths above refund themselves, so they are
    // deliberately left alone.
    if (!(e instanceof Http)) await refund(user, s, "llm", cost, `${model}: ${String((e as Error)?.message || e).slice(0, 120)}`, searchId);
    throw e;
  }
}
/* ── Paths to people (2026-12-14) ─────────────────────────────────────────────
   The tables are in supabase/migrations/20261214_01_paths.sql, the logic in
   src/paths.mjs (shared with the app). Every read and write here goes through
   the caller's own client (`me`), so RLS is the check; the one exception is
   orgs_for(), because organisation is shared and only the service role writes it.
   The seeker writes every message. The dossier's model call returns research
   and a channel, never text to send. */
const PATHS_MAX_IMPORT = 5000;
const PATHS_MAX_FITS = MAX_JUDGE_BATCH;     // the client judges one batch of candidates
const PATHS_NEED_DAYS = 30;                 // a need not seen in a month is stale
const PATHS_CHANNELS = ["email", "linkedin", "phone", "in_person"];
const PATHS_OUTCOMES = ["replied", "no_reply", "not_now"];

// A stable id for one of the seeker's contacts, so a re-import updates instead of duplicating.
async function keyUuid(s: string) {
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
// PostgREST pages at 1000 rows; read them all.
async function allRows(q: () => Any): Promise<Any[]> {
  const out: Any[] = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await q().range(i, i + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}
async function chunked<T>(xs: T[], n: number, fn: (part: T[]) => Promise<unknown>) {
  for (let i = 0; i < xs.length; i += n) await fn(xs.slice(i, i + n));
}
const ok = <T>(r: { data: T; error: unknown }) => { if (r.error) throw r.error; return r.data; };
// The seeker's own person row: id = their auth uid, so a path starts at `user`.
async function ensureSelf(me: Any, user: string) {
  ok(await me.from("person").upsert({ id: user, seeker_id: user, name: "me", handles: { key: "self" } },
    { onConflict: "id", ignoreDuplicates: true }));
}
async function pathGraph(me: Any, user: string, needIds?: string[]) {
  const since = new Date(Date.now() - PATHS_NEED_DAYS * 864e5).toISOString();
  const links = await allRows(() => me.from("link").select("id,from_person,to_person,kind,strength,last_contact").eq("seeker_id", user).order("id"));
  const affiliations = await allRows(() => me.from("affiliation").select("person_id,org_id").order("person_id").order("org_id"));
  const needs = needIds
    ? ok(await me.from("need").select("id,org_id,owner_person_id").in("id", needIds)) as Any[]
    : await allRows(() => me.from("need").select("id,org_id,owner_person_id").gte("seen_at", since).order("id"));
  return { links, affiliations, needs, paths: (findPaths as Any)({ seekerPersonId: user, links, affiliations, needs }) as Any[] };
}
// Leads as the app shows them: company facts, each hop's person, the open task
// and whom it is to, and every message already written on this lead.
async function hydrateLeads(me: Any, user: string, leads: Any[]) {
  if (!leads.length) return [];
  const ids = leads.map((l) => l.id);
  const needs = ok(await me.from("need").select("id,org_id,owner_person_id,signal,source_url").in("id", leads.map((l) => l.need_id))) as Any[];
  const orgs = ok(await me.from("organisation").select("id,company_key,kind").in("id", needs.map((n) => n.org_id))) as Any[];
  const stats = ok(await me.from("company_stats").select("company_key,name,open_roles,new_7d,new_30d,days_open,titles,cities")
    .in("company_key", orgs.map((o) => o.company_key))) as Any[];
  const named = new Map((ok(await me.from("signal_company").select("company_key,company").in("company_key", orgs.map((o) => o.company_key))) as Any[]).map((c) => [c.company_key, c.company]));
  const steps = ok(await me.from("path_step").select("lead_id,position,link_id,state").in("lead_id", ids).order("position")) as Any[];
  const linkIds = [...new Set(steps.map((s) => s.link_id).filter(Boolean))];
  const links = linkIds.length ? ok(await me.from("link").select("id,from_person,to_person,kind,strength,last_contact").in("id", linkIds)) as Any[] : [];
  const tasks = ok(await me.from("task").select("id,lead_id,position,kind,channel,status").in("lead_id", ids)) as Any[];
  const msgs = tasks.length ? ok(await me.from("message").select("id,task_id,to_person_id,channel,body,sent_at,replied")
    .in("task_id", tasks.map((t) => t.id)).order("sent_at")) as Any[] : [];
  const personIds = [...new Set([...links.flatMap((l) => [l.from_person, l.to_person]), ...needs.map((n) => n.owner_person_id)].filter(Boolean))];
  const people = personIds.length ? ok(await me.from("person").select("id,name,handles").in("id", personIds)) as Any[] : [];
  const by = (xs: Any[], k: string) => new Map(xs.map((x) => [x[k], x]));
  const needBy = by(needs, "id"), orgBy = by(orgs, "id"), statBy = by(stats, "company_key"), linkBy = by(links, "id"), personBy = by(people, "id");
  const who = (id: string | null) => {
    const p = id && personBy.get(id);
    return p ? { id: p.id, name: p.name, title: p.handles?.title || "", emails: p.handles?.emails || [], linkedin: p.handles?.linkedin || "" } : null;
  };
  return leads.map((l) => {
    const n = needBy.get(l.need_id) || {}, o = orgBy.get(n.org_id) || {}, st = statBy.get(o.company_key) || null;
    let cur = user;
    const path = steps.filter((s) => s.lead_id === l.id).map((s) => {
      const k = s.link_id && linkBy.get(s.link_id);
      if (k) cur = k.from_person === cur ? k.to_person : k.from_person;
      return { position: s.position, state: s.state, link_id: s.link_id, person: who(k ? cur : n.owner_person_id) };
    });
    const ts = tasks.filter((t) => t.lead_id === l.id), t = ts.find((x) => x.status !== "done") || null;
    const to = t ? (t.kind === "intro_ask" ? path[t.position - 1] : path[t.position])?.person ?? null : null;
    return { id: l.id, need_id: l.need_id, fit: l.fit, path_strength: l.path_strength, cold: l.cold, research: l.research || null,
      org_id: n.org_id || null, company_key: o.company_key || "",
      company: st?.name || named.get(o.company_key) || o.company_key || "", agency: o.kind === "agency", signal: n.signal || "", source_url: n.source_url || "", stats: st,
      steps: path, task: t && { ...t, to }, messages: msgs.filter((m) => ts.some((x) => x.id === m.task_id)) };
  });
}
async function listLeads(me: Any, user: string) {
  // The latest search's ten. Older leads keep their research and messages; a search that finds them again brings them back.
  const leads = await allRows(() => me.from("lead").select("id,need_id,fit,path_strength,cold,research,found_at").eq("seeker_id", user).order("id"));
  const last = leads.reduce((m: string, l: Any) => (l.found_at > m ? l.found_at : m), "");
  return hydrateLeads(me, user, rankLeads(leads.filter((l: Any) => l.found_at === last), 10));
}
// After the steps of a lead change: its strength, whether it is cold, its next task.
async function settleLead(me: Any, leadId: string) {
  const steps = ok(await me.from("path_step").select("position,link_id,state").eq("lead_id", leadId).order("position")) as Any[];
  const linkIds = steps.map((s) => s.link_id).filter(Boolean);
  const links = new Map((linkIds.length ? ok(await me.from("link").select("id,kind,strength,last_contact").in("id", linkIds)) as Any[] : []).map((l) => [l.id, l]));
  const strength = steps.reduce((x, s) => x * (links.has(s.link_id) ? linkStrength({ ...links.get(s.link_id), state: s.state }) : PATHS_FLOOR), 1);
  ok(await me.from("lead").update({ path_strength: strength, cold: steps.some((s) => !s.link_id) }).eq("id", leadId));
  const open = ok(await me.from("task").select("id").eq("lead_id", leadId).neq("status", "done").limit(1)) as Any[];
  const nt = nextTask(steps);
  if (!open.length && nt) ok(await me.from("task").insert({ lead_id: leadId, position: nt.stepIndex, kind: nt.kind, channel: nt.channelHint }));
}

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
    /* The service key is not a person: it may run the shared exam refresh and
       nothing else. Read off the token's role claim, not compared as a string:
       the key the function is given is not the legacy JWT the crawl holds
       (2026-10-24). Safe because the gateway verifies every JWT's signature
       before this runs (verify_jwt, on by default; there is no config.toml
       turning it off) -- a user's token says "authenticated" and cannot be
       re-signed. */
    const role = (() => { try { const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(p + "=".repeat((4 - p.length % 4) % 4))).role; } catch { return ""; } })();
    if (token && (role === "service_role" || token === secret("SUPABASE_SERVICE_ROLE_KEY"))) {
      const sb = await req.json().catch(() => ({}));
      if (sb.action === "exam_refresh") return json(await examRefresh(String(sb.body || "")));
      if (sb.action === "signal_refresh") return json(await signalRefresh(String(sb.feed || "")));
      throw new Http(403, "the service key runs exam_refresh and signal_refresh only");
    }
    const b = await req.json().catch(() => ({}));
    const { data: auth } = await admin.auth.getUser(token);
    const user = auth?.user?.id ?? "";
    /* Signed out, the one thing open is index_search (2026-10-28): the landing
       page shows real jobs before asking for an account. It reads job_index --
       public postings -- touches no person's rows and spends nothing. Every
       other action still needs a user, and nothing below is reached without one. */
    if (!user && b.action !== "index_search") throw new Http(401, "sign in first");
    if (!user && !(await anonAllowed(req)))
      throw new Http(429, "That is a lot of searches in a minute. Try again shortly, or make your free account.");
    // The same token, now as a client the database will police. See the note by
    // `admin` above for which queries are allowed to use which.
    const me = asCaller(token);
    switch (b.action) {
      case "packs":
        return json({ packs: PACKS, costs: { ...COST, llmPro: LLM_COST.pro, llmFlash: LLM_COST.flash } });

      // One board search, charged once: the free job APIs and the site scrapers,
      // then a Google run over the track's specialist boards. If the APIs bring
      // back nothing, the Google run also covers the big portals (`fallback`),
      // so a search never silently shrinks to niche boards alone. That fallback
      // exists for JSearch being down, which it has been before and will be
      // again whenever its monthly quota runs out mid-month.
      // The run id is polled by the browser via apify_status/items.
      case "board_search": {
        const lines = (v: unknown) => String(v || "").split("\n").map((q) => q.trim()).filter(Boolean);
        const list = (v: unknown, n: number) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).slice(0, n);
        const titles = list(b.titles, MAX_TITLES);
        if (!titles.length) throw new Http(400, "no titles");
        const where = String(b.where || ""), country = String(b.country || "");
        // Days since this user last searched this track (the app sends it); first search = 30.
        // Never narrower than MIN_WINDOW_DAYS: each site is capped at SCRAPE_ROWS
        // anyway, so a 1-day window saved almost nothing and returned almost
        // nothing for niche roles. Jobs already in the list are dropped as seen.
        const since = Math.min(Math.max(Math.ceil(Number(b.since_days) || 30), MIN_WINDOW_DAYS), 30);
        const ctx: Ctx = { titles, skills: list(b.skills, 6), since, mode: String(b.mode || ""),
          // cc lands in the HOST of the Indeed search URL, so it is shape-checked
          // here rather than trusted: anything but two letters would let a caller
          // choose the origin a paid scraper run fetches.
          city: /^remote$/i.test(where) ? "" : where.split(",")[0].trim(), cc: countryCode(country) };
        const s = await spend("spend_search", { p_user: user, p_n: COST.boardSearch, p_board: true });
        try {
          const searchId = crypto.randomUUID();
          const free = s.used === "free";

          const [{ jobs, errors, requests }, { scrapers, errors: scrapeErrors }] = await Promise.all([
            searchAll(titles, where, country, since, req),
            startScrapers(user, ctx, free ? FREE_SCRAPERS : undefined),
          ]);
          errors.push(...scrapeErrors);
          if (errors.length) console.error("sources:", errors);
          // A source that failed leaves NO other trace in the ledger: its cost row
          // is only written on success, so silence and "never ran" looked identical.
          // 5 searches ran JSearch and it logged nothing at all, because every call
          // threw. One zero-unit row per failure makes that readable in SQL --
          // it is how both that and naukri's "$0.40 minimum" were finally found,
          // and it is the only thing that will show either of them breaking again.
          await logUsage(errors.slice(0, 20).map((e) => ({
            user_id: user, search_id: searchId, kind: "error",
            source: e.split(":")[0].trim().slice(0, 40), units: 0, note: e.slice(0, 300),
          })));
          // Scraper rows are logged when their results are fetched (apify_items), since only then is the count known.
          await logUsage(Object.entries(requests).map(([source, units]) =>
            ({ user_id: user, search_id: searchId, kind: "api", source, units, cost_inr: inr(units * (PRICE_USD[source] || 0)) })));

          // Free searches skip the Google run entirely (specialist boards and fallback): it costs per query.
          // A free search used to skip this run, which is the only thing that reaches a niche's own
          // registries. It now runs them (capped, no portal fallback): about 6 queries, ~INR 2.
          const queries = free ? lines(b.queries).slice(0, FREE_REGISTRY_QUERIES)
            : [...(jobs.length ? [] : lines(b.fallback)), ...lines(b.queries).slice(0, MAX_REGISTRY_QUERIES)].slice(0, MAX_QUERIES);
          const run = queries.length
            ? await apify(`/acts/${ACTOR}/runs?timeout=660`, {
                method: "POST",
                body: JSON.stringify({ queries: queries.join("\n"), countryCode: String(b.country || "").toLowerCase(), languageCode: "en", maxPagesPerQuery: 1, resultsPerPage: 10, mobileResults: false }),
              }).then((r) => (r.ok ? r.json() : null)).then((d) => d?.data || null).catch(() => null)
            : null;
          // Nothing came back from anywhere: they got nothing, so they pay nothing.
          if (!jobs.length && !run?.id && !scrapers.length) {
            await refund(user, s, "search", COST.boardSearch, `every source empty: ${errors[0] || "no rows anywhere"}`, searchId);
            throw new Http(502, `Job search is down right now${errors[0] ? ` (${errors[0]})` : ""}. No credits were used — try again shortly.`);
          }
          if (run?.id) {
            await admin.from("apify_runs").insert({ run_id: run.id, user_id: user, dataset_id: run.defaultDatasetId, source: "google" });
            await logUsage([{ user_id: user, search_id: searchId, kind: "api", source: "google", units: queries.length, cost_inr: inr(queries.length * PRICE_USD.google) }]);
          }
          // Into the shared corpus on the way out. Before the caller scores and
          // cuts them, so the corpus keeps what was wrong for THIS person.
          await depositIndex(jobs);
          return json({ jobs, runId: run?.id || null, queries, scrapers, searchId, since, free, sourceErrors: errors, ...wallet(s) });
        } catch (e) {
          // Anything that throws after the credit was taken has to put it back.
          // The outer handler collapses a non-Http error into "Server error" and
          // refunds nothing, so an unexpected failure here used to be charged
          // for silently. The Http paths above refund themselves, so they are
          // deliberately left alone.
          // searchId is declared inside the try, so it is not in scope here; the row
          // still lands, just without the search it belonged to.
          if (!(e instanceof Http)) await refund(user, s, "search", COST.boardSearch, String((e as Error)?.message || e).slice(0, 120));
          throw e;
        }
      }

      // The app's per-source yield for one search: found, new, scored 50+, and
      // 50+ that no other source had. Analytics only, so it's taken as reported.
      case "search_report": {
        const sid = String(b.search_id || "");
        if (!/^[0-9a-f-]{36}$/i.test(sid)) throw new Http(400, "bad search id");
        // These numbers feed source_yield.inr_per_exclusive_50, which is the
        // table SCRAPERS[].modes is meant to be edited from -- so a report has
        // to come from a real search of this caller's. This was the one mutating
        // action that spent nothing and proved nothing: any uuid and any figures
        // were accepted, 30 rows at a time, unmetered and unbounded.
        // Both reads below stay on the service role on purpose. usage_events is
        // revoked from `authenticated` outright (billing.sql:245) -- the ledger
        // is not something the browser is allowed to read at all -- so the
        // caller's own client would get nothing back and this check would pass
        // for everyone. The .eq("user_id") is the scoping.
        const { data: own } = await admin.from("usage_events")
          .select("created_at").eq("search_id", sid).eq("user_id", user)
          .order("created_at", { ascending: true }).limit(1).maybeSingle();
        if (!own) throw new Http(404, "unknown search");
        if (Date.now() - new Date(own.created_at as string).getTime() > REPORT_WINDOW_MS)
          throw new Http(409, "search too old to report");
        // One report per search: a retry must not double the row count. This one
        // is deliberately NOT scoped to the caller -- it asks whether the search
        // has been reported by anybody, and scoping it would reintroduce the
        // double-count it exists to stop.
        const { count: already } = await admin.from("usage_events")
          .select("id", { count: "exact", head: true }).eq("search_id", sid).eq("kind", "yield");
        if (already) throw new Http(409, "already reported");
        const n = (v: unknown) => Math.min(Math.max(Math.round(Number(v) || 0), 0), 100000);
        const known = new Set([...Object.keys(PRICE_USD)]);
        await logUsage(Object.entries(b.sources || {}).filter(([k]) => known.has(k)).slice(0, 30).map(([source, v]: [string, Any]) => ({
          user_id: user, search_id: sid, kind: "yield", source,
          found: n(v.found), unique_new: n(v.unique_new), kept_50: n(v.kept_50), exclusive_50: n(v.exclusive_50),
        })));
        return json({ ok: true });
      }

      case "llm": {
        const prompt = String(b.prompt || "");
        if (!prompt || prompt.length > 200_000) throw new Http(400, "bad prompt");
        const { text, model, s } = await llmText(user, prompt, String(b.tier || "pro"), Number(b.max_tokens), b.search_id);
        return json({ text, model, ...wallet(s) });
      }

      // One job judged by TypeSafe's System One (Jev): confidence (how much of
      // the posting is actually visible), the two fit scores, and the ten flag
      // codes, each as its own yes/no. This replaces the `c`, `f`, `s` and `re`
      // fields DeepSeek used to return inside the scoring JSON. Metered like an
      // LLM call: one credit, refunded if Jev fails, payload capped against abuse.
      case "judge": {
        const posting = (b.posting || {}) as Record<string, unknown>;
        if (!posting.title && !posting.description) throw new Http(400, "no posting");
        if (JSON.stringify({ posting, candidate: b.candidate || {} }).length > 20000) throw new Http(400, "posting too large");
        const s = await spend("spend_llm", { p_user: user, p_n: COST.llm });
        try {
          const out = await judge(posting, b.candidate || {});
          /* Every other spend in this function writes a ledger row; this one
             did not, so TypeSafe was the one vendor we paid with no record of
             what for. `note` carries the model the call actually ran on --
             the same trick as the DeepSeek rows, and the only way to find out
             what "jev-latest" resolved to before pinning it.

             No cost_inr: this is billed per judgment on a plan, not per token
             at a list price we could multiply out, and a made-up number in a
             column named cost is worse than an empty one. */
          await logUsage([{
            user_id: user, search_id: b.search_id ?? null,
            kind: "llm", source: "typesafe", units: 1,
            tokens_in: out.usage?.input_tokens ?? null,
            tokens_out: out.usage?.output_tokens ?? null,
            note: out.model,
          }]);
          return json(out);
        } catch (e) {
          /* Everything inside this try runs after the credit was taken and none
             of it delivers a judgment, so every failure refunds. This used to
             skip the refund for an Http thrown from inside judge() while still
             telling the user no credit had been used. */
          await refund(user, s, "llm", COST.llm, `jev: ${String((e as Error)?.message || e).slice(0, 120)}`, b.search_id);
          throw new Http(502, "Judgment call failed. No credit was used.");
        }
      }

      /* The same judgment, for many postings in one round trip. What batches is
         the round trip and the meter, not the state: each posting still gets its
         own Jev call (see MAX_JUDGE_BATCH). One credit for the batch -- the same
         credit an `llm` call scoring twelve jobs costs -- which is what makes
         judging a whole search affordable rather than 300 separate charges.

         A partial batch keeps the credit and returns per-posting results: the
         caller got answers for the rows that worked, and a row that failed comes
         back as {ok:false} rather than vanishing. Only a batch where every
         judgment failed is an upstream fault, and that one refunds. */
      case "judge_batch": {
        const postings = Array.isArray(b.postings) ? b.postings as Record<string, unknown>[] : [];
        if (!postings.length) throw new Http(400, "no postings");
        if (postings.length > MAX_JUDGE_BATCH) throw new Http(400, `at most ${MAX_JUDGE_BATCH} postings per batch`);
        const candidate = b.candidate || {};
        /* One posting the person said they would apply to today, compared
           against every row in the batch. Sent once per batch, not per posting,
           because it is the same text for all fifty -- and counted against the
           same character budget, since it rides the same requests. */
        const exemplar = typeof b.exemplar === "string" ? b.exemplar.slice(0, JUDGE_EXEMPLAR_CAP) : "";
        if (JSON.stringify({ postings, candidate, exemplar }).length > JUDGE_BATCH_CHARS) throw new Http(400, "batch too large");
        const s = await spend("spend_llm", { p_user: user, p_n: COST.llm });
        try {
          const out = await mapLimit(postings, JUDGE_FANOUT, async (p) => {
            if (!p || (!p.title && !p.description)) return { ok: false, error: "no posting" };
            try {
              return { ok: true, ...(await judge(p, candidate, exemplar)) };
            } catch (e) {
              // One posting Jev could not answer does not fail the other 49.
              return { ok: false, error: String((e as Error)?.message ?? e) };
            }
          });
          const done = out.filter((r) => r.ok) as Array<
            { model?: string; usage?: { input_tokens?: number; output_tokens?: number } }
          >;
          if (!done.length) {
            await refund(user, s, "llm", COST.llm, `jev batch: all ${out.length} posting(s) failed`, b.search_id);
            throw new Http(502, "Judgment call failed. No credit was used.");
          }
          // units is how many postings were judged, so the ledger shows what one
          // credit actually bought; the DeepSeek rows mean the same thing by 1.
          const sum = (pick: (u: { input_tokens?: number; output_tokens?: number }) => number | undefined) =>
            done.reduce((n, r) => n + (pick(r.usage ?? {}) ?? 0), 0);
          await logUsage([{
            user_id: user, search_id: /^[0-9a-f-]{36}$/i.test(String(b.search_id)) ? b.search_id : null,
            kind: "llm", source: "typesafe", units: done.length,
            tokens_in: sum((u) => u.input_tokens), tokens_out: sum((u) => u.output_tokens),
            note: done[0].model,
          }]);
          return json({ judgments: out, ...wallet(s) });
        } catch (e) {
          if (!(e instanceof Http)) await refund(user, s, "llm", COST.llm, `jev batch: ${String((e as Error)?.message || e).slice(0, 120)}`, b.search_id);
          throw e;
        }
      }

      /* One contact for one posting. Charged what the Google HR lookup charges,
         so nothing the user sees changes -- and refunded whenever Mantiks has
         nothing, because the app then pays for the Google path instead and
         must not be billed twice for one question. */
      case "mantiks_contact": {
        const company = String(b.company || "").trim().slice(0, 120);
        const website = bareDomain(String(b.website || ""));
        const title = String(b.title || "").trim();
        if (!company && !website) throw new Http(400, "no company");
        if (!env("MANTIKS_API_KEY")) throw new Http(503, "MANTIKS_OFF");
        const s = await spend("spend_search", { p_user: user, p_n: CONTACT_COST, p_board: false });
        try {
          const hit = await mantiksFindJob(company, website, title);
          // Not an error: their index simply does not carry this employer. The
          // caller reads 404 as "fall through to Google", so it must stay cheap
          // and quiet rather than surfacing as a failure to the user.
          if (!hit) { await refund(user, s, "search", CONTACT_COST, "mantiks: posting not found"); throw new Http(404, "MANTIKS_MISS"); }
          const r = await fetch(`${MANTIKS}/jobs/${encodeURIComponent(hit.jobId)}/best-fitting`, {
            headers: mantiksHeaders(), signal: AbortSignal.timeout(30000),
          }).catch(() => null);
          const d = r?.ok ? await r.json().catch(() => null) : null;
          const p = d?.found ? d.people : null;
          if (!p?.full_name) { await refund(user, s, "search", CONTACT_COST, "mantiks: no contact on the posting"); throw new Http(404, "MANTIKS_MISS"); }
          /* units is 1 because that is what Mantiks charged: their credit is
             spent on a hit and not on a miss, which is the same rule this
             action bills the user by. No cost_inr -- a lead credit is bought on
             a plan, not at a per-call list price, and an invented number in a
             column named cost is worse than an empty one (see the typesafe rows). */
          await logUsage([{ user_id: user, search_id: null, kind: "api", source: "mantiks", units: 1, cost_inr: null,
            note: hit.jobId }]);
          return json({ person: {
            name: String(p.full_name).slice(0, 120),
            role: String(p.job_title || "").slice(0, 140),
            linkedin: String(p.linkedin || ""),
            // Their wording, carried through as the reason this person and not
            // another. It comes back in the vendor's own language, which is not
            // always English -- the app shows it as supporting text, never as
            // something it parses.
            why: String(p.explanation || "").slice(0, 400),
          }, domain: hit.domain, ...wallet(s) });
        } catch (e) {
          if (!(e instanceof Http)) await refund(user, s, "search", CONTACT_COST, `mantiks: ${String((e as Error)?.message || e).slice(0, 110)}`);
          throw e;
        }
      }

      /* The shared corpus, searched. FREE, and that is the point rather than a
         concession: these rows were acquired once and are served to everyone,
         so there is no vendor call to meter. A board_search spends 25 credits
         to buy 30 rows for one person; this reads 353,604 that are already
         paid for.
         It is deliberately NOT a replacement for board_search. The corpus lags
         -- Naukri's city sitemaps are about a week behind, and only its
         latest-jd feed is same-day -- so the paid path still exists for the
         freshest rows and for sources with no free index. This is the cheap
         first look that should happen before anyone spends anything. */
      /* A new direction gets jobs before anyone has searched for it.

         The corpus grows towards a kind of work only after somebody asks for
         it, so the first person in a new field found the free index empty --
         a filmmaker on 2026-10-13 had nothing to see. The app calls this once
         per direction, the first time that direction is in use: the free API
         sources, ONE scraper (Naukri in India, else Indeed at half rows) and
         the capped Google run over the direction's specialist boards,
         deposited into the shared corpus like any search, and returned in
         board_search's shape so the app runs it through the same path.

         Free to the person -- no search credit. What bounds our cost instead:
         once per (person, direction), and at most FILL_PER_DAY a day per
         person, both read back from usage_events where every fill is logged.
         About INR 3-5 each at today's prices. */
      case "direction_fill": {
        const key = String(b.track_key || "").trim().slice(0, 80);
        const list = (v: unknown, n: number) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).slice(0, n);
        const titles = list(b.titles, MAX_TITLES);
        if (!key || !titles.length) throw new Http(400, "a direction and its titles");
        const { data: prior } = await admin.from("usage_events").select("note,created_at")
          .eq("user_id", user).eq("kind", "api").eq("source", "fill").limit(200);
        const today = new Date().toISOString().slice(0, 10);
        if ((prior || []).some((r) => r.note === key)) return json({ skipped: "already filled", jobs: [], scrapers: [] });
        if ((prior || []).filter((r) => String(r.created_at).slice(0, 10) === today).length >= FILL_PER_DAY)
          return json({ skipped: "daily limit", jobs: [], scrapers: [] });
        const where = String(b.where || ""), country = String(b.country || "");
        const ctx: Ctx = { titles, skills: list(b.skills, 6), since: 30, mode: String(b.mode || ""),
          city: /^remote$/i.test(where) ? "" : where.split(",")[0].trim(), cc: countryCode(country) };
        const searchId = crypto.randomUUID();
        // Logged first, so two taps cannot both get through the check above.
        await logUsage([{ user_id: user, search_id: searchId, kind: "api", source: "fill", units: 0, cost_inr: 0, note: key }]);
        const india = ctx.cc === "in";
        const [{ jobs, errors, requests }, { scrapers, errors: scrapeErrors }] = await Promise.all([
          searchAll(titles, where, country, 30, req),
          startScrapers(user, ctx, [india ? "naukri" : "indeed"], india ? SCRAPE_ROWS : Math.ceil(SCRAPE_ROWS / 2)),
        ]);
        errors.push(...scrapeErrors);
        await logUsage(errors.slice(0, 20).map((e) => ({ user_id: user, search_id: searchId, kind: "error",
          source: e.split(":")[0].trim().slice(0, 40), units: 0, note: e.slice(0, 300) })));
        await logUsage(Object.entries(requests).map(([source, units]) =>
          ({ user_id: user, search_id: searchId, kind: "api", source, units, cost_inr: inr(units * (PRICE_USD[source] || 0)) })));
        /* The direction's own specialist boards, through the same capped Google
           run a free search makes. For a niche direction this is where the jobs
           are: on 2026-10-15 a festival-programming fill in Kolkata got 2
           postings from Naukri, neither a match. About INR 2. */
        const queries = String(b.queries || "").split("\n").map((q) => q.trim()).filter(Boolean).slice(0, FREE_REGISTRY_QUERIES);
        const run = queries.length
          ? await apify(`/acts/${ACTOR}/runs?timeout=660`, {
              method: "POST",
              body: JSON.stringify({ queries: queries.join("\n"), countryCode: country.toLowerCase(), languageCode: "en", maxPagesPerQuery: 1, resultsPerPage: 10, mobileResults: false }),
            }).then((r) => (r.ok ? r.json() : null)).then((d) => d?.data || null).catch(() => null)
          : null;
        if (run?.id) {
          await admin.from("apify_runs").insert({ run_id: run.id, user_id: user, dataset_id: run.defaultDatasetId, source: "google" });
          await logUsage([{ user_id: user, search_id: searchId, kind: "api", source: "google", units: queries.length, cost_inr: inr(queries.length * PRICE_USD.google) }]);
        }
        await depositIndex(jobs);
        return json({ jobs, runId: run?.id || null, queries: run?.id ? queries : [], scrapers, searchId, since: 30, free: true, fill: true, sourceErrors: errors });
      }

      /* What a company is doing now, from what it publishes itself.

         For the Companies tab: the person is about to approach this place,
         and a message that mentions last week's new programme is not a cold
         message. Reads only public, free sources, and only what is allowed
         to be read: the company's own site (to find its accounts, careers
         page and feed), Google News' public feed for its name, its blog feed,
         its YouTube channel feed and a public Telegram channel's web view.
         LinkedIn, X and Facebook are deliberately absent -- see the Companies
         notes in index.html.

         No model call and no credit here: it returns trimmed text, and the
         app's own AI call (charged as usual) reads it. Bounded by PULSE_PER_DAY
         per person, logged in usage_events like everything else. */
      case "company_pulse": {
        const company = String(b.company || "").trim().slice(0, 120);
        if (!company) throw new Http(400, "a company name");
        const today = new Date().toISOString().slice(0, 10);
        const { count } = await admin.from("usage_events").select("id", { count: "exact", head: true })
          .eq("user_id", user).eq("source", "pulse").gte("created_at", today);
        if ((count || 0) >= PULSE_PER_DAY) throw new Http(429, `That is ${PULSE_PER_DAY} company checks today — more tomorrow.`);
        await logUsage([{ user_id: user, kind: "api", source: "pulse", units: 1, cost_inr: 0, note: company.slice(0, 80) }]);

        const site = safeSite(String(b.site || ""));
        const out: Any = { company, site: site || null, verified: false, socials: {}, news: [], blog: [], youtube: [], telegram: [], careers: null, about: null };
        const words = company.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
          .filter((w) => w.length > 2 && !/^(pvt|ltd|limited|private|the|and|inc|llp|india|foundation|trust|society)$/.test(w));

        if (site) {
          const home = await fetchText(site, 400_000);
          if (home) {
            const h = home.text;
            const title = textOf((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || "");
            const desc = attr(h, /<meta[^>]+name=["']description["'][^>]*>/i, "content") || attr(h, /<meta[^>]+property=["']og:description["'][^>]*>/i, "content");
            const ogName = attr(h, /<meta[^>]+property=["']og:site_name["'][^>]*>/i, "content");
            const hay = `${title} ${ogName} ${home.url}`.toLowerCase();
            out.verified = words.length > 0 && words.some((w) => hay.includes(w));
            out.about = textOf(`${title}. ${desc}`).slice(0, 400);
            const links = [...h.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => { try { return new URL(m[1], home.url).href; } catch { return ""; } }).filter(Boolean);
            const pickL = (re: RegExp) => links.find((u) => re.test(u)) || null;
            out.socials = {
              instagram: pickL(/^https?:\/\/(www\.)?instagram\.com\/(?!p\/|reel\/|explore\/)[A-Za-z0-9_.]+\/?$/i),
              linkedin: pickL(/^https?:\/\/([a-z]+\.)?linkedin\.com\/(company|school)\/[^/?]+/i),
              facebook: pickL(/^https?:\/\/(www\.|m\.)?facebook\.com\/(?!sharer|share|dialog)[^/?]+\/?$/i),
              youtube: pickL(/^https?:\/\/(www\.)?youtube\.com\/(channel\/UC|@|c\/|user\/)[^?]+/i),
              x: pickL(/^https?:\/\/(www\.)?(twitter|x)\.com\/(?!intent|share|home)[A-Za-z0-9_]+\/?$/i),
              telegram: pickL(/^https?:\/\/(t\.me|telegram\.me)\/[A-Za-z0-9_]{4,}\/?$/i),
            };
            const host = new URL(home.url).hostname;
            const careers = links.find((u) => { try { const x = new URL(u); return x.hostname.endsWith(host.replace(/^www\./, "")) && /career|jobs?\b|join|work-with|vacanc|opportunit|we-are-hiring/i.test(x.pathname); } catch { return false; } });
            if (careers) { const c = await fetchText(careers, 300_000); if (c) out.careers = { url: careers, text: textOf(c.text).slice(0, 1500) }; }
            const feedHref = attr(h, /<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/i, "href");
            if (feedHref) { try { out.blog = feedItems((await fetchText(new URL(feedHref, home.url).href, 300_000))?.text || "", 5); } catch { /* none */ } }
          }
        }
        // News: Google News' public feed for the exact name, last 60 days, Indian edition.
        const q = encodeURIComponent(`"${company}" when:60d`);
        out.news = feedItems((await fetchText(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, 300_000))?.text || "", 8);
        // YouTube: a channel's public feed needs its id, which its page carries.
        if (out.socials.youtube) {
          let id = (/channel\/(UC[\w-]{20,})/.exec(out.socials.youtube) || [])[1];
          if (!id) id = (/"(?:channelId|externalId)":"(UC[\w-]{20,})"/.exec((await fetchText(out.socials.youtube, 600_000))?.text || "") || [])[1];
          if (id) out.youtube = feedItems((await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, 200_000))?.text || "", 5);
        }
        // Telegram: a public channel's web view, newest last.
        if (out.socials.telegram) {
          const name = out.socials.telegram.replace(/\/+$/, "").split("/").pop();
          const t = (await fetchText(`https://t.me/s/${name}`, 400_000))?.text || "";
          const texts = [...t.matchAll(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/g)].map((m) => textOf(m[1]).slice(0, 300));
          const dates = [...t.matchAll(/<time[^>]+datetime="([^"]+)"/g)].map((m) => m[1].slice(0, 10));
          out.telegram = texts.slice(-6).map((text, k) => ({ title: text, date: dates.slice(-6)[k] || "" })).reverse();
        }
        return json(out);
      }

      case "index_search": {
        const titles = (Array.isArray(b.titles) ? b.titles : [])
          .map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, MAX_TITLES);
        if (!titles.length) throw new Http(400, "no titles");
        // Signed out: the last 30 days only, which is all the landing asks for.
        const days = Math.min(Math.max(Math.ceil(Number(b.since_days) || 30), 1), user ? 365 : 30);
        const limit = Math.min(Math.max(Math.ceil(Number(b.limit) || 60), 1), 200);
        const { data, error } = await admin.rpc("search_index",
          { p_titles: titles, p_days: days, p_limit: limit });
        if (error) throw new Http(502, "The index is not answering right now.");
        /* Shaped like every other source so the app treats it alike. There is
           no url column in job_index -- job_key IS 'u:' + the url -- so it is
           rebuilt here, the same way schema.sql documents. */
        const jobs = (data || []).map((r: Any): Job => ({
          title: r.title || "",
          company: r.company || "",
          url: String(r.job_key || "").replace(/^u:/, ""),
          location: r.location || "",
          /* The real description, which this used to throw away. The comment
             here was about THIN rows -- those genuinely carry none, and come
             back null -- but the code applied `""` to every row, including the
             ~30,000 `full` ones holding 2-4 KB of text. So the free index path
             read a description out of job_index and discarded it, and almost
             everything it returned arrived flagged `thin` and scored at low
             confidence off title and company alone. Measured on the first
             external profile, 2026-10-05: 16 of 16 rows full in the corpus,
             13 delivered empty. Fixed 2026-10-06, both halves -- search_index
             did not return the column at all until then.
             Still `cut` rather than raw: it is surrogate-safe, and a lone high
             surrogate in a JSON body is what took a 500-row batch down on
             2026-10-04. Thin rows keep an empty string, which is what the
             app's own `thin` handling expects to see. */
          description: cut(String(r.description || ""), INDEX_DESC_CAP),
          posted: r.posted || "",
          publisher: r.source || "index",
          origin: "index",
        })).filter((j: Job) => j.title && j.url);
        return json({ jobs, searched: titles, days });
      }

      case "apify_start": {
        const p = b.payload || {};
        const queries = String(p.queries || "").split("\n").map((q) => q.trim()).filter(Boolean).slice(0, MAX_QUERIES);
        if (!queries.length) throw new Http(400, "no queries");
        const cost = COST.apifyQuery * queries.length;
        // Board search has its own action (board_search) and the free uses; this is
        // the HR finder and careers-page lookup, which always pay.
        const s = await spend("spend_search", { p_user: user, p_n: cost, p_board: false });
        const timeout = Math.min(Math.max(Number(b.timeout) || 300, 60), 660);
        const id = await startGoogle(user, s, cost, queries, timeout, String(p.countryCode || ""), Number(p.resultsPerPage) || 10);
        return json({ id, ...wallet(s) });
      }

      /* The text of one official page, so a deadline can be read off the page
         that sets it instead of being remembered by a model. Free, capped per
         day like company_pulse. */
      case "page_text": {
        const url = safeUrl(String(b.url || ""));
        if (!url) throw new Http(400, "a public web address");
        const today = new Date().toISOString().slice(0, 10);
        const { count } = await admin.from("usage_events").select("id", { count: "exact", head: true })
          .eq("user_id", user).eq("source", "page").gte("created_at", today);
        if ((count || 0) >= PAGES_PER_DAY) throw new Http(429, `That is ${PAGES_PER_DAY} pages today — more tomorrow.`);
        await logUsage([{ user_id: user, kind: "api", source: "page", units: 1, cost_inr: 0, note: url.slice(0, 120) }]);
        const page = await pageText(url);
        if (!page) return json({ url, text: "", followed: [] });
        /* follow: the dates are usually in the notice, not on the page (a PDF on
           government sites; a "how to apply" page on fellowships). Each part is
           marked, so a quote can be traced back to where it was read. */
        let text = page.text.slice(0, 40_000); const followed: string[] = [];
        if (b.follow) for (const l of noticeLinks(page)) {
          const sub = await pageText(l.href);
          if (!sub || followed.includes(sub.url)) continue;
          if (sub.text.length > 100) { followed.push(sub.url); text += `\n--- from ${sub.url} ---\n` + sub.text.slice(0, 40_000); }
          /* One level deeper for a PDF: UPSC's calendar page links "Annual
             Calendar 2027", a page that only links the calendar PDF. */
          const pdf = noticeLinks(sub).find((x) => x.pdf && !followed.includes(x.href));
          const doc = pdf ? await pageText(pdf.href) : null;
          if (doc && doc.text.length > 100 && !followed.includes(doc.url)) { followed.push(doc.url); text += `\n--- from ${doc.url} ---\n` + doc.text.slice(0, 40_000); }
        }
        return json({ url: page.url, text, followed });
      }

      /* The same, through a real browser, for pages page_text could not read.
         Shares page_text's daily cap; logged at what it costs us, not charged. */
      case "page_render": {
        const url = safeUrl(String(b.url || ""));
        if (!url) throw new Http(400, "a public web address");
        const today = new Date().toISOString().slice(0, 10);
        const { count } = await admin.from("usage_events").select("id", { count: "exact", head: true })
          .eq("user_id", user).in("source", ["page", "render"]).gte("created_at", today);
        if ((count || 0) >= PAGES_PER_DAY) throw new Http(429, `That is ${PAGES_PER_DAY} pages today — more tomorrow.`);
        const page = await renderPage(url, 60);
        // ponytail: the cost is an estimate (page fee + ~2.5 MB of residential traffic); read the real one off Apify's usage if it matters.
        await logUsage([{ user_id: user, kind: "scrape", source: "render", units: page ? 1 : 0, cost_inr: inr(0.00228 + 0.02), note: url.slice(0, 120) }]);
        if (!page) return json({ url, text: "", followed: [] });
        let text = page.text.slice(0, 40_000); const followed: string[] = [];
        if (b.follow) {
          // A plain fetch first (it reads PDFs); the browser only for what that cannot reach, in parallel.
          const subs = await Promise.all(noticeLinks(page).map(async (l) => (await pageText(l.href)) || (l.pdf ? null : await renderPage(l.href, 45))));
          for (const sub of subs) if (sub && sub.text.length > 100) { followed.push(sub.url); text += `\n--- from ${sub.url} ---\n` + sub.text.slice(0, 40_000); }
        }
        return json({ url: page.url, text, followed });
      }

      /* Places near the person for the local route: one Google Maps run over a
         few kinds of place. Charged as one board search, so the free searches
         cover it; refunded if the run does not start. Polled and collected with
         apify_status / apify_items like any other run (source "places"). */
      case "places_start": {
        /* Off since 2026-11-02: Google Maps' terms forbid scraping it. The app
           now links each kind of place to a search on Google Maps itself; the
           official Places API is the way back, if it is ever paid for. Refused
           before spend(), so nobody is charged. */
        if (PLACES_OFF) throw new Http(410, "Places near you are found on Google Maps itself now.");
        const kinds = (Array.isArray(b.kinds) ? b.kinds : []).map((k: unknown) => String(k).trim().slice(0, 60)).filter(Boolean).slice(0, 3);
        const where = String(b.where || "").trim().slice(0, 100);
        if (!kinds.length || !where) throw new Http(400, "kinds of place and where");
        const s = await spend("spend_search", { p_user: user, p_n: COST.boardSearch, p_board: true });
        try {
          const per = Math.max(5, Math.floor(PLACES_MAX / kinds.length));
          const r = await apify(`/acts/${PLACES_ACTOR}/runs?timeout=300&maxTotalChargeUsd=0.5`, {
            method: "POST",
            body: JSON.stringify({ searchStringsArray: kinds, locationQuery: where, maxCrawledPlacesPerSearch: per,
              language: "en", skipClosedPlaces: true }),
          }).catch(() => null);
          const run = r && r.ok ? await r.json().then((d) => d?.data).catch(() => null) : null;
          if (!run?.id) {
            await refund(user, s, "search", COST.boardSearch, "places: no run started");
            throw new Http(502, "The places search couldn't start. Nothing was used.");
          }
          await admin.from("apify_runs").insert({ run_id: run.id, user_id: user, dataset_id: run.defaultDatasetId, source: "places" });
          return json({ id: run.id, ...wallet(s) });
        } catch (e) {
          if (!(e instanceof Http)) await refund(user, s, "search", COST.boardSearch, `places: ${String((e as Error)?.message || e).slice(0, 110)}`);
          throw e;
        }
      }

      case "apify_status": {
        await ownRun(user, b.id);
        const r = await apify(`/actor-runs/${encodeURIComponent(b.id)}`);
        return json({ status: ((await r.json()).data || {}).status || "UNKNOWN" });
      }

      case "apify_items": {
        const ds = await ownRun(user, b.id);
        const r = await apify(`/datasets/${encodeURIComponent(ds)}/items?clean=true&format=json`);
        const items = r.ok ? await r.json() : [];
        // Places are not postings: they go back as they are and never into the corpus.
        if (b.source === "places") {
          await logUsage([{ user_id: user, kind: "scrape", source: "places", units: (items as Any[]).length,
            cost_inr: inr((items as Any[]).length * 0.004) }]);
          return json({ items });
        }
        // A scraper run comes back in the same Job shape as the API sources; a Google run raw.
        if (Object.hasOwn(SCRAPERS, String(b.source))) {
          const rows = items as Any[];
          await logUsage([{ user_id: user, search_id: /^[0-9a-f-]{36}$/i.test(String(b.search_id)) ? b.search_id : null,
            kind: "scrape", source: b.source, units: rows.length, cost_inr: inr(rows.length * (PRICE_USD[b.source] || 0)) }]);
          // The scraper half of the same search. These arrive on a later request
          // than board_search -- a run is polled until it finishes -- so they
          // need their own deposit or the paid rows never reach the corpus at
          // all. They are also the dearest rows in the product: LinkedIn was
          // measured at 7.66 per exclusive posting against upwork's 0.14.
          const jobs = rows.map((x) => scrapedJob(x, b.source)).filter((j) => j.title && j.url);
          await depositIndex(jobs);
          return json({ items: jobs });
        }
        /* The Google run (specialist registries + portal fallback) comes back raw
           and the browser parses it, so none of it ever reached the corpus. Thin
           rows only (a snippet, no description) -- depositIndex inserts those
           only when the key is absent. Shallow URLs are category/listing pages,
           not postings, and are skipped.
           ponytail: the title/employer split mirrors apifyBoardSearch in
           index.html; if one changes, change the other. */
        await depositIndex((items as Any[]).flatMap((it) => it?.organicResults || []).flatMap((res: Any): Job[] => {
          const u = String(res?.url || "");
          let path: string[]; try { path = new URL(u).pathname.split("/").filter(Boolean); } catch { return []; }
          if (path.length < 2) return [];
          const raw = String(res.title || "").trim(), bits = raw.split(/\s+[\u2013\u2014|-]\s+/);
          return [{ title: (bits[0] || raw).slice(0, 180), company: bits.length > 1 ? bits[1].slice(0, 120) : "", url: u,
            location: "", description: String(res.description || "").slice(0, 900), posted: "", publisher: new URL(u).hostname.replace(/^www\./, "") }];
        }));
        return json({ items });
      }

      case "apify_abort": {
        await ownRun(user, b.id);
        await apify(`/actor-runs/${encodeURIComponent(b.id)}/abort`, { method: "POST" });
        return json({ ok: true });
      }

      case "order": {
        const pack = PACKS[b.pack];
        if (!pack) throw new Http(400, "unknown pack");
        const keyId = secret("RAZORPAY_KEY_ID");
        const r = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(keyId + ":" + secret("RAZORPAY_KEY_SECRET")) },
          body: JSON.stringify({ amount: pack.paise, currency: "INR", receipt: user.slice(0, 36), notes: { user_id: user, pack: b.pack } }),
        });
        const o = await r.json();
        if (!r.ok || !o.id) throw new Http(502, "Couldn't start the payment. Nothing was charged.");
        // Service role: orders carries only `own orders: select` (billing.sql:36),
        // so a caller can read their orders but must never write one -- a row
        // here is a claim about money that the browser does not get to make.
        const { error } = await admin.from("orders").insert({ id: o.id, user_id: user, pack: b.pack, credits: pack.credits, amount: pack.paise });
        if (error) throw error;
        // key_id is Razorpay's publishable id; checkout needs it in the browser.
        return json({ order_id: o.id, amount: pack.paise, currency: "INR", key_id: keyId });
      }

      case "verify": {
        const { order_id, payment_id, signature } = b;
        const expected = await hmacHex(secret("RAZORPAY_KEY_SECRET"), `${order_id}|${payment_id}`);
        if (!sameString(expected, String(signature || ""))) throw new Http(400, "payment signature didn't match");
        const { data: order } = await admin.from("orders").select("user_id").eq("id", String(order_id)).maybeSingle();
        if (order?.user_id !== user) throw new Http(404, "order not found");
        await admin.rpc("mark_order_paid", { p_order: order_id, p_payment: payment_id });
        // Read back through the caller's own client: `own credits: select`
        // (billing.sql:21-23) scopes this to their row, so the .eq() below is a
        // second lock rather than the only one.
        const { data: c } = await me.from("credits").select("balance").eq("user_id", user).maybeSingle();
        return json({ balance: c?.balance ?? 0 });
      }

      /* ── Paths to people. See the block above pathGraph. ──────────────── */
      // Contacts the app already read (LinkedIn's Connections.csv, a Google
      // Contacts export) become people, their companies, and a tie to the seeker.
      case "paths_import": {
        const src = Array.isArray(b.contacts) ? b.contacts.slice(0, PATHS_MAX_IMPORT) as Any[] : [];
        const kind = b.source === "google" ? "google" : "linkedin";
        const str = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
        await ensureSelf(me, user);
        const raw = await Promise.all(src.filter((c) => str(c?.name, 200)).map(async (c) => {
          const emails = (Array.isArray(c.emails) ? c.emails : []).map((e: unknown) => str(e, 200).toLowerCase()).filter((e: string) => e.includes("@")).slice(0, 5);
          const linkedin = /^https?:\/\//.test(str(c.linkedin, 300)) ? str(c.linkedin, 300) : "";
          const name = str(c.name, 200), org = str(c.org, 200), title = str(c.title, 200);
          const key = linkedin.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "") || emails[0] || `${name.toLowerCase()}|${org.toLowerCase()}`;
          const last = c.last_contact && !isNaN(Date.parse(c.last_contact)) ? new Date(c.last_contact).toISOString() : null;
          return { id: await keyUuid(`${user}|${key}`), name, org, title, emails, linkedin, key, last };
        }));
        // One row per person: an export that lists someone twice must not fail the batch (Postgres 21000).
        const rows = [...new Map(raw.map((r) => [r.id, r])).values()];
        await chunked(rows, 500, async (part) => ok(await me.from("person").upsert(part.map((r) =>
          ({ id: r.id, seeker_id: user, name: r.name, handles: { key: r.key, emails: r.emails, linkedin: r.linkedin, title: r.title } })), { onConflict: "id" })));
        const names = [...new Set(rows.map((r) => r.org).filter(Boolean))];
        const orgId = new Map(names.length ? (ok(await admin.rpc("orgs_for", { names })) as Any[]).map((o) => [o.name, o.id]) : []);
        const aff = rows.filter((r) => orgId.has(r.org)).map((r) => ({ person_id: r.id, org_id: orgId.get(r.org), role: r.title || null, source: kind }));
        await chunked(aff, 500, async (part) => ok(await me.from("affiliation").upsert(part, { onConflict: "person_id,org_id" })));
        // New ties only: a re-import must not undo what a logged reply taught a link.
        await chunked(rows, 500, async (part) => ok(await me.from("link").upsert(part.map((r) =>
          ({ seeker_id: user, from_person: user, to_person: r.id, kind, last_contact: r.last })), { onConflict: "seeker_id,from_person,to_person", ignoreDuplicates: true })));
        return json({ people: rows.length, orgs: orgId.size });
      }

      // Needs worth judging: every one the seeker's network reaches (strongest
      // first), then cold ones from the companies hiring hardest. The app judges
      // these with judgeMany (the existing scorer, charged there) and sends the
      // fits to paths_leads.
      case "paths_find": {
        // Only companies with roles in the place the seeker named (company_stats.cities);
        // blank or "anywhere" keeps every one. Warm and cold alike.
        const place = String(b.place || "").slice(0, 80), sector = String(b.sector || "").slice(0, 60);
        const { needs, paths } = await pathGraph(me, user);
        // Companies in the news (signal_company): where they are, and what sector.
        const news = new Map((await allRows(() => me.from("signal_company").select("company_key,company,sector,city,event").order("company_key"))).map((c) => [c.company_key, c]));
        const local = (k: string) => { const c = news.get(k); return !!c && placeMatch([c.city], place); };
        // A national story ("India") says nothing about one city: it counts only when the seeker is open to anywhere.
        const open = !place || /^(anywhere|remote)$/i.test(place) || b.wide === true;   // wide: a sector picked from India's trends
        const national = (k: string) => { const c = news.get(k); return open && !!c && /^india$/i.test(c.city || ""); };
        const inSector = (k: string) => !sector || news.get(k)?.sector === sector;
        const needBy = new Map(needs.map((n) => [n.id, n]));
        const orgOf = (p: Any) => needBy.get(p.needId)?.org_id;
        const keyOf = new Map<string, string>();
        await chunked([...new Set(paths.filter((p) => !p.cold).map(orgOf).filter(Boolean))], 200, async (ids) => {
          for (const o of ok(await me.from("organisation").select("id,company_key").in("id", ids)) as Any[]) keyOf.set(o.id, o.company_key);
        });
        const citiesOf = new Map<string, string[]>();
        await chunked([...new Set(keyOf.values())], 200, async (keys) => {
          for (const st of ok(await me.from("company_stats").select("company_key,cities").in("company_key", keys)) as Any[]) citiesOf.set(st.company_key, st.cities);
        });
        const warm = paths.filter((p) => { const k = keyOf.get(orgOf(p)) as string;
            return !p.cold && inSector(k) && (placeMatch(citiesOf.get(k), place) || local(k) || (!!news.get(k) && national(k))); })
          .sort((x, y) => y.strength - x.strength).slice(0, PATHS_MAX_FITS);
        // Place first, over every company: a cap before the filter dropped every small
        // local employer (0 new this week) behind thousands of busy remote ones.
        // In the news here first, then hiring here on the boards, then in the news nationally.
        // A sector narrows to companies in the news in that sector: the boards carry no sector.
        const boards = sector ? [] : (await allRows(() => me.from("company_stats").select("company_key,cities").eq("is_agency", false)
          .order("new_7d", { ascending: false }).order("open_roles", { ascending: false }).order("company_key")))
          .filter((st) => placeMatch(st.cities, place)).map((st) => st.company_key);
        const inNews = [...news.keys()].filter(inSector);
        const busy = [...new Set([...inNews.filter(local), ...boards, ...inNews.filter((k) => !local(k) && national(k))])]
          .slice(0, 300).map((company_key) => ({ company_key }));
        const rank = new Map(busy.map((st, i) => [st.company_key, i]));
        const orgs = new Map(busy.length ? (await allRows(() => me.from("organisation").select("id,company_key").in("company_key", busy.map((st) => st.company_key)).order("id"))).map((o) => [o.id, o.company_key]) : []);
        const cold = paths.filter((p) => p.cold && orgs.has(orgOf(p)))
          .sort((x, y) => (rank.get(orgs.get(orgOf(x))) ?? 1e9) - (rank.get(orgs.get(orgOf(y))) ?? 1e9))
          .slice(0, PATHS_MAX_FITS - warm.length);
        const pick = [...warm, ...cold];
        const info = await hydrateLeads(me, user, pick.map((p) => ({ id: p.needId, need_id: p.needId, fit: 0, path_strength: p.strength, cold: p.cold })));
        return json({ place, sector, candidates: info.map((x) => ({ need_id: x.need_id, company: x.company, signal: x.signal, stats: x.stats, path_strength: x.path_strength, cold: x.cold,
          roles: (SIGNAL_EVENTS as Any)[news.get(x.company_key)?.event]?.roles || [] })) });
      }

      // The fits back from the scorer: rank by fit x path strength, keep the top
      // ten as leads (paths recomputed here, not trusted from the browser),
      // their steps, and an open task for each.
      case "paths_leads": {
        const fits = new Map((Array.isArray(b.fits) ? b.fits.slice(0, PATHS_MAX_FITS) as Any[] : [])
          .filter((f) => typeof f?.need_id === "string").map((f) => [f.need_id, Math.min(1, Math.max(0, Number(f.fit) || 0))]));
        if (!fits.size) throw new Http(400, "no fits");
        const { paths } = await pathGraph(me, user, [...fits.keys()]);
        const top = rankLeads(paths.map((p) => ({ ...p, fit: fits.get(p.needId), pathStrength: p.strength })), 10) as Any[];
        const found = new Date().toISOString();
        const saved = ok(await me.from("lead").upsert(top.map((p) => ({ seeker_id: user, need_id: p.needId, fit: p.fit, path_strength: p.strength, cold: p.cold, found_at: found })),
          { onConflict: "seeker_id,need_id" }).select("id,need_id")) as Any[];
        const idOf = new Map(saved.map((l) => [l.need_id, l.id]));
        ok(await me.from("path_step").delete().in("lead_id", saved.map((l) => l.id)));
        ok(await me.from("path_step").insert(top.flatMap((p) => p.steps.map((s: Any, i: number) => ({ lead_id: idOf.get(p.needId), position: i, link_id: s.linkId, state: s.state })))));
        for (const l of saved) await settleLead(me, l.id);
        return json({ leads: await listLeads(me, user) });
      }

      // With how many contacts came from each source, so screen 1 offers only what is not added yet.
      case "paths_list": {
        const added = async (kind: string) => (await me.from("link").select("id", { count: "exact", head: true })
          .eq("seeker_id", user).eq("from_person", user).eq("kind", kind)).count || 0;
        const [leads, google, linkedin] = await Promise.all([listLeads(me, user), added("google"), added("linkedin")]);
        return json({ leads, contacts: { google, linkedin } });
      }

      /* Web research, step 2 of 2: what the searches found, the best pages read,
         our own postings for the company and the people the seeker knows there,
         turned into why them (dated, linked), why you (a role that fits, or one
         to pitch) and an approach. One flash call; cleanResearch keeps only what
         traces to a link we saw. Saved on the lead, so reopening is free. If this
         step fails, the searches stay paid and can be read again with the same run. */
      case "paths_dossier": {
        const row = ok(await me.from("lead").select("id,need_id,fit,path_strength,cold,research").eq("id", String(b.lead_id || "")).maybeSingle());
        if (!row) throw new Http(404, "lead not found");
        const [lead] = await hydrateLeads(me, user, [row]);
        const ds = await ownRun(user, String(b.run_id || ""));          // the searches step 1 paid for, and only this user's
        const cut = (v: unknown, n: number) => String(v ?? "").slice(0, n);
        // What Google returned for the three searches: title, link, snippet, date.
        const r = await apify(`/datasets/${encodeURIComponent(ds)}/items?clean=true&format=json`);
        const serp = ((r.ok ? await r.json() : []) as Any[]).flatMap((it) => it?.organicResults || [])
          .map((x: Any) => ({ title: cut(x.title, 160), url: String(x.url || ""), snippet: cut(x.description, 300), date: cut(x.date, 10) }))
          .filter((x: Any) => safeUrl(x.url)).slice(0, 30);
        // The pages worth reading, read in parallel; a page that will not load is left out.
        const pages = (await Promise.all(pickPages(serp, 4).map((u: string) => pageText(u).catch(() => null))))
          .filter(Boolean).map((pg: Any) => ({ url: pg.url, text: pg.text.slice(0, 3000) }));
        // Our own postings for the company, with their dates and links: listed as they are.
        const postings = lead.company_key
          ? (ok(await me.rpc("company_postings", { p_key: lead.company_key, p_limit: 5 })) as Any[]).filter((x) => x.url) : [];
        // What the nightly news read already holds about the company (signal_refresh): dated, linked.
        const tracked = lead.company_key ? (ok(await me.from("signal").select("title,summary,event,city,published,url")
          .eq("company_key", lead.company_key).neq("event", "none").order("published", { ascending: false }).limit(5)) as Any[]) : [];
        // Everyone the seeker knows there. Their names stay here: the model gets roles only.
        const affs = lead.org_id ? ok(await me.from("affiliation").select("person_id,role").eq("org_id", lead.org_id)) as Any[] : [];
        const ppl = affs.length ? ok(await me.from("person").select("id,name,handles").eq("seeker_id", user).in("id", affs.map((a) => a.person_id))) as Any[] : [];
        const ties = ppl.length ? ok(await me.from("link").select("to_person,kind,last_contact").eq("seeker_id", user).eq("from_person", user).in("to_person", ppl.map((x) => x.id))) as Any[] : [];
        const contacts = ppl.slice(0, 12).map((x) => { const t = ties.find((k) => k.to_person === x.id);
          return { id: x.id, name: x.name, title: x.handles?.title || "", source: t?.kind || "", last_contact: t?.last_contact ? String(t.last_contact).slice(0, 10) : "",
            linkedin: x.handles?.linkedin || "", email: (x.handles?.emails || [])[0] || "" }; });
        const place = cut(b.place, 80), cv = cut(b.cv, 6000), home = cut(b.home, 120), relocate = b.relocate === true;
        const facts = {
          company: lead.company, agency: lead.agency, seeker_place: place || "anywhere", seeker_lives_in: home || "unknown", seeker_will_relocate: relocate, today: new Date().toISOString().slice(0, 10),
          our_postings: postings, news_we_track: tracked, search_results: serp, pages,
          contacts: contacts.map((c, k) => ({ ref: k, title: c.title || "unknown", wrote_last: c.last_contact || "never", has_email: !!c.email, has_linkedin: !!c.linkedin })),
        };
        const prompt = `You research one company for a job seeker, from what was found on the web and in our job data, and say why they should approach it and how.

RULE: return research only. Do NOT write, draft, outline or suggest any message, opener, greeting, subject line, template, example wording, or sentence the seeker could send or adapt. The seeker writes every message in their own voice.

Use only the facts below and the seeker's CV; never invent a role, a date, a link or a fact. Every role and news item must carry a url copied exactly from our_postings, news_we_track, search_results or pages. Dates are YYYY-MM-DD and only when the source states one; otherwise "". Write plain sentences to the seeker in the second person ("you"): never name a field, a key or a null, and leave out what the sources do not say.

Where the seeker can work comes first. A role fits only if it is remote, or in or near where the seeker lives, or the seeker will relocate. "anywhere" as a place means the seeker has not narrowed the search; it does NOT mean they will move. A role in another city or country is not a fit for someone who will not relocate, however good the skills match: mark it fits_you false and say so in its why. If they would relocate, say what it takes (a visa, a local language) in the why.
Decide: if an open role fits the seeker's CV and where they can work, verdict "apply" and say why, quoting the posting. If none fits (wrong function, wrong place, none open), verdict "pitch": name the role they could pitch FROM WHERE THEY LIVE (or remotely), justified by what the sources show the company doing there or online (an office, a market, a language, a team they keep hiring for) set against the CV. Answer "why would they need this person, there" plainly; if the sources give no reason the company needs anyone where the seeker lives, say that.
For the approach, pick the contact (by ref) closest to that role: "referral" if they are in the same function as an open role that fits, otherwise "team_question". If there are no contacts, ask is "cold" and who_to_find names the role and level of the person to look for (a role, never a name).

Reply with JSON only:
{"roles":[{"title":"","place":"","posted":"","url":"","fits_you":true,"why":"one line"}],"news":[{"fact":"one line","date":"","url":""}],"verdict":"apply|pitch","why_you":"2-3 sentences","pitch_role":"","pitch_why":"2-3 sentences","approach":{"contact_ref":0,"ask":"referral|team_question|cold","why":"1-2 sentences, including the channel"},"who_to_find":""}

Seeker's CV:
${cv || "(not given)"}

Facts: ${JSON.stringify(facts)}`;
        /* flash, not pro: pro reasoned through the place rule past its whole token
           ceiling (2026-12-18) and, with the page reads, past the function's wall clock. */
        let out: Any;
        try { out = await llmText(user, prompt, "flash", 6000); }
        catch (e) {
          if (e instanceof Http) throw new Http(e.status, "The write-up did not finish, so it cost nothing. Press Research again: the searches are paid for and will be read again, not repeated.");
          throw e;
        }
        const { text, s } = out;
        let d: Any = {};
        try { d = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { /* cleanResearch keeps what can be traced */ }
        const urls = new Set<string>([...postings.map((x) => x.url), ...tracked.map((x) => x.url), ...serp.map((x: Any) => x.url), ...pages.map((x: Any) => x.url)]);
        const research = { at: facts.today, place, postings: postings.map((x) => ({ title: x.title, place: x.location || "", posted: x.posted || "", url: x.url })),
          contacts, ...cleanResearch(d, { urls, contacts: contacts.length, home, relocate }) };
        ok(await me.from("lead").update({ research }).eq("id", lead.id));
        return json({ lead: { ...lead, research }, ...wallet(s) });
      }

      /* "Where the hiring is" for a place: the sectors with the most recent
         events that need people, from public.signal (signal_refresh). */
      case "signals_sectors": {
        const place = String(b.place || "").slice(0, 80);
        const since = new Date(Date.now() - 31 * 864e5).toISOString().slice(0, 10);
        const rows = ok(await me.from("signal").select("company,sector,city,event,summary,title,url,published")
          .neq("event", "none").gte("published", since).order("published", { ascending: false }).limit(4000)) as Any[];
        /* A city with too little news of its own (one night of feeds gives Kolkata
           about ten events) shows India's sectors instead, and says so. */
        const here = sectorScores(rows, { place }) as Any[];
        const wide = !/^(|anywhere|remote)$/i.test(place.trim()) && here.reduce((n, g) => n + g.n, 0) < 8;
        return json({ place, scope: wide ? "india" : "here", sectors: (wide ? sectorScores(rows, { place: "" }) as Any[] : here).slice(0, 6) });
      }

      /* Web research, step 1 of 2: three Google searches about the company and
         the work (researchQueries; never a person's name), paid for here. The
         app polls apify_status, then calls paths_dossier with the run id. */
      case "paths_research_start": {
        const row = ok(await me.from("lead").select("id,need_id,fit,path_strength,cold,research").eq("id", String(b.lead_id || "")).maybeSingle());
        if (!row) throw new Http(404, "lead not found");
        const [lead] = await hydrateLeads(me, user, [row]);
        const queries = researchQueries(lead.company, String(b.role || "").slice(0, 80), String(b.place || "").slice(0, 80));
        const cost = COST.apifyQuery * queries.length;
        const s = await spend("spend_search", { p_user: user, p_n: cost, p_board: false });
        return json({ id: await startGoogle(user, s, cost, queries, 300), ...wallet(s) });   // ~75 s a query on Apify (2026-12-18)
      }

      // A message the seeker wrote and sent themselves. Stored, never generated.
      case "paths_message": {
        const body = String(b.body || "").trim();
        if (!body || body.length > 10000) throw new Http(400, "write the message first");
        const task = ok(await me.from("task").select("id,lead_id").eq("id", String(b.task_id || "")).maybeSingle());
        if (!task) throw new Http(404, "task not found");
        const to = b.to_person_id ? String(b.to_person_id) : null;
        if (to && !ok(await me.from("person").select("id").eq("id", to).eq("seeker_id", user).maybeSingle())) throw new Http(400, "unknown person");
        const before = to ? ok(await me.from("message").select("to_person_id,body").eq("to_person_id", to)) as Any[] : [];
        if (!b.confirm_repeat && isRepeatMessage(before, to, body)) return json({ repeat: true });
        const channel = PATHS_CHANNELS.includes(b.channel) ? b.channel : null;
        const m = ok(await me.from("message").insert({ task_id: task.id, to_person_id: to, channel, body }).select("id,task_id,to_person_id,channel,body,sent_at,replied").single());
        ok(await me.from("task").update({ status: "sent" }).eq("id", task.id));
        return json({ message: m });
      }

      // What came of it, in the seeker's words: closes the task, moves the step
      // (a reply makes it warm and refreshes the tie; anything else, weak), and
      // opens the next task on the path.
      case "paths_log": {
        const tldr = String(b.tldr || "").trim(), outcome = String(b.outcome || "");
        if (!tldr || tldr.length > 2000) throw new Http(400, "a line on what happened");
        if (!PATHS_OUTCOMES.includes(outcome)) throw new Http(400, "bad outcome");
        const task = ok(await me.from("task").select("id,lead_id,position").eq("id", String(b.task_id || "")).maybeSingle()) as Any;
        if (!task) throw new Http(404, "task not found");
        ok(await me.from("log_entry").insert({ task_id: task.id, tldr, outcome }));
        const replied = outcome === "replied", now = new Date().toISOString();
        const step = ok(await me.from("path_step").select("link_id").eq("lead_id", task.lead_id).eq("position", task.position).maybeSingle()) as Any;
        let linkId = step?.link_id ?? null;
        if (replied) {
          ok(await me.from("message").update({ replied: true }).eq("task_id", task.id));
          if (linkId) ok(await me.from("link").update({ strength: 1, last_contact: now }).eq("id", linkId));
          else {
            // A cold step answered: the person written to is now a real tie.
            const [m] = ok(await me.from("message").select("to_person_id").eq("task_id", task.id).not("to_person_id", "is", null).limit(1)) as Any[];
            if (m) {
              await ensureSelf(me, user);
              linkId = (ok(await me.from("link").upsert({ seeker_id: user, from_person: user, to_person: m.to_person_id, kind: "reached", strength: 1, last_contact: now },
                { onConflict: "seeker_id,from_person,to_person" }).select("id").single()) as Any).id;
            }
          }
        }
        if (step) ok(await me.from("path_step").update({ state: replied ? "warm" : "weak", link_id: linkId }).eq("lead_id", task.lead_id).eq("position", task.position));
        ok(await me.from("task").update({ status: "done" }).eq("id", task.id));
        await settleLead(me, task.lead_id);
        const row = ok(await me.from("lead").select("id,need_id,fit,path_strength,cold,research").eq("id", task.lead_id).single());
        return json({ lead: (await hydrateLeads(me, user, [row]))[0] });
      }
    }
    throw new Http(400, "unknown action");
  } catch (e) {
    const status = e instanceof Http ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: status === 500 ? "Server error" : (e as Error).message }, status);
  }
}

Deno.serve(async (req) => {
  const res = await handle(req);
  const origin = req.headers.get("Origin") || "";
  if (ORIGINS.includes(origin) || PREVIEW_ORIGIN.test(origin)) res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.append("Vary", "Origin");
  return res;
});
