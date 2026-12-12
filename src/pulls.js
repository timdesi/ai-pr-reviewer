// Per-pull-request view for the dashboard.
//
// Groups review jobs by PR (projectKey/repoSlug#prId) so the UI can show the
// review *history* of a PR (each run's reviewed SHA, time, findings) together
// with its live Bitbucket state: current head SHA and the commits pushed since
// the last review. This answers "colleagues pushed new commits — which PRs still
// need a re-review?".
//
//   GET /api/pulls?live=1   ->  { pulls: [...], live: true }
//
// The Bitbucket head/commits fetches are cached in-memory (HEAD_TTL_MS) so the
// UI can poll cheaply; pass live=0 (or omit the client) to get local-only data.
//
// Rate care (issue #9): several /api/pulls callers (tab(s), SSE events) can hit
// the endpoint at once, so the cache ALSO dedupes in-flight fetches: concurrent
// lookups of the same PR share one promise instead of each starting its own GET.
//
// Scale care (stale-while-revalidate): every Bitbucket request is paced
// process-wide (bitbucket-governor: 5 starts/second), so enriching a long-lived
// deployment's whole PR history in the request path takes minutes — far past
// the ingress 30s timeout, which left the PRs tab permanently empty once the
// job dir grew to a few hundred PRs. /api/pulls therefore NEVER waits for the
// network: it returns local job data plus whatever head state is already cached
// and kicks ONE background refresh (single-flight, paced by the governor). The
// dashboard polls every ~30s and picks up each PR as it lands. `blocking: true`
// preserves the old await-the-network behaviour for tests and one-shot callers.

import { listJobs } from "./pipeline.js";
import { log } from "./log.js";
import { pullStateStoreFor } from "./pullState.js";

// Stage names that mean a review is still in flight for this PR.
const RUNNING = new Set(["fetch", "review", "consensus", "render", "publish"]);
// Head state is served stale while a background refresh updates it, so the TTL
// only decides how often each PR is re-checked (not whether the UI blocks).
const HEAD_TTL_MS = 5 * 60_000;
// Bounded dashboard fan-out: a full re-fetch every TTL must not burst the
// Bitbucket rate limit. Callers may still override this per call.
const DEFAULT_PULL_CONCURRENCY = 2;
// Never start a second refresh cycle right after one settles — a full cycle
// over hundreds of PRs already spans minutes at the governor's 5 req/s.
const MIN_REFRESH_GAP_MS = 30_000;

// ref-key -> { ts, res: { headSha, stale, newCommits } }
const headCache = new Map();
// ref-key -> pending enrichment promise for that PR (in-flight coalescing).
const inflight = new Map();
// ref-key -> generation counter. A targeted invalidation bumps it so a fetch
// that was already in flight cannot repopulate the freshly invalidated key.
const headGen = new Map();
// The single in-flight background refresh (stale-while-revalidate), if any.
let refreshPromise = null;
// When the last refresh settled — used to rate-limit whole cycles.
let lastRefreshAt = 0;

/** Await the in-flight background refresh (tests / one-shot ops). Never rejects. */
export function awaitPullRefresh() {
  return refreshPromise || Promise.resolve();
}

export function clearPullCache() {
  headCache.clear();
  inflight.clear();
  headGen.clear(); // full reset (tests / future callers)
  lastRefreshAt = 0; // let the next call refresh immediately
}

/** Invalidate only the given PR's cached/in-flight head state (review done). */
export function clearPullCacheEntry(ref) {
  const key = keyOf(ref);
  if (!key) return;
  headCache.delete(key);
  inflight.delete(key);
  headGen.set(key, (headGen.get(key) || 0) + 1);
  // A review just finished for this PR: allow the next poll to start a refresh
  // cycle right away instead of waiting out the inter-cycle gap.
  lastRefreshAt = 0;
}

