import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, mkdtempSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { findPreviousReview, alreadyReviewedAt, renderPreviousAcCoverage, renderPreviousDelta } from "../src/previous.js";

function makeJob(jobsDir, name, sha) {
  const dir = path.join(jobsDir, name);
  mkdirSync(dir);
  const file = path.join(dir, "consensus.json");
  writeFileSync(file, JSON.stringify({ reviewed_sha: sha, findings: [{ title: "t", severity: "LOW", file: "a.js" }] }));
  return file;
}

test("alreadyReviewedAt returns true only for an exact head match on a real prior review", () => {
  const prev = { sha: "abc123" };
  assert.equal(alreadyReviewedAt(prev, "abc123"), true);
  assert.equal(alreadyReviewedAt(prev, "def456"), false); // new commits → new review
  assert.equal(alreadyReviewedAt(prev, null), false);
  assert.equal(alreadyReviewedAt(prev, ""), false);
  assert.equal(alreadyReviewedAt(null, "abc123"), false); // no prior review → allow
  assert.equal(alreadyReviewedAt({ sha: null }, "abc123"), false);
  assert.equal(alreadyReviewedAt({ sha: "abc1232" }, "abc123"), false); // prefix ≠ exact match
});

test("findPreviousReview finds the most recent completed review of the PR prefix", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prev-"));
  const now = Date.now();
  const older = makeJob(dir, "PROJ-r-PR1-a1111111", "a1111111");
  const newer = makeJob(dir, "PROJ-r-PR1-b2222222", "b2222222");
  utimesSync(older, new Date(now - 60_000), new Date(now - 60_000));
  utimesSync(newer, new Date(now - 5_000), new Date(now - 5_000));

  const prev = findPreviousReview({ jobsDir: dir, jobPrefix: "PROJ-r-PR1-", currentJob: null });
  assert.ok(prev);
  assert.equal(prev.sha, "b2222222");
  assert.equal(prev.findings.length, 1);
});

test("findPreviousReview ignores other PRs, the current job, and missing consensus", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prev-"));
  makeJob(dir, "PROJ-other-PR9-c3333333", "c3333333");
  // a job without consensus.json (review never completed) must not count
  const incomplete = path.join(dir, "PROJ-r-PR1-d4444444");
  mkdirSync(incomplete);

  assert.equal(findPreviousReview({ jobsDir: dir, jobPrefix: "PROJ-r-PR1-", currentJob: null }), null);
  // current job exclusion (mirror of the ./pipeline.js consensus usage)
  makeJob(dir, "PROJ-r-PR1-e5555555", "e5555555");
  const withAll = findPreviousReview({ jobsDir: dir, jobPrefix: "PROJ-r-PR1-", currentJob: "PROJ-r-PR1-e5555555" });
  assert.equal(withAll, null, "the only completed review is excluded as the current job");
  // garbage jobsDir
  assert.equal(findPreviousReview({ jobsDir: path.join(dir, "missing"), jobPrefix: "x-", currentJob: null }), null);
});

test("findPreviousReview carries the previous acceptance-criteria verdicts forward", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prev-"));
  const job = path.join(dir, "PROJ-r-PR1-a1111111");
  mkdirSync(job);
  writeFileSync(
    path.join(job, "consensus.json"),
    JSON.stringify({
      reviewed_sha: "a1111111",
      findings: [{ title: "t", severity: "LOW", file: "a.js" }],
      acceptance_criteria: [
        { ticket: "ACME-1", id: "AC1", status: "met", reason: "looks good", short: "create the lot" },
        { ticket: "ACME-1", id: "AC2", status: "unmet", reason: "missing", short: "" },
        { ticket: "ACME-1", id: "AC3", status: "not_verifiable" },
        { ticket: "ACME-1", status: "met" }, // no id -> dropped
      ],
    }),
  );
  const prev = findPreviousReview({ jobsDir: dir, jobPrefix: "PROJ-r-PR1-", currentJob: null });
  assert.ok(prev);
  assert.equal(prev.acceptanceCriteria.length, 3);
  assert.deepEqual(prev.acceptanceCriteria[0], {
    ticket: "ACME-1",
    id: "AC1",
    status: "met",
    reason: "looks good",
    short: "create the lot",
  });
  assert.equal(prev.acceptanceCriteria[2].status, "not_verifiable");
  // A review with no AC verdicts still works (acceptanceCriteria is []).
  const dirNoAc = mkdtempSync(path.join(os.tmpdir(), "prev-"));
  makeJob(dirNoAc, "PROJ-r-PR1-a1111111", "a1111111");
  const noAc = findPreviousReview({ jobsDir: dirNoAc, jobPrefix: "PROJ-r-PR1-", currentJob: null });
  assert.deepEqual(noAc.acceptanceCriteria, []);
});

test("renderPreviousAcCoverage renders the AC baseline and stays empty without verdicts", () => {
  const prev = {
    sha: "b2222222",
    acceptanceCriteria: [
      { ticket: "ACME-1", id: "AC1", status: "met", reason: "looks good", short: "" },
      { ticket: "ACME-1", id: "AC2", status: "partial", reason: "half done" },
      { ticket: "ACME-1", id: "AC3", status: "not_verifiable", reason: "UI is another repo" },
    ],
  };
  const out = renderPreviousAcCoverage(prev);
  assert.match(out, /## Previous AI review — AC coverage \(b2222222\)/);
  assert.match(out, /ACME-1 AC1 \| Met — looks good/);
  assert.match(out, /ACME-1 AC2 \| Partial — half done/);
  assert.match(out, /ACME-1 AC3 \| Not verified — UI is another repo/);
  assert.match(out, /baseline/);
  assert.match(out, /previous_status/);
  // No verdicts (or no previous review) -> empty block, never noise.
  assert.equal(renderPreviousAcCoverage(null), "");
  assert.equal(renderPreviousAcCoverage({}), "");
  assert.equal(renderPreviousAcCoverage({ acceptanceCriteria: [] }), "");
});

test("renderPreviousDelta renders the changed-files gate and handles unknown/empty", () => {
  const prev = { sha: "b2222222" };
  const withFiles = renderPreviousDelta(prev, ["src/a.js", "src/b.js"]);
  assert.match(withFiles, /## Changed since previous review \(b2222222\)/);
  assert.match(withFiles, /- `src\/a\.js`/);
  assert.match(withFiles, /- `src\/b\.js`/);
  assert.match(withFiles, /only files that changed/);
  // Unknown delta (previous commit not in cache) degrades to the baseline.
  const unknown = renderPreviousDelta(prev, null);
  assert.match(unknown, /could not be computed/);
  assert.match(unknown, /AC-coverage baseline/);
  // Empty delta = re-confirmation, never a re-judgement.
  const none = renderPreviousDelta(prev, []);
  assert.match(none, /No files changed since the previous review/);
  assert.match(none, /re-confirmation/);
  // No previous review -> empty block.
  assert.equal(renderPreviousDelta(null, ["x"]), "");
  assert.equal(renderPreviousDelta(undefined, null), "");
});
