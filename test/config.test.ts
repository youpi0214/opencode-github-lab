import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";

import {
  parseConfig,
  ConfigError,
  DEFAULT_GRANT_TTL_MS,
  MIN_GRANT_TTL_MS,
  MAX_GRANT_TTL_MS,
} from "../src/config.ts";

const minimal = { repo: "octocat/hello-world", root: "/srv/project" };

function issuesFor(raw: unknown): string[] {
  try {
    parseConfig(raw);
    return [];
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    return error.issues;
  }
}

function hasIssue(issues: string[], pattern: RegExp): boolean {
  return issues.some((issue) => pattern.test(issue));
}

test("minimal config applies documented defaults", () => {
  const config = parseConfig(minimal);
  assert.equal(config.repo, "octocat/hello-world");
  assert.equal(config.root, "/srv/project");
  assert.equal(config.remote, "origin");
  assert.deepEqual(config.ci, { required: [], skippable: [] });
  assert.deepEqual(config.board, { projectId: "" });
  assert.equal(config.merge.mode, "manual");
  assert.equal(config.agent, "build");
  assert.equal(config.model, "");
  assert.equal(config.grantTtlMs, DEFAULT_GRANT_TTL_MS);
});

test("full config round-trips every field", () => {
  const config = parseConfig({
    repo: "octocat/hello-world",
    root: "/srv/project",
    remote: "git@github.com:octocat/hello-world.git",
    ci: { required: ["test", "lint"], skippable: ["docs"] },
    board: { projectId: "NODE_ID_PLACEHOLDER" },
    merge: { mode: "auto" },
    agent: "plan",
    model: "example-provider/example-model",
    grantTtlMs: 3_600_000,
    shellGuard: true,
  });
  assert.equal(config.remote, "git@github.com:octocat/hello-world.git");
  assert.deepEqual(config.ci, { required: ["test", "lint"], skippable: ["docs"] });
  assert.equal(config.board.projectId, "NODE_ID_PLACEHOLDER");
  assert.equal(config.merge.mode, "auto");
  assert.equal(config.agent, "plan");
  assert.equal(config.model, "example-provider/example-model");
  assert.equal(config.grantTtlMs, 3_600_000);
  assert.equal(config.shellGuard, true);
});

test("shellGuard defaults to false and round-trips a boolean", () => {
  assert.equal(parseConfig(minimal).shellGuard, false);
  assert.equal(parseConfig({ ...minimal, shellGuard: true }).shellGuard, true);
  assert.equal(parseConfig({ ...minimal, shellGuard: false }).shellGuard, false);
});

test("shellGuard rejects non-booleans", () => {
  for (const value of ["yes", 1, 0, null, [], {}]) {
    const issues = issuesFor({ ...minimal, shellGuard: value });
    assert.ok(
      hasIssue(issues, /shellGuard: expected a boolean/),
      `expected a shellGuard issue for ${JSON.stringify(value)}, got: ${issues.join(" | ")}`,
    );
  }
});

test("root expands a leading ~", () => {
  assert.equal(
    parseConfig({ ...minimal, root: "~/work/project" }).root,
    `${homedir()}/work/project`,
  );
  assert.equal(parseConfig({ ...minimal, root: "~" }).root, homedir());
});

test("missing repo and root are both reported", () => {
  const issues = issuesFor({});
  assert.equal(issues.length, 2);
  assert.ok(hasIssue(issues, /repo is required/));
  assert.ok(hasIssue(issues, /root is required/));
});

test("non-object configs are rejected", () => {
  for (const raw of ["nope", 42, null, [], true]) {
    const issues = issuesFor(raw);
    assert.equal(issues.length, 1);
    assert.ok(hasIssue(issues, /expected an options object/));
  }
});

