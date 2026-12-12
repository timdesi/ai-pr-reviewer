// Persisted terminal-state markers for the dashboard's PR view.
//
// Why: /api/pulls used to ask Bitbucket about every PR the job dir had ever
// reviewed, every refresh cycle. On a long-lived deployment that is hundreds of
// lookups at the governor's 5 requests/second — minutes of work for PRs that
// are merged, declined or deleted and can never be reviewed again. Once a PR is
// known-terminal we do not need to ask again: this file remembers the answer and
// the next cycle skips the network entirely.
//
// Correctness rules:
//   - A marker is bound to the review job it was learned at. A new review job
//     for the same PR (e.g. someone reopens a declined PR and triggers a
//     review) changes `latestReview.job`, so the marker is ignored and the PR is
//     re-checked live.
//   - MERGED / SUPERSEDED / deleted (404) are permanent: Bitbucket never
//     reopens those.
//   - DECLINED can be reopened in Bitbucket DC, so declined markers expire after
//     DECLINED_RECHECK_MS and the PR is re-checked then.
//   - The file is pruned to the PRs still present in the job dir on every save,
//     so it can never grow without bound.
//
// Missing/corrupt file = empty store (best effort; never breaks the dashboard).

import { readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { log } from "./log.js";

/** Declined PRs may be reopened; re-check them after this long. */
export const DECLINED_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
export const PULL_STATE_FILE = ".pull-states.json";

const TERMINAL_STATES = new Set(["MERGED", "SUPERSEDED", "DECLINED"]);

// One store per file path (the server is a single process; tests use temp dirs).
const stores = new Map();

/** The store for a jobs dir — cached per path. */
export function pullStateStoreFor(jobsDir) {
  const file = path.join(jobsDir, PULL_STATE_FILE);
  let store = stores.get(file);
  if (!store) {
    store = new PullStateStore(file);
    stores.set(file, store);
  }
  return store;
}

/** Drop cached stores (tests). */
export function clearPullStateStores() {
  stores.clear();
}

export class PullStateStore {
  constructor(file) {
    this.file = file;
    this.map = new Map();
    this.dirty = false;
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, entry] of Object.entries(parsed)) {
          if (entry && typeof entry === "object") this.map.set(key, entry);
        }
      }
    } catch (err) {
      if (err.code !== "ENOENT") log.warn(`pulls: ignoring unreadable ${this.file}: ${err.message}`);
    }
  }

  /** The stored entry for a key, if any. */
  get(key) {
    return this.map.get(key) || null;
  }

  /**
   * Should the live lookup be skipped for this pull? Returns the stored `res`
   * (ready for applyHead) when the marker still applies, else null.
   */
  skipFor(pull, now = Date.now()) {
    const entry = this.map.get(pull.key);
    if (!entry) return null;
    // A newer review job exists → the marker belongs to an older state.
    if (entry.job !== pull.latestReview?.job) return null;
    const state = String(entry.state || "").toUpperCase();
    const permanent = !!entry.notFound || state === "MERGED" || state === "SUPERSEDED";
    if (!permanent && now - (entry.checkedAt || 0) > DECLINED_RECHECK_MS) return null;
    return {
      headSha: entry.headSha ?? null,
      stale: null,
      newCommits: [],
      historyRewritten: false,
      headError: null,
      branch: entry.branch ?? null,
      targetBranch: entry.targetBranch ?? null,
      author: entry.author ?? null,
      state: entry.state ?? null,
      closed: !!entry.closed,
      notFound: !!entry.notFound,
    };
  }

  /**
   * Remember a terminal state for this PR as of this review job. Only merged /
   * declined / superseded / deleted PRs are stored — open PRs stay live.
   */
  remember(pull, res, now = Date.now()) {
    if (!pull?.key) return;
    const state = String(res?.state || "").toUpperCase();
    const terminal = !!res?.notFound || !!res?.closed || TERMINAL_STATES.has(state);
    if (!terminal) {
      if (this.map.delete(pull.key)) this.dirty = true;
      return;
    }
    this.map.set(pull.key, {
      job: pull.latestReview?.job || null,
      state: state || null,
      closed: !!res.closed,
      notFound: !!res.notFound,
      headSha: res.headSha ?? null,
      branch: res.branch ?? null,
      targetBranch: res.targetBranch ?? null,
      author: res.author ?? null,
      checkedAt: now,
    });
    this.dirty = true;
  }

  /** Keep only the given keys (the PRs still present in the job dir). */
  prune(keys) {
    for (const key of [...this.map.keys()]) {
      if (!keys.has(key)) {
        this.map.delete(key);
        this.dirty = true;
      }
    }
  }

  /** Write the file if anything changed. Best effort: never throws. */
  save() {
    if (!this.dirty) return false;
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map), null, 2) + "\n");
      renameSync(tmp, this.file); // atomic replace
      this.dirty = false;
      return true;
    } catch (err) {
      log.warn(`pulls: could not persist ${this.file}: ${err.message}`);
      return false;
    }
  }
}
