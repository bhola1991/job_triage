// Paths to people: who the seeker knows, who they know, and which hiring need
// each chain of people reaches. Pure, no deps: index.html loads it with
// import(), the edge function imports it, scripts/selfcheck-paths.js drives it.
//
// Product law, the reason some things are missing here on purpose:
//   - The seeker writes every message. Nothing in this file writes text to send.
//   - A link fades with time but never dies: linkStrength has a floor > 0.
//
// Field names are the database's (snake_case); camelCase is read too.
//
// Interface (the tester codes against exactly this):
//   parseGoogleContactsCsv(text)            -> [{name, emails:[], org, title}]
//   linkStrength(link, now=Date.now())      -> (0,1]
//   findPaths({seekerPersonId, links, affiliations, needs, maxHops=2})
//                                           -> [{needId, steps:[{linkId, state}], strength, cold}]
//   rankLeads(leads, k=10)                  -> top k by fit * pathStrength, stable
//   nextTask(pathSteps)                     -> {stepIndex, kind, channelHint} | null
//   isRepeatMessage(messages, toPersonId, body) -> bool

export const FLOOR = 0.05;
const HALF_LIFE_DAYS = 180;
const STATE_BASE = { warm: 1, weak: 0.5, missing: FLOOR };
const KIND_BASE = { friend: 0.9, colleague: 0.7, alumni: 0.5, email: 0.5, google: 0.5, linkedin: 0.4 };
const get = (o, snake, camel) => o[snake] ?? o[camel];

/* ── Google Contacts CSV ───────────────────────────────────────────────────── */

// RFC 4180: quoted fields may hold commas, newlines and "" for a quote.
function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { f += '"'; i++; }
      else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

// Both Google layouts: the current one ("First Name", "Organization Name") and
// the older one ("Name", "Given Name", "Organization 1 - Name").
export function parseGoogleContactsCsv(text) {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const h = head.map(x => x.trim().toLowerCase());
  const col = (...names) => names.map(n => h.indexOf(n)).find(i => i >= 0) ?? -1;
  const at = (r, i) => (i >= 0 ? String(r[i] ?? '').trim() : '');
  const name = col('name'), first = col('first name', 'given name'), mid = col('middle name', 'additional name'),
    last = col('last name', 'family name'), fileAs = col('file as'),
    org = col('organization name', 'organization 1 - name'), title = col('organization title', 'organization 1 - title');
  const mails = h.map((x, i) => (/^e-?mail \d+ - value$/.test(x) ? i : -1)).filter(i => i >= 0);
  return rows.map(r => {
    // One cell can hold several addresses joined by " ::: ".
    const emails = [...new Set(mails.flatMap(i => at(r, i).split(/\s*:::\s*/)).filter(e => e.includes('@')).map(e => e.toLowerCase()))];
    const n = at(r, name) || [at(r, first), at(r, mid), at(r, last)].filter(Boolean).join(' ') || at(r, fileAs) || emails[0] || '';
    return { name: n, emails, org: at(r, org), title: at(r, title) };
  }).filter(c => c.name);
}

/* ── Strength ─────────────────────────────────────────────────────────────── */

// Base from the link's state (warm/weak/missing), else its stored strength,
// else its kind; halves every HALF_LIFE_DAYS since last contact (no date, no
// decay); never under FLOOR, never over 1.
export function linkStrength(link, now = Date.now()) {
  const st = link && link.state;
  let base = st in STATE_BASE ? STATE_BASE[st]
    : typeof link?.strength === 'number' ? link.strength
    : KIND_BASE[link?.kind] ?? 0.3;
  const last = link && get(link, 'last_contact', 'lastContact');
  const t = last ? new Date(last).getTime() : NaN;
  if (!isNaN(t)) base *= Math.pow(0.5, Math.max(0, now - t) / 864e5 / HALF_LIFE_DAYS);
  return Math.min(1, Math.max(FLOOR, Number.isFinite(base) ? base : FLOOR));
}

// A link row exists only for a real tie and has no state column: its state is
// its strength (warm >= 0.6, else weak). 'missing' is the absence of a link
// (path_step.link_id null). A state passed in by a caller is honoured as given.
const stepState = (link, now) => ['missing', 'weak', 'warm'].includes(link.state) ? link.state
  : linkStrength(link, now) >= 0.6 ? 'warm' : 'weak';

/* ── Paths ────────────────────────────────────────────────────────────────── */

