import { test } from "node:test";
import assert from "node:assert/strict";

import type { LabConfig } from "../src/config.ts";
import {
  ACTION_LADDER,
  BRANCH_PATTERN,
  canTransition,
  evaluateArmGuard,
  evaluateMerge,
  isActionCovered,
  isTerminal,
  parseGrantLine,
  safeFile,
  titleOK,
  validateBinding,
  validateIntent,
  type ArmEvidence,
  type GrantBinding,
  type GrantIntent,
  type MergeEvidence,
  type PolicyState,
} from "../src/policy.ts";

const ROOT = "/srv/project";
const NOW = 1_000_000;

function makeConfig(partial: Partial<LabConfig> = {}): LabConfig {
  return {
    repo: "octocat/hello-world",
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
    repo: "octocat/hello-world",
    pr: 42,
    headSha: "abc1234",
    base: "main",
    mode: "manual",
    configRevision: "rev-1",
    issuedAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    ...partial,
  };
}

const mergeIntent: GrantIntent = {
  kind: "action",
  action: "merge",
  branch: "feat/x",
  planCommand: null,
  rest: "",
};

function greenEvidence(partial: Partial<MergeEvidence> = {}): MergeEvidence {
  return {
    checks: [{ name: "check", status: "success" }],
    headSha: "abc1234",
    baseUpToDate: true,
    ancestryOk: true,
    ...partial,
  };
}

/* ---------------- grant grammar ---------------- */

test("parseGrantLine: action grammar", () => {
  const intent = parseGrantLine("[github feat/thing merge]");
  assert.ok(intent);
  assert.equal(intent.kind, "action");
  assert.equal(intent.action, "merge");
  assert.equal(intent.branch, "feat/thing");
  assert.equal(intent.planCommand, null);
});

test("parseGrantLine: extra whitespace tolerated", () => {
  assert.equal(parseGrantLine("  [github  fix/thing   push ]  ")?.action, "push");
});

test("parseGrantLine: plan grammar captures the rest verbatim", () => {
  const intent = parseGrantLine("[github plan release v0.2.0 notes]");
  assert.ok(intent);
  assert.equal(intent.kind, "plan");
  assert.equal(intent.planCommand, "release");
  assert.equal(intent.rest, "v0.2.0 notes");
});

test("parseGrantLine: non-grant lines return null", () => {
  assert.equal(parseGrantLine(""), null);
  assert.equal(parseGrantLine("please merge [github feat/x merge]"), null);
  assert.equal(parseGrantLine("[gitlab feat/x merge]"), null);
  assert.equal(parseGrantLine("[github feat/x"), null);
  assert.equal(parseGrantLine("[github]"), null);
});

test("parseGrantLine: malformed action grammar returns null", () => {
  assert.equal(parseGrantLine("[github feat/x]"), null);
  assert.equal(parseGrantLine("[github feat/x merge now]"), null);
  assert.equal(parseGrantLine("[github feat/x explode]"), null);
  assert.equal(parseGrantLine("[github plan bogus]"), null);
});

test("parseGrantLine: doctor grammar", () => {
  const intent = parseGrantLine("[github doctor]");
  assert.ok(intent);
  assert.equal(intent.kind, "doctor");
  assert.equal(intent.action, null);
  assert.equal(intent.branch, null);
  assert.equal(intent.planCommand, null);
  assert.equal(intent.rest, "");
});

test("parseGrantLine: doctor tolerates extra whitespace", () => {
  assert.equal(parseGrantLine("  [github  doctor ]  ")?.kind, "doctor");
});

test("parseGrantLine: doctor with arguments is not a grant", () => {
  assert.equal(parseGrantLine("[github doctor board]"), null);
  assert.equal(parseGrantLine("[github doctor --verbose]"), null);
});

/* ---------------- intent validation + ladder ---------------- */

test("validateIntent: rejects a non-conventional branch", () => {
  const intent = parseGrantLine("[github wip/thing merge]");
  assert.ok(intent);
  const reasons = validateIntent(intent);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? "", /branch/);
});

test("validateIntent: accepts conventional branches and plan grants", () => {
  assert.deepEqual(validateIntent(parseGrantLine("[github feat/thing-2 merge]") ?? mergeIntent), []);
  assert.deepEqual(validateIntent(parseGrantLine("[github plan status]") ?? mergeIntent), []);
  assert.ok(BRANCH_PATTERN.test("ci/2-fast"));
  assert.ok(!BRANCH_PATTERN.test("Feat/Thing"));
  assert.ok(!BRANCH_PATTERN.test("feat/x".padEnd(80, "y")));
});

