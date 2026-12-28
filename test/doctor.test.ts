import { test } from "node:test";
import assert from "node:assert/strict";

import { parseConfig } from "../src/config.ts";
import {
  boardChecks,
  ciChecks,
  doctorChecks,
  doctorReport,
  mergeChecks,
  parseGitHubRepoUrl,
  repositoryChecks,
  runDoctor,
  type DoctorCheck,
  type DoctorCheckResult,
} from "../src/doctor.ts";
import { createReader, type CommandExecutor } from "../src/reader.ts";

const CONFIG = parseConfig({ repo: "octocat/hello-world", root: "/srv/project" });
const BOARD_CONFIG = parseConfig({
  repo: "octocat/hello-world",
  root: "/srv/project",
  board: { projectId: "PROJ_NODE" },
});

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

/* ---------------- boardChecks ---------------- */

const STATUS_FIELD = {
  id: "FIELD_STATUS",
  name: "Status",
  options: [
    { id: "OPT_DRAFT", name: "Draft" },
    { id: "OPT_BLOCKED", name: "Blocked" },
    { id: "OPT_RELEASED", name: "Released" },
  ],
};

function graphqlRoute(result: RouteResult): Route {
  return {
    match: (command, args) => command === "gh" && args[0] === "api" && args[1] === "graphql",
    result,
  };
}

function fieldsRoute(nodes: unknown[]): Route {
  return graphqlRoute({ json: { node: { fields: { nodes } } } });
}

async function runBoard(config: typeof CONFIG, routes: Route[]) {
  const results = await runDoctor(boardChecks(config, fakeExecutor(...routes)));
  return results[0];
}

test("boardChecks: no board configured skips with a note", async () => {
  const board = await runBoard(CONFIG, []);
  assert.equal(board?.status, "skip");
  assert.ok(board?.lines.some((line) => line.includes("no board.projectId")));
});

test("boardChecks: reachable board with every planning status passes", async () => {
  const board = await runBoard(BOARD_CONFIG, [fieldsRoute([STATUS_FIELD])]);
  assert.equal(board?.status, "pass");
  assert.ok(board?.lines.some((line) => line.includes("Draft, Blocked, Released")));
});

test("boardChecks: planning statuses match case-insensitively", async () => {
  const board = await runBoard(BOARD_CONFIG, [
    fieldsRoute([
      {
        id: "FIELD_STATUS",
        name: "Status",
        options: [
          { id: "A", name: "draft" },
          { id: "B", name: "BLOCKED" },
          { id: "C", name: "released" },
        ],
      },
    ]),
  ]);
  assert.equal(board?.status, "pass");
});

test("boardChecks: unreachable board fails with the error detail", async () => {
  const board = await runBoard(BOARD_CONFIG, [
    graphqlRoute({ code: 1, stderr: "could not resolve to a ProjectV2" }),
  ]);
  assert.equal(board?.status, "fail");
  assert.ok(board?.lines.some((line) => line.includes("not reachable")));
  assert.ok(board?.lines.some((line) => line.includes("could not resolve")));
});

test("boardChecks: board without a Status field fails with UI steps", async () => {
  const board = await runBoard(BOARD_CONFIG, [
    fieldsRoute([{ id: "FIELD_PRIORITY", name: "Priority", options: [] }]),
  ]);
  assert.equal(board?.status, "fail");
  assert.ok(board?.lines.some((line) => line.includes('no single-select field named "Status"')));
  assert.ok(board?.lines.some((line) => line.includes("github.com")));
});

test("boardChecks: missing options fail and explain why there is no API self-heal", async () => {
  const board = await runBoard(BOARD_CONFIG, [
    fieldsRoute([
      {
        id: "FIELD_STATUS",
        name: "Status",
        options: [
          { id: "A", name: "Draft" },
          { id: "B", name: "In progress" },
        ],
      },
    ]),
  ]);
  assert.equal(board?.status, "fail");
  assert.ok(board?.lines.some((line) => line.includes("missing option(s): Blocked, Released")));
  assert.ok(board?.lines.some((line) => line.includes("available options: Draft, In progress")));
  assert.ok(board?.lines.some((line) => line.includes("regenerates option ids")));
});

