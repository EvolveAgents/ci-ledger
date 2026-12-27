import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { defaultConfig } from "../src/config.js";
import { runFindings } from "../src/findings/index.js";
import { savings } from "../src/findings/util.js";
import { callTool } from "../src/mcp/server.js";
import { buildMetrics, type Metrics } from "../src/metrics/index.js";
import { normalizeDir, parseWorkflow } from "../src/model/classify.js";
import { renderReport } from "../src/report/html.js";
import { explainFinding } from "../src/report/text.js";
import type { Dataset, Run } from "../src/types.js";
import { syntheticDataset } from "./helpers/dataset.js";

const now = new Date("2026-10-31T01:00:00Z");
const config = defaultConfig();

function run(template: Run, over: Partial<Run>): Run {
  return { ...template, runAttempt: 1, status: "completed", conclusion: "success", pullRequests: [], titlePr: null, ...over };
}

test("a run is superseded by the next new-head run even with a same-head retrigger in between", async () => {
  const data = await syntheticDataset();
  const tpl = data.runs.find((r) => r.event === "pull_request")!;
  const path = ".github/workflows/zz-superseded.yml";
  const at = (hm: string) => `2026-10-15T${hm}:00Z`;
  const base = { name: "zz", path, event: "pull_request", headBranch: "zz-branch" };
  const runs = [
    run(tpl, { ...base, id: 990001, headSha: "a".repeat(40), createdAt: at("00:00"), runStartedAt: at("00:00"), updatedAt: at("00:30") }),
    run(tpl, { ...base, id: 990002, headSha: "a".repeat(40), createdAt: at("00:05"), runStartedAt: at("00:05"), updatedAt: at("00:10") }),
    run(tpl, { ...base, id: 990003, headSha: "b".repeat(40), createdAt: at("00:15"), runStartedAt: at("00:15"), updatedAt: at("00:20") }),
  ];
  const m = buildMetrics({ ...data, runs: [...data.runs, ...runs] }, config, now);
  const row = m.workflows.find((w) => w.path === path)!;
  assert.deepEqual(row.superseded, { runs: 1, wallMinutes: 15 });
});

test("merge groups are told apart by commit SHA, even on a reused queue branch", async () => {
  const data = await syntheticDataset();
  const tpl = data.runs.find((r) => r.event === "merge_group") ?? data.runs[0]!;
  const branch = "gh-readonly-queue/main/pr-1-reused";
  const groups = [
    run(tpl, { id: 990101, event: "merge_group", headBranch: branch, headSha: "c".repeat(40), conclusion: "failure" }),
    run(tpl, { id: 990102, event: "merge_group", headBranch: branch, headSha: "d".repeat(40), conclusion: "success" }),
  ];
  const m = buildMetrics({ ...data, runs: [...data.runs.filter((r) => r.event !== "merge_group"), ...groups] }, config, now);
  assert.equal(m.mergeGroups.groups, 2);
  assert.equal(m.mergeGroups.failed, 1);
});

test("queue outcomes after the window end are not counted in the report", async () => {
  const data = await syntheticDataset();
  const until = data.window.until;
  const [first, ...rest] = data.prs;
  const strip = (p: Dataset["prs"][number]) => ({ ...p, timeline: p.timeline.filter((e) => e.type !== "queue_added" && e.type !== "queue_removed") });
  const pr = {
    ...first!,
    timeline: [
      { type: "queue_added" as const, at: `${until}T10:00:00Z` },
      { type: "merged" as const, at: "2099-01-02T10:00:00Z" },
    ],
  } as Dataset["prs"][number];
  const m = buildMetrics({ ...data, prs: [pr, ...rest.map(strip)] }, config, now);
  assert.equal(m.mergeQueue.entries, 1);
  assert.equal(m.mergeQueue.merged, 0);
  assert.equal(m.mergeQueue.stillQueued, 1);
});

test("workflow parsing survives null steps and records directories and matrices", () => {
  const info = parseWorkflow({
    path: ".github/workflows/t.yml",
    content: [
      "on: pull_request",
      "defaults:",
      "  run:",
      "    working-directory: app",
      "jobs:",
      "  t:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        node: [20, 22]",
      "    steps:",
      "      - null",
      "      - run: |",
      "          npm ci",
      "          cd web",
      "          npm test",
      "      - run: npm test",
      "        working-directory: api",
    ].join("\n"),
  });
  assert.equal(info.parseError, undefined);
  const job = info.jobs[0]!;
  assert.deepEqual(job.commands, ["npm ci", "cd web", "npm test", "npm test"]);
  assert.deepEqual(job.dirs, ["app", "app", "app/web", "api"]);
  assert.equal(job.matrix, true);
  assert.equal(job.steps, 2);
});

function dupFiles(m: Metrics, a: { runsOn: string[]; dir: string }, b: { runsOn: string[]; dir: string }): Metrics {
  const file = (name: string, j: { runsOn: string[]; dir: string }) => ({
    ...m.workflowFiles[0]!,
    path: `.github/workflows/${name}.yml`,
    name,
    triggers: { pull_request: null },
    prTriggered: true,
    jobs: [{ id: "test", name: "test", runsOn: j.runsOn, steps: 2, matrix: false, commands: ["npm ci", "npm test"], testCommands: ["npm test"], testDirs: [j.dir] }],
  });
  return { ...m, workflowFiles: [file("one", a), file("two", b)] };
}