test("validateIntent: doctor grants carry no context to validate", () => {
  const intent = parseGrantLine("[github doctor]");
  assert.ok(intent);
  assert.deepEqual(validateIntent(intent), []);
});

test("permission ladder: no implicit escalation", () => {
  assert.equal(isActionCovered(["commit"], "push"), false);
  assert.equal(isActionCovered(["commit", "push"], "push"), true);
  assert.equal(isActionCovered([], "merge"), false);
  assert.deepEqual([...ACTION_LADDER], ["commit", "push", "pr", "merge"]);
});

/* ---------------- path safety ---------------- */

test("safeFile: accepts clean relative paths", () => {
  const check = safeFile(ROOT, "src/policy.ts");
  assert.equal(check.ok, true);
  assert.equal(check.normalized, "src/policy.ts");
});

test("safeFile: rejects absolute, escaping, and odd paths", () => {
  assert.equal(safeFile(ROOT, "/etc/passwd").ok, false);
  assert.equal(safeFile(ROOT, "../outside").ok, false);
  assert.equal(safeFile(ROOT, "src/../../outside").ok, false);
  assert.equal(safeFile(ROOT, "~/.bashrc").ok, false);
  assert.equal(safeFile(ROOT, "src\\policy.ts").ok, false);
  assert.equal(safeFile(ROOT, "").ok, false);
  assert.equal(safeFile(ROOT, "src/./policy.ts").ok, false);
  assert.equal(safeFile("relative-root", "src/x").ok, false);
});

test("safeFile: denylist blocks sensitive paths", () => {
  const denied = [
    ".git/config",
    "sub/.git/hooks/x",
    ".env",
    ".env.local",
    ".npmrc",
    "certs/server.pem",
    "keys/id_rsa",
    ".ssh/config",
    "config/credentials.json",
    "deploy/secrets.yaml",
    "ops/kubeconfig",
    ".aws/config",
  ];
  for (const path of denied) {
    assert.equal(safeFile(ROOT, path).ok, false, `expected refusal for ${path}`);
  }
  assert.equal(safeFile(ROOT, "src/safe/thing.ts").ok, true);
});

/* ---------------- commit titles ---------------- */

test("titleOK: accepts conventional subjects", () => {
  assert.equal(titleOK("feat: add policy module").ok, true);
  assert.equal(titleOK("fix(config): tighten ttl bounds").ok, true);
  assert.equal(titleOK("chore!: drop node 20 support").ok, true);
});

test("titleOK: rejects malformed subjects", () => {
  assert.equal(titleOK("Added policy module").ok, false);
  assert.equal(titleOK("feat:no space after colon").ok, false);
  assert.equal(titleOK("feat: Upper case subject").ok, false);
  assert.equal(titleOK("feat: trailing period.").ok, false);
  assert.equal(titleOK(`feat: ${"x".repeat(70)}`).ok, false);
  assert.equal(titleOK("").ok, false);
  assert.equal(titleOK("publish: not a conventional type").ok, false);
});

/* ---------------- grant binding ---------------- */

test("validateBinding: accepts a well-formed binding", () => {
  assert.deepEqual(validateBinding(mergeIntent, binding(), makeConfig(), NOW), []);
});

test("validateBinding: repo mismatch refuses", () => {
  const reasons = validateBinding(mergeIntent, binding({ repo: "other/repo" }), makeConfig(), NOW);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? "", /bound to/);
});

test("validateBinding: expired grant refuses", () => {
  const reasons = validateBinding(mergeIntent, binding({ expiresAt: NOW - 1 }), makeConfig(), NOW);
  assert.ok(reasons.some((r) => r.includes("expired")));
});

test("validateBinding: expiry beyond the configured TTL is rejected", () => {
  const reasons = validateBinding(
    mergeIntent,
    binding({ issuedAt: NOW - 10, expiresAt: NOW + 7_200_001 }),
    makeConfig(),
    NOW,
  );
  assert.ok(reasons.some((r) => r.includes("exceeds")));
});

test("validateBinding: merge requires pr, base and head sha", () => {
  const reasons = validateBinding(
    mergeIntent,
    binding({ pr: null, base: null, headSha: null }),
    makeConfig(),
    NOW,
  );
  assert.equal(reasons.length, 3);
});

