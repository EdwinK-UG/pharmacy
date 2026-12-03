# Claude workflow (M07 onwards)

From M07, milestones are implemented by **Claude Sonnet 5.5 (high effort)** sessions and
reviewed by **Claude Opus 5.5 (high effort)** sessions. The Antigravity agent no longer works on
this repo. This replaces the Antigravity/Carbon flow in `docs/REVIEW_PROTOCOL.md`. That file's
**review scope**, **result format** and **act-on-result** rules still apply.

## Roles

| Role         | Model                                                               | Lifetime                         | Started by   |
| ------------ | ------------------------------------------------------------------- | -------------------------------- | ------------ |
| Orchestrator | Opus 5.5 (main planning session `session_013pwkAaykbnt2XU6Hjo5uxF`) | Whole project                    | —            |
| Implementer  | Sonnet 5.5, high                                                    | **One session per milestone**    | Orchestrator |
| Reviewer     | Opus 5.5, high                                                      | **One session per review round** | Implementer  |

## Implementer loop (one milestone)

1. Create the milestone branch `dev/mNN-<slug>` from `origin/dev/phase-1`. Merge
   `origin/claude/nice-rubin-dz8yqk` into it first, to pick up the latest docs.
2. Read `docs/HANDOFF.md` (§3 milestone row, §4 non-negotiables, §5 definition of done), the
   PLAN sections it cites, `docs/REVIEW_GUIDE.md` §2 (standing decisions) and §6–7 (lessons and
   carry-over notes), `docs/QUESTIONS.md` and the relevant ADRs. Skim the previous milestone's
   PR and its review comments for carry-over notes.
3. Implement, with tests. Push and open a PR into `dev/phase-1` using the PR template from
   HANDOFF §5. Wait until **all CI checks on the head commit are green** (check with `gh api`;
   don't sleep-poll in short loops).
4. **Request review:** call `create_session` with model `opus`, effort `high`, `source_url`
   `https://github.com/EdwinK-UG/pharmacy`, title `Review PR #N @ <sha7>`, tags
   `["pharmacy-review"]`, and the REVIEWER PROMPT below. If `create_session` fails, send the
   orchestrator a message: `REVIEW NEEDED: PR #N @ <sha>`. Then end your turn. The reviewer
   messages you when it has posted.
5. **Act on the result** (the PR comment starting `REVIEW RESULT`):
   - `APPROVED`: don't merge it yourself. The product owner has authorised the orchestrator
     to merge approved PRs into `dev/phase-1`. Send the orchestrator
     `APPROVED: MNN, PR #N @ <head sha>`, plus a three-line summary and any SHOULD/NIT
     carry-overs. Then stop.
   - `CHANGES REQUESTED`: fix, push, wait for green CI, and start a **new** reviewer (step 4).
   - `NEEDS PRODUCT OWNER`: send the orchestrator `PRODUCT OWNER NEEDED: PR #N: <question>`,
     continue on unaffected work, and wait.
6. If you are blocked by permissions, a failing environment, or a question the docs don't
   settle, send the orchestrator `BLOCKED: <reason>` rather than guessing.

## REVIEWER PROMPT (fill in N, SHA and IMPLEMENTER_SESSION_ID)

```
You are the code reviewer for milestone PR #N (head commit SHA) in the GitHub repo
EdwinK-UG/pharmacy, an offline-first pharmacy POS system for Uganda. You did not write this
code. Review it critically and independently.

1. Fetch the repo and read docs/REVIEW_GUIDE.md and docs/REVIEW_PROTOCOL.md ("Review scope")
   from origin/claude/nice-rubin-dz8yqk. Follow the guide exactly. For a PR that already has
   a "REVIEW RESULT" comment, review only the commits after that review's "Reviewed:" range,
   and confirm its MUST/SHOULD items are fixed.
2. Review PR #N against its base, dev/phase-1. Check CI on the head commit first.
3. Post exactly one comment on PR #N. Its first line is "REVIEW RESULT: APPROVED",
   "REVIEW RESULT: CHANGES REQUESTED" or "REVIEW RESULT: NEEDS PRODUCT OWNER". The second line
   is "Reviewed: <from-sha>..<to-sha>". End with the footer from the guide.
4. Then send a message with send_message to session IMPLEMENTER_SESSION_ID:
   "REVIEW POSTED: PR #N: <first line of your comment>".
5. Do not push code, merge, approve via the GitHub review API, or open PRs. Then stop.
```

## Orchestrator

When the orchestrator receives `APPROVED`, it verifies three things: a `REVIEW RESULT: APPROVED` covering the
head sha, all CI checks green, and that the PR is mergeable. It then merges the PR into `dev/phase-1`
(the product owner authorised this on 2026-11-28; this covers only `dev/phase-1`, never the
default branch), records the carry-overs in `docs/REVIEW_GUIDE.md` §7, and starts the next
milestone's implementer.
It relays `PRODUCT OWNER NEEDED` questions to the product owner. After M14 it runs the final
Phase 1 review from commit `2b9f3d4`.
