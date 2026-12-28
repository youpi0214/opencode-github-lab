import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LabConfig } from "../src/config.ts";
import { createReader, Reader, ReaderError, type CommandExecutor } from "../src/reader.ts";

const REPO = "octocat/hello-world";
const ROOT = "/srv/project";

interface RouteResult {
  stdout?: string;
  stderr?: string;
  code?: number;
  json?: unknown;
}

interface Route {
  match: (command: string, args: string[]) => boolean;
  result: RouteResult;
}

function fakeExecutor(...routes: Route[]): CommandExecutor {
  return async (command, args) => {
    for (const route of routes) {
      if (route.match(command, [...args])) {
        const hasJson = "json" in route.result && route.result.json !== undefined;
        return {
          stdout: hasJson ? JSON.stringify(route.result.json) : (route.result.stdout ?? ""),
          stderr: route.result.stderr ?? "",
          code: route.result.code ?? 0,
        };
      }
    }
    return { stdout: "", stderr: `no fake route for: ${command} ${args.join(" ")}`, code: 127 };
  };
}

function ghApi(path: string, result: RouteResult): Route {
  return {
    match: (command, args) => command === "gh" && args[0] === "api" && args[1] === path,
    result,
  };
}

function gitRoute(fragment: string, result: RouteResult): Route {
  return { match: (command, args) => command === "git" && args.join(" ").includes(fragment), result };
}

function readerWith(...routes: Route[]): Reader {
  return new Reader(fakeExecutor(...routes), ROOT, REPO);
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "github-lab-reader-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* ---------------- pull requests ---------------- */

test("readPullRequest: maps the API response", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}/pulls/42`, {
      json: {
        number: 42,
        state: "open",
        head: { ref: "feat/x", sha: "abc1234def5678" },
        base: { ref: "main" },
        mergeable: "mergeable",
        mergeable_state: "clean",
      },
    }),
  );
  const evidence = await reader.readPullRequest(42);
  assert.equal(evidence.number, 42);
  assert.equal(evidence.state, "open");
  assert.equal(evidence.headSha, "abc1234def5678");
  assert.equal(evidence.baseRef, "main");
  assert.equal(evidence.mergeableState, "clean");
});

test("readPullRequest: missing head/base is an error", async () => {
  const reader = readerWith(ghApi(`repos/${REPO}/pulls/42`, { json: { state: "open" } }));
  await assert.rejects(() => reader.readPullRequest(42), /missing head or base/);
});

test("readPullRequest: invalid numbers never reach the network", async () => {
  const reader = readerWith();
  await assert.rejects(() => reader.readPullRequest(0), ReaderError);
  await assert.rejects(() => reader.readPullRequest(1.5), ReaderError);
});

/* ---------------- CI checks ---------------- */

test("readChecks: maps check runs and commit statuses", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}/commits/abc1234/check-runs`, {
      json: {
        check_runs: [
          { name: "check", status: "completed", conclusion: "success" },
          { name: "lint", status: "in_progress" },
          { name: "release", status: "completed", conclusion: null },
        ],
      },
    }),
    ghApi(`repos/${REPO}/commits/abc1234/status`, {
      json: {
        statuses: [
          { context: "coverage", state: "failure" },
          { context: "smoke", state: "expected" },
        ],
      },
    }),
  );
  const checks = await reader.readChecks("abc1234");
  assert.deepEqual(checks, [
    { name: "check", status: "success" },
    { name: "lint", status: "pending" },
    { name: "release", status: "failure" },
    { name: "coverage", status: "failure" },
    { name: "smoke", status: "pending" },
  ]);
});

test("readChecks: empty revision is refused", async () => {
  const reader = readerWith();
  await assert.rejects(() => reader.readChecks("  "), /empty revision/);
});

/* ---------------- ancestry ---------------- */

test("readCompare: ahead with nothing behind is up to date", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}/compare/main...abc1234`, {
      json: { status: "ahead", ahead_by: 2, behind_by: 0 },
    }),
  );
  const evidence = await reader.readCompare("main", "abc1234");
  assert.equal(evidence.baseUpToDate, true);
  assert.equal(evidence.ancestryOk, true);
  assert.equal(evidence.aheadBy, 2);
});

test("readCompare: diverged fails both freshness and ancestry", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}/compare/main...abc1234`, {
      json: { status: "diverged", ahead_by: 1, behind_by: 3 },
    }),
  );
  const evidence = await reader.readCompare("main", "abc1234");
  assert.equal(evidence.baseUpToDate, false);
  assert.equal(evidence.ancestryOk, false);
});

/* ---------------- arm evidence ---------------- */

const repoJson = { default_branch: "main", allow_auto_merge: true };
const rulesetsWith = (include: string[], enforcement = "active"): Route =>
  ghApi(`repos/${REPO}/rulesets`, {
    json: [
      {
        target: "branch",
        enforcement,
        conditions: { ref_name: { include } },
        rules: [
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "check" }, { context: "tests" }],
            },
          },
          { type: "pull_request", parameters: {} },
        ],
      },
      { target: "tag", enforcement: "active", rules: [] },
    ],
  });