test("boardChecks: a project id that does not resolve fails as unreachable", async () => {
  const board = await runBoard(BOARD_CONFIG, [graphqlRoute({ json: { node: null } })]);
  assert.equal(board?.status, "fail");
  assert.ok(board?.lines.some((line) => line.includes("does not resolve")));
});

/* ---------------- ciChecks ---------------- */

const REPO_API = "repos/octocat/hello-world";
const PULLS_API = `${REPO_API}/pulls?state=all&per_page=5&sort=updated&direction=desc`;

const CI_CONFIG = parseConfig({
  repo: "octocat/hello-world",
  root: "/srv/project",
  ci: { required: ["test", "lint"], skippable: ["docs"] },
});

function checksFor(ref: string, names: string[] | null): Route[] {
  const encoded = encodeURIComponent(ref);
  const runs =
    names === null
      ? { code: 1, stderr: "checks unreadable" }
      : {
          json: {
            check_runs: names.map((name) => ({
              name,
              status: "completed",
              conclusion: "success",
            })),
          },
        };
  const statuses =
    names === null ? { code: 1, stderr: "statuses unreadable" } : { json: { statuses: [] } };
  return [
    ghApi(`${REPO_API}/commits/${encoded}/check-runs`, runs),
    ghApi(`${REPO_API}/commits/${encoded}/status`, statuses),
  ];
}

function pullsRoute(entries: unknown[] | null): Route {
  return ghApi(PULLS_API, entries === null ? { code: 1, stderr: "pulls unreadable" } : { json: entries });
}

function repoRoute(branch: string | null): Route {
  return ghApi(REPO_API, branch === null ? { code: 1, stderr: "repo unreadable" } : { json: { default_branch: branch } });
}

async function runCi(config: typeof CONFIG, routes: Route[]) {
  const reader = createReader(config, fakeExecutor(...routes));
  const results = await runDoctor(ciChecks(config, reader));
  return results[0];
}

test("ci: every required gate observed passes and lists the names", async () => {
  const ci = await runCi(CI_CONFIG, [
    repoRoute("main"),
    pullsRoute([{ number: 7, head: { sha: "aaa111" } }]),
    ...checksFor("main", ["test", "lint", "deploy"]),
    ...checksFor("aaa111", ["test"]),
  ]);
  assert.equal(ci?.status, "pass");
  assert.ok(ci?.lines.some((line) => line.includes("default branch: main")));
  assert.ok(ci?.lines.some((line) => line.includes("recent PR heads sampled: 1")));
  assert.ok(ci?.lines.some((line) => line.includes("observed check names: deploy, lint, test")));
});

test("ci: a required gate never observed warns about exact-name matching", async () => {
  const ci = await runCi(CI_CONFIG, [
    repoRoute("main"),
    pullsRoute([]),
    ...checksFor("main", ["test", "lin"]),
  ]);
  assert.equal(ci?.status, "warn");
  assert.ok(ci?.lines.some((line) => line.includes("not observed recently: lint")));
  assert.ok(ci?.lines.some((line) => line.includes("exact name")));
});

test("ci: empty ci.required warns that merges would be refused", async () => {
  const ci = await runCi(CONFIG, [repoRoute("main"), pullsRoute([]), ...checksFor("main", [])]);
  assert.equal(ci?.status, "warn");
  assert.ok(ci?.lines.some((line) => line.includes("ci.required is empty")));
  assert.ok(ci?.lines.some((line) => line.includes("no checks observed recently")));
});

test("ci: unreadable repository settings fail the check", async () => {
  const ci = await runCi(CI_CONFIG, [repoRoute(null)]);
  assert.equal(ci?.status, "fail");
  assert.ok(ci?.lines.some((line) => line.includes("cannot read repository settings")));
});

test("ci: a repository response without a default branch fails", async () => {
  const ci = await runCi(CI_CONFIG, [ghApi(REPO_API, { json: {} })]);
  assert.equal(ci?.status, "fail");
  assert.ok(ci?.lines.some((line) => line.includes("did not report a default branch")));
});

