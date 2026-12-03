# Review protocol

Reviews happen **inside Antigravity**. The implementing agent asks a separate reviewer agent
running the **Carbon model at high effort** to review each milestone PR. The product owner
doesn't relay anything. At the end of Phase 1, the planning reviewer (Claude) does one
**final review** of the whole of `dev/phase-1` before the product owner merges tracking PR #5.

```
Implementing agent                          Reviewer agent (Carbon, high, separate conversation)
──────────────────                          ───────────────────────────────────────────────────
open/update milestone PR #N
wait for CI green on #N
start reviewer with the REVIEWER PROMPT ──► reads docs/REVIEW_GUIDE.md, reviews #N,
                                            posts on #N: "REVIEW RESULT: …"
read the REVIEW RESULT  ◄───────────────────┘
APPROVED            → merge #N into dev/phase-1, start next milestone
CHANGES REQUESTED   → fix, push, wait CI green, start a NEW reviewer for the new head
NEEDS PRODUCT OWNER → ask the product owner in Antigravity; continue on unaffected work
```

## Review scope: no double reviewing

Claude has already reviewed **everything up to and including commit `2b9f3d4`**:

- PRs #1–#3 (merged)
- PR #4 at head `2b9f3d4c5e4c5ec7008d06bb25ecebbf3617b38c`, with the result CHANGES
  REQUESTED

**Carbon reviews only what comes after that:**

- **PR #4:** review only the new commits, `git diff 2b9f3d4..<new head>`, and confirm that
  every MUST/SHOULD item in Claude's review comment is fixed. Don't re-review the code that
  Claude already reviewed, unless the fixes changed it.
- **Re-reviews of any PR:** review only the commits since the commit the previous review
  covered, plus confirm the previous review's items are resolved.
- **M05 onwards:** each PR is all new work, so review the full PR diff.

**Final review (Claude, after M14):** covers only what came after `2b9f3d4`, i.e.
`git diff 2b9f3d4..dev/phase-1`. This includes the PR #4 fixes and all later milestones,
plus how they fit together as a whole.

## Rules for the implementing agent

1. **Independence.** The reviewer must be a **separate agent/conversation** using **Carbon at
   high effort**. Give it **only** the REVIEWER PROMPT below. Don't pass it your own
   reasoning, summaries or opinions of the PR. It must form its view from the code and the
   docs.
2. **Start a review only when all CI checks on the PR's latest commit are green.**
3. **Start a new reviewer for every review round**, including re-reviews after fixes. That
   way each round is fresh and unanchored.
4. **Act on the result** (the reviewer's comment on PR #N whose first line starts with
   `REVIEW RESULT`):
   - `APPROVED`: merge #N into `dev/phase-1` with a merge commit, delete the branch, and
     start the next milestone. Fold "carry-over notes" into the milestone they name.
   - `CHANGES REQUESTED`: fix every MUST item. Fix SHOULD items too, or reply on the PR
     explaining why not. Push, wait for green CI, then go back to rule 3.
   - `NEEDS PRODUCT OWNER`: ask the product owner the reviewer's question in Antigravity.
     Record the answer as a comment on #N starting `PRODUCT OWNER:` and in
     `docs/QUESTIONS.md`, then re-review.
5. **Never merge without APPROVED on the latest commit.** Never merge #5 or anything into the
   default branch. The product owner does that after the final review.
6. **Disagreements.** If you believe a reviewer finding is wrong, reply on the PR with your
   evidence and start a new reviewer round. The new reviewer sees the thread and decides.
   After two rounds of disagreement on the same item, treat it as `NEEDS PRODUCT OWNER`.
7. Before each new milestone branch, merge the latest `origin/claude/nice-rubin-dz8yqk` into
   `dev/phase-1`. It may contain updated docs.
8. **End of Phase 1 (after M14 merges):** write `docs/checkpoints/PHASE1_FINAL.md`. Include:
   - the list of milestone PRs
   - measured performance numbers
   - deviations and ADRs
   - known gaps
   - every SHOULD/NIT left unfixed, with reasons

   Then tell the product owner "Phase 1 ready for final review". The planning reviewer
   reviews `dev/phase-1` as a whole. Fixes from that review go in a "Final review fixes" PR,
   which needs Claude's approval before the product owner merges #5.

## REVIEWER PROMPT (give this to the Carbon reviewer; fill in N)

```
You are the code reviewer for milestone PR #N in the GitHub repo EdwinK-UG/pharmacy, an
offline-first pharmacy POS system for Uganda. You did not write this code. Review it
critically and independently.

1. Fetch the repo and read docs/REVIEW_GUIDE.md from the default branch
   (claude/nice-rubin-dz8yqk). Follow it exactly: what to read, standing product-owner
   decisions, how to review, and the required comment format.
2. Read the "Review scope" section of docs/REVIEW_PROTOCOL.md and review ONLY the changes
   it puts in scope. For a PR that already has a REVIEW RESULT comment, that means only the
   commits since the commit the last review covered, plus checking that the last review's
   MUST/SHOULD items are fixed. Use `gh api repos/EdwinK-UG/pharmacy/pulls/N` to find the
   head branch and commit. Read all earlier "REVIEW RESULT" comments and replies on the PR,
   and on the previous 2–3 milestone PRs.
   Start your comment with the line after the result: "Reviewed: <from-sha>..<to-sha>", so
   the next round knows where you stopped.
3. Post exactly one comment on PR #N. Its first line must be "REVIEW RESULT: APPROVED",
   "REVIEW RESULT: CHANGES REQUESTED" or "REVIEW RESULT: NEEDS PRODUCT OWNER". End it with
   the footer from the guide.
4. Do not push code, merge, approve via the GitHub review API, or open PRs. When the comment
   is posted, report its first line and stop.
```
