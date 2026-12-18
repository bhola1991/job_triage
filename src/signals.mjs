// Market signals (2026-12-18): which sectors are hiring people like a generalist,
// read from the news once a night for everyone. The edge function's
// signal_refresh fetches each FEEDS entry, asks a model for the events in it
// (extractPrompt), keeps what traces back to an article (cleanEvents) and
// stores public.signal rows; signals_sectors scores sectors for a place
// (sectorScores). Pure: no network, no database, so selfcheck-signals runs it.
import { placeMatch } from './paths.mjs';

const gnews = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:7d')}&hl=en-IN&gl=IN&ceid=IN:en`;
/* What is read. Google News searches cover every kind of event the scoring
   counts; the four publishers add what Google ranks low. GDELT was tried
   (2026-12-18) and dropped: rate-limited, then empty replies.
   ponytail: a fixed list; a per-city search is the upgrade if a city stays thin. */
export const FEEDS = {
  funding:     gnews('startup raises funding India'),
  expansion:   gnews('expands OR "new office" OR "opens office" India company'),
  launch:      gnews('launches India new business OR product OR service'),
  leadership:  gnews('appoints CEO OR COO OR "chief business officer" India'),
  acquisition: gnews('acquires India company OR startup'),
  hiring:      gnews('hiring OR "to hire" jobs India company'),
  plants:      gnews('"new plant" OR "manufacturing unit" OR "facility" India investment'),
  layoffs:     gnews('layoffs India startup OR company'),
  kolkata:     gnews('Kolkata company investment OR expansion OR launch'),
  bengaluru:   gnews('Bengaluru startup expansion OR hiring OR funding'),
  mumbai:      gnews('Mumbai company expansion OR hiring OR funding'),
  delhi:       gnews('Delhi OR Gurugram OR Noida company expansion OR hiring'),
  hyderabad:   gnews('Hyderabad company expansion OR hiring OR investment'),
  pune_chennai: gnews('Pune OR Chennai company expansion OR hiring OR investment'),
  inc42:       'https://inc42.com/feed/',
  yourstory:   'https://yourstory.com/feed',
  et_smallbiz: 'https://economictimes.indiatimes.com/small-biz/rssfeeds/5575607.cms',
  businessline: 'https://www.thehindubusinessline.com/companies/feeder/default.rss',
};

/* How much each kind of event says "someone will be hired to make this work",
   and which generalist roles it opens. A layoff counts against its sector. */
export const EVENTS = {
  funding:     { w: 3,  roles: ["Founder's Office", 'Business operations', 'Chief of Staff'] },
  expansion:   { w: 3,  roles: ['City or launch manager', 'Operations manager', 'Partnerships'] },
  launch:      { w: 2,  roles: ['Program manager', 'Go-to-market', 'Partnerships'] },
  acquisition: { w: 2,  roles: ['Integration project manager', 'Business operations'] },
  hiring:      { w: 3,  roles: ['Operations manager', 'Program manager'] },
  plant:       { w: 2,  roles: ['Plant or site operations', 'Supply chain', 'Program manager'] },
  leadership:  { w: 1,  roles: ['Chief of Staff', "Founder's Office"] },
  regulation:  { w: 1,  roles: ['Compliance operations', 'Program manager'] },
  layoff:      { w: -3, roles: [] },
};
export const SECTORS = ['Fintech & BFSI', 'E-commerce & D2C', 'Quick commerce & logistics', 'SaaS & AI', 'Edtech',
  'Healthtech & pharma', 'Media & entertainment', 'Manufacturing & EV', 'Climate & energy', 'Agritech & food',
  'Travel & hospitality', 'Real estate & construction', 'Retail & FMCG', 'Gaming', 'Public sector', 'Other'];

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
const unent = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m)
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? unent(m[1]) : ''; };
const day = (s) => { const t = Date.parse(s); return isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10); };

