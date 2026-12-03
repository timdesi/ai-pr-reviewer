// Find the most recent earlier AI review of the same PR (older head SHA) so
// consensus can mark its findings as resolved or still open.

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";

export const MAX_PREVIOUS_FINDINGS = 15;
// AC verdicts carried forward so re-reviews start from the previous judgement
// (prevents the "same acceptance criterion, reinterpreted differently" loop).
export const MAX_PREVIOUS_ACS = 24;

export function findPreviousReview({ jobsDir, jobPrefix, currentJob }) {
  let best = null;
  let entries = [];
  try {
    entries = readdirSync(jobsDir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name === currentJob || !name.startsWith(jobPrefix)) continue;
    const file = path.join(jobsDir, name, "consensus.json");
    if (!existsSync(file)) continue;
    const mtime = statSync(file).mtimeMs;
    if (!best || mtime > best.mtime) best = { name, file, mtime };
  }
  if (!best) return null;
  try {
    const report = JSON.parse(readFileSync(best.file, "utf8"));
    const findings = (Array.isArray(report.findings) ? report.findings : [])
      .slice(0, MAX_PREVIOUS_FINDINGS)
      .map((f) => ({
        title: String(f?.title ?? "(untitled)"),
        severity: String(f?.severity ?? "LOW"),
        file: String(f?.file ?? ""),
        line_start: Number.isInteger(f?.line_start) ? f.line_start : null,
        line_end: Number.isInteger(f?.line_end) ? f.line_end : null,
      }));
    const acceptanceCriteria = (Array.isArray(report.acceptance_criteria) ? report.acceptance_criteria : [])
      .slice(0, MAX_PREVIOUS_ACS)
      .map((a) => ({
        ticket: String(a?.ticket ?? ""),
        id: String(a?.id ?? ""),
        status: String(a?.status ?? ""),
        reason: String(a?.reason ?? ""),
        short: String(a?.short ?? ""),
      }))
      .filter((a) => a.id);
    return {
      job: best.name,
      sha: report.reviewed_sha || null,
      findings,
      acceptanceCriteria,
    };
  } catch {
    return null;
  }
}

/**
 * True when a prior AI review already covered this head commit — used to dedup
 * triggers (reviewer added / opened / marked ready, and an explicit `/ai-review`
 * comment) so the same head is never re-reviewed by accident. `/ai-review
 * --force` bypasses the gate to force a full re-run.
 */
export function alreadyReviewedAt(prev, head) {
  return !!prev && !!prev.sha && !!head && prev.sha === head;
}

export function renderPreviousReview(prev) {
  if (!prev || !prev.findings.length) return "";
  const sha = prev.sha ? String(prev.sha).slice(0, 8) : "an older commit";
  const items = prev.findings.map((f, i) => {
    const loc = f.line_start != null ? ` L${f.line_start}${f.line_end != null && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : "";
    return `${i + 1}. [${f.severity}] ${f.title} — \`${f.file}\`${loc}`;
  });
  return `## Previous AI review (${sha})

This PR was reviewed before at ${sha}. Its findings are listed below. For each:
if the current diff fixes it, put its exact title in \`resolved_previous\`; if
it is still present, report it again as a normal finding (verified as usual).
Never re-raise an issue the current code no longer has.

${items.join("\n")}
`;
}

// Verdict status -> display label for the AC-coverage baseline block.
const AC_LABELS = {
  met: "Met",
  partial: "Partial",
  unmet: "Unmet",
  not_verifiable: "Not verified",
};

/**
 * Render the changed-files delta since the previous review into the consensus
 * input. `files` is the file list from `changedFilesSince` — an array, or
 * `null` when the delta could not be computed. The block tells consensus which
 * acceptance-criteria verdicts could legitimately move off the previous review's
 * baseline; a `null` delta degrades to "rely on the AC-coverage baseline only".
 */
export function renderPreviousDelta(prev, files) {
  if (!prev) return "";
  const sha = prev?.sha ? String(prev.sha).slice(0, 8) : "";
  const head = `## Changed since previous review${sha ? ` (${sha})` : ""}`;
  if (!Array.isArray(files)) {
    return `${head} — *could not be computed (previous commit not available). Treat every acceptance-criterion verdict as unchanged: rely on the AC-coverage baseline only and change a status solely on clear new evidence in this diff.*\n`;
  }
  if (files.length === 0) {
    return `${head}

No files changed since the previous review — this is a re-confirmation of the
earlier result. Keep every previous AC status and do not re-raise previous
findings; report only genuinely new evidence.
`;
  }
  return `${head}

${files.map((f) => `- \`${f}\``).join("\n")}

These are the only files that changed since the previous review. An acceptance
criterion's status may move off its baseline **only** when the code that
satisfies it lives in one of these files; otherwise keep the previous status.
`;
}

/**
 * Render the previous review's acceptance-criteria verdicts as the baseline for
 * a re-review (empty string when the previous review recorded none). The
 * consensus agent must start from these and only change a verdict when the
 * current input shows the code that satisfies that AC actually changed — this
 * is what stops re-runs from re-interpreting the same AC differently.
 */
export function renderPreviousAcCoverage(prev) {
  const acs = prev?.acceptanceCriteria;
  if (!acs || !Array.isArray(acs) || !acs.length) return "";
  const sha = prev.sha ? String(prev.sha).slice(0, 8) : "an older commit";
  const rows = [];
  for (const a of acs) {
    const status = String(AC_LABELS[a.status?.toLowerCase()] || String(a.status || "?"));
    const reason = a.reason ? ` — ${a.reason}` : "";
    rows.push(`- ${a.ticket || "?"} ${a.id} | ${status}${reason}`);
  }
  return `## Previous AI review — AC coverage (${sha})

The previous AI review judged this PR's acceptance criteria as follows (against
the code available then). This is the **baseline** for THIS review:

${rows.join("\n")}

Keep every status below unless this review's input shows the code that
satisfies that acceptance criterion actually changed — never re-judge an
unchanged AC from scratch, and never re-raise an unchanged AC as a finding.
ACs whose ids no longer exist in the current parsed list are obsolete: ignore
them. Emit every AC verdict with its exact \`[ACn]\` id from the parsed list,
set \`previous_status\` to the value below, and set \`changed\` only when you
genuinely move off that baseline.
`;
}
