# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --comments`, filtering comments by `jq` and also fetching labels.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Running `gh` quickly

- **Sandboxed shells**: `gh` reads `~/.config/gh` and needs network access, so it fails inside a command sandbox (`failed to load config: ... operation not permitted`). In a harness that sandboxes commands, request the unsandboxed run on the first `gh` call; do not try the sandboxed call first.
- **Batch writes to review threads**: reply to and resolve every thread in one `gh api graphql` call with aliased mutations, so a round of review replies costs one command and one approval instead of one per comment:

  ```bash
  gh api graphql -f query='mutation {
    r1: addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "PRRT_...", body: "Fixed in abc1234."}) { comment { url } }
    t1: resolveReviewThread(input: {threadId: "PRRT_..."}) { thread { isResolved } }
    r2: addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "PRRT_...", body: "Leaving as-is: ..."}) { comment { url } }
  }'
  ```

- **Read threads once**: one query returns PR-level comments, review summaries, and inline threads with their ids and resolution state, replacing separate `gh pr view --json comments,reviews` and `gh api .../pulls/<n>/comments --paginate` calls:

  ```bash
  gh api graphql -f query='{ repository(owner: "<owner>", name: "<repo>") { pullRequest(number: <n>) {
    comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { author { login } body url } }
    reviews(first: 100) { pageInfo { hasNextPage endCursor } nodes { author { login } state body url } }
    reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path line
      comments(first: 50) { pageInfo { hasNextPage endCursor } nodes { author { login } body url } } } } } } }'
  ```

  The read is complete only when every `hasNextPage` is `false`. Otherwise fetch the rest of that connection with `after: "<endCursor>"`; for a thread's replies, query `node(id: "PRRT_...") { ... on PullRequestReviewThread { comments(first: 100, after: "<endCursor>") { ... } } }`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments` then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (`gh api` on the sub-issues endpoint). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
