import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createLab,
  formatResult,
  validateToolInput,
  type LabToolInput,
} from "../src/index.ts";
import { parseConfig } from "../src/config.ts";
import type { CommandExecutor } from "../src/reader.ts";

const CONFIG = parseConfig({ repo: "octocat/hello-world", root: "/srv/project" });

interface RouteResult {
  stdout?: string;
  stderr?: string;
  code?: number;
}

function fakeExec(...routes: { match: (command: string, args: string[]) => boolean; result: RouteResult }[]): CommandExecutor {
  return async (command, args) => {
    for (const route of routes) {
      if (route.match(command, [...args])) {
        return {
          stdout: route.result.stdout ?? "",
          stderr: route.result.stderr ?? "",
          code: route.result.code ?? 0,
        };
      }
    }
    return { stdout: "", stderr: `no fake route for: ${command} ${args.join(" ")}`, code: 127 };
  };
}

function gitRoute(fragment: string, result: RouteResult) {
  return {
    match: (command: string, args: string[]) =>
      command === "git" && args.join(" ").includes(fragment),
    result,
  };
}

/** The gh api routes the doctor's ci check needs for an empty repo state. */
function ciApiRoutes() {
  const repo = "repos/octocat/hello-world";
  return [
    {
      match: (command: string, args: string[]) =>
        command === "gh" && args[0] === "api" && args[1] === `${repo}/pulls?state=all&per_page=5&sort=updated&direction=desc`,
      result: { stdout: JSON.stringify([]) },
    },
    {
      match: (command: string, args: string[]) =>
        command === "gh" && args[0] === "api" && args[1] === `${repo}/commits/main/check-runs`,
      result: { stdout: JSON.stringify({ check_runs: [] }) },
    },
    {
      match: (command: string, args: string[]) =>
        command === "gh" && args[0] === "api" && args[1] === `${repo}/commits/main/status`,
      result: { stdout: JSON.stringify({ statuses: [] }) },
    },
  ];
}

function labWith(exec: CommandExecutor) {
  return createLab(CONFIG, exec);
}

/* ---------------- input validation ---------------- */

test("validateToolInput: accepts a minimal grant input", () => {
  const parsed = validateToolInput({ grant: "[github feat/thing push]" });
  assert.ok(!("issues" in parsed));
  assert.equal(parsed.input.grant, "[github feat/thing push]");
});

test("validateToolInput: rejects non-objects, missing grants and unknown fields", () => {
  assert.ok("issues" in validateToolInput("nope"));
  assert.ok("issues" in validateToolInput({}));
  assert.ok("issues" in validateToolInput({ grant: "  " }));
  const unknown = validateToolInput({ grant: "[github feat/thing push]", force: true });
  assert.ok("issues" in unknown);
  assert.match(unknown.issues.join(" "), /unexpected field "force"/);
});

test("validateToolInput: rejects wrong field types", () => {
  const parsed = validateToolInput({
    grant: "[github feat/thing merge]",
    pr: "5",
    stageAll: "yes",
    paths: [1],
  });
  assert.ok("issues" in parsed);
  const text = parsed.issues.join(" ");
  assert.match(text, /pr: expected a positive integer/);
  assert.match(text, /stageAll: expected a boolean/);
  assert.match(text, /paths: expected an array of strings/);
});

/* ---------------- grant dispatch ---------------- */

test("runGrant: refuses a line that is not a grant", async () => {
  const result = await labWith(fakeExec()).runGrant({ grant: "please merge it" });
  assert.equal(result.state, "refused");
  assert.match(result.message, /is not a github-lab grant line/);
  assert.match(result.message, /\[github doctor\]/);
});

test("runGrant: [github doctor] runs the read-only health checks", async () => {
  const exec = fakeExec(
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "https://github.com/octocat/hello-world.git\n" }),
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === "repos/octocat/hello-world",
      result: { stdout: JSON.stringify({ default_branch: "main" }) },
    },
    ...ciApiRoutes(),
  );
  const result = await labWith(exec).runGrant({ grant: "[github doctor]" });
  assert.equal(result.state, "completed");
  assert.match(result.message, /doctor: 4 passed, 1 warning\(s\), 1 skipped/);
  assert.ok(result.reasons.some((line) => line.includes("[pass] remote")));
  assert.ok(result.reasons.some((line) => line.includes("[skip] board")));
  assert.ok(result.reasons.some((line) => line.includes("[warn] ci")));
});

