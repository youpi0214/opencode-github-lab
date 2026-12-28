import { test } from "node:test";
import assert from "node:assert/strict";

import type { LabConfig } from "../src/config.ts";
import { Operations } from "../src/operations.ts";
import type { GrantBinding, GrantIntent } from "../src/policy.ts";
import { Reader, type CommandExecutor } from "../src/reader.ts";

const REPO = "octocat/hello-world";
const ROOT = "/srv/project";
const NOW = 1_000_000;

interface QueuedResult {
  stdout?: string;
  stderr?: string;
  code?: number;
  json?: unknown;
}

interface Route {
  match: (command: string, args: string[]) => boolean;
  results: QueuedResult[];
}

function fakeExecutor(...routes: Route[]): CommandExecutor {
  const seen = new Map<Route, number>();
  return async (command, args) => {
    for (const route of routes) {
      if (route.match(command, [...args])) {
        const index = seen.get(route) ?? 0;
        seen.set(route, index + 1);
        const results = route.results;
        const result = results[Math.min(index, results.length - 1)] ?? { code: 0 };
        const hasJson = result.json !== undefined;
        return {
          stdout: hasJson ? JSON.stringify(result.json) : (result.stdout ?? ""),
          stderr: result.stderr ?? "",
          code: result.code ?? 0,
        };
      }
    }
    return { stdout: "", stderr: `no fake route for: ${command} ${args.join(" ")}`, code: 127 };
  };
}

function ghApiQ(path: string, ...results: QueuedResult[]): Route {
  return {
    match: (command, args) => command === "gh" && args[0] === "api" && args[1] === path,
    results,
  };
}

function ghCmdQ(head: string, ...results: QueuedResult[]): Route {
  return {
    match: (command, args) => command === "gh" && args.slice(0, 2).join(" ") === head,
    results,
  };
}

function gitQ(fragment: string, ...results: QueuedResult[]): Route {
  return {
    match: (command, args) => command === "git" && args.join(" ").includes(fragment),
    results,
  };
}

const json = (value: unknown): QueuedResult => ({ json: value });

function makeConfig(partial: Partial<LabConfig> = {}): LabConfig {
  return {
    repo: REPO,
    root: ROOT,
    remote: "origin",
    ci: { required: ["check"], skippable: [] },
    board: { projectId: "" },
    merge: { mode: "manual" },
    agent: "build",
    model: "",
    grantTtlMs: 7_200_000,
    shellGuard: false,
    ...partial,
  };
}

function binding(partial: Partial<GrantBinding> = {}): GrantBinding {
  return {
    repo: REPO,
    pr: 42,
    headSha: "aaa1111",
    base: "main",
    mode: "manual",
    configRevision: "rev-1",
    issuedAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    ...partial,
  };
}

const mergeGrant: GrantIntent = {
  kind: "action",
  action: "merge",
  branch: "feat/thing",
  planCommand: null,
  rest: "",
};

const prOpen = {
  number: 42,
  state: "open",
  head: { ref: "feat/thing", sha: "aaa1111" },
  base: { ref: "main" },
};
const prMerged = { ...prOpen, state: "merged" };
const prClosed = { ...prOpen, state: "closed" };

const greenChecks = {
  check_runs: [{ name: "check", status: "completed", conclusion: "success" }],
};
const aheadCompare = { status: "ahead", ahead_by: 1, behind_by: 0 };

function manualOps(routes: Route[], configPartial: Partial<LabConfig> = {}): Operations {
  const exec = fakeExecutor(...routes);
  return new Operations({
    config: makeConfig(configPartial),
    reader: new Reader(exec, ROOT, REPO),
    exec,
    now: () => NOW,
  });
}

function manualMergeRoutes(prStates: QueuedResult[], check?: QueuedResult): Route[] {
  return [
    ghApiQ(`repos/${REPO}/pulls/42`, ...prStates),
    ghApiQ(`repos/${REPO}/commits/aaa1111/check-runs`, check ?? json(greenChecks)),
    ghApiQ(`repos/${REPO}/commits/aaa1111/status`, json({ statuses: [] })),
    ghApiQ(`repos/${REPO}/compare/main...aaa1111`, json(aheadCompare)),
    ghCmdQ("pr merge", { code: 0 }),
  ];
}

/* ---------------- commit ---------------- */