export function keyOf(ref) {
  if (!ref) return null;
  const base = `${ref.projectKey}/${ref.repoSlug}#${ref.prId}`;
  // Bitbucket keys stay exactly as before; GitHub keys are namespaced so the
  // two platforms never collide in the dashboard (and github:reader jobs still
  // group with github: jobs).
  const platform = ref.platform || "bitbucket";
  return platform === "bitbucket" ? base : `${platform}:${base}`;
}

function resultFindings(job) {
  if (job.consensus?.findings) return job.consensus.findings.length;
  let n = 0;
  for (const k of ["a", "b", "c", "d"]) n += job.agents?.[k]?.findings ?? 0;
  return n;
}

function stripPrPrefix(title) {
  if (!title) return title;
  // Bitbucket titles come over as "Pull request #1234: <subject>".
  return title.replace(/^Pull request #\d+:\s*/i, "");
}

/** The browse URL of a PR, per platform (github.com / GHES vs Bitbucket DC). */
function pullUrlFor(config, ref, prId) {
  if (ref.platform === "github") {
    let hostBase = "https://github.com";
    try {
      const u = new URL(config?.github?.baseUrl || "https://api.github.com");
      hostBase = u.host === "api.github.com" ? "https://github.com" : u.origin.replace(/\/api\/v3$/, "");
    } catch {
      /* fall back to github.com */
    }
    return `${hostBase}/${encodeURIComponent(ref.projectKey)}/${encodeURIComponent(ref.repoSlug)}/pull/${encodeURIComponent(prId)}`;
  }
  const baseUrl = config?.bitbucket?.baseUrl?.replace(/\/+$/, "") || "";
  if (!baseUrl) return null;
  return `${baseUrl}/projects/${encodeURIComponent(ref.projectKey)}/repos/${encodeURIComponent(ref.repoSlug)}/pull-requests/${prId}`;
}

/** Group summary jobs into per-PR pulls. No network; usable offline. */
export function buildPullMap(jobs, config) {
  const map = new Map();
  for (const job of jobs) {
    const ref = job.ref;
    if (!ref || ref.projectKey === undefined || ref.repoSlug === undefined || ref.prId == null) continue;
    const key = keyOf(ref);
    const rev = {
      job: job.job,
      title: stripPrPrefix(job.title) || job.job,
      reviewedSha: job.reviewedSha || null,
      startedAt: job.startedAt || null,
      stage: job.stage || "unknown",
      error: job.error || null,
      findings: resultFindings(job),
      published: !!job.publish?.published,
    };
    let p = map.get(key);
    if (!p) {
      p = {
        key,
        platform: ref.platform || "bitbucket",
        projectKey: ref.projectKey,
        repoSlug: ref.repoSlug,
        prId: ref.prId,
        app: `${ref.projectKey}/${ref.repoSlug}`,
        url: pullUrlFor(config, ref, ref.prId),
        reviews: [],
        running: false,
        owner: null, // PR author display name, filled by enrich()
        state: null, // Bitbucket PR state: OPEN | MERGED | DECLINED | SUPERSEDED
        closed: false, // merged / declined / superseded → no further reviews
        notFound: false, // Bitbucket says the PR no longer exists (deleted after merge/decline)
        unreviewable: false, // closed || notFound → dimmed, no re-review
      };
      map.set(key, p);
    }
    if (RUNNING.has(rev.stage)) p.running = true;
    p.reviews.push(rev);
  }
  const pulls = [...map.values()];
  for (const p of pulls) {
    p.reviews.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
    p.title = p.reviews[0]?.title || `PR #${p.prId}`;
    p.latestReview = p.reviews[0] || null;
    p.stale = null; // filled by enrich()
    p.newCommits = [];
    p.historyRewritten = false;
    p.headError = null;
    p.branch = null; // source branch name, filled by enrich()
    p.targetBranch = null;
  }
  return pulls.sort(
    (a, b) => (b.latestReview?.startedAt || "").localeCompare(a.latestReview?.startedAt || ""),
  );
}

function applyHead(pull, res) {
  pull.headSha = res.headSha ?? null;
  pull.stale = res.stale ?? null;
  pull.newCommits = res.newCommits ?? [];
  pull.historyRewritten = res.historyRewritten ?? false;
  pull.headError = res.headError ?? null;
  pull.branch = res.branch ?? null;
  pull.targetBranch = res.targetBranch ?? null;
  // Author display name (fall back to slug/login, then email) for "who owns this PR".
  // Bitbucket DC nests the user object under `author.user`; older/other shapes put
  // the fields directly on `author`.
  const author = res.author?.user || res.author || {};
  pull.owner = author.displayName || author.name || author.slug || author.emailAddress || null;
  pull.state = res.state ?? null;
  pull.closed =
    !!res.closed || ["MERGED", "DECLINED", "SUPERSEDED"].includes(String(res.state || "").toUpperCase());
  // A PR that Bitbucket no longer has (404, e.g. deleted after being merged or
  // declined) can never be reviewed again — treat it like a closed PR.
  pull.notFound = !!res.notFound;
  pull.unreviewable = pull.closed || pull.notFound;
}

const byNewest = (a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0);

/**
 * Commits newer than the last reviewed SHA, taken from the PR's own commit
 * list (handle order defensively). Returns { newCommits, historyRewritten }.
 * When the reviewed SHA is gone from the list the branch was force-pushed /
 * rebased after the review; we then surface the newest commits and flag it.
 */
async function commitsSince(client, pull, lastReviewed) {
  const list = await client.getPullRequestCommits(pull);
  if (!list.length) return { newCommits: [], historyRewritten: false };
  const newestFirst = (list[0]?.timestamp ?? 0) >= (list[list.length - 1]?.timestamp ?? 0);
  const idx = list.findIndex((c) => c.id === lastReviewed);
  if (idx === -1) {
    return {
      newCommits: [...list].sort(byNewest).slice(0, 10),
      historyRewritten: true,
    };
  }
  const newPart = newestFirst ? list.slice(0, idx) : list.slice(idx + 1);
  return { newCommits: [...newPart].sort(byNewest).slice(0, 25), historyRewritten: false };
}

async function enrichOne(pull, client, { ttlMs, state }) {
  const now = Date.now();
  const cached = headCache.get(pull.key);
  if (cached && now - cached.ts < ttlMs) {
    applyHead(pull, cached.res);
    return;
  }

  // Terminal PRs (merged / declined / deleted) are remembered on disk, so a
  // refresh cycle never asks Bitbucket about them again. A newer review job for
  // the same PR (entry.job mismatch) makes skipFor() return null → re-check.
  const terminal = state?.skipFor(pull, now);
  if (terminal) {
    applyHead(pull, terminal);
    return;
  }

  // In-flight coalescing: another /api/pulls caller (or worker) may already be
  // fetching this same PR. Share its promise instead of issuing a duplicate
  // Bitbucket request — repeated 429s came from identical same-second fetches.
  const pending = inflight.get(pull.key);
  if (pending) {
    const res = await pending; // never rejects (stored with .catch → null)
    if (res) applyHead(pull, res);
    return;
  }

  // Do the fetch + cache write inside a single promise so every waiter gets the
  // same result. The result (including a failed/429 lookup) stays cached for
  // TTL, so a rate-limited batch is not re-fetched by every poller.
  // A review completion can invalidate this key while the fetch is in flight;
  // only write the cache if the generation has not changed since we started.
  // applyHead still runs for this caller: it only mutates this poll's own pull.
  const gen = headGen.get(pull.key) || 0;
  const fetching = fetchHeadState(client, pull).then((res) => {
    if ((headGen.get(pull.key) || 0) === gen) headCache.set(pull.key, { ts: Date.now(), res });
    // Remember terminal states so later cycles skip the network for this PR.
    state?.remember(pull, res);
    applyHead(pull, res);
    return res;
  });
  // Waiters share the promise but must never see a rejection (fetchHeadState
  // catches internally; this guards against unexpected programmer errors).
  const guarded = fetching.catch(() => null);
  inflight.set(pull.key, guarded);
  try {
    await fetching;
  } catch (err) {
    log.warn(`pulls: unexpected enrichment failure for ${pull.key}: ${err?.message || err}`);
  } finally {
    // A review completion can clearPullCacheEntry(next.ref) while this fetch is
    // still in flight; a newer caller may then have installed a fresh entry for the same
    // PR. Delete the entry only if it is still ours, so a stale settle cannot
    // evict a newer in-flight promise (and reopen the duplicate-request window).
    if (inflight.get(pull.key) === guarded) inflight.delete(pull.key);
  }
}

/** Fetch live head state for one PR and return the `res` object (see applyHead). */
async function fetchHeadState(client, pull) {
  let headSha = null;
  let branch = null;
  let targetBranch = null;
  let author = null;
  let state = null;
  let closed = false;
  let notFound = false;
  let headError = null;
  try {
    if (typeof client.getPullRequestRefs === "function") {
      ({ headSha, branch, targetBranch, author, state, closed } = await client.getPullRequestRefs(pull));
    } else {
      headSha = await client.getPullRequestHead(pull); // older clients
    }
  } catch (err) {
    headError = err.message;
    // HTTP 404 means the PR is gone (Bitbucket purges merged/declined PRs) —
    // it can never be reviewed again.
    notFound = err.status === 404 || /does not exist|not found/i.test(err.message || "");
    log.warn(`pulls: head fetch failed for ${pull.key}: ${err.message}`);
  }
  // null = unknown (head fetch failed); false = head equals last reviewed SHA.
  let stale = headSha ? false : null;
  let newCommits = [];
  let historyRewritten = false;
  const latest = pull.latestReview?.reviewedSha;
  if (headSha && latest && headSha !== latest) {
    stale = true;
    // A merged/declined/superseded PR can never be re-reviewed, so its commit
    // list has no action value. Skipping that second lookup nearly halves the
    // dashboard's Bitbucket traffic in a long-lived deployment, where most
    // historical PRs are closed.
    if (!closed && !notFound) {
      try {
        ({ newCommits, historyRewritten } = await commitsSince(client, pull, latest));
      } catch (err) {
        log.warn(`pulls: new-commits lookup failed for ${pull.key}: ${err.message}`);
      }
    }
  }
  return { headSha, stale, newCommits, historyRewritten, headError, branch, targetBranch, author, state, closed, notFound };
}

/** Fetch live head state for every pull concurrently (bounded). */
async function enrich(pulls, client, { ttlMs, concurrency, state }) {
  if (!client || !pulls.length) return;
  const workers = Math.min(concurrency, Math.max(1, pulls.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < pulls.length) {
        const p = pulls[cursor++];
        await enrichOne(p, client, { ttlMs, state });
      }
    }),
  );
}

