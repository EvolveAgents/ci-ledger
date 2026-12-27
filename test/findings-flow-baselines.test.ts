import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../src/config.js";
import { buildMetrics, type Metrics } from "../src/metrics/index.js";
import { runFindings } from "../src/findings/index.js";
import { distribution } from "../src/util/stats.js";
import { syntheticDataset } from "./helpers/dataset.js";

const now = new Date("2026-10-31T01:00:00Z");
const config = defaultConfig();

async function metrics(): Promise<Metrics> {
  return buildMetrics(await syntheticDataset(), config, now);
}

test("created-to-last-approval is measured per PR, alongside last-approval-to-merged", async () => {
  const l = (await metrics()).leadTime;
  assert.ok(l.createdToLastHumanApproval.n > 0);
  assert.equal(l.createdToLastHumanApproval.n, l.lastHumanApprovalToMerged.n);
});

test("lead-time-split compares per-PR stage medians, not a difference of medians", async () => {
  const m = await metrics();
  // (review, post-approval) hours per PR: (1, 100), (1, 2), (100, 2). Review's median is 1 h and
  // post-approval's is 2 h, but median(total) - median(post-approval) = 101 - 2 = 99 would pick review.
  const crafted: Metrics = {
    ...m,
    mergeQueue: { ...m.mergeQueue, enabled: false },
    leadTime: {
      ...m.leadTime,
      createdToMerged: distribution([101, 3, 102], 1),
      createdToLastHumanApproval: distribution([1, 1, 100], 1),
      lastHumanApprovalToMerged: distribution([100, 2, 2], 1),
    },
  };
  const f = runFindings(crafted, config, now).findings.find((x) => x.id === "lead-time-split");
  assert.ok(f);
  assert.equal(f.subject, "last approval to merge");
  assert.ok(f.evidence.some((e) => e.metric === "leadTime.createdToLastHumanApproval.p50" && e.value === 1));
});

test("lead-time-split does not guess a split without a queue or any approvals", async () => {
  const m = await metrics();
  const crafted: Metrics = {
    ...m,
    mergeQueue: { ...m.mergeQueue, enabled: false },
    leadTime: { ...m.leadTime, createdToLastHumanApproval: distribution([]), lastHumanApprovalToMerged: distribution([]) },
  };
  const d = runFindings(crafted, config, now);
  assert.ok(!d.findings.some((x) => x.id === "lead-time-split"));
  assert.ok(d.notTriggered.some((n) => n.ruleId === "lead-time-split" && /no human approvals/.test(n.reason)));
});

function withBuckets(m: Metrics, buckets: Record<string, { prs: number; heads: number }>): Metrics {
  const tpl = Object.values(m.revisions.bySize)[0]!;
  const bySize = Object.fromEntries(
    Object.entries(buckets).map(([k, b]) => [k, { ...tpl, prs: b.prs, headsPushed: distribution(Array(b.prs).fill(b.heads)) }]),
  );
  return { ...m, revisions: { ...m.revisions, bySize } };
}

test("revision-churn falls back to the 100-299 baseline when under-100 has too few PRs", async () => {
  const m = withBuckets(await metrics(), {
    "<100": { prs: 1, heads: 1 },
    "100-299": { prs: 4, heads: 2 },
    "1200+": { prs: 3, heads: 5 },
  });
  const f = runFindings(m, config, now).findings.find((x) => x.id === "revision-churn");
  assert.ok(f, "a single tiny PR must not suppress the finding");
  assert.equal(f.title, "Keep PRs under 1200 changed lines");
  assert.ok(f.evidence.some((e) => e.metric === 'revisions.bySize["100-299"].headsPushed.mean' && e.value === 2));
});

test("revision-churn needs one small bucket with enough PRs", async () => {
  const m = withBuckets(await metrics(), {
    "<100": { prs: 2, heads: 1 },
    "100-299": { prs: 2, heads: 1 },
    "1200+": { prs: 5, heads: 6 },
  });
  const d = runFindings(m, config, now);
  assert.ok(d.notTriggered.some((n) => n.ruleId === "revision-churn" && /too few small merged PRs/.test(n.reason)));
});