test("repo must be owner/name", () => {
  for (const bad of ["", "solo", "a/b/c", "oct cat/hello", "octocat/", "/hello", "OCTCAT/HELLO~"]) {
    assert.ok(
      hasIssue(issuesFor({ ...minimal, repo: bad }), /is not a valid "owner\/name" repository/),
      `expected rejection for repo ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(parseConfig({ ...minimal, repo: "my.org/repo_name-1" }).repo, "my.org/repo_name-1");
});

test("root must be an absolute, sane path", () => {
  assert.ok(hasIssue(issuesFor({ ...minimal, root: "code/project" }), /is not an absolute path/));
  assert.ok(hasIssue(issuesFor({ ...minimal, root: "/" }), /must not be the filesystem root/));
  assert.ok(hasIssue(issuesFor({ ...minimal, root: "/srv/../etc" }), /must not contain "\.\." segments/));
  assert.ok(hasIssue(issuesFor({ ...minimal, root: "   " }), /expected a non-empty path string/));
  assert.equal(parseConfig({ ...minimal, root: "/srv/a..b/project" }).root, "/srv/a..b/project");
});

test("remote guards against argument injection and whitespace", () => {
  assert.ok(hasIssue(issuesFor({ ...minimal, remote: "-upload-pack=evil" }), /must not start with "-"/));
  assert.ok(hasIssue(issuesFor({ ...minimal, remote: "my remote" }), /must not contain whitespace/));
  assert.ok(hasIssue(issuesFor({ ...minimal, remote: "" }), /expected a non-empty string/));
  assert.ok(hasIssue(issuesFor({ ...minimal, remote: 42 }), /expected a non-empty string/));
  assert.equal(parseConfig({ ...minimal, remote: "upstream" }).remote, "upstream");
});

test("ci gate lists are validated", () => {
  assert.ok(hasIssue(issuesFor({ ...minimal, ci: "test" }), /ci: expected an object/));
  assert.ok(
    hasIssue(issuesFor({ ...minimal, ci: { required: "test" } }), /expected an array of check names/),
  );
  assert.ok(
    hasIssue(issuesFor({ ...minimal, ci: { required: ["test", ""] } }), /expected a non-empty string/),
  );
  assert.ok(hasIssue(issuesFor({ ...minimal, ci: { required: ["test", "test"] } }), /duplicate check "test"/));
  assert.ok(
    hasIssue(
      issuesFor({ ...minimal, ci: { required: ["test"], skippable: ["test"] } }),
      /cannot be both required and skippable/,
    ),
  );
  assert.ok(hasIssue(issuesFor({ ...minimal, ci: { force: true } }), /unknown key "force"/));
  const config = parseConfig({ ...minimal, ci: { required: ["test"], skippable: ["docs"] } });
  assert.deepEqual(config.ci, { required: ["test"], skippable: ["docs"] });
});

test("board settings are optional and validated", () => {
  assert.equal(parseConfig(minimal).board.projectId, "");
  assert.ok(hasIssue(issuesFor({ ...minimal, board: "nope" }), /board: expected an object/));
  assert.ok(
    hasIssue(issuesFor({ ...minimal, board: { projectId: "" } }), /expected a non-empty string node ID/),
  );
  assert.ok(hasIssue(issuesFor({ ...minimal, board: { project: "x" } }), /unknown key "project"/));
  assert.equal(parseConfig({ ...minimal, board: { projectId: "NODE_1" } }).board.projectId, "NODE_1");
});

test("merge mode is validated", () => {
  assert.equal(parseConfig(minimal).merge.mode, "manual");
  assert.equal(parseConfig({ ...minimal, merge: { mode: "auto" } }).merge.mode, "auto");
  assert.ok(hasIssue(issuesFor({ ...minimal, merge: { mode: "yes" } }), /expected "manual" or "auto"/));
  assert.ok(hasIssue(issuesFor({ ...minimal, merge: { mode: 1 } }), /expected "manual" or "auto"/));
  assert.ok(hasIssue(issuesFor({ ...minimal, merge: "auto" }), /merge: expected an object/));
  assert.ok(hasIssue(issuesFor({ ...minimal, merge: { modes: "auto" } }), /unknown key "modes"/));
});

test("agent and model bindings are validated", () => {
  assert.ok(hasIssue(issuesFor({ ...minimal, agent: "" }), /agent: expected a non-empty string/));
  assert.equal(parseConfig({ ...minimal, agent: "plan" }).agent, "plan");
  assert.ok(hasIssue(issuesFor({ ...minimal, model: "provider model" }), /model: must not contain whitespace/));
  assert.equal(parseConfig({ ...minimal, model: "" }).model, "");
  assert.equal(parseConfig({ ...minimal, model: "provider/model" }).model, "provider/model");
  assert.ok(hasIssue(issuesFor({ ...minimal, model: 7 }), /model: expected a string/));
});

test("grantTtlMs is an integer within hard bounds", () => {
  for (const bad of [0, 999, MIN_GRANT_TTL_MS - 1, MAX_GRANT_TTL_MS + 1, 1.5, "3600000", NaN, Infinity]) {
    assert.ok(
      hasIssue(issuesFor({ ...minimal, grantTtlMs: bad }), /grantTtlMs: expected an integer/),
      `expected rejection for grantTtlMs ${String(bad)}`,
    );
  }
  assert.equal(parseConfig({ ...minimal, grantTtlMs: MIN_GRANT_TTL_MS }).grantTtlMs, MIN_GRANT_TTL_MS);
  assert.equal(parseConfig({ ...minimal, grantTtlMs: MAX_GRANT_TTL_MS }).grantTtlMs, MAX_GRANT_TTL_MS);
  assert.equal(parseConfig({ ...minimal, grantTtlMs: 3_600_000 }).grantTtlMs, 3_600_000);
});

test("unknown top-level keys are rejected", () => {
  const issues = issuesFor({ ...minimal, repos: "typo" });
  assert.ok(hasIssue(issues, /unknown key "repos"/));
  assert.ok(
    hasIssue(issues, /allowed: repo, root, remote, ci, board, merge, agent, model, grantTtlMs/),
  );
});

test("all issues are collected, not just the first", () => {
  const issues = issuesFor({
    repo: "not-a-repo",
    root: "relative/path",
    remote: "-x",
    merge: { mode: "sometimes" },
    grantTtlMs: -5,
  });
  assert.ok(
    issues.length >= 5,
    `expected at least 5 issues, got ${issues.length}: ${issues.join(" | ")}`,
  );
});

test("ConfigError carries name, issues, and a readable message", () => {
  try {
    parseConfig({});
    assert.fail("expected parseConfig to throw");
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, "ConfigError");
    assert.equal(error.issues.length, 2);
    assert.match(error.message, /invalid github-lab configuration/);
    assert.match(error.message, /- repo is required/);
  }
});

test("the shipped example config parses", () => {
  const url = new URL("../github-lab.example.json", import.meta.url);
  const example = JSON.parse(readFileSync(url, "utf8")) as unknown;
  const config = parseConfig(example);
  assert.equal(config.repo, "octocat/hello-world");
  assert.equal(config.merge.mode, "manual");
  assert.ok(config.root.startsWith("/"));
});