const commitGitRoutes = [
  gitQ("rev-parse --abbrev-ref HEAD", { stdout: "feat/thing\n" }),
  gitQ("add", { code: 0 }),
  gitQ("commit -m", { code: 0 }),
  gitQ("--verify", { stdout: "aaa1111\n" }),
];

test("commit: happy path with explicit paths", async () => {
  const ops = manualOps(commitGitRoutes);
  const result = await ops.commit({
    branch: "feat/thing",
    title: "feat: wire the widget",
    paths: ["src/a.ts"],
  });
  assert.equal(result.state, "completed");
  assert.equal(result.sha, "aaa1111");
});

test("commit: stageAll is opt-in", async () => {
  const ops = manualOps(commitGitRoutes);
  const missing = await ops.commit({ branch: "feat/thing", title: "feat: wire the widget" });
  assert.equal(missing.state, "refused");
  assert.match(missing.message, /needs explicit paths or stageAll/);
  const staged = await ops.commit({ branch: "feat/thing", title: "feat: wire the widget", stageAll: true });
  assert.equal(staged.state, "completed");
});

test("commit: refuses invalid titles, mismatched branches, and denylisted paths", async () => {
  const ops = manualOps(commitGitRoutes);
  const badTitle = await ops.commit({ branch: "feat/thing", title: "Added things", stageAll: true });
  assert.equal(badTitle.state, "refused");
  const mismatch = await ops.commit({
    branch: "feat/other",
    title: "feat: wire the widget",
    stageAll: true,
  });
  assert.equal(mismatch.state, "refused");
  assert.match(mismatch.message, /not the granted branch/);
  const sensitive = await ops.commit({
    branch: "feat/thing",
    title: "feat: wire the widget",
    paths: ["src/.env"],
  });
  assert.equal(sensitive.state, "refused");
  assert.match(sensitive.message, /denylist/);
  const both = await ops.commit({
    branch: "feat/thing",
    title: "feat: wire the widget",
    paths: ["src/a.ts"],
    stageAll: true,
  });
  assert.equal(both.state, "refused");
});

/* ---------------- push ---------------- */

test("push: happy path and failures", async () => {
  const ok = manualOps([gitQ("push", { code: 0 })]);
  const pushed = await ok.push({ branch: "feat/thing" });
  assert.equal(pushed.state, "completed");
  assert.match(pushed.message, /pushed feat\/thing to origin/);

  const bad = manualOps([]);
  const invalid = await bad.push({ branch: "not-conventional" });
  assert.equal(invalid.state, "refused");

  const rejected = manualOps([gitQ("push", { code: 1, stderr: "! [rejected]" })]);
  const failure = await rejected.push({ branch: "feat/thing" });
  assert.equal(failure.state, "failed");
});

/* ---------------- pull request creation ---------------- */

test("createPullRequest: happy path parses the PR URL", async () => {
  const ops = manualOps([
    ghApiQ(`repos/${REPO}`, json({ default_branch: "main" })),
    ghCmdQ("pr create", { stdout: `https://github.com/${REPO}/pull/7\n` }),
  ]);
  const result = await ops.createPullRequest({
    branch: "feat/thing",
    title: "feat: wire the widget",
    body: "Summary",
  });
  assert.equal(result.state, "completed");
  assert.deepEqual(result.pr, { number: 7, url: `https://github.com/${REPO}/pull/7` });
});

test("createPullRequest: refuses invalid titles and surfaces gh failures", async () => {
  const ops = manualOps([
    ghApiQ(`repos/${REPO}`, json({ default_branch: "main" })),
    ghCmdQ("pr create", { code: 1, stderr: "GraphQL: head must not contain commits that already exist" }),
  ]);
  const invalid = await ops.createPullRequest({
    branch: "feat/thing",
    title: "nope",
    body: "b",
  });
  assert.equal(invalid.state, "refused");
  const failure = await ops.createPullRequest({
    branch: "feat/thing",
    title: "feat: wire the widget",
    body: "b",
  });
  assert.equal(failure.state, "failed");
});

/* ---------------- merge: manual ---------------- */

