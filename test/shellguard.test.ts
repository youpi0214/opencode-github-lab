import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyShellGuard,
  extractCommand,
  inspectCommand,
  refusalMessage,
  BASH_TOOL_ID,
  type GuardedTool,
  type ShellGuardEditor,
} from "../src/shellguard.ts";

/* ---------------- helpers ---------------- */

function fakeEditor(tools: Record<string, GuardedTool>): ShellGuardEditor {
  const store = new Map<string, GuardedTool>(Object.entries(tools));
  return {
    get: (id) => store.get(id),
    list: () => [...store.keys()].map((id) => ({ id })),
    update: (id, update) => {
      const tool = store.get(id);
      if (tool !== undefined) update(tool);
    },
  };
}

/** Commands the guard must refuse, with the invocation it must name. */
const DENY_CASES: [string, string][] = [
  // plain mutating git
  ["git push", "git push"],
  ["git push origin main", "git push"],
  ["git commit -m 'fix: x'", "git commit"],
  ["git merge feat/x", "git merge"],
  ["git rebase main", "git rebase"],
  ["git cherry-pick abc123", "git cherry-pick"],
  ["git revert abc123", "git revert"],
  ["git am patch.patch", "git am"],
  ["git pull", "git pull"],
  ["git checkout feat/x", "git checkout"],
  ["git switch -c new", "git switch"],
  ["git reset --hard", "git reset"],
  ["git clean -fd", "git clean"],
  ["git restore src/x.ts", "git restore"],
  ["git gc", "git gc"],
  ["git update-ref HEAD abc", "git update-ref"],
  // argument-aware git subcommands
  ["git tag v1.0", "git tag"],
  ["git tag -a v1.0 -m msg", "git tag"],
  ["git branch new-branch", "git branch"],
  ["git branch -d old-branch", "git branch"],
  ["git branch -m a b", "git branch"],
  ["git config user.name someone", "git config"],
  ["git remote add origin https://example.com/x.git", "git remote"],
  ["git remote set-url origin x", "git remote"],
  ["git stash", "git stash"],
  ["git stash pop", "git stash"],
  ["git worktree add ../wt", "git worktree"],
  ["git submodule update --init", "git submodule"],
  ["git notes add -m x", "git notes"],
  ["git bisect start", "git bisect"],
  // global flags and paths do not hide the subcommand
  ["git -C /tmp/repo push", "git push"],
  ["git -c user.name=x commit -m y", "git commit"],
  ["git --no-pager push", "git push"],
  ["/usr/bin/git push", "git push"],
  ["git \"push\"", "git push"],
  ["\"git\" push", "git push"],
  // chains, subshells, prefixes, redirects
  ["cd /tmp && git push", "git push"],
  ["git status; git push", "git push"],
  ["git log | gh pr merge 5", "gh pr merge"],
  ["(git push)", "git push"],
  ["echo $(git push)", "git push"],
  ["sudo git push", "git push"],
  ["nohup git push", "git push"],
  ["env FOO=1 git push", "git push"],
  ["FOO=1 git push", "git push"],
  ["exec git push", "git push"],
  ["echo x | xargs git push", "git push"],
  ["xargs -0 git push", "git push"],
  ["sudo -n git push", "git push"],
  ["env -i git push", "git push"],
  ["find . -exec git push {} \\;", "git push"],
  ["git push > /dev/null", "git push"],
  ["git push # just in case", "git push"],
  ["git push || true", "git push"],
  // shell indirection
  ["bash -c \"git push\"", "git push"],
  ["sh -c 'gh pr merge 1 --squash'", "gh pr merge"],
  ["bash -lc \"git tag v9\"", "git tag"],
  ["eval \"git commit -m x\"", "git commit"],
  ["bash -c \"bash -c 'git push'\"", "git push"],
  // gh mutations
  ["gh pr create --title x --body y", "gh pr create"],
  ["gh pr merge 5 --squash", "gh pr merge"],
  ["gh pr close 5", "gh pr close"],
  ["gh pr reopen 5", "gh pr reopen"],
  ["gh pr edit 5 --title x", "gh pr edit"],
  ["gh pr comment 5 -b x", "gh pr comment"],
  ["gh pr ready 5", "gh pr ready"],
  ["gh pr set-merge 5 squash", "gh pr set-merge"],
  ["gh pr update-branch 5", "gh pr update-branch"],
  ["gh pr checkout 5", "gh pr checkout"],
  ["gh issue create -t x", "gh issue create"],
  ["gh issue close 3", "gh issue close"],
  ["gh issue comment 3 -b x", "gh issue comment"],
  ["gh issue edit 3", "gh issue edit"],
  ["gh issue delete 3", "gh issue delete"],
  ["gh release create v1", "gh release create"],
  ["gh release delete v1", "gh release delete"],
  ["gh release edit v1", "gh release edit"],
  ["gh release upload v1 file.tar", "gh release upload"],
  ["gh repo create x/y", "gh repo create"],
  ["gh repo delete x/y", "gh repo delete"],
  ["gh repo sync", "gh repo sync"],
  ["gh repo fork", "gh repo fork"],
  ["gh repo set-default x/y", "gh repo set-default"],
  ["gh workflow run ci.yml", "gh workflow run"],
  ["gh workflow disable ci.yml", "gh workflow disable"],
  ["gh run cancel 123", "gh run cancel"],
  ["gh run rerun 123", "gh run rerun"],
  ["gh label create x", "gh label create"],
  ["gh label delete x", "gh label delete"],
  ["gh gist create x", "gh gist create"],
  ["gh cache delete 1", "gh cache delete"],
  ["gh variable set F x", "gh variable set"],
  ["gh secret set S x", "gh secret set"],
  ["gh ssh-key add k", "gh ssh-key add"],
  ["gh codespace create", "gh codespace create"],
  ["gh codespace delete", "gh codespace delete"],
  ["gh auth login", "gh auth login"],
  ["gh auth logout", "gh auth logout"],
  ["gh auth token", "gh auth token"],
  ["gh extension install x/y", "gh extension install"],
  ["gh alias set g git", "gh alias set"],
  ["gh project create --title x", "gh project create"],
  ["gh project item-edit 5", "gh project item-edit"],
  ["gh project item-add 5", "gh project item-add"],
  ["gh publish", "gh publish"],
  ["gh frobnicate", "gh frobnicate"],
  ["gh -R owner/repo pr merge 5", "gh pr merge"],
  // gh api writes
  ["gh api -X POST repos/x/y/issues", "gh api -X POST"],
  ["gh api --method DELETE repos/x/y", "gh api --method DELETE"],
  ["gh api --method=PUT repos/x/y", "gh api --method=PUT"],
  ["gh api -XPATCH repos/x/y", "gh api -XPATCH"],
  ["gh api repos/x/y/issues -f state=closed", "gh api"],
  ["gh api repos/x/y/issues -F state=closed", "gh api"],
  ["gh api graphql -f query='mutation { x }'", "gh api"],
  ["gh api --input body.json repos/x/y", "gh api"],
  // unknown git subcommand fails closed
  ["git flurbleshoot", "git flurbleshoot"],
];

