# Automated review protocol

This is how the implementing agent and the reviewer work together without the product owner
copying messages between them. GitHub comments are the only channel.

```
Implementing agent                 Tracking PR #5                Watcher (cheap model)          Reviewer (Opus, fresh session)
──────────────────                 ──────────────                ─────────────────────          ─────────────────────────────
open/update milestone PR #N
wait for CI green on #N
comment "READY FOR REVIEW: #N" ──►  (event) ───────────────────► starts a reviewer for #N ───► reviews #N, posts on #N:
                                                                                                "REVIEW RESULT: …"
wait for a new "REVIEW RESULT" on #N ◄──────────────────────────────────────────────────────────┘
APPROVED            → merge #N, start next milestone
CHANGES REQUESTED   → fix, push, wait CI green, comment "READY FOR REVIEW: #N" again on #5
NEEDS PRODUCT OWNER → stop work on #N and wait for a comment on #N starting "PRODUCT OWNER:"
```

## Rules for the implementing agent

1. **Announce readiness only on tracking PR #5**, and only after **all CI checks on the PR's
   latest commit are green**. Post exactly one line:
   `READY FOR REVIEW: #N`
   Use the same line for re-reviews after fixes.
2. **Wait for the review** with the helper below (one blocking command, no busy polling). If
   your tool times out a long command, run it again. It only counts reviews posted *after*
   you started waiting.

   ```bash
   N=4   # the milestone PR number
   before=$(gh api "repos/EdwinK-UG/pharmacy/issues/$N/comments?per_page=100" \
     --jq '[.[] | select(.body | startswith("REVIEW RESULT"))] | length')
   gh api repos/EdwinK-UG/pharmacy/issues/5/comments -f body="READY FOR REVIEW: #$N"
   while [ "$(gh api "repos/EdwinK-UG/pharmacy/issues/$N/comments?per_page=100" \
     --jq '[.[] | select(.body | startswith("REVIEW RESULT"))] | length')" -le "$before" ]; do
     sleep 180
   done
   gh api "repos/EdwinK-UG/pharmacy/issues/$N/comments?per_page=100" \
     --jq '[.[] | select(.body | startswith("REVIEW RESULT"))] | last | .body'
   ```

   If a PR has more than 100 comments, page with `&page=2` etc.
3. **Act on the result:**
   - `REVIEW RESULT: APPROVED`: merge PR #N into `dev/phase-1` with a merge commit, delete
     the branch, and start the next milestone. Fold any "carry-over notes" into the milestone
     they name.
   - `REVIEW RESULT: CHANGES REQUESTED`: fix every MUST item. Fix SHOULD items too, or explain
     in a reply why not. Push, wait for green CI, then announce again (rule 1).
   - `REVIEW RESULT: NEEDS PRODUCT OWNER`: a product decision is needed. Continue only on
     unaffected work. Wait for a comment on #N that starts with `PRODUCT OWNER:`.
4. **Never merge without an APPROVED result on the latest commit.** Never merge #5 or
   anything into the default branch.
5. Before each new milestone branch, merge the latest `origin/claude/nice-rubin-dz8yqk` into
   `dev/phase-1`. It may contain updated docs, and it is the base of #5.

## Rules for the reviewer

See `docs/REVIEW_GUIDE.md`.

## Rules for the watcher

The watcher is subscribed to #5 only. On a comment `READY FOR REVIEW: #N`, it starts one
reviewer session for PR #N at its current head commit. It skips the request if a reviewer was
already started for that same commit. It ignores every other event, writes nothing to GitHub,
and changes no code.