test("merge manual: eligible merges and verifies", async () => {
  const ops = manualOps(manualMergeRoutes([json(prOpen), json(prMerged)]));
  const result = await ops.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(result.state, "completed");
  assert.match(result.message, /merged pull request #42 \(squash\)/);
});

test("merge manual: a failed gate refuses without mutating", async () => {
  const routes = manualMergeRoutes([json(prOpen)], json({
    check_runs: [{ name: "check", status: "completed", conclusion: "failure" }],
  }));
  routes.pop(); // no merge route: if one were issued, the fake returns 127
  const ops = manualOps(routes);
  const result = await ops.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(result.state, "refused");
  assert.match(result.reasons.join(" "), /failed/);
});

test("merge manual: unreported gates stay pending", async () => {
  const routes = manualMergeRoutes(
    [json(prOpen)],
    json({ check_runs: [{ name: "check", status: "in_progress" }] }),
  );
  routes.pop();
  const ops = manualOps(routes);
  const result = await ops.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(result.state, "pending");
});

test("merge manual: stale head refuses", async () => {
  const ops = manualOps(manualMergeRoutes([json(prOpen)]));
  const result = await ops.merge({
    intent: mergeGrant,
    binding: binding({ headSha: "bbb2222" }),
  });
  assert.equal(result.state, "refused");
  assert.match(result.reasons.join(" "), /stale evidence/);
});

test("merge manual: closed PR refuses", async () => {
  const ops = manualOps(manualMergeRoutes([json(prClosed)]));
  const result = await ops.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(result.state, "refused");
  assert.match(result.message, /not open/);
});

test("merge: expired binding, missing PR, and wrong intent all refuse", async () => {
  const ops = manualOps(manualMergeRoutes([json(prOpen)]));
  const expired = await ops.merge({
    intent: mergeGrant,
    binding: binding({ expiresAt: NOW - 1 }),
  });
  assert.equal(expired.state, "refused");
  assert.match(expired.message, /expired/);
  const noPr = await ops.merge({ intent: mergeGrant, binding: binding({ pr: null }) });
  assert.equal(noPr.state, "refused");
  const pushIntent: GrantIntent = { kind: "action", action: "push", branch: "feat/thing", planCommand: null, rest: "" };
  const wrong = await ops.merge({ intent: pushIntent, binding: binding() });
  assert.equal(wrong.state, "refused");
  assert.match(wrong.message, /requires a merge grant/);
});

test("merge manual: command failure and indeterminate outcomes", async () => {
  const failing = manualOps([
    ...manualMergeRoutes([json(prOpen), json(prMerged)]).slice(0, 4),
    ghCmdQ("pr merge", { code: 1, stderr: "merge failed" }),
  ]);
  const failure = await failing.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(failure.state, "failed");

  const uncertain = manualOps(manualMergeRoutes([json(prOpen), json(prOpen)]));
  const indeterminate = await uncertain.merge({ intent: mergeGrant, binding: binding() });
  assert.equal(indeterminate.state, "indeterminate");
  assert.match(indeterminate.message, /reconcile/);
});

/* ---------------- merge: auto ---------------- */

const autoRuleset = (include: string[]): QueuedResult =>
  json([
    {
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include } },
      rules: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "check" }] },
        },
      ],
    },
  ]);

const autoRoutes = (overrides: {
  allowAutoMerge?: boolean;
  include?: string[];
  view?: QueuedResult;
  mergeCmd?: QueuedResult;
}): Route[] => [
  ghApiQ(`repos/${REPO}/pulls/42`, json(prOpen)),
  ghApiQ(`repos/${REPO}`, json({ default_branch: "main", allow_auto_merge: overrides.allowAutoMerge ?? true })),
  ghApiQ(`repos/${REPO}/rulesets`, autoRuleset(overrides.include ?? ["main"])),
  ghCmdQ("pr merge", overrides.mergeCmd ?? { code: 0 }),
  ghCmdQ("pr view", overrides.view ?? json({ state: "open", autoMergeRequest: { enabledAt: "2026-12-25" } })),
];

const autoConfig: Partial<LabConfig> = { merge: { mode: "auto" } };
const autoBinding = (): GrantBinding => binding({ mode: "auto" });

test("merge auto: eligible arms and reports persistence", async () => {
  const ops = manualOps(autoRoutes({}), autoConfig);
  const result = await ops.merge({ intent: mergeGrant, binding: autoBinding() });
  assert.equal(result.state, "completed");
  assert.match(result.message, /armed auto-merge/);
  assert.match(result.message, /disable-auto 42/);
});

test("merge auto: uncovered protection refuses", async () => {
  const ops = manualOps(autoRoutes({ include: ["other-branch"] }), autoConfig);
  const result = await ops.merge({ intent: mergeGrant, binding: autoBinding() });
  assert.equal(result.state, "refused");
  assert.match(result.reasons.join(" "), /does not cover/);
});