/** Commands the guard must let through. */
const ALLOW_CASES: string[] = [
  // read-only git
  "git",
  "git status",
  "git status --porcelain",
  "git log --oneline -5",
  "git log --grep=\"fix: push\"",
  "git log --oneline | head -5",
  "git diff HEAD",
  "git diff main..feat/x -- src/",
  "git show abc123",
  "git shortlog -sn",
  "git describe --tags",
  "git blame src/x.ts",
  "git reflog",
  "git ls-files",
  "git ls-tree HEAD",
  "git ls-remote origin",
  "git cat-file -p HEAD",
  "git rev-parse HEAD",
  "git rev-list --count HEAD",
  "git merge-base main feat",
  "git name-rev HEAD",
  "git for-each-ref",
  "git show-ref",
  "git version",
  "git help",
  "git fetch origin",
  "git fetch --prune",
  "git clone https://github.com/x/y.git",
  "git -C /tmp/repo status",
  "git --no-pager log --oneline",
  // argument-aware git reads
  "git branch",
  "git branch -a",
  "git branch -vv",
  "git branch --list 'feat/*'",
  "git tag",
  "git tag -l",
  "git tag --list",
  "git tag --contains v0.3.0",
  "git config --list",
  "git config --get remote.origin.url",
  "git remote",
  "git remote -v",
  "git remote show origin",
  "git remote get-url origin",
  "git stash list",
  "git stash show",
  "git worktree",
  "git worktree list",
  "git submodule",
  "git submodule status",
  "git notes",
  "git notes list",
  "git bisect",
  "git bisect log",
  // read-only gh
  "gh",
  "gh version",
  "gh help",
  "gh status",
  "gh browse",
  "gh pr view 5",
  "gh pr list --state open",
  "gh pr status",
  "gh pr checks 5",
  "gh pr diff 5",
  "gh issue view 3",
  "gh issue list",
  "gh release list",
  "gh release view v0.3.0",
  "gh repo view",
  "gh repo list",
  "gh run list",
  "gh run view 123",
  "gh run watch 123",
  "gh workflow list",
  "gh workflow view ci.yml",
  "gh label list",
  "gh gist list",
  "gh cache list",
  "gh variable list",
  "gh secret list",
  "gh ssh-key list",
  "gh codespace list",
  "gh codespace view",
  "gh org list",
  "gh team list",
  "gh project list",
  "gh project view 5",
  "gh project field-list 5",
  "gh project item-list 5",
  "gh auth status",
  "gh extension list",
  "gh alias list",
  "gh ci list",
  "gh attestation verify x",
  "gh search issues \"segfault\"",
  "gh -R owner/repo pr view 5",
  "gh pr",
  // gh api reads
  "gh api repos/x/y/pulls/5",
  "gh api -X GET repos/x/y",
  "gh api --method GET repos/x/y",
  "gh api --paginate repos/x/y/commits",
  "gh api repos/x/y/actions/runs?per_page=5",
  // literals that only look like bypasses
  "echo \"git push\"",
  "echo git push",
  "echo \"use [github feat/x push]\"",
  "printf 'git push\\n'",
  "command -v git",
  "xargs git status",
  "sudo git status",
  // Documented limit: a word-valued flag between prefix and tool breaks the
  // chain (see followsCommandContext). Pinned so the behaviour is specified,
  // not accidental; the honest-boundary docs cover the class of evasion.
  "sudo -u root git status",
  "grep -rn \"gh pr merge\" docs/",
  // unrelated commands pass through
  "",
  "   ",
  "ls -la",
  "npm test",
  "node -e \"console.log(1)\"",
  "python3 script.py",
  "cat README.md",
  "cd /tmp && ls",
  "bash -c \"npm test\"",
  "bash -c \"git status\"",
  "sh -c 'ls -la'",
  "for f in *.ts; do echo $f; done",
];

