import { test } from "node:test";
import assert from "node:assert/strict";

import { parseConfig } from "../src/config.ts";
import {
  doctorReport,
  parseGitHubRepoUrl,
  repositoryChecks,
  runDoctor,
  type DoctorCheck,
  type DoctorCheckResult,
} from "../src/doctor.ts";
import { createReader, type CommandExecutor } from "../src/reader.ts";

const CONFIG = parseConfig({ repo: "octocat/hello-world", root: "/srv/project" });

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

const PASSING_ROUTES = [
  gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
  gitRoute("remote get-url origin", { stdout: "https://github.com/octocat/hello-world.git\n" }),
  ghApi("repos/octocat/hello-world", { json: { default_branch: "main" } }),
];

async function runChecks(routes: Route[]) {
  const reader = createReader(CONFIG, fakeExecutor(...routes));
  return runDoctor(repositoryChecks(CONFIG, reader));
}

/* ---------------- parseGitHubRepoUrl ---------------- */

test("parseGitHubRepoUrl: https forms", () => {
  assert.equal(parseGitHubRepoUrl("https://github.com/octocat/hello-world.git"), "octocat/hello-world");
  assert.equal(parseGitHubRepoUrl("https://github.com/octocat/hello-world"), "octocat/hello-world");
  assert.equal(parseGitHubRepoUrl("http://www.github.com/octocat/hello-world.git/"), "octocat/hello-world");
});

test("parseGitHubRepoUrl: ssh forms", () => {
  assert.equal(parseGitHubRepoUrl("git@github.com:octocat/hello-world.git"), "octocat/hello-world");
  assert.equal(parseGitHubRepoUrl("ssh://git@github.com/octocat/hello-world"), "octocat/hello-world");
});

test("parseGitHubRepoUrl: non-github or malformed URLs return null", () => {
  assert.equal(parseGitHubRepoUrl("file:///srv/mirror.git"), null);
  assert.equal(parseGitHubRepoUrl("https://gitlab.com/octocat/hello-world.git"), null);
  assert.equal(parseGitHubRepoUrl("https://github.com/octocat"), null);
  assert.equal(parseGitHubRepoUrl(""), null);
  assert.equal(parseGitHubRepoUrl("not a url at all"), null);
});

/* ---------------- runDoctor framework ---------------- */

test("runDoctor: a throwing check becomes a fail verdict, the rest still run", async () => {
  const throwing: DoctorCheck = {
    name: "boom",
    run: async () => {
      throw new Error("exploded");
    },
  };
  const quiet: DoctorCheck = {
    name: "quiet",
    run: async () => ({ name: "quiet", status: "pass" as const, lines: ["fine"] }),
  };
  const results = await runDoctor([throwing, quiet]);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], { name: "boom", status: "fail", lines: ["exploded"] });
  assert.equal(results[1]?.status, "pass");
});

/* ---------------- repositoryChecks ---------------- */

test("repositoryChecks: everything healthy", async () => {
  const results = await runChecks(PASSING_ROUTES);
  assert.equal(results.length, 3);
  assert.ok(results.every((result) => result.status === "pass"));
  const repo = results.find((result) => result.name === "repository");
  assert.ok(repo?.lines.some((line) => line.includes("default branch: main")));
});

test("repositoryChecks: root is not a work tree", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "false\n" }),
    ...PASSING_ROUTES.slice(1),
  ]);
  const root = results.find((result) => result.name === "root");
  assert.equal(root?.status, "fail");
  assert.ok(root?.lines.some((line) => line.includes("not a git work tree")));
});

test("repositoryChecks: root command fails (bad path)", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { code: 128, stderr: "not a git repository" }),
    ...PASSING_ROUTES.slice(1),
  ]);
  const root = results.find((result) => result.name === "root");
  assert.equal(root?.status, "fail");
  assert.ok(root?.lines.some((line) => line.includes("cannot read /srv/project")));
});

