import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";

import { PullStateStore, DECLINED_RECHECK_MS, PULL_STATE_FILE } from "../src/pullState.js";

function freshStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pullstate-test-"));
  return new PullStateStore(path.join(dir, PULL_STATE_FILE));
}

const pull = (job = "job-1") => ({ key: "ACME/acme-app#7", latestReview: { job } });

test("merged/superseded/deleted markers never expire", () => {
  const store = freshStore();
  for (const res of [
    { state: "MERGED", closed: true },
    { state: "SUPERSEDED", closed: true },
    { state: null, notFound: true },
  ]) {
    store.remember(pull(), res, 0);
    assert.ok(store.skipFor(pull(), DECLINED_RECHECK_MS * 100), `${res.state || "404"} stays terminal`);
  }
});

test("declined markers expire so a reopened PR is re-checked", () => {
  const store = freshStore();
  store.remember(pull(), { state: "DECLINED", closed: true, headSha: "abc" }, 0);
  assert.ok(store.skipFor(pull(), DECLINED_RECHECK_MS - 1), "still marked inside the window");
  assert.equal(store.skipFor(pull(), DECLINED_RECHECK_MS + 1), null, "re-checked after the window");
});

test("a marker is bound to the review job that produced it", () => {
  const store = freshStore();
  store.remember(pull("job-1"), { state: "MERGED", closed: true }, 0);
  assert.ok(store.skipFor(pull("job-1"), 1));
  assert.equal(store.skipFor(pull("job-2"), 1), null, "a newer review job re-checks the PR");
});

test("open PRs are never stored, and a later open result clears an old marker", () => {
  const store = freshStore();
  store.remember(pull(), { state: "OPEN", closed: false }, 0);
  assert.equal(store.get("ACME/acme-app#7"), null);
  store.remember(pull(), { state: "DECLINED", closed: true }, 0);
  assert.ok(store.get("ACME/acme-app#7"));
  store.remember(pull(), { state: "OPEN", closed: false }, 1);
  assert.equal(store.get("ACME/acme-app#7"), null);
});

test("save() round-trips through the file and prune() drops absent PRs", () => {
  const store = freshStore();
  store.remember({ key: "A/r#1", latestReview: { job: "j" } }, { state: "MERGED", closed: true }, 0);
  store.remember({ key: "A/r#2", latestReview: { job: "j" } }, { state: "DECLINED", closed: true }, 0);
  assert.equal(store.save(), true);
  assert.equal(store.save(), false, "nothing changed → no write");

  const reloaded = new PullStateStore(store.file);
  assert.ok(reloaded.get("A/r#1"));
  assert.ok(reloaded.get("A/r#2"));

  reloaded.prune(new Set(["A/r#1"]));
  assert.ok(reloaded.save());
  const after = new PullStateStore(store.file);
  assert.ok(after.get("A/r#1"));
  assert.equal(after.get("A/r#2"), null);
});

test("a corrupt state file is ignored instead of breaking the dashboard", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pullstate-test-"));
  const file = path.join(dir, PULL_STATE_FILE);
  writeFileSync(file, "{not json");
  const store = new PullStateStore(file);
  assert.equal(store.get("anything"), null);
  store.remember(pull(), { state: "MERGED", closed: true }, 0);
  assert.ok(store.skipFor(pull(), 1));
  assert.ok(store.save(), "the corrupt file is replaced on the next save");
  assert.ok(new PullStateStore(file).get("ACME/acme-app#7"));
});