/* ---------------- inspectCommand: deny ---------------- */

for (const [command, expected] of DENY_CASES) {
  test(`inspectCommand denies: ${command}`, () => {
    const hit = inspectCommand(command);
    assert.ok(hit !== null, `expected a denial for: ${command}`);
    assert.ok(
      hit.command.includes(expected),
      `expected the hit to name "${expected}", got "${hit.command}"`,
    );
    assert.ok(hit.detail.length > 0, "hit must carry a detail");
  });
}

/* ---------------- inspectCommand: allow ---------------- */

for (const command of ALLOW_CASES) {
  test(`inspectCommand allows: ${command === "" ? "(empty)" : command}`, () => {
    const hit = inspectCommand(command);
    assert.equal(hit, null, `expected allow for: ${command}, got denial of "${hit?.command}"`);
  });
}

/* ---------------- refusalMessage ---------------- */

test("refusalMessage names the command, the detail and the grant syntax", () => {
  const hit = inspectCommand("git push");
  assert.ok(hit !== null);
  const message = refusalMessage(hit);
  assert.match(message, /\[shell-guard\] refused/);
  assert.match(message, /"git push"/);
  assert.match(message, /\[github <branch> push\]/);
  assert.match(message, /Read-only commands/);
});

/* ---------------- extractCommand ---------------- */