test("repositoryChecks: missing remote lists the available ones", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { code: 2, stderr: "error: No such remote 'origin'" }),
    gitRoute("remote", { stdout: "github\nbackup\n" }),
    ghApi("repos/octocat/hello-world", { json: { default_branch: "main" } }),
  ]);
  const remote = results.find((result) => result.name === "remote");
  assert.equal(remote?.status, "fail");
  assert.ok(remote?.lines.some((line) => line.includes("not configured")));
  assert.ok(remote?.lines.some((line) => line.includes("github, backup")));
});

test("repositoryChecks: remote pointing at another repo fails", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "git@github.com:other/wrong.git\n" }),
    ghApi("repos/octocat/hello-world", { json: { default_branch: "main" } }),
  ]);
  const remote = results.find((result) => result.name === "remote");
  assert.equal(remote?.status, "fail");
  assert.ok(remote?.lines.some((line) => line.includes("other/wrong")));
  assert.ok(remote?.lines.some((line) => line.includes("octocat/hello-world")));
});

test("repositoryChecks: remote URL case does not matter", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "https://github.com/Octocat/Hello-World.git\n" }),
    ghApi("repos/octocat/hello-world", { json: { default_branch: "main" } }),
  ]);
  assert.equal(results.find((result) => result.name === "remote")?.status, "pass");
});

test("repositoryChecks: unparseable remote URL warns instead of failing", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "file:///srv/mirror.git\n" }),
    ghApi("repos/octocat/hello-world", { json: { default_branch: "main" } }),
  ]);
  const remote = results.find((result) => result.name === "remote");
  assert.equal(remote?.status, "warn");
  assert.ok(remote?.lines.some((line) => line.includes("cannot verify")));
});

test("repositoryChecks: unreachable repository fails with an auth hint", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "https://github.com/octocat/hello-world.git\n" }),
    ghApi("repos/octocat/hello-world", { code: 1, stderr: "HTTP 404: Not Found" }),
  ]);
  const repo = results.find((result) => result.name === "repository");
  assert.equal(repo?.status, "fail");
  assert.ok(repo?.lines.some((line) => line.includes("gh auth status")));
});

test("repositoryChecks: empty repository reports the missing default branch", async () => {
  const results = await runChecks([
    gitRoute("rev-parse --is-inside-work-tree", { stdout: "true\n" }),
    gitRoute("remote get-url origin", { stdout: "https://github.com/octocat/hello-world.git\n" }),
    ghApi("repos/octocat/hello-world", { json: { default_branch: null } }),
  ]);
  const repo = results.find((result) => result.name === "repository");
  assert.equal(repo?.status, "pass");
  assert.ok(repo?.lines.some((line) => line.includes("not reported")));
});

/* ---------------- doctorReport aggregation ---------------- */

function result(name: string, status: DoctorCheckResult["status"], line: string): DoctorCheckResult {
  return { name, status, lines: [line] };
}

test("doctorReport: any failure dominates the verdict", () => {
  const report = doctorReport([
    result("root", "pass", "ok"),
    result("remote", "fail", "bad"),
    result("repository", "pass", "ok"),
  ]);
  assert.equal(report.state, "failed");
  assert.match(report.message, /1 of 3 checks failed/);
  assert.ok(report.reasons.some((line) => line.includes("[fail] remote: bad")));
});

test("doctorReport: failures and warnings are both counted", () => {
  const report = doctorReport([
    result("root", "fail", "bad"),
    result("remote", "warn", "hmm"),
    result("repository", "pass", "ok"),
  ]);
  assert.equal(report.state, "failed");
  assert.match(report.message, /1 of 3 checks failed, 1 warning/);
});

test("doctorReport: warnings alone keep the completed state", () => {
  const report = doctorReport([
    result("root", "pass", "ok"),
    result("remote", "warn", "hmm"),
  ]);
  assert.equal(report.state, "completed");
  assert.match(report.message, /all 2 checks passed with 1 warning/);
});

test("doctorReport: a clean run", () => {
  const report = doctorReport([result("root", "pass", "ok"), result("remote", "pass", "ok")]);
  assert.equal(report.state, "completed");
  assert.equal(report.message, "doctor: all 2 checks passed");
  assert.deepEqual(report.reasons, ["[pass] root: ok", "[pass] remote: ok"]);
});
