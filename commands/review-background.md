---
name: review-background
description: Fire-and-forget autonomous PR review. Self-manages TaskList progress while your session stays free.
arguments:
  - name: pr
    description: "PR number, GitHub URL (https://github.com/owner/repo/pull/123), or short format (owner/repo#123). Omit to review the matching branch PR or list open PRs without starting a review."
    required: false
  - name: workers
    description: "Number of parallel workers (default: 3)"
    required: false
---

# Background PR Review

Use the `review-background` prompt from the `pr` MCP server to start a fire-and-forget autonomous PR review session.

## Steps

1. Call the `review-background` prompt from the `pr` MCP server with the provided arguments.
2. For a selected PR, the prompt manages its own TaskList progress. If no PR was selected, show the read-only queue instead of starting background work.
3. Let the autonomous workflow process reviewer comments and report completion when ready.

## Usage

```
/pr:review-background              — Review matching branch PR, otherwise list open PRs
/pr:review-background 42           — PR #42 in current repo
/pr:review-background owner/repo#5 — Specific PR in any repo
```
