// Path building (v1), as src/paths.mjs computes it (2026-12-14).
//
//   node scripts/selfcheck-paths.js     # must print ALL PASS
//
// Offline, made-up people. Guards: the Google Contacts CSV survives quoted
// commas and newlines; a link weakens with silence but never goes dormant
// (floor 0.05); paths stop at maxHops and never loop; an unreachable need
// still gets one cold path; ranking is fit*pathStrength and stable; the next
// task is the first step that is not warm; the same words are never sent
// twice to one person.
'use strict';

let bad = 0;
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) bad++; };
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
const DAY = 86400000, NOW = Date.UTC(2026, 11, 14);
const ago = (d) => new Date(NOW - d * DAY).toISOString();

(async () => {
  const P = await import('../src/paths.mjs');

  // ---- parseGoogleContactsCsv
  const csv = [
    'Name,Given Name,Family Name,E-mail 1 - Type,E-mail 1 - Value,E-mail 2 - Type,E-mail 2 - Value,Organization 1 - Name,Organization 1 - Title',
    '"Rao, Asha",Asha,Rao,* Home,asha@example.com,Work,asha.rao@acme.example,"Acme, Inc.",Engineering Manager',
    'Ben Ode,Ben,Ode,,ben@example.com,,,Zeta,"Head of\nPlatform"',
    'Cy Low,Cy,Low,,,,,,',
  ].join('\n') + '\n';
  const rows = P.parseGoogleContactsCsv(csv);
  ok(Array.isArray(rows) && rows.length === 3, 'csv: three contacts, the embedded newline does not start a row (got ' + (rows && rows.length) + ')');
  const a = rows[0] || {}, b = rows[1] || {}, c = rows[2] || {};
  ok(a.name === 'Rao, Asha' && a.org === 'Acme, Inc.' && a.title === 'Engineering Manager',
    'csv: quoted commas stay inside the field (' + JSON.stringify(a) + ')');
  ok(JSON.stringify(a.emails) === JSON.stringify(['asha@example.com', 'asha.rao@acme.example']), 'csv: both e-mail columns are kept, in order');
  ok(b.name === 'Ben Ode' && b.org === 'Zeta' && /Head of\s+Platform/.test(b.title || ''), 'csv: a quoted newline stays inside the title');
  ok(JSON.stringify(b.emails) === JSON.stringify(['ben@example.com']), 'csv: empty e-mail columns are dropped');
  ok(c.name === 'Cy Low' && Array.isArray(c.emails) && c.emails.length === 0, 'csv: a contact with no e-mail has emails []');

  // ---- linkStrength
  const s = (d) => P.linkStrength({ id: 'x', last_contact: ago(d) }, NOW);
  const seq = [0, 7, 30, 180, 365, 365 * 5].map(s);
  ok(seq.every((v) => v > 0 && v <= 1), 'strength: always in (0,1] (' + seq.map((v) => v.toFixed(3)).join(' ') + ')');
  ok(seq.every((v, i) => i === 0 || v <= seq[i - 1]) && seq[0] > seq[3], 'strength: decays monotonically with silence');
  ok(near(s(365 * 5), 0.05, 1e-6), 'strength: a 5-year-old contact sits at the floor 0.05, not below');
  ok(s(365 * 50) >= 0.05, 'strength: never below 0.05 however old');

  // ---- findPaths
  // seeker S. S->A (A at org1). S->B->C (C at org2). S->D->E->F (F at org3, 3 hops).
  // A<->G cycle, G->S back-edge (old and weak, so S->A stays the best way to A). owner O reachable S->B->O, O has no affiliation.
  const L = (id, f, t, state, d) => ({ id, from_person: f, to_person: t, kind: 'contact', state, strength: null, last_contact: ago(d) });
  const links = [
    L('sa', 'S', 'A', 'warm', 5), L('sb', 'S', 'B', 'weak', 60), L('bc', 'B', 'C', 'warm', 10),
    L('sd', 'S', 'D', 'warm', 1), L('de', 'D', 'E', 'warm', 1), L('ef', 'E', 'F', 'warm', 1),
    L('ag', 'A', 'G', 'warm', 1), L('ga', 'G', 'A', 'warm', 1), L('gs', 'G', 'S', 'weak', 400),
    L('bo', 'B', 'O', 'weak', 400),
  ];
  const affiliations = [
    { person_id: 'A', org_id: 'org1', role: 'eng' }, { person_id: 'C', org_id: 'org2', role: 'pm' },
    { person_id: 'F', org_id: 'org3', role: 'cto' }, { person_id: 'Z', org_id: 'org4', role: 'x' },
  ];
  const needs = [
    { id: 'n1', org_id: 'org1', owner_person_id: null }, { id: 'n2', org_id: 'org2', owner_person_id: null },
    { id: 'n3', org_id: 'org3', owner_person_id: null }, { id: 'n4', org_id: 'org4', owner_person_id: null },
    { id: 'n5', org_id: 'orgX', owner_person_id: 'O' },
  ];
  const ls = (id) => P.linkStrength(links.find((l) => l.id === id));
  const t0 = Date.now();
  const paths = P.findPaths({ seekerPersonId: 'S', links, affiliations, needs, maxHops: 2 });
  ok(Date.now() - t0 < 2000 && Array.isArray(paths), 'paths: returns, the A<->G cycle does not loop');
  const of = (n) => paths.filter((p) => p.needId === n);
  const ids = (p) => p.steps.map((x) => x.linkId).join('>');
  const p1 = of('n1').find((p) => ids(p) === 'sa');
  ok(p1 && !p1.cold && p1.steps[0].state === 'warm' && near(p1.strength, ls('sa'), 1e-6), '1-hop: S->A reaches org1, state warm, strength = linkStrength');
  const p2 = of('n2').find((p) => ids(p) === 'sb>bc');
  ok(p2 && !p2.cold && p2.steps.map((x) => x.state).join() === 'weak,warm' && near(p2.strength, ls('sb') * ls('bc'), 1e-6),
    '2-hop: S->B->C reaches org2, strength is the product');
  ok(paths.every((p) => p.steps.length <= 2), 'maxHops: no path is longer than 2 steps');
  ok(!of('n3').some((p) => ids(p).includes('ef')) && of('n3').length === 1 && of('n3')[0].cold, '3-hop: S->D->E->F is not returned at maxHops=2; n3 goes cold');
  const p3 = P.findPaths({ seekerPersonId: 'S', links, affiliations, needs, maxHops: 3 }).filter((p) => p.needId === 'n3');
  ok(p3.some((p) => ids(p) === 'sd>de>ef' && !p.cold), 'maxHops=3 does find S->D->E->F (the limit is the only reason above)');
  const cold = of('n4');
  ok(cold.length === 1 && cold[0].cold === true && cold[0].strength === 0.05 && JSON.stringify(cold[0].steps) === JSON.stringify([{ linkId: null, state: 'missing' }]),
    'cold: unreachable need gets exactly one cold path, steps [{linkId:null,state:missing}], strength 0.05');
  const p5 = of('n5').find((p) => ids(p) === 'sb>bo');
  ok(p5 && !p5.cold, 'owner: need.owner_person_id reached via S->B->O counts, with no affiliation');
  // A link the seeker marked 'missing' stays missing in the step (nextTask -> engage, not soft_ask).
  const pm = P.findPaths({ seekerPersonId: 'S', links: [L('sm', 'S', 'M', 'missing', 1)], affiliations: [{ person_id: 'M', org_id: 'orgM', role: 'x' }],
    needs: [{ id: 'nm', org_id: 'orgM', owner_person_id: null }] })[0];
  ok(pm && pm.steps[0] && pm.steps[0].state === 'missing', "state: a link stored as 'missing' yields a 'missing' step (got " + (pm && pm.steps[0] && pm.steps[0].state) + ')');
  // Cycle with a high hop cap: no path revisits a person.
  const deep = P.findPaths({ seekerPersonId: 'S', links, affiliations, needs, maxHops: 6 });
  const byId = Object.fromEntries(links.map((l) => [l.id, l]));
  const acyclic = deep.filter((p) => !p.cold).every((p) => {
    const seen = new Set(['S']);
    return p.steps.every((x) => { const to = byId[x.linkId].to_person; if (seen.has(to)) return false; seen.add(to); return true; });
  });
  ok(acyclic, 'cycle: at maxHops=6 no path visits a person twice (incl. back to the seeker)');

  // ---- rankLeads
  const leads = [
    { id: 'l1', fit: 0.9, pathStrength: 0.1 }, { id: 'l2', fit: 0.5, pathStrength: 0.5 }, { id: 'l3', fit: 1, pathStrength: 0.25 },
    { id: 'l4', fit: 0.25, pathStrength: 1 }, { id: 'l5', fit: 0.8, pathStrength: 0.9 },
  ];
  const r = P.rankLeads(leads).map((x) => x.id).join();
  ok(r === 'l5,l2,l3,l4,l1', 'rank: fit*pathStrength desc, ties (0.25) keep input order (got ' + r + ')');
  const many = Array.from({ length: 15 }, (_, i) => ({ id: 'm' + i, fit: 1, pathStrength: 0.5 }));
  ok(P.rankLeads(many).length === 10, 'rank: default k=10 caps the list');
  ok(P.rankLeads(many, 3).map((x) => x.id).join() === 'm0,m1,m2', 'rank: k=3, all tied, stays stable');
  ok(leads[0].id === 'l1', 'rank: the input array is not reordered');

  // ---- nextTask
  const st = (...s) => s.map((state, i) => ({ linkId: 'k' + i, state }));
  const t0m = P.nextTask(st('missing', 'warm'));
  ok(t0m && t0m.stepIndex === 0 && t0m.kind === 'engage' && typeof t0m.channelHint === 'string', 'next: first hop missing -> engage at index 0, with a channelHint');
  const t2 = P.nextTask(st('weak', 'missing'));
  ok(t2 && t2.stepIndex === 0 && t2.kind === 'soft_ask', 'next: first non-warm is weak -> soft_ask at index 0');
  const tc = P.nextTask([{ linkId: null, state: 'missing' }]);
  ok(tc && tc.stepIndex === 0 && tc.kind === 'engage', 'next: a cold path -> engage');
  ok(P.nextTask(st('warm', 'warm')) === null, 'next: every step warm and reached -> null');
  // "All warm but the last hop not reached": the warm people before step i
  // can introduce the seeker, so a later non-warm step is an intro_ask.
  const t1 = P.nextTask(st('warm', 'missing', 'weak'));
  ok(t1 && t1.stepIndex === 1 && t1.kind === 'intro_ask', 'next: warm then missing -> intro_ask at index 1');
  const t3 = P.nextTask(st('warm', 'weak'));
  ok(t3 && t3.stepIndex === 1 && t3.kind === 'intro_ask', 'next: warm then weak -> intro_ask at index 1');

  // ---- isRepeatMessage
  const msgs = [{ to_person_id: 'A', body: 'Hi Asha,  would you   introduce me?' }, { to_person_id: 'B', body: 'Hello Ben' }];
  ok(P.isRepeatMessage(msgs, 'A', '  hi asha, would you introduce ME?\n') === true, 'repeat: same words to the same person, case/space differ -> true');
  ok(P.isRepeatMessage(msgs, 'B', 'Hi Asha, would you introduce me?') === false, 'repeat: the same words to a different person -> false');
  ok(P.isRepeatMessage(msgs, 'A', 'Hi Asha, a new question') === false, 'repeat: different words to the same person -> false');
  ok(P.isRepeatMessage([], 'A', 'x') === false, 'repeat: no messages -> false');

  // ---- placeMatch
  ok(P.placeMatch(['Kolkata, West Bengal, India'], 'Kolkata') === true, 'place: city named in a longer string -> true');
  ok(P.placeMatch(['Calcutta'], 'kolkata') === true, 'place: an old spelling of the same city -> true');
  ok(P.placeMatch(['Bangalore, India'], 'Bengaluru') === true, 'place: Bangalore for Bengaluru -> true');
  ok(P.placeMatch(['Mumbai'], 'Kolkata') === false, 'place: another city -> false');
  ok(P.placeMatch([], 'Kolkata') === false, 'place: a company with no cities is not in Kolkata -> false');
  ok(P.placeMatch(['Mumbai'], '') === true && P.placeMatch(['Mumbai'], 'Anywhere') === true, 'place: blank or anywhere -> true');
  ok(P.placeMatch(['Remote - India'], 'Remote') === true, 'place: remote roles -> true');


  // ---- web research: what is searched, what is read, what is kept
  const q = P.researchQueries('Pocket "FM"', 'Content Lead', 'Anywhere');
  ok(q.length === 3 && q.every((x) => x.startsWith('"Pocket FM"')), 'research: three searches, all about the company');
  ok(!q.some((x) => /Anywhere/.test(x)), 'research: "Anywhere" narrows nothing, so it is not searched for');
  const pages = P.pickPages([{ url: 'https://www.linkedin.com/company/x' }, { url: 'https://news.example.com/a' },
    { url: 'https://news.example.com/b' }, { url: 'https://jobs.lever.co/x/1' }, { url: 'javascript:alert(1)' }]);
  ok(pages[0] === 'https://jobs.lever.co/x/1', 'research: a careers page is read first');
  ok(!pages.some((u) => /linkedin|javascript/.test(u)) && pages.length === 2, 'research: no walled site, no non-web link, one page per site');
  const urls = new Set(['https://jobs.lever.co/x/1', 'https://news.example.com/a']);
  const R = P.cleanResearch({
    roles: [{ title: 'Content Lead', url: 'https://jobs.lever.co/x/1', posted: '2026-11-11', fits_you: true },
            { title: 'Made up', url: 'https://invented.example/9', posted: '2026-12-01' }],
    news: [{ fact: 'Raised money', date: 'last week', url: 'https://news.example.com/a' }],
    verdict: 'apply', approach: { contact_ref: 7, ask: 'referral' } }, { urls, contacts: 2 });
  ok(R.roles.length === 1 && R.roles[0].posted === '2026-11-11', 'research: a role with a link we never saw is dropped');
  ok(R.news[0].date === '', 'research: "last week" is not a date, so none is shown');
  ok(R.approach.contact_ref === null && R.approach.ask === 'cold', 'research: a contact we did not give it cannot be picked');
  ok(P.cleanResearch({}, { urls }).verdict === 'pitch', 'research: no verdict means suggest a role to pitch');

  const far = P.cleanResearch({ verdict: 'apply', roles: [{ title: 'Content Lead', place: 'Jakarta', url: 'https://jobs.lever.co/x/1', fits_you: true }] },
    { urls, home: 'Kolkata, West Bengal, India', relocate: false });
  ok(far.verdict === 'pitch' && far.roles[0].fits_you === false, 'research: a Jakarta role is not a fit for someone in Kolkata who will not move');
  const remoteR = P.cleanResearch({ verdict: 'apply', roles: [{ title: 'Content Lead', place: 'Remote', url: 'https://jobs.lever.co/x/1', fits_you: true }] },
    { urls, home: 'Kolkata, India', relocate: false });
  ok(remoteR.verdict === 'apply', 'research: a remote role still fits');
  console.log(bad ? `${bad} FAILED` : 'ALL PASS');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