/* RSS items as articles. Google News appends " - Publisher" to every title. */
export function parseRss(xml) {
  return [...String(xml || '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => {
    const x = m[1], source = tag(x, 'source');
    let title = tag(x, 'title');
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    return { title: title.slice(0, 300), url: tag(x, 'link'), published: day(tag(x, 'pubDate')), source: source.slice(0, 80),
      snippet: tag(x, 'description').slice(0, 300) };
  }).filter((a) => /^https?:\/\//.test(a.url) && a.title);
}

export function extractPrompt(items, today) {
  return `These are Indian business news headlines from the last week. Today is ${today}.
For each one that reports a company doing something that will need people to make it work, return one event. Skip opinion, market commentary, stock moves, results without news, and anything about a whole industry with no company named.
event is one of: ${Object.keys(EVENTS).join(', ')}. sector is one of: ${SECTORS.join(' | ')}.
city is the Indian city the event is in, or "India" if it names none, or the foreign city or country if it is abroad.
Return ONLY JSON, no preamble: {"e":[{"i":0,"company":"the company's name as written","sector":"","city":"","event":"","summary":"one plain line: what happened"}]}
Never add a fact the headline does not give.

HEADLINES:
${items.map((a, i) => `${i}. ${a.title}${a.snippet && a.snippet !== a.title ? ' -- ' + a.snippet.slice(0, 160) : ''}`).join('\n')}`;
}

/* An event is kept only if it points at an item we sent (its link and date
   come from there, never from the model), names a company, and uses the
   fixed lists. */
export function cleanEvents(raw, items) {
  const list = Array.isArray(raw?.e) ? raw.e : [];
  const seen = new Set(), out = [];
  for (const x of list) {
    const a = Number.isInteger(x?.i) ? items[x.i] : null, company = String(x?.company || '').trim().slice(0, 120);
    if (!a || !company || !Object.hasOwn(EVENTS, x.event) || seen.has(a.url)) continue;
    seen.add(a.url);
    out.push({ url: a.url, title: a.title, source: a.source, published: a.published, company,
      sector: SECTORS.includes(x.sector) ? x.sector : 'Other', city: String(x.city || 'India').trim().slice(0, 80) || 'India',
      event: x.event, summary: String(x.summary || '').trim().slice(0, 300) });
  }
  return out;
}

/* Sectors hiring now for a place: each event weighted by its kind and by how
   recent it is (half a month halves it). For a city, only that city's (and
   its state's) stories count: a national story says nothing about one city.
   For Remote, Anywhere or no place, every story in India counts; a story
   abroad counts nowhere. */
// "India", an Indian city or state, or blank; not a foreign city or country.
// ponytail: a short list of places abroad that the news names; add one when a foreign story leaks in.
const ABROAD = /\b(usa|us|united states|uk|london|singapore|dubai|uae|indonesia|jakarta|china|japan|germany|europe|australia|canada|new york|san francisco|abroad)\b/i;
const isIndia = (c) => !c || !ABROAD.test(c);
export function sectorScores(signals, { place = '', now = Date.now(), days = 30 } = {}) {
  const p = String(place).trim(), open = !p || /^(anywhere|remote)$/i.test(p);
  const by = new Map();
  for (const s of signals || []) {
    const ev = EVENTS[s.event]; if (!ev) continue;
    const age = (now - Date.parse(s.published || '')) / 864e5;
    if (!(age >= 0 && age <= days)) continue;
    if (!(open || placeMatch([s.city], p))) continue;
    if (open && !isIndia(s.city)) continue;
    const w = ev.w * Math.pow(0.5, age / 15);
    const g = by.get(s.sector) || { sector: s.sector, score: 0, n: 0, events: {}, roles: {}, examples: [] };
    g.score += w; g.n++; g.events[s.event] = (g.events[s.event] || 0) + 1;
    if (ev.w > 0) { for (const r of ev.roles) g.roles[r] = (g.roles[r] || 0) + w; g.examples.push({ ...s, w }); }
    by.set(s.sector, g);
  }
  return [...by.values()].filter((g) => g.score > 0 && g.sector !== 'Other')
    .map((g) => ({ sector: g.sector, score: Math.round(g.score * 10) / 10, n: g.n, events: g.events,
      roles: Object.entries(g.roles).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r]) => r),
      examples: g.examples.sort((a, b) => b.w - a.w).slice(0, 3).map(({ w, ...s }) => s) }))
    .sort((a, b) => b.score - a.score);
}
