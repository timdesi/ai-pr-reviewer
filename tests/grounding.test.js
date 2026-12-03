import { test } from "node:test";
import assert from "node:assert/strict";

import { groundFindings, evidenceFragments, changedLineMap } from "../src/grounding.js";
import { renderComment, renderFinalReport, partitionFindings } from "../src/report.js";
import { APP_VERSION } from "../src/version.js";

const diff = [
  "diff --git src://app/Foo.java dst://app/Foo.java",
  "--- src://app/Foo.java",
  "+++ dst://app/Foo.java",
  "@@ -1,3 +1,4 @@",
  " class Foo {",
  "-  int x = 1;",
  "+  int x = computeValue(input);",
  "+  return this.save(lot);",
  " }",
].join("\n");
const changes = [{ path: { toString: "app/Foo.java" } }];

function finding(over = {}) {
  return {
    title: "t",
    severity: "MEDIUM",
    verification_status: "verified",
    confidence: 0.8,
    file: "app/Foo.java",
    evidence: "+  int x = computeValue(input);",
    ...over,
  };
}

test("evidence found in the diff keeps confidence", () => {
  const report = { findings: [finding()] };
  const stats = groundFindings(report, { diff, changes });
  assert.equal(stats.notFound, 0);
  assert.equal(report.findings[0].confidence, 0.8);
  assert.deepEqual(report.findings[0].grounding, { evidence: "found", file_in_diff: true });
});

test("elided multi-line evidence matches fragment-wise", () => {
  const report = { findings: [finding({ evidence: "int x = computeValue(input); ... this.save(lot);" })] };
  groundFindings(report, { diff, changes });
  assert.equal(report.findings[0].grounding.evidence, "found");
});

test("fabricated evidence caps confidence and downgrades verified", () => {
  const report = { findings: [finding({ evidence: "repository.deleteAllInBatch(items);" })] };
  const stats = groundFindings(report, { diff, changes });
  assert.equal(stats.notFound, 1);
  assert.equal(report.findings[0].confidence, 0.3);
  assert.equal(report.findings[0].verification_status, "partially_verified");
});

test("finding on a file outside the PR is capped", () => {
  const report = { findings: [finding({ file: "app/Other.java" })] };
  const stats = groundFindings(report, { diff, changes });
  assert.equal(stats.offDiff, 1);
  assert.equal(report.findings[0].confidence, 0.4);
});

test("short evidence is left unchecked", () => {
  assert.deepEqual(evidenceFragments("x = 1"), []);
  const report = { findings: [finding({ evidence: "x = 1" })] };
  groundFindings(report, { diff, changes });
  assert.equal(report.findings[0].grounding.evidence, "unchecked");
  assert.equal(report.findings[0].confidence, 0.8);
});

test("changedLineMap indexes only added lines on the new-file side", () => {
  const map = changedLineMap(diff);
  assert.deepEqual(map.get("app/Foo.java"), new Set([2, 3]));
  assert.equal(map.size, 1);
  assert.equal(changedLineMap("").size, 0);
});

test("two hunks in one file union their added line numbers", () => {
  const twoHunks = [
    "diff --git a/i18n/hu.json b/i18n/hu.json",
    "--- a/i18n/hu.json",
    "+++ b/i18n/hu.json",
    "@@ -1616,3 +1616,4 @@",
    "  context",
    '+  "first": "placeholder"',
    "  context",
    "@@ -6008,2 +6009,3 @@",
    "  context",
    '+  "second": "placeholder"',
    "  context",
  ].join("\n");
  assert.deepEqual(changedLineMap(twoHunks).get("i18n/hu.json"), new Set([1617, 6010]));
});

test("pure-deletion hunk registers an empty added-line set", () => {
  const deletion = [
    "diff --git a/i18n/old.json b/i18n/old.json",
    "--- a/i18n/old.json",
    "+++ b/i18n/old.json",
    "@@ -1 +0,0 @@",
    "-  old value",
  ].join("\n");
  const map = changedLineMap(deletion);
  assert.ok(map.has("i18n/old.json"));
  assert.equal(map.get("i18n/old.json").size, 0);
});

test("context and removed lines are not added-line anchors", () => {
  const mixed = [
    "diff --git a/x.txt b/x.txt",
    "--- a/x.txt",
    "+++ b/x.txt",
    "@@ -10,4 +10,4 @@",
    " unchanged one",
    "- old value",
    "+ brand new added value",
    " unchanged three",
    " unchanged four",
  ].join("\n");
  const added = changedLineMap(mixed).get("x.txt");
  assert.deepEqual(added, new Set([11]));
  assert.equal(added.has(10), false);
  assert.equal(added.has(12), false);
  assert.equal(added.has(13), false);
});

