# ADR-0045: One repair attempt for invented page citations (AIC-OUT-03)

- **Status:** Accepted · **Date:** 2026-12-02 · **Owner decision:** 2026-12-02, on finding 3.1 of
  the Phase 1 exit review (`docs/reviews/PHASE-1-EXIT.md`) · **Amends:** 15-ai-security-controls
  §5 (AIC-OUT-03 "BLOCK"), ADR-0041 (website analyst)

## Context
In the Phase 1 live run, `website.extract` on buttondown.com cited a page id that was never sent.
AIC-OUT-03 returned BLOCK twice in a row. `AnalysisRunner` retries only transient failures, so a
real customer would have seen "analysis failed" and the manual fallback, after paying for the
extraction. Everything else in the answer was usable.

Schema failures already get one repair call (AIC-OUT-01, 05 §8). 05 §2 also lists "semantic
validators → a single repair attempt" for the `OutputValidator`, but 15 §5 said BLOCK for
AIC-OUT-03 with no repair.

## Decision
1. **A prompt module may declare `outputRepair(vars, output, blocked)`.** It returns a correction
   note, or null when the blocks cannot be repaired. Modules that don't declare it keep the old
   behaviour.
2. **`website.extract` repairs only invented page ids.** It returns a note only when AIC-OUT-03 is
   the *sole* BLOCK. The note:
   - names the bad ids (at most 4 characters each, by the output schema, with non-word characters
     replaced);
   - lists the valid ids;
   - says to fix the citation, or remove an item that no listed page supports.
3. **The pipeline asks once more.**
   - The new request carries the same blocks as the first, then the previous answer as an
     `<untrusted_content source="model-output">` block (sanitized and capped), then the note as the
     last instruction.
   - **Every** OUT check runs again on the new answer: echo, references, grounding.
   - A second BLOCK stays a BLOCK (`CHECK_BLOCKED`, `OUTPUT_REJECTED`). There is never a second
     repair.
   - If the repair call itself fails, its status is recorded: a timeout or provider error stays
     retryable by the caller, and invalid output or a refusal is final.
4. **Audit.** The run records `AIC-OUT-REPAIR` (WARN) with the first round's blocked check ids and
   details. Only the final answer's checks are recorded, and one `ai_runs` row covers both calls,
   with usage, cost, latency and attempts summed.
5. **No other check is repairable.** An echo of injected text (AIC-OUT-12) or any future
   safety-critical check is never repaired, alone or alongside AIC-OUT-03.
6. **No prompt version bump.** The system prompt and the first request are unchanged. The fake
   eval gives identical results and tokens before and after (17/20; the fake extractor is a
   heuristic).

## Alternatives considered
- **Keep BLOCK.** Safe, but a single bad id throws away an otherwise good profile. Rejected by the
  owner.
- **Drop invalid citations and keep the item.** Cheaper, but a fabricated citation can hide an
  ungrounded claim, and the item would lose its source. Rejected.

## Consequences
- A blocked extraction costs up to twice as much. The extra cost is about US$0.06 per affected
  site, within the credit price of an analysis (billed by caller).
- `icp.generate` (offering ids) can opt in later with the same hook. It is not enabled now.