// The strongest simple path (1..maxHops links, no person twice) from the seeker
// to someone at each need's org or to its owner; one per need, in needs order.
// Links are mutual (a connection works both ways). No path: one cold step.
export function findPaths({ seekerPersonId, links = [], affiliations = [], needs = [], maxHops = 2, now = Date.now() }) {
  const adj = new Map();
  const add = (a, b, l) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push([b, l]); };
  for (const l of links) {
    const a = get(l, 'from_person', 'fromPerson'), b = get(l, 'to_person', 'toPerson');
    if (a == null || b == null || a === b) continue;
    add(a, b, l); add(b, a, l);
  }
  const orgsOf = new Map();
  for (const a of affiliations) {
    const p = get(a, 'person_id', 'personId');
    if (!orgsOf.has(p)) orgsOf.set(p, new Set());
    orgsOf.get(p).add(get(a, 'org_id', 'orgId'));
  }
  // Needs by org and by owner, so each reached person costs a lookup, not a scan.
  const byOrg = new Map(), byOwner = new Map();
  const push = (m, k, n) => { if (k == null) return; if (!m.has(k)) m.set(k, []); m.get(k).push(n); };
  for (const n of needs) { push(byOrg, get(n, 'org_id', 'orgId'), n); push(byOwner, get(n, 'owner_person_id', 'ownerPersonId'), n); }
  const best = new Map();   // needId -> path
  const reach = (person, chain) => {
    const hit = new Set([...(byOwner.get(person) || []), ...[...(orgsOf.get(person) || [])].flatMap(o => byOrg.get(o) || [])]);
    if (!hit.size) return;
    const strength = chain.reduce((x, l) => x * linkStrength(l, now), 1);
    for (const n of hit) {
      const cur = best.get(n.id);
      if (cur && (cur.strength > strength || (cur.strength === strength && cur.steps.length <= chain.length))) continue;
      best.set(n.id, { needId: n.id, steps: chain.map(l => ({ linkId: l.id, state: stepState(l, now) })), strength, cold: false });
    }
  };
  const walk = (person, chain, seen) => {
    if (chain.length >= maxHops) return;
    for (const [next, l] of adj.get(person) || []) {
      if (seen.has(next)) continue;
      const c = [...chain, l];
      reach(next, c);
      seen.add(next); walk(next, c, seen); seen.delete(next);
    }
  };
  walk(seekerPersonId, [], new Set([seekerPersonId]));
  return needs.map(n => best.get(n.id) || { needId: n.id, steps: [{ linkId: null, state: 'missing' }], strength: FLOOR, cold: true });
}