test("readArmEvidence: ruleset contexts and repo setting", async () => {
  const reader = readerWith(ghApi(`repos/${REPO}`, { json: repoJson }), rulesetsWith(["main"]));
  const evidence = await reader.readArmEvidence("main");
  assert.deepEqual(evidence.protectionRequiredChecks, ["check", "tests"]);
  assert.equal(evidence.allowAutoMerge, true);
});

test("readArmEvidence: ~DEFAULT matches the default branch", async () => {
  const reader = readerWith(ghApi(`repos/${REPO}`, { json: repoJson }), rulesetsWith(["~DEFAULT"]));
  const evidence = await reader.readArmEvidence("main");
  assert.deepEqual(evidence.protectionRequiredChecks, ["check", "tests"]);
});

test("readArmEvidence: unsupported wildcards fail closed to empty", async () => {
  const reader = readerWith(ghApi(`repos/${REPO}`, { json: repoJson }), rulesetsWith(["~FEATURE-*"]));
  const evidence = await reader.readArmEvidence("main");
  assert.deepEqual(evidence.protectionRequiredChecks, []);
});

test("readArmEvidence: falls back to classic protection when rulesets do not apply", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}`, { json: repoJson }),
    rulesetsWith(["main"], "disabled"),
    ghApi(`repos/${REPO}/branches/main/protection`, {
      json: { required_status_checks: { contexts: ["legacy-check"] } },
    }),
  );
  const evidence = await reader.readArmEvidence("main");
  assert.deepEqual(evidence.protectionRequiredChecks, ["legacy-check"]);
});

test("readArmEvidence: unreadable protection everywhere is empty, not guessed", async () => {
  const reader = readerWith(
    ghApi(`repos/${REPO}`, { json: { default_branch: "main", allow_auto_merge: false } }),
    ghApi(`repos/${REPO}/rulesets`, { code: 1, stderr: "Not Found" }),
    ghApi(`repos/${REPO}/branches/main/protection`, { code: 1, stderr: "Not Found" }),
  );
  const evidence = await reader.readArmEvidence("main");
  assert.deepEqual(evidence.protectionRequiredChecks, []);
  assert.equal(evidence.allowAutoMerge, false);
});

/* ---------------- local files ---------------- */

test("readFileText: reads guarded local files", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "ok.ts"), "export const ok = true;\n");
    const reader = new Reader(fakeExecutor(), dir, REPO);
    assert.equal(await reader.readFileText("src/ok.ts"), "export const ok = true;\n");
    assert.equal(await reader.fileExists("src/ok.ts"), true);
    assert.equal(await reader.fileExists("src/missing.ts"), false);
    assert.equal(await reader.fileExists(".env"), false);
  });
});

test("readFileText: denylisted and escaping paths are refused", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, ".env"), "SECRET=1\n");
    const reader = new Reader(fakeExecutor(), dir, REPO);
    await assert.rejects(() => reader.readFileText(".env"), /denylist/);
    await assert.rejects(() => reader.readFileText("../outside"), /escapes/);
  });
});

test("readFileText: symlinks are refused (denylist evasion)", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "real.txt"), "content\n");
    await symlink("real.txt", join(dir, "link.txt"));
    const reader = new Reader(fakeExecutor(), dir, REPO);
    await assert.rejects(() => reader.readFileText("link.txt"), /symlink/);
  });
});

test("readFileText: missing files raise ReaderError", async () => {
  await withTempDir(async (dir) => {
    const reader = new Reader(fakeExecutor(), dir, REPO);
    await assert.rejects(() => reader.readFileText("nope.txt"), ReaderError);
  });
});

/* ---------------- git observations ---------------- */

test("currentBranch: reports the checked-out branch", async () => {
  const reader = readerWith(gitRoute("rev-parse --abbrev-ref HEAD", { stdout: "feat/x\n" }));
  assert.equal(await reader.currentBranch(), "feat/x");
});

test("currentBranch: detached HEAD is refused", async () => {
  const reader = readerWith(gitRoute("rev-parse --abbrev-ref HEAD", { stdout: "HEAD\n" }));
  await assert.rejects(() => reader.currentBranch(), /not on a branch/);
});

test("revParse: resolves and normalizes SHAs", async () => {
  const reader = readerWith(gitRoute("--verify", { stdout: "ABC1234DEF5678\n" }));
  assert.equal(await reader.revParse("feat/x"), "abc1234def5678");
});

test("revParse: garbage output is refused", async () => {
  const reader = readerWith(gitRoute("--verify", { stdout: "not-a-sha\n" }));
  await assert.rejects(() => reader.revParse("feat/x"), /unexpected value/);
});

/* ---------------- failure handling ---------------- */

test("non-zero exits raise ReaderError with detail", async () => {
  const reader = readerWith(ghApi(`repos/${REPO}/pulls/42`, { code: 1, stderr: "gh: Not Found (HTTP 404)" }));
  await assert.rejects(() => reader.readPullRequest(42), /exited with 1.*Not Found/s);
});

test("unrouted commands fail closed", async () => {
  const reader = readerWith();
  await assert.rejects(() => reader.readPullRequest(42), /exited with 127/);
});

test("createReader: builds from validated config", () => {
  const config: LabConfig = {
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
  };
  const reader = createReader(config, fakeExecutor());
  assert.equal(reader.repo, REPO);
  assert.equal(reader.root, ROOT);
});