test("runGrant: doctor reports failures through the failed state", async () => {
  const exec = fakeExec(
    gitRoute("rev-parse --is-inside-work-tree", { code: 128, stderr: "fatal: not a git repository" }),
    gitRoute("remote get-url origin", { stdout: "https://github.com/octocat/hello-world.git\n" }),
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === "repos/octocat/hello-world",
      result: { stdout: JSON.stringify({ default_branch: "main" }) },
    },
    ...ciApiRoutes(),
  );
  const result = await labWith(exec).runGrant({ grant: "[github doctor]" });
  assert.equal(result.state, "failed");
  assert.match(result.message, /doctor: 3 passed, 1 warning\(s\), 1 skipped, 1 failed/);
  assert.ok(result.reasons.some((line) => line.includes("[fail] root")));
});

test("runGrant: refuses a branch that breaks the naming policy", async () => {
  const result = await labWith(fakeExec()).runGrant({ grant: "[github feat/x merge]" });
  assert.equal(result.state, "refused");
  assert.match(result.message, /does not match the required pattern/);
});

test("runGrant: push executes on the configured remote", async () => {
  const lab = labWith(fakeExec(gitRoute("push", { code: 0 })));
  const result = await lab.runGrant({ grant: "[github feat/thing push]" });
  assert.equal(result.state, "completed");
  assert.equal(result.message, "pushed feat/thing to origin");
});

test("runGrant: commit needs a title, then stages and commits", async () => {
  const lab = labWith(
    fakeExec(
      gitRoute("rev-parse --abbrev-ref HEAD", { stdout: "feat/thing\n" }),
      gitRoute(" add -- ", { code: 0 }),
      gitRoute("commit -m", { code: 0 }),
      gitRoute("rev-parse --verify HEAD", { stdout: "abc1234\n" }),
    ),
  );
  const missing = await lab.runGrant({ grant: "[github feat/thing commit]" });
  assert.equal(missing.state, "refused");
  assert.match(missing.message, /needs a title/);

  const done = await lab.runGrant({
    grant: "[github feat/thing commit]",
    title: "feat: add the widget",
    paths: ["src/widget.ts"],
  });
  assert.equal(done.state, "completed");
  assert.equal(done.message, "committed on feat/thing as abc1234");
  assert.equal(done.sha, "abc1234");
});

test("runGrant: commit refuses silent staging without paths or stageAll", async () => {
  const lab = labWith(fakeExec());
  const result = await lab.runGrant({
    grant: "[github feat/thing commit]",
    title: "feat: add the widget",
  });
  assert.equal(result.state, "refused");
  assert.match(result.message, /explicit paths or stageAll/);
});

test("runGrant: pull-request grants need a title and a body", async () => {
  const lab = labWith(fakeExec());
  const result = await lab.runGrant({ grant: "[github feat/thing pr]", title: "feat: x" });
  assert.equal(result.state, "refused");
  assert.match(result.message, /needs a title and a body/);
});

test("runGrant: planning refuses while no board is configured", async () => {
  const lab = labWith(fakeExec());
  const result = await lab.runGrant({ grant: "[github plan status]" });
  assert.equal(result.state, "refused");
  assert.match(result.message, /planning board is not configured/);
});

test("runGrant: merge builds its binding from trusted values only", async () => {
  // With a PR number but no head SHA, the binding validator must refuse
  // before any gh call is made.
  const lab = labWith(fakeExec());
  const result = await lab.runGrant({
    grant: "[github feat/thing merge]",
    pr: 5,
    base: "main",
  });
  assert.equal(result.state, "refused");
  assert.match(result.message, /requires a head commit SHA/);
});

/* ---------------- dry run ---------------- */