test("validateBinding: mode change between issue and use refuses", () => {
  const reasons = validateBinding(mergeIntent, binding({ mode: "auto" }), makeConfig(), NOW);
  assert.ok(reasons.some((r) => r.includes("merge mode")));
});

test("validateBinding: missing config revision refuses", () => {
  const reasons = validateBinding(mergeIntent, binding({ configRevision: "  " }), makeConfig(), NOW);
  assert.ok(reasons.some((r) => r.includes("config revision")));
});

/* ---------------- merge evaluation ---------------- */

test("evaluateMerge: eligible when gates, sha, freshness and ancestry hold", () => {
  const decision = evaluateMerge(makeConfig(), binding(), mergeIntent, greenEvidence(), NOW);
  assert.equal(decision.state, "eligible");
  if (decision.state === "eligible") {
    assert.match(decision.notes.join(" "), /squash/);
  }
});

test("evaluateMerge: empty ci.required refuses unverified merges", () => {
  const config = makeConfig({ ci: { required: [], skippable: [] } });
  const decision = evaluateMerge(config, binding(), mergeIntent, greenEvidence(), NOW);
  assert.notEqual(decision.state, "eligible");
  if (decision.state !== "refused") assert.fail(`expected refused, got ${decision.state}`);
  assert.match(decision.reasons.join(" "), /no mandatory CI gates/);
});

test("evaluateMerge: a failed gate refuses", () => {
  const evidence = greenEvidence({ checks: [{ name: "check", status: "failure" }] });
  const decision = evaluateMerge(makeConfig(), binding(), mergeIntent, evidence, NOW);
  assert.equal(decision.state, "refused");
});

test("evaluateMerge: pending or missing gates stay pending", () => {
  const pending = evaluateMerge(
    makeConfig(),
    binding(),
    mergeIntent,
    greenEvidence({ checks: [{ name: "check", status: "pending" }] }),
    NOW,
  );
  assert.equal(pending.state, "pending");
  const missing = evaluateMerge(
    makeConfig(),
    binding(),
    mergeIntent,
    greenEvidence({ checks: [] }),
    NOW,
  );
  assert.equal(missing.state, "pending");
});

test("evaluateMerge: stale head refuses", () => {
  const decision = evaluateMerge(
    makeConfig(),
    binding(),
    mergeIntent,
    greenEvidence({ headSha: "deadbee" }),
    NOW,
  );
  assert.equal(decision.state, "refused");
  if (decision.state === "refused") {
    assert.match(decision.reasons.join(" "), /stale evidence/);
  }
});

test("evaluateMerge: head not up to date with base refuses", () => {
  const decision = evaluateMerge(
    makeConfig(),
    binding(),
    mergeIntent,
    greenEvidence({ baseUpToDate: false }),
    NOW,
  );
  assert.equal(decision.state, "refused");
});

test("evaluateMerge: ancestry drift refuses", () => {
  const decision = evaluateMerge(
    makeConfig(),
    binding(),
    mergeIntent,
    greenEvidence({ ancestryOk: false }),
    NOW,
  );
  assert.equal(decision.state, "refused");
});

test("evaluateMerge: skippable gate failure does not block", () => {
  const config = makeConfig({ ci: { required: ["check"], skippable: ["lint"] } });
  const evidence = greenEvidence({
    checks: [
      { name: "check", status: "success" },
      { name: "lint", status: "failure" },
    ],
  });
  const decision = evaluateMerge(config, binding(), mergeIntent, evidence, NOW);
  assert.equal(decision.state, "eligible");
  if (decision.state === "eligible") {
    assert.match(decision.notes.join(" "), /skippable/);
  }
});

test("evaluateMerge: expired binding refuses before gates are consulted", () => {
  const decision = evaluateMerge(
    makeConfig(),
    binding({ expiresAt: NOW - 1 }),
    mergeIntent,
    greenEvidence(),
    NOW,
  );
  assert.equal(decision.state, "refused");
  if (decision.state === "refused") {
    assert.match(decision.reasons.join(" "), /expired/);
  }
});

/* ---------------- auto-merge arming guard ---------------- */

function armConfig(): LabConfig {
  return makeConfig({ merge: { mode: "auto" } });
}

