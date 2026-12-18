// The pipeline, declared.   Rendered by scripts/pipeline-map.js
//
// Nothing here is inferred from an AST, because the facts worth drawing are not
// in the syntax: which branch means what, what costs a credit, where a row is
// dropped on purpose. Those are read out of the code by a human once and then
// held in place by three machine checks -- see the header of pipeline-map.js.
//
// Rules for editing this file:
//   * Anchor a declaration, never a line number and never comment text.
//   * Write {MIN_FIT}, never 50. Values come from source.
//   * A node's `note` is the point. The diagram shows shape; the note says why.
//   * If a check fails because you renamed something, fix the anchor here in the
//     same commit. If it fails because you ADDED an action, table or section,
//     the map is genuinely missing something -- add a node or scope it out.
//
// The maintenance cost is real: ~60 anchors, and every new edge-function action
// or SQL object needs a decision. That cost is the price of the diagram being
// worth trusting. A generator that inferred everything would be free, and worth
// nothing.

module.exports = {
  constants: [
    { name: 'TOK_CAP',             file: 'index.html' },
    { name: 'COST', file: 'supabase/functions/api/index.ts', object: true },
    { name: 'LLM_COST', file: 'supabase/functions/api/index.ts', object: true },
    { name: 'LLM_TOK_CAP', file: 'supabase/functions/api/index.ts' },
    { name: 'DS_MODELS',  file: 'index.html',                        strings: true },
    { name: 'LLM_MODELS', file: 'supabase/functions/api/index.ts',   strings: true },
    { name: 'FLAG_P',     file: 'index.html' },
    { name: 'JUDGE_BATCH',     file: 'index.html' },
    { name: 'MAX_JUDGE_BATCH', file: 'supabase/functions/api/index.ts' },
    { name: 'JUDGE_FLAG_CODES', file: 'supabase/functions/_shared/judge.ts', array: true },
    { name: 'FIT_W',            file: 'index.html',                          keys:  true },
    { name: 'JUDGE_SCORE_DIMS', file: 'supabase/functions/_shared/judge.ts', array: true },
    { name: 'JUDGE_EXEMPLAR_CAP', file: 'supabase/functions/_shared/judge.ts' },
  ],

  /* ── invariants ──────────────────────────────────────────────────────────
     Two constants in two runtimes that have to hold the same value, where
     nothing in either file can tell. Unlike the rest of this spec these are not
     about the diagram at all -- they are here because this is the one program
     that already reads named constants out of every runtime, and a check with
     no home does not get written. */
  invariants: [
    { equal: ['TOK_CAP', 'LLM_TOK_CAP'],
      why: 'The browser sends max_tokens: TOK_CAP and the edge function clamps it to LLM_TOK_CAP.\n' +
           '        If the server number is the smaller one every hosted call is silently trimmed below\n' +
           '        what the app asked for, and the only symptom is truncated JSON that grabJSON throws on\n' +
           '        -- after the credit was spent. If the app number is the smaller one the extra ceiling\n' +
           '        on the server is dead. Move one, move both, in the same commit.' },

    { equal: ['DS_MODELS', 'LLM_MODELS'],
      why: 'The same tier name has to mean the same model on both paths. index.html picks the\n' +
           '        model itself when the user brought their own key; the edge function picks it from\n' +
           '        its own whitelist when we are paying. If the two maps drift, the same button scores\n' +
           '        on a different model depending on whose key paid, and nothing anywhere says so --\n' +
           '        the scores just stop being comparable between users.' },

    { equal: ['JUDGE_BATCH', 'MAX_JUDGE_BATCH'],
      why: 'The browser slices a search into batches of JUDGE_BATCH postings; the edge function\n' +
           '        rejects any batch longer than MAX_JUDGE_BATCH. If the app number is the larger one\n' +
           '        every full batch comes back 400 and a whole search goes unjudged -- and scoreAndCut\n' +
           '        catches that by design, so the symptom is not an error but flags quietly missing\n' +
           '        from every row. If the server number is the larger one its ceiling is dead.' },

    { equal: ['FIT_W', 'JUDGE_SCORE_DIMS'],
      why: 'The same pairing as FLAG_CODES, for the scores: judge.ts decides which Score\n' +
           '        questions Jev is asked, and FIT_W in index.html decides which answers are composed\n' +
           '        into a fit number and at what weight. A dimension asked but not weighted is paid\n' +
           '        for and thrown away; one weighted but not asked contributes nothing at all, because\n' +
           '        fitFromJudgment normalises by the weight it actually found -- so the number stays\n' +
           '        plausible and the weights stop meaning what they say. This compares the SET, not\n' +
           '        the weights: 0.6/0.4/0.15 is a judgement call nothing here can check, and whether a\n' +
           '        dimension exists at all is not.' },
  ],

  diagrams: [
    { id: 'board', file: 'JT Board Search', title: 'Board search — the long path',
      intro: 'From the click to the first saved row: query building, the free triage, and what gets thrown away before anything is paid for.',
      neighbours: ['JT Edge Function', 'JT Scoring', 'JT Storage'] },
    { id: 'server', file: 'JT Edge Function', title: 'The edge function',
    intro: 'One POST, nineteen actions, a service-role key. The server is a credential broker and a meter for eighteen of them \u2014 it holds no per-user job table, and the one action that does read jobs, index_search, reads the SHARED corpus that belongs to nobody.',
      neighbours: ['JT Credits', 'JT Scoring'] },
    { id: 'scoring', file: 'JT Scoring', title: 'Scoring',
      intro: 'The only step that costs money per job, and the only one whose output is a judgement rather than a fact.',
      neighbours: ['JT Credits', 'JT Storage'] },
    { id: 'storage', file: 'JT Storage', title: 'Storage and sync',
      intro: 'Where a job actually lives: one row per job, last writer wins within a row \u2014 and the blob it used to live in, still written, no longer read.',
      neighbours: ['JT Corpus'] },
    { id: 'corpus', file: 'JT Corpus', title: 'The corpus \u2014 where the free rows come from',
      intro: 'The half of the system that runs on nobody\u2019s behalf. No user triggers it, no credit is spent in it, and the rows it produces are shared: a nightly crawl of what the boards publish themselves, and the set difference that decides what is still real.',
      neighbours: ['JT Storage', 'JT Edge Function'] },
    { id: 'credits', file: 'JT Credits', title: 'Credits and the ledger',
      intro: 'Three places money is spent, four places it comes back, and what the usage ledger records about each.',
      neighbours: ['JT Edge Function'] },
  ],

  nodes: {
    /* ── intake ─────────────────────────────────────────────────────────── */
    /* ── board search ───────────────────────────────────────────────────── */
    'bd.hosted':   { diagram: 'board', group: 'build the queries', kind: 'net', label: "hosted('board_search')",
      anchor: { file: 'index.html', fn: 'hosted' }, section: 'Credits',
      note: 'Unwraps the edge-function error body. NEEDCREDITS is the one case that opens a dialog rather than throwing a message.' },

    /* ── edge function ──────────────────────────────────────────────────── */
    'sv.auth':    { diagram: 'server', group: 'every request', kind: 'branch', label: 'auth gate — 401 if no user',
      anchor: { file: 'supabase/functions/api/index.ts', re: 'await admin\\.auth\\.getUser\\(token\\)' },
      note: 'The function holds the service-role key and bypasses RLS entirely, so this user object is the ONLY thing scoping any query.' },
    'sv.switch':  { diagram: 'server', group: 'every request', kind: 'branch', label: 'switch (action)',
      anchor: { file: 'supabase/functions/api/index.ts', re: 'switch \\(b\\.action\\)' },
      note: 'One POST route, no path routing. An unmatched action is a 400.' },
    'sv.packs':   { diagram: 'server', group: 'actions', kind: 'sync', label: 'packs',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'packs' }, note: 'Credit pack prices. Free, but still behind the auth gate.' },
    'sv.board':   { diagram: 'server', group: 'actions', kind: 'credit', label: 'board_search — {COST.boardSearch} credits',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'board_search' },
      note: 'Fans out to six API sources and up to six Apify actors in parallel. One charge for the lot.' },
    'sv.fill':    { diagram: 'server', group: 'actions', kind: 'sync', label: 'direction_fill — free, once per direction',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'direction_fill' },
      note: 'A new direction gets jobs before anyone has searched it: the free API sources plus one scraper (Naukri in India, else Indeed at half rows), deposited into the shared corpus. No credit; bounded instead by once per person per direction and FILL_PER_DAY, read back from usage_events.' },
    'sv.pulse':   { diagram: 'server', group: 'actions', kind: 'sync', label: 'company_pulse — what a company publishes',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'company_pulse' },
      note: 'For the Companies tab: the company\'s own site (accounts, careers page, feed), Google News for its name, its blog, YouTube and public Telegram channel. Free sources only; no LinkedIn, X or Facebook. Returns trimmed text and calls no model; the app\'s own AI call reads it, and keeps a way of working only if its quote is really in the text. PULSE_PER_DAY per person.' },
    'sv.page':    { diagram: 'server', group: 'actions', kind: 'sync', label: 'page_text — one official page, free',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'page_text' },
      note: 'For the deadlines route: the text of an exam or fellowship\'s own page, so the app can read the closing date off it. With follow, also the page\'s two likeliest notice links (noticeLinks: the link must say notification, apply, last date...; a PDF scores higher), PDFs read with unpdf. Open web only (safeUrl), PAGES_PER_DAY per person. Calls no model; the app\'s AI call reads it, and a date is kept only if its quote is really on the page (deadlineOk).' },
    'sv.render':  { diagram: 'server', group: 'actions', kind: 'net', label: 'page_render — the same, in a real browser',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'page_render' },
      note: 'For official pages a plain fetch cannot read (IBPS, WBPSC and WBPRB refuse the connection; SSC is built by script): apify~rag-web-browser with Playwright through an Indian residential proxy (those sites refuse overseas visitors), run synchronously inside the 150s wall clock, ~$0.02 a page. Follows notice links like page_text, a plain fetch first. Shares PAGES_PER_DAY; logged at cost, not charged.' },
    'sv.places':  { diagram: 'server', group: 'actions', kind: 'credit', label: 'places_start — one board search',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'places_start' },
      note: 'For the local route: one Google Maps run (compass~crawler-google-places, ~$0.004 a place, 30 places) over a few kinds of place near the person. Charged as a board search so the free searches cover it; refunded if it does not start. Polled and collected by apify_status / apify_items (source places), which never deposit it into the corpus.' },
    'sv.report':  { diagram: 'server', group: 'actions', kind: 'sync', label: 'search_report',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'search_report' },
      note: 'Client-reported yield per source. Validated: must be the caller\'s own search, under 15 minutes old, not already reported.' },
    'sv.llm':     { diagram: 'server', group: 'actions', kind: 'credit', label: 'llm — {LLM_COST.pro} pro / {LLM_COST.flash} flash',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'llm' },
      note: 'The server sees an opaque prompt string. It does no scoring of its own and knows nothing about jobs.' },
    'sv.judge':   { diagram: 'server', group: 'actions', kind: 'credit', label: 'judge — {COST.llm} credit',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'judge' },
      note: 'The scoring prompt\'s c and f fields, moved off DeepSeek onto a typed System One judgment: one choice (confidence), two scores (capability and targeting) and one noul per flag. One credit, refunded if Jev fails.' },
    'sv.judgeBatch': { diagram: 'server', group: 'actions', kind: 'credit', label: 'judge_batch — {COST.llm} credit',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'judge_batch' },
      note: 'The same judgment for up to {MAX_JUDGE_BATCH} postings. Jev takes one state per request, so the server still makes one call per posting and only the round trip and the charge are batched -- which is what makes judging a whole search cost one credit instead of three hundred. A partial batch keeps the credit; a batch where every posting failed refunds.' },
    'sv.apStart': { diagram: 'server', group: 'actions', kind: 'credit', label: 'apify_start — {COST.apifyQuery} per query',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'apify_start' } },
    'sv.idxsearch': { diagram: 'server', group: 'actions', kind: 'db', label: 'index_search \u2014 the corpus, free',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'index_search' },
      note: 'Free because the rows were acquired once and are served to everyone: there is no vendor call to meter. board_search spends 25 credits to buy 30 rows for one person; this reads 353,604 already paid for. Not a replacement -- the corpus lags about a week outside Naukri latest-jd -- but it is the cheap first look that should happen before anything is spent.' },
    'sv.mantiks': { diagram: 'server', group: 'actions', kind: 'credit', label: 'mantiks_contact — one contact, refunded on a miss',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'mantiks_contact' },
      note: 'Two calls: find the posting in Mantiks (free), then ask who owns the req (1 lead credit). Tried before the Google roster; a miss refunds the user and falls through, so the question is never billed twice.' },
    'sv.apStat':  { diagram: 'server', group: 'actions', kind: 'net', label: 'apify_status',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'apify_status' } },
    'sv.apItems': { diagram: 'server', group: 'actions', kind: 'net', label: 'apify_items',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'apify_items' },
      note: 'Free to call, but this is where the real scrape cost is finally known and logged.' },
    'sv.apAbort': { diagram: 'server', group: 'actions', kind: 'net', label: 'apify_abort',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'apify_abort' },
      note: 'Walking away from a run without aborting it is the one way to spend money for nothing.' },
    'sv.order':   { diagram: 'server', group: 'actions', kind: 'net', label: 'order — Razorpay',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'order' } },
    'sv.verify':  { diagram: 'server', group: 'actions', kind: 'db', label: 'verify — HMAC, then grant',
      anchor: { file: 'supabase/functions/api/index.ts', case: 'verify' } },
    'sv.deposit': { diagram: 'server', group: 'actions', kind: 'db', label: 'depositIndex \u2014 a paid search feeds the corpus',
      anchor: { file: 'supabase/functions/api/index.ts', fn: 'depositIndex' },
      note: 'job_index used to be written ONLY by the offline crawler, so a user spent 25 credits, the rows went to their own public.jobs, and the corpus learned nothing -- acquisition paid for once and used once, by one person. These are also the rows it is short of: 8,082 full against 340,907 thin, and only a full row can be judged. Deposited BEFORE the caller scores and cuts, because a role wrong for this person is not wrong for everyone. Full rows upsert; thin rows insert only when the key is absent, so a short search snippet can never overwrite a crawler row that had a real description. Best-effort like logUsage: the search is already paid for and a corpus write must never fail it.' },
    'sv.runs':    { diagram: 'server', group: 'actions', kind: 'db', label: 'apify_runs — who owns this run',
      anchor: { file: 'billing.sql', sql: 'public.apify_runs' },
      note: 'RLS on with zero policies: server-only by construction. Every apify_status and apify_items call checks ownership here first, and aborted_at records when the reaper below dealt with the row.' },
    'sv.reap':    { diagram: 'server', group: 'actions', kind: 'net', label: 'reap-apify — scheduled, every 5 min',
      anchor: { file: 'supabase/functions/reap-apify/index.ts', const: 'ORPHAN_MINUTES' },
      note: 'The second edge function, and the only thing here nobody clicks. A run whose browser stopped polling -- closed tab, dropped network -- keeps running and keeps billing on our Apify account until its own timeout; 23 runs started against 16 returning results is the measurement that says so. Anything still alive 15 minutes after it started is orphaned by definition, because the longest timeout the api function asks for is 11. Aborts it, stamps aborted_at so the next pass leaves it alone, and writes one usage_events row of kind error with reason orphan_abort -- which is what makes the orphan rate a number rather than a suspicion.' },

    /* ── scoring ────────────────────────────────────────────────────────── */
    'sc.claude':  { diagram: 'scoring', group: 'browser', kind: 'branch', label: 'claude — own key, or ours?',
      anchor: { file: 'index.html', fn: 'claude' }, section: 'LLM',
      note: 'No local key plus cloud available means the hosted route and a credit. A local key goes direct to DeepSeek or Anthropic and costs nothing here.' },
    'sc.deepseek': { diagram: 'scoring', group: 'server', kind: 'net', label: 'DeepSeek — {LLM_MODELS.flash} here, {LLM_MODELS.pro} elsewhere',
      anchor: { file: 'supabase/functions/api/index.ts', re: 'const model = LLM_MODELS\\[' },
      note: 'The browser sends a tier name, never a model id -- our key pays, so the model is chosen server-side from a whitelist and an unknown tier falls back to pro. Board search is the one caller that asks for flash; every other feature is one call per click and stays on pro. Anthropic exists in this app but is client-side only, on the user\'s own key.' },
    'sc.refund':  { diagram: 'scoring', group: 'server', kind: 'credit', label: 'refund on empty or malformed',
      anchor: { file: 'supabase/functions/api/index.ts', fn: 'refund' },
      note: 'Charged first, so every failure path after the charge has to give it back. This was a real bug once: charged, then collapsed into "Server error".' },
    'sc.grab':    { diagram: 'scoring', group: 'back in the browser', kind: 'sync', label: 'grabJSON',
      anchor: { file: 'index.html', fn: 'grabJSON' }, section: 'LLM',
      note: 'Strips code fences and slices first { to last }. Throws on malformed output, which is caught one level up.' },
    'sc.judgeMany': { diagram: 'scoring', group: 'back in the browser', kind: 'credit', label: 'judgeMany \u2014 {COST.llm} credit per {JUDGE_BATCH}',
      anchor: { file: 'index.html', fn: 'judgeMany' }, section: 'Credits',
      note: 'What makes judging a whole search affordable: one charge and one round trip for {JUDGE_BATCH} postings, against one per job on the rescore path. The server still makes one Jev call per posting \u2014 Jev takes one state per request, and postings sharing a state would distract each other \u2014 so what is batched here is the trip and the meter, never the judgement itself. Runs once after the whole scoring loop rather than per batch of {SCORE_BATCH}, which is the difference between a handful of charges for a search and dozens. It carries one thing that is not a posting: the exemplar, the job the person said at intake they would apply to today, capped at {JUDGE_EXEMPLAR_CAP} chars and sent once per batch because it is the comparable the whole batch is measured against. Empty for anyone who skipped that field, and empty means judge.ts omits the fit_exemplar question entirely rather than asking it about nothing — so the third of the three fit dimensions is the only one that is conditional, and no tokens are spent on it for a profile that has no exemplar.' },
    /* ── storage ────────────────────────────────────────────────────────── */
    'st.save':    { diagram: 'storage', group: 'browser', kind: 'sync', label: 'save',
      anchor: { file: 'index.html', fn: 'save' }, section: 'rows: profiles and jobs',
      note: 'Writes the blob every time, and the rows as well once this account has migrated. The blob is no longer read at that point \u2014 it is the offline copy and the rollback, and a rollback copy is only worth keeping if it is current.' },
    'st.saveRows': { diagram: 'storage', group: 'browser', kind: 'sync', label: 'saveRows \u2014 only what changed',
      anchor: { file: 'index.html', fn: 'saveRows' }, section: 'rows: profiles and jobs',
      note: 'Diffs this browser\'s rows against what the server was last known to hold and sends the difference. Profiles go first, because a job row references profiles.id and the insert policy checks it. A job that left the list is marked deleted, not removed: an offline tab still holds it and would otherwise add it back.' },
    'st.coerce':  { diagram: 'storage', group: 'browser', kind: 'sync', label: 'jobRow / coerceJob \u2014 27 strings <-> a typed row',
      anchor: { file: 'index.html', fn: 'jobRow' }, section: 'rows: profiles and jobs',
      note: 'Every field of every job is a string in this app; a row is typed. Anything a column cannot hold unchanged \u2014 a CSV date of "12/03/2025", a fit of 72.5 \u2014 is kept verbatim in extras and laid back over the row on read, because dropping it would be a silent permanent edit to somebody\'s data. scripts/selfcheck-rows.js asserts the round trip.' },
    'st.migrate': { diagram: 'storage', group: 'browser', kind: 'branch', label: 'migrateRows \u2014 blob to rows, once',
      anchor: { file: 'index.html', fn: 'migrateRows' }, section: 'rows: profiles and jobs',
      note: 'Counts the rows back before setting triage:migrated. A migration that reports success and did not run is how you lose everything in one step \u2014 on a mismatch it stays on the blob and says so.' },
    'st.put':     { diagram: 'storage', group: 'browser', kind: 'branch', label: 'put — local only, or sync too?',
      anchor: { file: 'index.html', fn: 'put' }, section: 'accounts and cloud sync', body: 'b7e77f',
      note: 'The local write always happens first, so a failed sync never loses work.' },
    'st.localOnly': { diagram: 'storage', group: 'browser', kind: 'sync', label: 'LOCAL_ONLY — keys never leave the device',
      anchor: { file: 'index.html', const: 'LOCAL_ONLY' }, section: 'accounts and cloud sync',
      note: 'The user\'s own DeepSeek and Apify keys match this and are deliberately never synced.' },
    'st.putLocal': { diagram: 'storage', group: 'browser', kind: 'db', label: 'putLocal — localStorage',
      anchor: { file: 'index.html', fn: 'putLocal' }, section: 'accounts and cloud sync' },
    'st.down':    { diagram: 'storage', group: 'browser', kind: 'branch', label: 'CLOUD_DOWN latch',
      anchor: { file: 'index.html', const: 'cloudDown' }, section: 'accounts and cloud sync',
      note: 'Latches on the first timeout so one dead call does not become four serial 8-second hangs.' },
    'st.blob':    { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'user_state \u2014 the blob, and the small keys',
      anchor: { file: 'schema.sql', sql: 'public.user_state' },
      note: 'Was the only store: every job inside one text column, so a new job rewrote the whole list and two tabs searching at once lost one tab\'s work. Still written on every save as the offline copy and the rollback, and still the home of the keys that are not rows \u2014 triage:current, triage:auto, triage:migrated \u2014 but once an account has migrated, nothing reads the job blob.' },
    'st.profiles': { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'profiles \u2014 one row per profile',
      anchor: { file: 'schema.sql', sql: 'public.profiles' },
      note: 'Keyed by the app\'s own p_... id as well as a uuid, because DB.profiles is keyed by that string and a uuid the app never sees could not rebuild it. Carries the role and discoverable stubs the employer side will need.' },
    'st.jobs':    { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'jobs \u2014 one row per job',
      anchor: { file: 'schema.sql', sql: 'public.jobs' },
      note: 'Unique on (profile_id, job_key), where job_key is keyOf \u2014 the identity the app already used to mean "have I seen this posting". Two tabs editing two different jobs now write two different rows. Two tabs editing the same job still lose one: last writer wins, deliberately, because the alternative is a conflict screen in an app with nowhere to put one.' },
    'st.prune':   { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'prune_index \u2014 forget what died a month ago',
      anchor: { file: 'schema.sql', sql: 'public.prune_index' },
      note: 'A board\u2019s live inventory does not grow: Naukri holds ~350k and takes in ~10,088 a day while a comparable number expire, so a corpus that deletes the dead is a constant size and one that keeps them fills a 500 MB tier in about two weeks. Closed rows only, older than 30 days, and never a posting anyone is tracking -- the day someone opens a row to find out what happened is exactly the day this would otherwise have deleted the answer.' },
    'st.search':  { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'search_index() \u2014 title match over the corpus',
      anchor: { file: 'schema.sql', sql: 'public.search_index' },
      note: 'Narrows to the final candidates BEFORE joining job_checks: the obvious order took 5.6s because ~1,949 title matches each cost a 1.4ms lookup into a 151 MB table, and limiting first takes it to 25ms. Deduped on dedup_key, or one recruiter listing a role in nine cities takes nine of twelve slots -- measured, not feared -- and the collapsed count is returned so the caller can say so rather than hide it. simple and not english: stemming would merge Engineer with Engineering Manager, which are different jobs.' },
    'st.index':   { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'job_index \u2014 the shared corpus',
      anchor: { file: 'schema.sql', sql: 'public.job_index' },
      note: 'Shared for the same reason as job_checks: acquiring a posting costs ~16x what deciding about it costs, so the row bought once and served to everyone is the only one that scales. public.jobs is what a person has chosen to track; this is everything known. Two tiers -- a full row carries a real description and can be judged, a thin row comes from a board sitemap and carries none, so it is a shortlist candidate and never an answer. dedup_key is generated rather than written, because the same role posted to five boards has five urls and a key each caller computes is a key that disagrees with itself.' },
    'st.exams':   { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'exam_deadlines \u2014 exam dates, read once for everyone',
      anchor: { file: 'schema.sql', sql: 'public.exam_deadlines' },
      note: 'Like job_checks, a fact about the thing and not the person: an exam\u2019s last date. Written every 4 days by the edge function\u2019s exam_refresh (service key only, from .github/workflows/exams.yml), one body per call, keeping only a date or a closed cycle whose quote passed _shared/deadline.js. The app lays it on deadline rows of known bodies (applyExamCorpus) and reads pages per person only for the rest.' },
    'st.cos':     { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'company_stats \u2014 who is hiring, read once for everyone',
      anchor: { file: 'schema.sql', sql: 'public.company_stats' },
      note: 'Facts about a company\u2019s hiring that the index and job_checks already hold: roles open, new this week, how long roles stay up, titles posted more than once, a name-rule agency flag. Rebuilt after every nightly crawl (refresh_company_stats, from refresh.sh); the app reads it with company_stats_for(names) and hands the facts to the scorer as hiring.' },
    'st.checks':  { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'job_checks \u2014 is the posting still listed',
      anchor: { file: 'schema.sql', sql: 'public.job_checks' },
      note: 'The one table here that is not per-user, and that is the point: whether a posting is still listed is a fact about the posting, so checking it once serves everyone who holds it. Written by scripts/index/verify.js through the service role; readable by any signed-in user and writable by none, since there is no user_id to scope by and a job_key is only a url. Liveness is a set difference over the boards\u2019 own daily indexes, never a fetch \u2014 every job url sampled returned 403, and naukri.com/robots.txt disallows AI crawlers outright.' },
    'st.names':   { diagram: 'storage', group: 'Supabase', kind: 'db', label: 'usernames',
      anchor: { file: 'schema.sql', sql: 'public.usernames' },
      note: 'Claimed by the only trigger in the schema, which fires on account creation and never on a job.' },

    /* ── credits ────────────────────────────────────────────────────────── */
    'cr.spendSearch': { diagram: 'credits', group: 'spend', kind: 'credit', label: 'spend_search',
      anchor: { file: 'billing.sql', sql: 'public.spend_search' },
      note: 'Free pot first, then paid balance, then null. Every pot check sits inside the UPDATE WHERE, so two parallel calls cannot both spend the last credit. When the free searches run out it also flips free_tier off — which is the moment free AI scoring ends.' },
    'cr.spendLlm':    { diagram: 'credits', group: 'spend', kind: 'credit', label: 'spend_llm',
      anchor: { file: 'billing.sql', sql: 'public.spend_llm' },
      note: 'The free branch decrements by the amount asked for, never below zero; a call larger than the remaining free balance falls through to paid credits.' },
    'cr.refundFree':  { diagram: 'credits', group: 'give back', kind: 'credit', label: 'refund_free',
      anchor: { file: 'billing.sql', sql: 'public.refund_free' } },
    'cr.add':         { diagram: 'credits', group: 'give back', kind: 'credit', label: 'add_credits',
      anchor: { file: 'billing.sql', sql: 'public.add_credits' } },
    'cr.paid':        { diagram: 'credits', group: 'give back', kind: 'db', label: 'mark_order_paid',
      anchor: { file: 'billing.sql', sql: 'public.mark_order_paid' },
      note: 'Idempotent by a status guard, so an order can never be credited twice however many times the webhook fires.' },
    'cr.credits':     { diagram: 'credits', group: 'tables', kind: 'db', label: 'credits',
      anchor: { file: 'billing.sql', sql: 'public.credits' },
      note: 'Select-own only, with no insert or update policy at all — a user cannot top themselves up.' },
    'cr.orders':      { diagram: 'credits', group: 'tables', kind: 'db', label: 'orders',
      anchor: { file: 'billing.sql', sql: 'public.orders' } },
    'cr.usage':       { diagram: 'credits', group: 'tables', kind: 'db', label: 'usage_events — the ledger',
      anchor: { file: 'billing.sql', sql: 'public.usage_events' },
      note: 'Five kinds: api, error, scrape, llm, yield. The error rows exist because a source that threw every time was otherwise indistinguishable from one that was never called.' },
    'cr.log':         { diagram: 'credits', group: 'tables', kind: 'db', label: 'logUsage — never throws',
      anchor: { file: 'supabase/functions/api/index.ts', fn: 'logUsage' },
      note: 'Accounting must not be able to fail a request that already succeeded.' },

    /* ── render ─────────────────────────────────────────────────────────── */
    /* Nothing in this group runs in a browser or on a request. It is the only
       part of the system with no user attached, which is exactly why it can be
       shared -- and why it is the part most likely to be forgotten, since no
       screen goes blank when it stops. */
    'cx.refresh': { diagram: 'corpus', group: 'the nightly pass', kind: 'entry', label: 'refresh.sh \u2014 crawl, deposit, harvest, verify',
      anchor: { file: 'scripts/index/refresh.sh', re: '^say "1/5' },
      note: 'Seven steps, and deliberately a shell script: each one is already a program with its own flags and its own failure mode, so an orchestrator would only add a layer that can fail in ways none of them can. set -e means a failed step stops the pass rather than pushing a half-built corpus over a good one. The value is in the SERIES, not any single run -- liveness is a set difference, so run one closes nothing and every run after it closes what left the boards since.' },
    'cx.urls':    { diagram: 'corpus', group: 'the nightly pass', kind: 'db', label: 'corpus-urls.js - what the corpus took in',
      anchor: { file: 'scripts/index/corpus-urls.js', re: '^const SB = ' },
      note: 'job_index has no url column on purpose (dropping it returned 81 MB), so the key IS the url and rebuilding it is a substring rather than a guess. Reads the last week rather than all of it: a naukri sitemap row is never an ATS link, and 340k of them re-read every morning is a slow way to learn nothing.' },
    'cx.harvest': { diagram: 'corpus', group: 'the nightly pass', kind: 'sync', label: 'harvest-slugs.js - a paid row buys a free board',
      anchor: { file: 'scripts/index/harvest-slugs.js', fn: 'slugOf' },
      note: 'The only version of acquisition that gets CHEAPER as it runs. A paid row is not just a job: for anyone on Greenhouse/Lever/Ashby it carries a slug, and a slug is the whole board of that company, free, for as long as they keep hiring - about 103 jobs each, measured on the seed list. --verify asks each board for its jobs before the list grows, because a slug that 404s is not a discovery but a failed crawl tomorrow. New slugs land in sources.json and are pulled by the NEXT pass. The host patterns are sliced out of the ATS table in index.html rather than copied, so they cannot drift.' },
    'cx.sitemap': { diagram: 'corpus', group: 'what the boards publish', kind: 'net', label: 'sitemap-jobs.js \u2014 a board\u2019s own index',
      anchor: { file: 'scripts/index/sitemap-jobs.js', fn: 'rowsFrom' },
      note: 'Every board needs Google for Jobs traffic, and Google requires a sitemap listing every job page -- so boards publish their COMPLETE index, publicly and deliberately, for crawlers. That is the one door they hold open while defending the search endpoint this app had been paying Apify to squeeze through. Naukri\u2019s Pune file alone is 18,806 urls, 3.85 MB, no key and no actor, against 30 rows for \u20b913.20 from a paid LinkedIn pull.' },
    'cx.slug':    { diagram: 'corpus', group: 'what the boards publish', kind: 'sync', label: 'postedFromId \u2014 the id IS the date',
      anchor: { file: 'scripts/index/sitemap-jobs.js', fn: 'postedFromId' },
      note: 'A Naukri job page is a client-rendered shell: 200 OK, ~36 KB, no JSON-LD, no __NEXT_DATA__, zero job text. So the slug is all there is -- and it carries title, company, city and experience for free. The id is DDMMYY plus a sequence, parsing on 18,789 of 18,806 rows (99.9%). The sitemap\u2019s own lastmod is the same generation timestamp on every row and worth nothing, which is why it is not used.' },
    'cx.part':    { diagram: 'corpus', group: 'what the boards publish', kind: 'sync', label: 'the part stamp \u2014 which file this row came from',
      anchor: { file: 'scripts/index/sitemap-jobs.js', re: 'for \\(const r of rows\\) r\\.part = part;' },
      note: 'Every row records the file it was read from. This exists because a count-based floor cannot catch the failure it is for: each Naukri file carries the same source tag, so nineteen files minus one still reads as 348,764 -> 325,251, or 93%, comfortably inside noise. The signal was never in the totals.' },
    'cx.sidecar': { diagram: 'corpus', group: 'what the boards publish', kind: 'db', label: 'the .meta.json sidecar \u2014 what could not be read',
      anchor: { file: 'scripts/index/sitemap-jobs.js', re: 'meta\\.json' },
      note: 'The part stamp protects rows that carry one; rows indexed before tagging existed do not, and those are exactly the ones a broken file would silently close. So the crawler writes down which parts it read and which it could not, and the verifier refuses to close any part-less row on a run where anything failed. Written even on a clean run, because an absent file would be ambiguous between \u201cnothing failed\u201d and \u201cold crawler\u201d, and the verifier should not have to guess which.' },
    'cx.ingest':  { diagram: 'corpus', group: 'what the boards publish', kind: 'net', label: 'ingest.js \u2014 ATS boards and keyless APIs',
      anchor: { file: 'scripts/index/ingest.js', fn: 'paged' },
      note: 'Greenhouse, Lever and Ashby boards plus Remotive, RemoteOK, Arbeitnow, Himalayas and MyCareersFuture. These are the FULL rows -- the ones carrying a real description, so the only ones a judge can read. Page size is the source\u2019s choice and the per-run caps exist for space, not politeness: 187k full rows at the 4,000-char cap is roughly 750 MB against a 500 MB database.' },
    'cx.census':  { diagram: 'corpus', group: 'what the boards publish', kind: 'db', label: 'the census sidecar \u2014 enumerated, or only sampled?',
      anchor: { file: 'scripts/index/ingest.js', re: '^  fs\\.writeFileSync\\(out\\.replace' },
      note: 'An ATS board hands back a company\u2019s WHOLE list, so absence from it means something. A capped or single-page source does not: Himalayas is read 50 pages deep into 96,023 postings, MyCareersFuture 20, and RemoteOK, Remotive and Arbeitnow return the newest page and stop. ingest.js now writes down which sources it enumerated and which it merely sampled, because the rows alone cannot tell you -- and paged() reports whether it ran out of pages or ran into the cap, which is the same distinction one level down.' },
    'cx.push':    { diagram: 'corpus', group: 'deposit and diff', kind: 'db', label: 'push-index.js \u2014 deposit into the corpus',
      anchor: { file: 'scripts/index/push-index.js', fn: 'row' },
      note: 'Upserts on job_key, so runs accumulate rather than repeat and a source that drips 1,000 a night converges instead of thrashing. Both snapshot shapes land here, thin and full.' },
    'cx.verify':  { diagram: 'corpus', group: 'deposit and diff', kind: 'sync', label: 'verify.js \u2014 what is still real',
      anchor: { file: 'scripts/index/verify.js', fn: 'push' },
      note: 'Liveness as a set difference over the boards\u2019 own daily indexes, never a fetch: every job url sampled returned 403 to a datacentre IP, and naukri.com/robots.txt disallows claudebot, Claude-User, gptbot and perplexitybot outright while allowing User-agent: * the job pages. So an AI agent must not be the crawler. It also asks Jev nothing -- every signal here is a count or a date, and Jev is asked judgements, never counts.' },
    'cx.guard':   { diagram: 'corpus', group: 'deposit and diff', kind: 'branch', label: 'was this row\u2019s own file read this run?',
      anchor: { file: 'scripts/index/verify.js', re: '^const parts = new Set' },
      note: 'The rule that makes an unattended run safe. Verifying only the Pune sitemap must never mark Mumbai closed; this is that rule applied per FILE rather than per board. It was written after the first unattended pass reported 57,581 closures because Naukri served one file as ten bytes mid-regeneration -- those jobs were alive, and a false closure propagates: the app says \u201cgone from the board\u201d on a live role and prune_index deletes it thirty days later.' },
    'cx.sampled': { diagram: 'corpus', group: 'deposit and diff', kind: 'branch', label: 'was this row\u2019s source enumerated, or only sampled?',
      anchor: { file: 'scripts/index/verify.js', re: '^const partialSources = new Set' },
      note: 'The second coverage guard, and the one that was missing. The part rule protects a board whose index arrives in FILES; this protects one that arrives in PAGES. Without it the first unattended run closed every row outside today\u2019s page window -- himalayas 1,564 of 2,543, mycareersfuture 1,997 of 3,915, arbeitnow 532 of 858, each exactly (stored minus today\u2019s slice), which is the signature of the cap deciding rather than the board. 4,100 false closures, and the same sentence fixes all of them: absence from something you did not read through is not evidence.' },
    'cx.held':    { diagram: 'corpus', group: 'deposit and diff', kind: 'drop', label: 'held \u2014 absence proves nothing here',
      anchor: { file: 'scripts/index/verify.js', re: 'crawlIncomplete\\) \\{ unseen\\+\\+' },
      note: 'Conservative deliberately: holding a dead row one more day costs nothing, deleting a live one costs a job the user never sees. Measured against the same broken file, before the guard 57,581 closed and 0 held; after it, 0 closed and 58,385 held. Same input, opposite outcome, and the second one is right.' },
    'cx.declared': { diagram: 'corpus', group: 'deposit and diff', kind: 'sync', label: 'closed_src = declared \u2014 the board said so',
      anchor: { file: 'scripts/index/verify.js', re: "closed_src = 'declared'" },
      note: 'Naukri publishes its own expired list, and a board saying \u201cthis is expired\u201d is better evidence than absence from a snapshot, which carries rotation noise. Both kinds of closure are recorded and which one closed a row is kept, because 20.8% of dated postings left the index in two days -- too high to read as closure without checking, and the age gradient (16.6% at 8-14 days rising to 42.8% at 61-90) says part is real expiry and part is the index rotating.' },
  },

  edges: [
    
    
    { from: 'sv.auth', to: 'sv.switch' },
    // Every action the router can reach. This list went stale once already:
    // index_search and mantiks_contact were added to the edge function, given
    // nodes here, and never wired to the switch -- so the diagram drew twelve
    // branches of a fourteen-way router and the anchor check stayed green,
    // because an orphaned node still resolves. Adding an action means adding it
    // here too.
    // It went stale a second time: direction_fill and company_pulse (2026-10)
    // had nodes and no edge, until CodeRabbit noticed on 2026-10-19.
    ...['packs', 'board', 'report', 'llm', 'judge', 'judgeBatch', 'mantiks', 'fill', 'pulse', 'page', 'render', 'places', 'idxsearch', 'apStart', 'apStat', 'apItems', 'apAbort', 'order', 'verify']
      .map(a => ({ from: 'sv.switch', to: `sv.${a}` })),
    { from: 'st.index', to: 'st.checks', label: 'still listed?' },
    { from: 'st.index', to: 'st.cos', label: 'nightly, by company' }, { from: 'st.checks', to: 'st.cos', label: 'how long, still open' },
    { from: 'sv.idxsearch', to: 'st.search', label: 'search_index()' },
    { from: 'st.search', to: 'st.index', label: 'title match, deduped' },

    /* the corpus: a pass nobody requested, feeding tables nobody owns */
    { from: 'cx.refresh', to: 'cx.sitemap' }, { from: 'cx.refresh', to: 'cx.ingest' },
    { from: 'cx.sitemap', to: 'cx.slug' }, { from: 'cx.sitemap', to: 'cx.part' },
    { from: 'cx.part', to: 'cx.sidecar' },
    { from: 'cx.ingest', to: 'cx.census' },
    { from: 'cx.census', to: 'cx.sampled', label: 'which sources were only sampled' },
    { from: 'cx.verify', to: 'cx.sampled' },
    { from: 'cx.sampled', to: 'cx.held', label: 'sampled: it may be on a page we never asked for', style: 'drop' },
    { from: 'cx.sampled', to: 'cx.guard', label: 'enumerated' },
    { from: 'cx.sitemap', to: 'cx.push', label: 'thin rows' },
    { from: 'cx.ingest', to: 'cx.push', label: 'full rows' },
    { from: 'cx.push', to: 'st.index' },
    { from: 'sv.board', to: 'sv.deposit', label: 'the API sources' },
    { from: 'sv.apItems', to: 'sv.deposit', label: 'the scraper rows, later' },
    { from: 'sv.deposit', to: 'st.index' },
    { from: 'cx.refresh', to: 'cx.urls' },
    { from: 'cx.urls', to: 'cx.harvest', label: 'urls it already paid for' },
    { from: 'cx.harvest', to: 'cx.ingest', label: 'new slugs, next pass' },
    { from: 'cx.refresh', to: 'cx.verify' },
    { from: 'cx.verify', to: 'cx.guard' },
    { from: 'cx.sidecar', to: 'cx.guard', label: 'what could not be read' },
    { from: 'cx.guard', to: 'cx.held', label: 'its file was not read', style: 'drop' },
    { from: 'cx.guard', to: 'st.checks', label: 'closed: absent from a file we DID read' },
    { from: 'cx.declared', to: 'st.checks', label: 'closed: the board published it as expired' },
    { from: 'cx.verify', to: 'st.prune', label: '--prune 30' },
    { from: 'sv.mantiks', to: 'sv.apStart', label: 'miss → Google' },
    { from: 'sv.apStart', to: 'sv.runs' }, { from: 'sv.apStat', to: 'sv.runs', label: 'owns it?' },

    { from: 'sc.claude', to: 'sc.deepseek', label: 'our key, {COST.llm} credit' },
    { from: 'sc.deepseek', to: 'sc.refund', label: 'empty or 502', style: 'drop' },
    { from: 'sc.deepseek', to: 'sc.grab' },
    { from: 'sv.reap', to: 'sv.runs', label: 'stamps aborted_at' },
    
    { from: 'st.save', to: 'st.put' }, { from: 'st.put', to: 'st.localOnly', label: 'a key?' },
    { from: 'st.put', to: 'st.putLocal', label: 'always, first' },
    { from: 'st.putLocal', to: 'st.blob', label: 'then sync' },
    { from: 'st.blob', to: 'st.down', label: 'timed out', style: 'drop' },
    { from: 'st.save', to: 'st.saveRows', label: 'migrated' },
    { from: 'st.saveRows', to: 'st.coerce' },
    { from: 'st.coerce', to: 'st.profiles', label: 'changed profiles' },
    { from: 'st.coerce', to: 'st.jobs', label: 'changed jobs' },
    { from: 'st.migrate', to: 'st.saveRows', label: 'once, then counts it back' },
    { from: 'st.blob', to: 'st.migrate', label: 'not migrated yet' },
    { from: 'st.saveRows', to: 'st.down', label: 'timed out', style: 'drop' },

    { from: 'cr.spendSearch', to: 'cr.credits' }, { from: 'cr.spendLlm', to: 'cr.credits' },
    { from: 'cr.spendSearch', to: 'cr.refundFree', label: 'nothing came back' },
    { from: 'cr.spendLlm', to: 'cr.refundFree', label: 'model failed' },
    { from: 'cr.refundFree', to: 'cr.credits' }, { from: 'cr.add', to: 'cr.credits' },
    { from: 'cr.orders', to: 'cr.paid', label: 'webhook' }, { from: 'cr.paid', to: 'cr.add' },
    { from: 'cr.log', to: 'cr.usage' },

    ],

  /* Members of an enumerable set that are deliberately NOT on a map. Every one
     needs a reason: "we forgot" and "it does not belong" must not look alike. */
  outOfScope: {
    'schema.sql objects': {
      'public.person': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.organisation': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.affiliation': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.link': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.need': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.lead': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.path_step': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.task': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.message': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.log_entry': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.orgs_for': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.refresh_needs': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'public.company_key': 'the spelling rule inside company_stats (st.cos), not a step of its own',
      'public.refresh_company_stats': 'the nightly rebuild of company_stats (st.cos), drawn as its two incoming edges',
      'public.company_stats_for': 'the app\u2019s read of company_stats (st.cos); it changes nothing',
      'public.company_postings': 'one company\u2019s postings with date and link, read by paths_dossier for its research; it changes nothing',
      'public.delete_my_data': 'account deletion, not the job pipeline — and it is declared twice in schema.sql, so it could not be anchored unambiguously anyway',
      'public.handle_new_user': 'fires on account creation, never on a job',
      'public.username_available': 'sign-up, not ingestion',
      'public.login_email': 'sign-in, not ingestion',
      'public.claim_username': 'sign-up, not ingestion',
      'public.my_username': 'sign-in, not ingestion',
      'public.feedback': 'beta feedback from the person using the app, not a job arriving',
      'public.activity': 'what a beta tester did in the app, read only by scripts/insights.js; not a job arriving',
      'public.inbound_mail': 'after the application, like the Applied review banner below. It will need a real node the day it writes jobs.stage for anyone: src/reply-match.mjs decides, nothing deployed applies the decision yet, and until something does there is no edge to draw.',
    },
    'edge-function actions': {
      'paths_import': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_find': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_leads': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_list': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_dossier': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_research_start': 'paths to people: the Google searches that paths_dossier reads (20261218_02_research.sql); it acquires no posting',
      'paths_message': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
      'paths_log': 'paths to people (20261214_01_paths.sql, src/paths.mjs): who the seeker knows and who is hiring, after the job pipeline; nothing here acquires or scores a posting',
    },
    'billing.sql objects': {
      'public.set_tester': 'marks an account as a beta tester from the SQL editor; decides what the app shows, never what a job does',
    },
    'index.html section banners': {
      'the map': 'the fit x reachability plane the person works from: views, families, zoom and the in-view list; it reads jobs already scored and changes none',
      'the CV, tailored to one job': 'rewrites the person\'s own CV around one posting already in their list and saves it on that job; after the decision, like outreach drafting, and it changes no score or stage',
      'you': 'the person said back -- a chosen figure, their directions, the work model and their CVs -- and the analytics one button away; it reads jobs and profile, and changes nothing but the figure they pick',
      'the work model': 'what the person values and where they would thrive, asked by choosing and sorting; only a plain summary of it reaches the AI, and nothing here touches a job',
      'companies': 'who to approach and who the person knows there; the network file never leaves the browser, and nothing here acquires or scores a posting',
      'be found': 'advice on the person\'s own Naukri and LinkedIn profiles, read off the corpus; nothing here acquires, scores or stores a job',
      'colour': 'CSS tokens — see CLAUDE.md, not this map',
      'the queue': 'CSS',
      'The story (2026-12-18)': 'CSS for the four story screens (where, who to talk to, one company, after you talk); the data they show is the paths_* actions',
      'one job, opened': 'CSS',
      'the decision pane': 'CSS — where jobDetail is docked, not what reaches it',
      'one column of work': 'CSS — the layout that stopped giving the supply-side controls a permanent column; the controls themselves are unchanged and still on the map',
      'theme': 'presentation, no data flow',
      'state': 'globals, drawn where they are used',
      'when was this posted': 'the posted_lo/posted_hi date quartet — a data model, worth its own map one day',
      'Apify': 'the run poller, drawn as the network edges that use it',
      'Apify: HR / recruiter contact finder (LinkedIn)': 'the contact finder is a separate feature from job ingestion',
      'LLM': 'the transport, drawn as claude in JT Scoring',
      'profile extraction': 'CV to profile, which happens once at onboarding and not per job',
      'assessing a direction the person names themselves': 'onboarding',
      'trimming the list': 'manual retention, not arrival',
      'retention': 'the untouched purge runs once per boot, not per job',
      'CSV': 'the parser, drawn as onCsv in JT Intake',
      'scoring run': 'the manual rescore path, drawn as scoreBatch in JT Scoring',
      'ONBOARDING': 'first-run flow, before any job exists',
      'MAIN APP': 'a layout banner, not a stage',
      'the daily view': 'a view over jobs that already arrived',
      'Applied — review': 'after the application, past the pipeline this map covers',
      'reply tracking: a forwarding address, not a mailbox': 'also after the application. The decision lives in src/reply-match.mjs and the write in the Email Worker, neither of which this map covers; this banner is only the panel that issues the address. Gated by INBOX_LIVE, on since 2026-10-09.',
      'Dashboard': 'a view over jobs that already arrived',
      'the command surface': 'a second way to reach controls that are already on the map under the sidebar — it dispatches by clicking them, so nothing flows through it',
      'shared bits': 'dialog helpers',
      'sign in': 'auth, drawn as the server auth gate',
      'storage': 'drawn as putLocal in JT Storage',
      'accounts and cloud sync': 'drawn as put and CLOUD_DOWN in JT Storage',
      'Credits': 'the browser half, drawn as hosted in JT Board Search',
      'jobs': 'drawn as addJobs, keyOf and rankOf',
      'company discovery': 'drawn as addSuggested in JT Intake',
      'scoring prompt, built from THIS person': 'drawn as sysPrompt in JT Scoring',
      'auto-scoring': 'drawn as autoScore in JT Intake',
      'cold target': 'drawn as coldDialog in JT Intake',
      'ATS feeds': 'drawn as atsPull in JT Board Search',
      'Apify: board search via Google': 'drawn as portalsFor and buildBoardQueries',
      'board search: every source\'s results, scored, 50+ kept': 'drawn across JT Board Search',
      'the colour law, in code': 'drawn as the cascade in JT Render',
      'Unapplied': 'drawn as renderUnapplied in JT Render',
      'backup, restore, and sharing': 'drawn as importBackup in JT Intake',
    },
  },
};