test("validateToolInput: accepts dryRun and rejects non-booleans", () => {
  const ok = validateToolInput({ grant: "[github feat/thing merge]", pr: 5, dryRun: true });
  assert.ok(!("issues" in ok));
  assert.equal(ok.input.dryRun, true);
  const bad = validateToolInput({ grant: "[github feat/thing merge]", dryRun: "yes" });
  assert.ok("issues" in bad);
  assert.match(bad.issues.join(" "), /dryRun: expected a boolean/);
});

test("runGrant: dryRun is refused on non-action grants", async () => {
  const lab = labWith(fakeExec());
  const result = await lab.runGrant({ grant: "[github doctor]", dryRun: true });
  assert.equal(result.state, "refused");
  assert.match(result.message, /dryRun is supported for action grants/);
});

test("runGrant: dry-run merge previews the decision without executing", async () => {
  const gated = parseConfig({
    repo: "octocat/hello-world",
    root: "/srv/project",
    ci: { required: ["check"] },
  });
  const repo = "repos/octocat/hello-world";
  // No "gh pr merge" route: an executed merge would fail with 127.
  const exec = fakeExec(
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === `${repo}/pulls/42`,
      result: {
        stdout: JSON.stringify({
          number: 42,
          state: "open",
          head: { ref: "feat/thing", sha: "aaa1111" },
          base: { ref: "main" },
        }),
      },
    },
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === `${repo}/commits/aaa1111/check-runs`,
      result: {
        stdout: JSON.stringify({
          check_runs: [{ name: "check", status: "completed", conclusion: "success" }],
        }),
      },
    },
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === `${repo}/commits/aaa1111/status`,
      result: { stdout: JSON.stringify({ statuses: [] }) },
    },
    {
      match: (command, args) => command === "gh" && args[0] === "api" && args[1] === `${repo}/compare/main...aaa1111`,
      result: { stdout: JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0 }) },
    },
  );
  const lab = createLab(gated, exec);
  const result = await lab.runGrant({
    grant: "[github feat/thing merge]",
    pr: 42,
    headSha: "aaa1111",
    base: "main",
    dryRun: true,
  });
  assert.equal(result.state, "completed");
  assert.match(result.message, /dry run: pull request #42 would be merged \(squash\)/);
});

test("runGrant: dry-run commit previews without staging or committing", async () => {
  // No git add/commit routes: an executed commit would fail with 127.
  const exec = fakeExec(gitRoute("rev-parse --abbrev-ref HEAD", { stdout: "feat/thing\n" }));
  const lab = labWith(exec);
  const result = await lab.runGrant({
    grant: "[github feat/thing commit]",
    title: "feat: wire the widget",
    paths: ["src/x.ts"],
    dryRun: true,
  });
  assert.equal(result.state, "completed");
  assert.match(result.message, /dry run: would commit on feat\/thing/);
});

/* ---------------- result formatting ---------------- */

test("formatResult: refused results report reasons once", () => {
  const lines = formatResult({
    state: "refused",
    message: "because; and because",
    reasons: ["because", "and because"],
  });
  assert.deepEqual(lines, ["[refused] because; and because"]);
});

test("formatResult: completed results carry reasons, shas and PR urls", () => {
  const lines = formatResult({
    state: "completed",
    message: "created pull request #7",
    reasons: [],
    pr: { number: 7, url: "https://github.com/octocat/hello-world/pull/7" },
  });
  assert.deepEqual(lines, [
    "[completed] created pull request #7",
    "pull request: https://github.com/octocat/hello-world/pull/7",
  ]);
});

/* ---------------- config wiring ---------------- */

test("createLab: exposes the parsed config", () => {
  const lab = labWith(fakeExec());
  assert.equal(lab.config.repo, "octocat/hello-world");
});

test("the tool input type accepts the documented shape", () => {
  // Compile-time guard: LabToolInput stays structurally compatible with
  // what validateToolInput produces.
  const input: LabToolInput = {
    grant: "[github feat/thing commit]",
    title: "feat: x",
    paths: ["src/x.ts"],
    stageAll: false,
  };
  assert.equal(input.grant, "[github feat/thing commit]");
});