function groupByPlatform(pulls) {
  const groups = new Map();
  for (const p of pulls) {
    const pf = p.platform || "bitbucket";
    if (!groups.has(pf)) groups.set(pf, []);
    groups.get(pf).push(p);
  }
  return groups;
}

/** The client for a platform, given either map (`clients`) or legacy single. */
function clientFor(platform, { client, clients } = {}) {
  return (clients && clients[platform]) || (client && platform === "bitbucket" ? client : null);
}

/** Enrich every platform group with its own backend client (in order). */
async function enrichAll(pulls, opts) {
  for (const [pf, group] of groupByPlatform(pulls)) {
    const c = clientFor(pf, opts);
    if (c) await enrich(group, c, opts);
  }
}

/** Apply cached head state to a pull list, if present. Never touches the network. */
function applyCachedHeads(pulls) {
  for (const p of pulls) {
    const cached = headCache.get(p.key);
    if (cached) applyHead(p, cached.res);
  }
}

/**
 * Apply persisted terminal markers (merged/declined/deleted) so those rows show
 * their real state and owner immediately — even on the first request after a
 * restart, before any live lookup runs.
 */
function applyMarkers(pulls, state) {
  if (!state) return;
  for (const p of pulls) {
    const res = state.skipFor(p);
    if (res) applyHead(p, res);
  }
}