const localeDiff = [
  "diff --git src://i18n/hu.json dst://i18n/hu.json",
  "--- src://i18n/hu.json",
  "+++ dst://i18n/hu.json",
  "@@ -1,4 +1,5 @@",
  " {",
  '   "existing": "Ez egy hosszu, meglevo ertek"',
  '+  "added": "new placeholder"',
  '   "tail": "values"',
  " }",
].join("\n");
const localeChanges = [{ path: { toString: "i18n/hu.json" } }];

function localeFinding(over = {}) {
  return finding({
    file: "i18n/hu.json",
    category: "translation",
    line_start: 2,
    confidence: 0.9,
    evidence: '"existing": "Ez egy hosszu, meglevo ertek"',
    ...over,
  });
}

test("finding anchored to a context line is capped and marked off-line", () => {
  const report = { findings: [localeFinding()] };
  const stats = groundFindings(report, { diff: localeDiff, changes: localeChanges });
  assert.equal(stats.offDiffLine, 1);
  assert.equal(report.findings[0].confidence, 0.4);
  assert.equal(report.findings[0].verification_status, "verified");
  assert.equal(report.findings[0].grounding.evidence, "found");
  assert.equal(report.findings[0].grounding.line_in_diff, false);
});

test("finding anchored to an added line keeps confidence", () => {
  const report = {
    findings: [
      localeFinding({
        line_start: 3,
        evidence: '+  "added": "new placeholder"',
      }),
    ],
  };
  const stats = groundFindings(report, { diff: localeDiff, changes: localeChanges });
  assert.equal(stats.offDiffLine, 0);
  assert.equal(report.findings[0].confidence, 0.9);
  assert.equal(report.findings[0].grounding.line_in_diff, true);
});

test("missing or unparsable line anchor is left untouched", () => {
  const report = {
    findings: [
      localeFinding({ line_start: undefined }),
      localeFinding({ line_start: "3" }),
      localeFinding({ line_start: NaN }),
    ],
  };
  const stats = groundFindings(report, { diff: localeDiff, changes: localeChanges });
  assert.equal(stats.offDiffLine, 0);
  for (const f of report.findings) {
    assert.equal(Object.hasOwn(f.grounding, "line_in_diff"), false);
    assert.equal(f.confidence, 0.9);
  }
  // A file with no hunk-attributed entry is also inconclusive.
  const noHunk = { findings: [localeFinding({ file: "i18n/other.json" })] };
  const noHunkStats = groundFindings(noHunk, { diff: localeDiff, changes: [] });
  assert.equal(noHunkStats.offDiffLine, 0);
  assert.equal(Object.hasOwn(noHunk.findings[0].grounding, "line_in_diff"), false);
  assert.equal(noHunk.findings[0].confidence, 0.9);
  assert.deepEqual(groundFindings(null, { diff: localeDiff }), {
    checked: 0,
    notFound: 0,
    offDiff: 0,
    offDiffLine: 0,
  });
});

const report = {
  schema_version: "1.0",
  reviewed_sha: "ff34c305deadbeef",
  summary: "s",
  findings: [
    finding({ title: "Real medium" }),
    finding({ title: "Shaky high", severity: "HIGH", confidence: 0.3 }),
    finding({ title: "Small low", severity: "LOW" }),
  ],
  dropped: [{ title: "Race in cache", source_reviewers: ["b"], reason: "not concurrent" }],
};
const policy = { minSeverity: "MEDIUM", minConfidence: 0.5 };

test("partitionFindings gates on severity and confidence", () => {
  const { main, minor } = partitionFindings(report.findings, policy);
  assert.deepEqual(main.map((f) => f.title), ["Real medium"]);
  assert.deepEqual(minor.map((f) => f.title), ["Shaky high", "Small low"]);
});

test("gated comment: verdict from main findings, minor list, version footer", () => {
  const md = renderComment({ report, policy });
  assert.match(md, /🟡 \*\*Worth addressing before merge\*\*/);
  assert.doesNotMatch(md, /Do not merge/);
  assert.match(md, /### Findings \(1\)/);
  assert.match(md, /### Minor \(2\)/);
  assert.match(md, /2 minor/);
  assert.doesNotMatch(md, /Dropped by consensus/);
  assert.ok(md.includes(`AI PR Reviewer v${APP_VERSION}`));
});

test("final report shows all findings, grounding flags and dropped list", () => {
  const r = structuredClone(report);
  r.findings[0].grounding = { evidence: "not_found", file_in_diff: true };
  const md = renderFinalReport({ report: r });
  assert.match(md, /### Findings \(3\)/);
  assert.match(md, /evidence not found/);
  assert.match(md, /### Dropped by consensus \(1\)/);
  assert.match(md, /Race in cache \[b\] — not concurrent/);
  assert.ok(md.includes(`AI PR Reviewer v${APP_VERSION}`));
});