test("merge auto: repository without allow_auto_merge refuses", async () => {
  const ops = manualOps(autoRoutes({ allowAutoMerge: false }), autoConfig);
  const result = await ops.merge({ intent: mergeGrant, binding: autoBinding() });
  assert.equal(result.state, "refused");
  assert.match(result.reasons.join(" "), /allow_auto_merge/);
});

test("merge auto: unconfirmed arming is indeterminate", async () => {
  const ops = manualOps(
    autoRoutes({ view: json({ state: "open", autoMergeRequest: null }) }),
    autoConfig,
  );
  const result = await ops.merge({ intent: mergeGrant, binding: autoBinding() });
  assert.equal(result.state, "indeterminate");
});

/* ---------------- merge: dry run ---------------- */

test("merge dry run: manual eligible reports the would-be merge without executing", async () => {
  // No "pr merge" route: if one were issued, the fake returns 127 and the
  // operation would fail, so a completed result proves nothing ran.
  const routes = manualMergeRoutes([json(prOpen)]);
  routes.pop();
  const ops = manualOps(routes);
  const result = await ops.merge({ intent: mergeGrant, binding: binding(), dryRun: true });
  assert.equal(result.state, "completed");
  assert.match(
    result.message,
    /dry run: pull request #42 would be merged \(squash\); nothing was executed/,
  );
});

test("merge dry run: auto eligible reports the would-be arm without executing", async () => {
  // No merge or view routes: an executed arm would fail with 127.
  const ops = manualOps(
    [
      ghApiQ(`repos/${REPO}/pulls/42`, json(prOpen)),
      ghApiQ(`repos/${REPO}`, json({ default_branch: "main", allow_auto_merge: true })),
      ghApiQ(`repos/${REPO}/rulesets`, autoRuleset(["main"])),
    ],
    autoConfig,
  );
  const result = await ops.merge({ intent: mergeGrant, binding: autoBinding(), dryRun: true });
  assert.equal(result.state, "completed");
  assert.match(
    result.message,
    /dry run: pull request #42 would be armed for auto-merge \(squash\); nothing was executed/,
  );
});

test("merge dry run: a failed gate refuses exactly as a live run would", async () => {
  const routes = manualMergeRoutes(
    [json(prOpen)],
    json({ check_runs: [{ name: "check", status: "completed", conclusion: "failure" }] }),
  );
  routes.pop();
  const ops = manualOps(routes);
  const result = await ops.merge({ intent: mergeGrant, binding: binding(), dryRun: true });
  assert.equal(result.state, "refused");
});

/* ---------------- write actions: dry run ---------------- */

test("commit dry run: validates and previews without staging or committing", async () => {
  // Only the branch-check route: an executed add/commit would fail with 127.
  const ops = manualOps([gitQ("rev-parse --abbrev-ref HEAD", { stdout: "feat/thing\n" })]);
  const result = await ops.commit({
    branch: "feat/thing",
    title: "feat: wire the widget",
    paths: ["src/a.ts"],
    dryRun: true,
  });
  assert.equal(result.state, "completed");
  assert.match(
    result.message,
    /dry run: would commit on feat\/thing with title "feat: wire the widget"; nothing was executed/,
  );
});

test("commit dry run: validations still refuse before the preview", async () => {
  const ops = manualOps([]);
  const noPaths = await ops.commit({ branch: "feat/thing", title: "feat: x", dryRun: true });
  assert.equal(noPaths.state, "refused");
  assert.match(noPaths.message, /needs explicit paths or stageAll/);
  const badTitle = await ops.commit({
    branch: "feat/thing",
    title: "Added things",
    stageAll: true,
    dryRun: true,
  });
  assert.equal(badTitle.state, "refused");
});

test("push dry run: previews without pushing", async () => {
  const ops = manualOps([]);
  const result = await ops.push({ branch: "feat/thing", dryRun: true });
  assert.equal(result.state, "completed");
  assert.match(result.message, /dry run: would push feat\/thing to origin; nothing was executed/);
});

test("pr dry run: resolves the base and previews without creating", async () => {
  const ops = manualOps([ghApiQ(`repos/${REPO}`, json({ default_branch: "main" }))]);
  const result = await ops.createPullRequest({
    branch: "feat/thing",
    title: "feat: wire the widget",
    body: "Summary",
    dryRun: true,
  });
  assert.equal(result.state, "completed");
  assert.match(
    result.message,
    /dry run: would create a pull request from feat\/thing into main; nothing was executed/,
  );
});