/** The persisted marker store for a config's jobs dir (null when unavailable). */
function stateFor(config) {
  const jobsDir = config?.dirs?.jobs;
  return jobsDir ? pullStateStoreFor(jobsDir) : null;
}

/**
 * Start (or join) the single background refresh cycle. Returns the cycle's
 * promise, or null when one is already running / the inter-cycle gap has not
 * elapsed / no client is configured. Never rejects.
 */
export function kickPullRefresh(
  config,
  { client, clients, ttlMs = HEAD_TTL_MS, concurrency = DEFAULT_PULL_CONCURRENCY } = {},
) {
  const anyClient = !!client || (!!clients && Object.keys(clients).length > 0);
  if (!anyClient) return null;
  if (refreshPromise) return refreshPromise;
  if (Date.now() - lastRefreshAt < MIN_REFRESH_GAP_MS) return null;
  const startedAt = Date.now();
  const state = stateFor(config);
  refreshPromise = (async () => {
    try {
      // Rebuild from the jobs dir so PRs created since the last poll are picked
      // up too; enrich() walks most-recent-first (buildPullMap's sort).
      const pulls = buildPullMap(listJobs(config), config);
      await enrichAll(pulls, { client, clients, ttlMs, concurrency, state });
      if (state) {
        // Prune markers for PRs no longer in the job history, then persist.
        state.prune(new Set(pulls.map((p) => p.key)));
        state.save();
      }
      log.info(`pulls: background refresh finished in ${Date.now() - startedAt}ms (${pulls.length} PRs)`);
    } catch (err) {
      log.warn(`pulls: background refresh failed: ${err?.message || err}`);
    } finally {
      refreshPromise = null;
      lastRefreshAt = Date.now();
    }
  })();
  return refreshPromise;
}