test("ci: unreadable checks on the default branch fail the check", async () => {
  const ci = await runCi(CI_CONFIG, [repoRoute("main"), ...checksFor("main", null)]);
  assert.equal(ci?.status, "fail");
  assert.ok(ci?.lines.some((line) => line.includes("cannot read checks on main")));
});

test("ci: an unreadable recent-PR listing is noted, not fatal", async () => {
  const ci = await runCi(CI_CONFIG, [
    repoRoute("main"),
    pullsRoute(null),
    ...checksFor("main", ["test", "lint"]),
  ]);
  assert.equal(ci?.status, "pass");
  assert.ok(ci?.lines.some((line) => line.includes("recent-PR listing unreadable")));
});

test("ci: an unreadable PR head is skipped without failing the check", async () => {
  const ci = await runCi(CI_CONFIG, [
    repoRoute("main"),
    pullsRoute([
      { number: 7, head: { sha: "aaa111" } },
      { number: 8, head: { sha: "bbb222" } },
    ]),
    ...checksFor("main", ["test", "lint"]),
    ...checksFor("aaa111", ["test"]),
    ...checksFor("bbb222", null),
  ]);
  assert.equal(ci?.status, "pass");
  assert.ok(ci?.lines.some((line) => line.includes("recent PR heads sampled: 1")));
});

test("ci: a gate observed only on a recent PR head counts as observed", async () => {
  const ci = await runCi(CI_CONFIG, [
    repoRoute("main"),
    pullsRoute([{ number: 9, head: { sha: "ccc333" } }]),
    ...checksFor("main", ["lint"]),
    ...checksFor("ccc333", ["test"]),
  ]);
  assert.equal(ci?.status, "pass");
});

/* ---------------- mergeChecks ---------------- */

const MERGE_AUTO_CONFIG = parseConfig({
  repo: "octocat/hello-world",
  root: "/srv/project",
  ci: { required: ["test"] },
  merge: { mode: "auto" },
});

const AUTO_NO_GATES_CONFIG = parseConfig({
  repo: "octocat/hello-world",
  root: "/srv/project",
  merge: { mode: "auto" },
});

/**
 * Arm-evidence routes for auto mode: repo settings (default branch plus
 * the allow_auto_merge flag), an empty ruleset list (forcing the classic
 * protection fallback), and classic branch protection carrying the
 * given contexts.
 */
function autoRoutes(allowAutoMerge: boolean, contexts: string[], branch = "main"): Route[] {
  return [
    ghApi(REPO_API, { json: { default_branch: branch, allow_auto_merge: allowAutoMerge } }),
    ghApi(`${REPO_API}/rulesets`, { json: [] }),
    ghApi(`${REPO_API}/branches/${branch}/protection`, {
      json: { required_status_checks: { contexts } },
    }),
  ];
}

async function runMerge(config: typeof CONFIG, routes: Route[]) {
  const reader = createReader(config, fakeExecutor(...routes));
  const results = await runDoctor(mergeChecks(config, reader));
  return results[0];
}

test("merge: manual mode passes without touching the network", async () => {
  const merge = await runMerge(CONFIG, []);
  assert.equal(merge?.status, "pass");
  assert.ok(merge?.lines.some((line) => line.includes("nothing is armed")));
});

test("merge: auto mode with viable arming passes", async () => {
  const merge = await runMerge(MERGE_AUTO_CONFIG, autoRoutes(true, ["test"]));
  assert.equal(merge?.status, "pass");
  assert.ok(merge?.lines.some((line) => line.includes("base branch: main")));
  assert.ok(merge?.lines.some((line) => line.includes("protection covers all 1 mandatory gate(s)")));
});

test("merge: auto mode fails when the repository disallows auto-merge", async () => {
  const merge = await runMerge(MERGE_AUTO_CONFIG, autoRoutes(false, ["test"]));
  assert.equal(merge?.status, "fail");
  assert.ok(merge?.lines.some((line) => line.includes("does not allow auto-merge")));
});