test("duplicate-suites only pairs the same command on the same runner in the same directory", async () => {
  const m = buildMetrics(await syntheticDataset(), config, now);
  const dups = (x: Metrics) => runFindings(x, config, now).findings.filter((f) => f.ruleId === "duplicate-suites");
  assert.equal(dups(dupFiles(m, { runsOn: ["ubuntu-latest"], dir: "" }, { runsOn: ["windows-latest"], dir: "" })).length, 0, "different OS");
  assert.equal(dups(dupFiles(m, { runsOn: ["ubuntu-latest"], dir: "a" }, { runsOn: ["ubuntu-latest"], dir: "b" })).length, 0, "different directory");
  assert.equal(dups(dupFiles(m, { runsOn: ["ubuntu-latest"], dir: "" }, { runsOn: ["ubuntu-latest"], dir: "" })).length, 1, "true duplicate");
});

test("helper-fanout counts an off-default retrigger of a workflow_run helper once", async () => {
  const m0 = buildMetrics(await syntheticDataset(), config, now);
  const path = ".github/workflows/helper.yml";
  const m: Metrics = {
    ...m0,
    workflowFiles: [{ ...m0.workflowFiles[0]!, path, name: "helper", triggers: { workflow_run: null }, prTriggered: false, helperTriggers: ["workflow_run"] }],
    workflows: [{
      ...m0.workflows[0]!,
      name: "helper",
      path,
      runs: 10,
      defaultBranchRuns: 0,
      meanBillable: 1,
      sameHeadRetriggers: { runs: 9, estimatedBillable: 9, onDefaultBranch: { runs: 0, estimatedBillable: 0 } },
    }],
  };
  const f = runFindings(m, config, now).findings.find((x) => x.ruleId === "helper-fanout");
  assert.ok(f);
  assert.equal(f.savings.minutesPer30d, savings(m, 10, "").minutesPer30d, "ten runs, not nineteen");
});

test("cap-forecast does not project a spending-limit date past the forecast month", async () => {
  const m0 = buildMetrics(await syntheticDataset(), config, now);
  const m: Metrics = {
    ...m0,
    model: { ...m0.model, privateRepo: true, rates: m0.model.rates.map((r) => ({ ...r, perMinute: 0.01 })) },
    billing: { available: true, reason: null, byMonth: [], byRepo: [], monthToDate: { month: "2026-10", throughDate: "2026-10-20", daysElapsed: 20, orgMinutes: 2000, orgGrossUsd: 0, orgNetUsd: 0, repoMinutes: 0 } },
  };
  const cfg = { ...config, billing: { includedMinutes: 2000, spendingLimitUsd: 1000 } };
  const f = runFindings(m, cfg, now).findings.find((x) => x.ruleId === "cap-forecast");
  assert.ok(f);
  assert.equal(f.title, "Included minutes run out around 2026-10-20");
  assert.ok(f.fix.steps.some((s) => /not projected to be reached this month/.test(s)));
});

test("missing-cancellation cancels on pull_request_target when that is the trigger", async () => {
  const m0 = buildMetrics(await syntheticDataset(), config, now);
  const path = ".github/workflows/target.yml";
  const m: Metrics = {
    ...m0,
    workflowFiles: [{ ...m0.workflowFiles[0]!, path, name: "target", triggers: { pull_request_target: null }, prTriggered: true, cancelsSuperseded: false, concurrency: null }],
    workflows: [{ ...m0.workflows[0]!, name: "target", path, superseded: { runs: 3, wallMinutes: 12 } }],
  };
  const f = runFindings(m, config, now).findings.find((x) => x.ruleId === "missing-cancellation");
  assert.ok(f?.fix.yaml);
  assert.match(f.fix.yaml, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request_target' \}\}/);
});

test("explain shows the stored evidence value, not the raw metric it was derived from", async () => {
  const m = buildMetrics(await syntheticDataset(), config, now);
  const f = runFindings(m, config, now).findings[0]!;
  const out = explainFinding({ ...f, evidence: [{ label: "Days elapsed", value: 20, metric: "window.until" }] }, m);
  assert.match(out, /Days elapsed: 20 /);
  assert.doesNotMatch(out, /Days elapsed: 2026-/);
});

test("the weekly chart scrolls inside its own box", async () => {
  const m = buildMetrics(await syntheticDataset(), config, now);
  assert.match(renderReport(m, runFindings(m, config, now)), /<div class="scroll"><svg role="img"/);
});

test("list_findings pages with offset and nextOffset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-ledger-page-"));
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await main(["audit", "--fixture", "--quiet", "--out", join(dir, "out"), "--cache-dir", join(dir, "cache")]), 0);
  } finally {
    console.log = log;
  }
  const page = (args: Record<string, unknown>) => JSON.parse(callTool(join(dir, "out"), "list_findings", args).content[0]!.text);
  const first = page({ limit: 2 });
  assert.ok(first.total > 2);
  assert.equal(first.findings.length, 2);
  assert.equal(first.nextOffset, 2);
  const second = page({ limit: 2, offset: first.nextOffset });
  assert.notEqual(second.findings[0].id, first.findings[0].id);
  const last = page({ offset: first.total - 1 });
  assert.equal(last.findings.length, 1);
  assert.equal(last.nextOffset, null);
});

test("equivalent directory spellings compare equal", () => {
  for (const root of ["", ".", "./", "/".slice(1)]) assert.equal(normalizeDir(root), "");
  for (const app of ["app", "./app", "app/", "./app/.", "app/web/.."]) assert.equal(normalizeDir(app), "app");
  assert.equal(normalizeDir("/srv/./app/"), "/srv/app");
  const dirs = (wd: string | null) =>
    parseWorkflow({
      path: "w.yml",
      content: ["on: pull_request", "jobs:", "  t:", "    runs-on: ubuntu-latest", "    steps:", `      - run: npm test${wd === null ? "" : `\n        working-directory: ${wd}`}`].join("\n"),
    }).jobs[0]!.dirs;
  assert.deepEqual(dirs("."), dirs(null), "explicit . is the checkout root");
  assert.deepEqual(dirs("./app"), dirs("app/"));
});
