// Market signals, as src/signals.mjs computes them (2026-12-18).
//
//   node scripts/selfcheck-signals.js     # must print ALL PASS
//
// Offline, made-up headlines. Guards: RSS reads into articles (entities,
// CDATA, Google's " - Publisher" suffix); an event the model returns is kept
// only when it points at an article we sent, so its link and date are never
// the model's; sectors score by event weight and recency, layoffs count
// against, a story abroad counts nowhere in India and a national one half.
'use strict';

let bad = 0;
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) bad++; };
const NOW = Date.UTC(2026, 11, 18), ago = (d) => new Date(NOW - d * 864e5).toISOString().slice(0, 10);

(async () => {
  const S = await import('../src/signals.mjs');

  const xml = `<rss><channel>
    <item><title>Zeta Foods raises &#8377;50 crore to expand to Kolkata - Inc42</title><link>https://news.example.com/a</link>
      <pubDate>Tue, 16 Dec 2026 09:00:00 GMT</pubDate><source url="https://inc42.com">Inc42</source></item>
    <item><title><![CDATA[Opinion: why markets &amp; startups wobble]]></title><link>https://news.example.com/b</link><pubDate>bad</pubDate></item>
    <item><title>No link here</title></item>
  </channel></rss>`;
  const items = S.parseRss(xml);
  ok(items.length === 2, 'rss: two articles, the one with no link is dropped');
  ok(items[0].title === 'Zeta Foods raises ₹50 crore to expand to Kolkata', 'rss: entities decoded, publisher suffix removed (' + items[0].title + ')');
  ok(items[0].published === '2026-12-16' && items[1].published === '', 'rss: a date, or none when the feed gives junk');
  ok(items[1].title === 'Opinion: why markets & startups wobble', 'rss: CDATA read');

  const ev = S.cleanEvents({ e: [
    { i: 0, company: 'Zeta Foods', sector: 'Agritech & food', city: 'Kolkata', event: 'funding', summary: 'Raised money to expand.' },
    { i: 0, company: 'Zeta Foods', sector: 'Agritech & food', city: 'Kolkata', event: 'expansion' },
    { i: 7, company: 'Ghost Ltd', sector: 'SaaS & AI', event: 'funding' },
    { i: 1, company: 'Someone', sector: 'Made-up sector', event: 'rumour' },
  ] }, items);
  ok(ev.length === 1 && ev[0].url === 'https://news.example.com/a', 'events: one per article; an index we never sent and an unknown event are dropped');
  ok(ev[0].published === '2026-12-16' && ev[0].title.startsWith('Zeta'), 'events: link, title and date come from the article, not the model');
  ok(S.cleanEvents({ e: [{ i: 9, company: 'Ghost Ltd', sector: 'SaaS & AI', event: 'funding' }] }, items).length === 0, 'events: an article number we never sent is dropped, not matched to another article');
  ok(S.cleanEvents({ e: [{ i: 0, company: 'X', sector: 'Nope', event: 'launch' }] }, items)[0].sector === 'Other', 'events: an unknown sector becomes Other');

  const sig = [
    { sector: 'Agritech & food', event: 'funding', city: 'Kolkata', published: ago(2), company: 'Zeta' },
    { sector: 'Agritech & food', event: 'expansion', city: 'India', published: ago(5), company: 'Ypsi' },
    { sector: 'SaaS & AI', event: 'funding', city: 'Bengaluru', published: ago(1), company: 'Q' },
    { sector: 'SaaS & AI', event: 'layoff', city: 'Bengaluru', published: ago(1), company: 'Q2' },
    { sector: 'Fintech & BFSI', event: 'funding', city: 'Singapore', published: ago(1), company: 'Far' },
    { sector: 'Edtech', event: 'funding', city: 'Kolkata', published: ago(90), company: 'Old' },
  ];
  const kol = S.sectorScores(sig, { place: 'Kolkata', now: NOW });
  ok(kol[0] && kol[0].sector === 'Agritech & food', 'sectors: Kolkata leads with the sector that has a Kolkata event');
  ok(!kol.some((g) => g.sector === 'Fintech & BFSI'), 'sectors: a story in Singapore counts nowhere in India');
  ok(kol[0].n === 1, 'sectors: in a city, a national story does not count (' + kol[0].n + ')');
  ok(S.sectorScores([{ sector: 'Retail & FMCG', event: 'expansion', city: 'West Bengal', published: ago(1), company: 'W' }], { place: 'Kolkata', now: NOW }).length === 1, 'sectors: West Bengal counts for Kolkata');
  ok(!S.sectorScores([{ sector: 'Retail & FMCG', event: 'expansion', city: 'Bengaluru', published: ago(1), company: 'B' }], { place: 'Kolkata', now: NOW }).length, 'sectors: Bengaluru is not Bengal');
  ok(!kol.some((g) => g.sector === 'Edtech'), 'sectors: a 90-day-old story is past the window');
  ok(!kol.some((g) => g.sector === 'SaaS & AI'), 'sectors: Bengaluru news does not count in Kolkata');
  ok(kol[0].roles.includes("Founder's Office") && kol[0].examples[0].company === 'Zeta', 'sectors: generalist roles and the strongest example come with it');
  const blr = S.sectorScores(sig, { place: 'Bengaluru', now: NOW }).find((g) => g.sector === 'SaaS & AI');
  ok(blr && blr.score === 0 || !blr, 'sectors: a layoff cancels an equal funding round (' + (blr && blr.score) + ')');
  const any = S.sectorScores(sig, { place: 'Remote', now: NOW });
  ok(!any.some((g) => g.sector === 'Fintech & BFSI') && any.some((g) => g.sector === 'Agritech & food'), 'sectors: remote or anywhere counts every story in India, none abroad');

  console.log(bad ? `${bad} FAILED` : 'ALL PASS');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
