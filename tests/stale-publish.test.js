import { test } from "node:test";
import assert from "node:assert/strict";

import { publishComment } from "../src/pipeline.js";
import { parseStalePolicy } from "../src/config.js";

function fakeClient(headSha) {
  const posted = [];
  return {
    posted,
    getPullRequest: async () => ({ fromRef: { latestCommit: headSha } }),
    postPullRequestComment: async ({ text }) => {
      posted.push(text);
      return { id: 7 };
    },
  };
}

const ref = { projectKey: "P", repoSlug: "r", prId: 1 };
const report = { reviewed_sha: "aaaaaaaa1111" };

test("parseStalePolicy defaults to rerun and accepts known values", () => {
  assert.equal(parseStalePolicy(""), "rerun");
  assert.equal(parseStalePolicy("bogus"), "rerun");
  assert.equal(parseStalePolicy("WARN"), "warn");
  assert.equal(parseStalePolicy("skip"), "skip");
});

test("skip mode drops a stale review without posting", async () => {
  const client = fakeClient("bbbbbbbb2222");
  const r = await publishComment({ client, ref, pullRequest: {}, report, reportMarkdown: "body", staleMode: "skip" });
  assert.equal(r.published, false);
  assert.equal(r.stale, true);
  assert.equal(client.posted.length, 0);
});

test("warn mode posts with a stale banner", async () => {
  const client = fakeClient("bbbbbbbb2222");
  const r = await publishComment({ client, ref, pullRequest: {}, report, reportMarkdown: "body", staleMode: "warn" });
  assert.equal(r.published, true);
  assert.equal(r.stale, true);
  assert.match(client.posted[0], /Possibly outdated/);
  assert.match(client.posted[0], /body$/);
});

test("unchanged head publishes normally in any mode", async () => {
  const client = fakeClient("aaaaaaaa1111");
  const r = await publishComment({ client, ref, pullRequest: {}, report, reportMarkdown: "body", staleMode: "warn" });
  assert.equal(r.stale, false);
  assert.equal(client.posted[0], "body");
});