test("extractCommand pulls the command string out of a tool input", () => {
  assert.equal(extractCommand({ command: "git status" }), "git status");
  assert.equal(extractCommand({ command: "" }), null);
  assert.equal(extractCommand({ command: "   " }), null);
  assert.equal(extractCommand({ workdir: "/tmp" }), null);
  assert.equal(extractCommand("git status"), null);
  assert.equal(extractCommand(null), null);
  assert.equal(extractCommand(undefined), null);
  assert.equal(extractCommand([]), null);
});

/* ---------------- applyShellGuard: wrapper behaviour ---------------- */

test("applyShellGuard refuses a mutating command without calling the original execute", async () => {
  let calls = 0;
  const bash: GuardedTool = {
    execute: async () => {
      calls += 1;
      return { output: "pushed" };
    },
  };
  const editor = fakeEditor({ [BASH_TOOL_ID]: bash, read: { execute: async () => ({}) } });
  applyShellGuard(editor);
  const result = await bash.execute({ command: "git push" }, {});
  assert.equal(calls, 0, "the original execute must not run for a denied command");
  assert.match(result.content as string, /\[shell-guard\] refused/);
  assert.match(result.content as string, /"git push"/);
});

test("applyShellGuard passes read-only commands through to the original execute", async () => {
  let calls = 0;
  const bash: GuardedTool = {
    execute: async (input: unknown) => {
      calls += 1;
      return { output: `ran:${JSON.stringify(input)}` };
    },
  };
  const editor = fakeEditor({ [BASH_TOOL_ID]: bash });
  applyShellGuard(editor);
  const result = await bash.execute({ command: "git status" }, {});
  assert.equal(calls, 1);
  assert.equal(result.output, 'ran:{"command":"git status"}');
});

test("applyShellGuard passes inputs without a command string through untouched", async () => {
  let calls = 0;
  const bash: GuardedTool = {
    execute: async () => {
      calls += 1;
      return { output: "ok" };
    },
  };
  const editor = fakeEditor({ [BASH_TOOL_ID]: bash });
  applyShellGuard(editor);
  await bash.execute({ workdir: "/tmp" }, {});
  await bash.execute("not-an-object", {});
  assert.equal(calls, 2, "the tool's own input validation stays the tool's job");
});

test("applyShellGuard fails loudly when the bash tool is not registered", () => {
  const editor = fakeEditor({ read: { execute: async () => ({}) }, write: { execute: async () => ({}) } });
  assert.throws(
    () => applyShellGuard(editor),
    /no tool with id "bash" is registered/,
  );
  assert.throws(() => applyShellGuard(editor), /read, write/, "the error should list the registered ids");
});

test("applyShellGuard only wraps the bash tool", () => {
  const bashOriginal = async () => ({ output: "bash" });
  const readOriginal = async () => ({ output: "read" });
  const bash: GuardedTool = { execute: bashOriginal };
  const read: GuardedTool = { execute: readOriginal };
  const editor = fakeEditor({ [BASH_TOOL_ID]: bash, read });
  applyShellGuard(editor);
  assert.notEqual(bash.execute, bashOriginal, "the bash tool's execute must be replaced");
  assert.equal(read.execute, readOriginal, "other tools must keep their original execute");
});