export function rankLeads(leads, k = 10) {
  const score = l => (Number(l.fit) || 0) * (Number(get(l, 'path_strength', 'pathStrength')) || 0);
  return leads.map((l, i) => [l, score(l), i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).slice(0, k).map(x => x[0]);
}

// The first step that is not warm decides the task:
//   first hop missing -> engage (get noticed before asking anything)
//   first hop weak    -> soft_ask
//   a later hop (so everyone before it is warm) -> intro_ask: ask the warm
//   person before it to introduce you.
// All warm: nothing to do, null.
const CHANNEL = { engage: 'linkedin', soft_ask: 'email', intro_ask: 'email' };
export function nextTask(pathSteps) {
  const i = (pathSteps || []).findIndex(s => s.state !== 'warm');
  if (i < 0) return null;
  const kind = i > 0 ? 'intro_ask' : pathSteps[i].state === 'weak' ? 'soft_ask' : 'engage';
  return { stepIndex: i, kind, channelHint: CHANNEL[kind] };
}

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function isRepeatMessage(messages, toPersonId, body) {
  const b = norm(body);
  return !!b && (messages || []).some(m => get(m, 'to_person_id', 'toPersonId') === toPersonId && norm(m.body) === b);
}

// Where the seeker wants to work, against a company's cities (company_stats.cities,
// free text such as "Kolkata, West Bengal, India"). Blank or "anywhere" matches
// everything; otherwise any city naming the place, or one of its other spellings.
// ponytail: a short alias table, not a gazetteer; add a spelling when a city is missed.
// A state written in full counts for its capital: news says "West Bengal" where a posting says "Kolkata". Never just "bengal": it is inside "bengaluru".
const PLACE_ALIASES = [['kolkata', 'calcutta', 'west bengal'], ['bengaluru', 'bangalore', 'karnataka'], ['mumbai', 'bombay'], ['chennai', 'madras', 'tamil nadu'], ['hyderabad', 'telangana'],
  ['gurugram', 'gurgaon'], ['delhi', 'new delhi', 'ncr'], ['remote', 'work from home', 'wfh', 'anywhere in india']];
export function placeMatch(cities, place) {
  const p = String(place || '').trim().toLowerCase();
  if (!p || p === 'anywhere') return true;
  const names = PLACE_ALIASES.find((a) => a.includes(p)) || [p];
  return (cities || []).some((c) => { const s = String(c).toLowerCase(); return names.some((n) => s.includes(n)); });
}

/* Web research for one company (2026-12-18). Three Google searches about the
   company and the work -- never a person's name: the seeker's contacts are
   their own data and are not searched for. */
export function researchQueries(company, role, place) {
  const c = `"${String(company || '').replace(/"/g, '').trim()}"`;
  const p = String(place || '').trim(), where = /^(anywhere)?$/i.test(p) ? '' : ` ${p}`;
  return [`${c} careers jobs`, `${c} news funding launch expansion`, `${c} hiring ${String(role || '').trim()}${where}`.replace(/\s+/g, ' ').trim()];
}

// Sites that answer a fetch with a sign-in wall: read their search snippet, not their page.
const WALLED = /(^|\.)(linkedin|glassdoor|facebook|instagram|x|twitter|indeed|ambitionbox)\.com$/i;
const CAREERS = /(lever\.co|greenhouse\.io|ashbyhq\.com|smartrecruiters|workable|recruitee|\/careers|\/jobs)/i;
/* The pages worth reading: careers pages first, then the rest in search
   order, one per site, none behind a wall. */
export function pickPages(results, max = 4) {
  const seen = new Set(), out = [];
  const ok = (r) => { try { const h = new URL(r.url).hostname; return /^https?:/.test(r.url) && !WALLED.test(h); } catch { return false; } };
  const host = (u) => new URL(u).hostname.replace(/^www\./, '');
  for (const r of [...results.filter((r) => CAREERS.test(r.url || '')), ...results]) {
    if (out.length >= max || !ok(r) || seen.has(host(r.url))) continue;
    seen.add(host(r.url)); out.push(r.url);
  }
  return out;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const cap = (v, n) => String(v ?? '').trim().slice(0, n);
/* What the model said, kept only where it can be traced: a role or a news item
   whose link is not one we searched or read is dropped, a date that is not a
   date becomes none, and the contact it picks must be one we gave it. */
/* And where the seeker can work is a rule, not a hint: for someone who will
   not relocate, a role that is neither remote nor in their city is not a fit,
   whatever the model thought, and "apply" to it becomes "pitch". */
export function cleanResearch(d, { urls, contacts = 0, home = '', relocate = true }) {
  d = d && typeof d === 'object' ? d : {};
  const traced = (x) => x && urls.has(String(x.url || ''));
  const date = (v) => (DATE.test(String(v || '')) ? String(v) : '');
  const roles = (Array.isArray(d.roles) ? d.roles : []).filter(traced).slice(0, 5)
    .map((r) => ({ title: cap(r.title, 120), place: cap(r.place, 80), posted: date(r.posted), url: String(r.url), fits_you: r.fits_you === true, why: cap(r.why, 300) }));
  const city = String(home).split(',')[0].trim().toLowerCase();
  const reachable = (pl) => relocate || !pl || /remote|anywhere/i.test(pl) || (city && pl.toLowerCase().includes(city));
  for (const r of roles) if (r.fits_you && !reachable(r.place)) { r.fits_you = false; r.why = cap(`In ${r.place}, and you are not moving. ${r.why}`, 300); }
  const news = (Array.isArray(d.news) ? d.news : []).filter(traced).slice(0, 4)
    .map((n) => ({ fact: cap(n.fact, 300), date: date(n.date), url: String(n.url) })).filter((n) => n.fact);
  const a = d.approach && typeof d.approach === 'object' ? d.approach : {};
  const ref = Number.isInteger(a.contact_ref) && a.contact_ref >= 0 && a.contact_ref < contacts ? a.contact_ref : null;
  return {
    roles, news,
    verdict: d.verdict === 'apply' && roles.some((r) => r.fits_you) ? 'apply' : 'pitch',
    why_you: cap(d.why_you, 600), pitch_role: cap(d.pitch_role, 120), pitch_why: cap(d.pitch_why, 600),
    approach: { contact_ref: ref, ask: ref === null ? 'cold' : ['referral', 'team_question'].includes(a.ask) ? a.ask : 'team_question', why: cap(a.why, 400) },
    who_to_find: cap(d.who_to_find, 300),
  };
}