function autoBinding(partial: Partial<GrantBinding> = {}): GrantBinding {
  return binding({ mode: "auto", ...partial });
}

function armEvidence(partial: Partial<ArmEvidence> = {}): ArmEvidence {
  return { protectionRequiredChecks: ["check"], allowAutoMerge: true, ...partial };
}

test("evaluateArmGuard: eligible when all guards hold", () => {
  const decision = evaluateArmGuard(armConfig(), autoBinding(), mergeIntent, armEvidence(), NOW);
  assert.equal(decision.state, "eligible");
  if (decision.state === "eligible") {
    assert.match(decision.notes.join(" "), /disable-auto/);
  }
});

test("evaluateArmGuard: refuses when config mode is manual", () => {
  const decision = evaluateArmGuard(makeConfig(), binding(), mergeIntent, armEvidence(), NOW);
  assert.equal(decision.state, "refused");
});

test("evaluateArmGuard: repository must allow auto-merge", () => {
  const decision = evaluateArmGuard(
    armConfig(),
    autoBinding(),
    mergeIntent,
    armEvidence({ allowAutoMerge: false }),
    NOW,
  );
  assert.equal(decision.state, "refused");
  if (decision.state === "refused") {
    assert.match(decision.reasons.join(" "), /allow_auto_merge/);
  }
});

test("evaluateArmGuard: protection must cover EVERY mandatory gate", () => {
  const config = makeConfig({
    merge: { mode: "auto" },
    ci: { required: ["check", "tests"], skippable: [] },
  });
  const decision = evaluateArmGuard(
    config,
    autoBinding(),
    mergeIntent,
    armEvidence({ protectionRequiredChecks: ["check"] }),
    NOW,
  );
  assert.equal(decision.state, "refused");
  if (decision.state === "refused") {
    assert.match(decision.reasons.join(" "), /tests/);
  }
});

test("evaluateArmGuard: superset protection is acceptable", () => {
  const decision = evaluateArmGuard(
    armConfig(),
    autoBinding(),
    mergeIntent,
    armEvidence({ protectionRequiredChecks: ["check", "lint", "extra"] }),
    NOW,
  );
  assert.equal(decision.state, "eligible");
});

test("evaluateArmGuard: empty gate list refuses to arm", () => {
  const config = makeConfig({ merge: { mode: "auto" }, ci: { required: [], skippable: [] } });
  const decision = evaluateArmGuard(config, autoBinding(), mergeIntent, armEvidence(), NOW);
  assert.equal(decision.state, "refused");
});

test("evaluateArmGuard: merge binding without a pr refuses", () => {
  const decision = evaluateArmGuard(
    armConfig(),
    autoBinding({ pr: null }),
    mergeIntent,
    armEvidence(),
    NOW,
  );
  assert.equal(decision.state, "refused");
});

/* ---------------- state machine ---------------- */

test("state machine: legal transitions", () => {
  assert.equal(canTransition("ungranted", "pending"), true);
  assert.equal(canTransition("pending", "eligible"), true);
  assert.equal(canTransition("eligible", "armed"), true);
  assert.equal(canTransition("eligible", "executing"), true);
  assert.equal(canTransition("armed", "merged"), true);
  assert.equal(canTransition("executing", "indeterminate"), true);
  assert.equal(canTransition("indeterminate", "merged"), true);
  assert.equal(canTransition("indeterminate", "refused"), true);
});

test("state machine: illegal transitions", () => {
  assert.equal(canTransition("ungranted", "merged"), false);
  assert.equal(canTransition("armed", "eligible"), false);
  assert.equal(canTransition("executing", "executing"), false);
  assert.equal(canTransition("armed", "armed"), false);
  assert.equal(canTransition("merged", "refused"), false);
});

test("state machine: armed does not expire with the grant (persistence semantics)", () => {
  assert.equal(canTransition("armed", "expired" as PolicyState), false);
});

test("state machine: terminal states", () => {
  const terminal: PolicyState[] = ["merged", "expired", "revoked", "refused"];
  for (const state of terminal) {
    assert.equal(isTerminal(state), true, `${state} should be terminal`);
  }
  assert.equal(isTerminal("pending"), false);
  assert.equal(isTerminal("eligible"), false);
  assert.equal(isTerminal("armed"), false);
  assert.equal(isTerminal("executing"), false);
  assert.equal(isTerminal("indeterminate"), false);
  assert.equal(isTerminal("ungranted"), false);
});