/**
 * Summary of every pull request the local jobs reference.
 *
 * Live head state is served from cache (stale-while-revalidate): the request
 * never waits for Bitbucket. Pass `blocking: true` to await a full enrichment
 * (tests, one-shot callers) — the server does not use it, because a full cycle
 * over a long-lived deployment's history takes minutes.
 *
 * @param config runtime config (for job dir + per-platform base URLs)
 * @param opts.clients map of platform -> client (bitbucket, github); each pull
 *        is enriched with its own platform's client. When omitted (or with
 *        `live=0`) only local job data is returned.
 * @param opts.client legacy single Bitbucket client (kept for existing callers)
 * @param opts.live  use live head state (default true when a client is given)
 * @param opts.blocking await the enrichment instead of refreshing in the
 *        background (default false)
 * @param opts.ttlMs cache lifetime for head/res (default HEAD_TTL_MS)
 * @param opts.concurrency max parallel lookups per platform
 */
export async function listPulls(
  config,
  {
    client,
    clients,
    live = true,
    blocking = false,
    ttlMs = HEAD_TTL_MS,
    concurrency = DEFAULT_PULL_CONCURRENCY,
  } = {},
) {
  const pulls = buildPullMap(listJobs(config), config);
  const anyClient = !!client || (!!clients && Object.keys(clients).length > 0);
  const wantLive = live && anyClient && pulls.length > 0;
  const state = stateFor(config);
  // Persisted terminal markers first: merged/declined/deleted rows render with
  // their real state on the very first request, no network needed.
  applyMarkers(pulls, state);
  if (wantLive) {
    applyCachedHeads(pulls);
    if (blocking) {
      await enrichAll(pulls, { client, clients, ttlMs, concurrency, state });
      // Blocking callers (tests/one-shot) persist what they learned, like a cycle.
      if (state) {
        state.prune(new Set(pulls.map((p) => p.key)));
        state.save();
      }
    } else {
      kickPullRefresh(config, { client, clients, ttlMs, concurrency });
    }
  }
  return { pulls, live: wantLive, refreshing: !!refreshPromise };
}
