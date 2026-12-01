---
name: pr-review
description: "Discover open GitHub pull requests, check CI, and process review findings through the PR Review MCP server."
argument-hint: "[pr-number-or-url]"
---

# PR Review

1. Identify the target by its GitHub URL or `owner/repo#number`. For a bare number, use the caller's GitHub repository. Without a target, call `pr_list_open_prs` with the repositories the caller named (or the current GitHub project if they did not specify a set). Show the queue, including drafts and PRs without comments. Report incomplete repositories separately. Do not pick a PR or start a review from the queue.
2. Read the selected PR using `pr_summary`, `pr_list`, and `pr_poll_updates` with `include: ["status"]` for CI. Follow the server's tool names as exposed by the host. A missing source is not green CI.
3. If the caller asked to run reviewers, use `pr_invoke` only for the selected PR. Pass its `since` and `invokedAgentIds` into `pr_await_reviews`. This is a non-blocking check. Respect `retryAfterMs` and report any unfinished agents. For read-only checks, skip invocation.
4. Read details with `pr_get`. Verify each finding before changing code. Address all severities when asked to fix findings, run the relevant checks, and resolve only the threads whose outcome has been verified. Report what passed and any findings or checks still open.
5. Keep merge separate. This skill never merges a PR.

Claude Code can delegate an explicitly selected PR to the bundled `pr-reviewer` agent when that agent is installed and exposed by the host. Other clients can follow the numbered workflow directly. Use legacy MCP prompts or slash commands only when the host actually exposes them.
