#!/usr/bin/env bash
# One pass of the whole corpus pipeline:
#
#   crawl -> deposit -> harvest -> verify
#
# Everything here is free and keyless except the two Supabase writes, which use
# the service role from supabase/.env. Run it daily. The value is in the SERIES,
# not in any single run: liveness is a set difference, so run one closes nothing
# and every run after it closes what left the boards since.
#
#   ./scripts/index/refresh.sh              full pass
#   ./scripts/index/refresh.sh --no-push    crawl and diff locally, send nothing
#
# Deliberately a shell script and not a node one. Each step is already a program
# with its own flags and its own failure mode; wrapping them in an orchestrator
# would add a layer that can fail in ways none of them can, to save typing five
# lines. `set -e` means a failed step stops the pass rather than pushing a
# half-built corpus over a good one.
set -euo pipefail
cd "$(dirname "$0")/../.."

# The two writers spell it differently: push-index.js sends unless --dry,
# verify.js sends only with --push. One flag here, translated for each.
PUSH=--push
DRY=""
if [ "${1:-}" = "--no-push" ]; then PUSH=""; DRY=--dry; fi

# Server secrets. Absent, the pushes no-op with a message and the crawl still
# runs -- which is the right behaviour on a machine that only wants the data.
if [ -f supabase/.env ]; then set -a; . ./supabase/.env; set +a; fi

say() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

# Naukri's sitemaps were steps 1 and 2 until 2026-11-13. Its terms forbid
# crawling it, so it left the app in #59 and the crawl here. Its rows were
# also what pushed checks.json past the largest string Node can write.
say "1/5  ATS boards and the keyless APIs"
# Greenhouse/Lever/Ashby from sources.json, plus Remotive, RemoteOK, Arbeitnow,
# Himalayas and Singapore's MyCareersFuture. These are the FULL rows -- the ones
# carrying a real description, so the only ones a judge can read.
node scripts/index/ingest.js scripts/index/index.jsonl

say "2/5  Boards that publish JobPosting data: probe newly named ones, then read them"
node scripts/index/probe-boards.js --from-profiles || echo "  probe skipped: $?"
# Not allowed to stop the night: set -e would cancel the deposit below over one
# board misbehaving. On failure the file from the last good run is still there.
node scripts/index/jsonld-boards.js scripts/index/jsonld.jsonl || echo "  jsonld-boards failed ($?); depositing without it"
# "The file from the last good run is still there" is not true on a first run,
# or on a fresh runner without it. Then leave it out of the two steps below
# entirely: an ENOENT would stop the whole night under set -e, and an empty
# stand-in file would read as "every jsonld board closed everything".
JSONLD=()
if [ -s scripts/index/jsonld.jsonl ]; then JSONLD=(scripts/index/jsonld.jsonl); else echo "  no jsonld.jsonl; deposit and verify go on without it"; fi

say "3/5  Deposit into the shared corpus"
node scripts/index/push-index.js \
  scripts/index/index.jsonl "${JSONLD[@]}" $DRY

say "4/5  Harvest ATS slugs out of what the corpus just took in"
# The loop that makes acquisition get cheaper as it runs. A paid search row is
# not only a job: for anyone on Greenhouse/Lever/Ashby it carries a slug, and a
# slug is that company's WHOLE board, free, for as long as they keep hiring --
# ~103 jobs each, measured on the seed list. Without this step the expensive
# rows are read once and thrown away, and acquisition only ever gets dearer.
#
# Reads the last week of the corpus rather than all of it: a naukri sitemap row
# is never an ATS link, and 340k of them re-read every morning is a slow way to
# learn nothing. --verify asks each board for its jobs before the list grows,
# because a slug that 404s is not a discovery, it is tomorrow's failed crawl.
# New slugs land in sources.json and are pulled by the NEXT pass's step 3.
#
# Skipped entirely on --no-push: that flag means "change nothing on the server",
# and sources.json is the crawl's own state, not a scratch file.
if [ -z "$DRY" ]; then
  # Not allowed to stop the night either: finding new boards is a bonus, and on
  # 2026-10-20 a timeout here (corpus-urls, row 16,000) cancelled the verify
  # below it. pipefail makes either side's failure this pipeline's failure.
  node scripts/index/corpus-urls.js \
    | node scripts/index/harvest-slugs.js - --verify --write \
    || echo "  harvest failed ($?); the night goes on without new boards"
else
  echo "  skipped: --no-push"
fi

say "5/5  What is still real"
# Absence from today's snapshot closes a posting (closed_src 'inferred').
# --prune 30 is what makes this safe to leave running. A posting dead for a
# month has already given up its decay statistics, and anything a user tracks
# is exempt. Without it the measured intake fills the tier in about two weeks.
node --max-old-space-size=4096 scripts/index/verify.js \
  scripts/index/index.jsonl "${JSONLD[@]}" --prune 30 $PUSH

# ── company hiring signals ───────────────────────────────────────────────────
# public.company_stats, rebuilt from today's index and liveness (roles open,
# new this week, the same title posted more than once). One SQL call, ~10s.
# A failure keeps yesterday's table and does not fail the night.
if [ -z "$DRY" ]; then
  say "company signals"
  curl -sS -f -m 240 -X POST "$SUPABASE_URL/rest/v1/rpc/refresh_company_stats" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -H 'Content-Type: application/json' -d '{}' && echo " companies" \
    || echo "  company signals not rebuilt; yesterday's stay"
  # Those signals as hiring needs, for paths to people (20261214_01_paths.sql).
  curl -sS -f -m 120 -X POST "$SUPABASE_URL/rest/v1/rpc/refresh_needs" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -H 'Content-Type: application/json' -d '{}' && echo " needs" \
    || echo "  needs not refreshed"
fi

# ── is the live system actually working? ────────────────────────────────────
# Last, and it decides this script's exit code. Everything above reports its
# own step; nothing until now asked whether the SYSTEM is healthy -- and on
# 2026-10-07 the answer was no in two places at once while every step above
# printed normally. A non-zero exit here makes systemd record Result=exit-code
# instead of success, which is the only signal an unattended job has.
#
# Skipped on --no-push for the same reason the harvest is: that flag means
# "change nothing on the server", and the heartbeat logs a failure row.
if [ -z "$DRY" ]; then
  say "heartbeat"
  if node scripts/heartbeat.js --in-refresh; then
    :
  else
    echo "== the crawl finished but the system is NOT healthy (see above)"
    say "done"
    exit 1
  fi
fi

say "done"
