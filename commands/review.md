---
name: review
description: Autonomous multi-agent PR review. Process all AI review comments until ready for merge.
arguments:
  - name: pr
    description: "PR number, GitHub URL (https://github.com/owner/repo/pull/123), or short format (owner/repo#123). Omit to review the matching branch PR or list open PRs without starting a review."
    required: false
  - name: workers
    description: "Number of parallel workers (default: 3)"
    required: false
---

# PR Review Orchestrator

Use the `pr:review` MCP prompt to start an autonomous PR review session.

## Steps

1. Call the `review` prompt from the `pr` MCP server with the provided arguments
2. If no PR was selected, follow the read-only discovery instructions and show the queue. For a selected PR, the prompt returns an orchestration plan with:
   - PR metadata and current review state
   - Unresolved comment partitions grouped by file
   - Worker spawn instructions for parallel processing
3. Follow the orchestration plan to process all comments

## Usage

```
/pr:review              — Review matching branch PR, otherwise list open PRs
/pr:review 42           — PR #42 in current repo
/pr:review owner/repo#5 — Specific PR in any repo
```
