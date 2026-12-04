// PreToolUse hook for Edit, Write and NotebookEdit. Other sessions share the main checkout, so a file edit there is
// refused: make a worktree under .claude/worktrees/ and edit in it. Files outside the main checkout are not checked.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const input = JSON.parse(readFileSync(0, "utf8"));
const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
const cwd = input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
if (!target) process.exit(0);

let main;
try {
  main = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" }).trim());
} catch {
  process.exit(0);
}
const file = resolve(cwd, target);
const inside = (dir) => file === dir || file.startsWith(dir + sep);
if (!inside(main) || inside(resolve(main, ".claude", "worktrees"))) process.exit(0);

console.log(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `${file} is in the main checkout, which other sessions edit too. Fetch, then make a worktree from origin/main: ` +
        `git worktree add .claude/worktrees/<name> -b <branch> origin/main, and edit there.`,
    },
  }),
);