test("merge: auto mode fails when protection misses a mandatory gate", async () => {
  const merge = await runMerge(MERGE_AUTO_CONFIG, autoRoutes(true, ["lint"]));
  assert.equal(merge?.status, "fail");
  assert.ok(merge?.lines.some((line) => line.includes("does not cover mandatory gate(s): test")));
});

test("merge: auto mode with empty ci.required fails before probing protection", async () => {
  const merge = await runMerge(AUTO_NO_GATES_CONFIG, [
    ghApi(REPO_API, { json: { default_branch: "main", allow_auto_merge: true } }),
  ]);
  assert.equal(merge?.status, "fail");
  assert.ok(merge?.lines.some((line) => line.includes("ci.required is empty")));
});

test("merge: an unreadable repository fails the check", async () => {
  const merge = await runMerge(MERGE_AUTO_CONFIG, [
    ghApi(REPO_API, { code: 1, stderr: "repo unreadable" }),
  ]);
  assert.equal(merge?.status, "fail");
  assert.ok(merge?.lines.some((line) => line.includes("cannot read repository settings")));
});

test("merge: unreadable protection fails with a readable-contexts hint", async () => {
  const merge = await runMerge(MERGE_AUTO_CONFIG, [
    ghApi(REPO_API, { json: { default_branch: "main", allow_auto_merge: true } }),
    ghApi(`${REPO_API}/rulesets`, { json: [] }),
    ghApi(`${REPO_API}/branches/main/protection`, { code: 1, stderr: "protection unreadable" }),
  ]);
  assert.equal(merge?.status, "fail");
  assert.ok(merge?.lines.some((line) => line.includes("no protection contexts were readable")));
});

/* ---------------- doctorChecks registry + report ---------------- */

test("doctorChecks: combines every check group", async () => {
  const integrationConfig = parseConfig({
    repo: "octocat/hello-world",
    root: "/srv/project",
    board: { projectId: "PROJ_NODE" },
    ci: { required: ["test"] },
  });
  const routes = [
    ...PASSING_ROUTES,
    fieldsRoute([STATUS_FIELD]),
    pullsRoute([]),
    ...checksFor("main", ["test"]),
  ];
  const results = await runDoctor(
    doctorChecks(integrationConfig, createReader(integrationConfig, fakeExecutor(...routes)), fakeExecutor(...routes)),
  );
  assert.equal(results.length, 6);
  assert.ok(results.every((result) => result.status === "pass"));
});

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
  assert.match(report.message, /doctor: 2 passed, 1 failed/);
  assert.ok(report.reasons.some((line) => line.includes("[fail] remote: bad")));
});

test("doctorReport: failures, warnings and skips are all counted", () => {
  const report = doctorReport([
    result("root", "fail", "bad"),
    result("remote", "warn", "hmm"),
    result("repository", "pass", "ok"),
    result("board", "skip", "not configured"),
  ]);
  assert.equal(report.state, "failed");
  assert.match(report.message, /doctor: 1 passed, 1 warning\(s\), 1 skipped, 1 failed/);
});

test("doctorReport: warnings alone keep the completed state", () => {
  const report = doctorReport([
    result("root", "pass", "ok"),
    result("remote", "warn", "hmm"),
  ]);
  assert.equal(report.state, "completed");
  assert.match(report.message, /doctor: 1 passed, 1 warning\(s\)/);
});

test("doctorReport: a clean run", () => {
  const report = doctorReport([result("root", "pass", "ok"), result("remote", "pass", "ok")]);
  assert.equal(report.state, "completed");
  assert.equal(report.message, "doctor: 2 passed");
  assert.deepEqual(report.reasons, ["[pass] root: ok", "[pass] remote: ok"]);
});

test("doctorReport: skips are reported but never fail the report", () => {
  const report = doctorReport([result("root", "pass", "ok"), result("board", "skip", "none")]);
  assert.equal(report.state, "completed");
  assert.equal(report.message, "doctor: 1 passed, 1 skipped");
});
