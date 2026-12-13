---- MODULE Pipeline ----
\* The per-wallet lifecycle of the screening pipeline: discovery, history
\* fetch, classification. One wallet is modeled; the store keeps it honest by
\* making every stage idempotent, so an interrupted fetch resumes from the
\* persisted cursor and re-running a stage is a no-op.

EXTENDS Naturals

CONSTANTS
  Threshold,  \* minimum persisted trades before a human/bot verdict is allowed
  MaxTrades,  \* upper bound on how many trades one fetch can walk
  MaxRank     \* upper bound on the dense volume rank assigned at discovery

VARIABLES
  stage,      \* "candidate" | "fetching" | "fetched" | "classified"
  trades,     \* trades persisted for this wallet so far (only grows)
  cursor,     \* resume point: how many trades' pages have been persisted
  evidence,   \* 0 or 1: whether the verdict carries at least one evidence item
  verdict,    \* "none" | "human" | "bot" | "insufficient"
  rank,       \* dense rank by volume inside one network, fixed at discovery
  failed,     \* TRUE while the last fetch attempt failed and awaits a retry
  tradesPrev  \* persisted count before the last step, to prove monotonicity

vars == <<stage, trades, cursor, evidence, verdict, rank, failed, tradesPrev>>

Stages == {"candidate", "fetching", "fetched", "classified"}
Verdicts == {"none", "human", "bot", "insufficient"}

TypeOK ==
  /\ stage \in Stages
  /\ trades \in 0 .. MaxTrades
  /\ cursor \in 0 .. MaxTrades
  /\ evidence \in 0 .. 1
  /\ verdict \in Verdicts
  /\ rank \in 1 .. MaxRank
  /\ failed \in BOOLEAN
  /\ tradesPrev \in 0 .. MaxTrades

Init ==
  /\ stage = "candidate"
  /\ trades = 0
  /\ cursor = 0
  /\ evidence = 0
  /\ verdict = "none"
  /\ rank \in 1 .. MaxRank
  /\ failed = FALSE
  /\ tradesPrev = 0

\* Discovery found the wallet; screening begins. It carries a rank but no
\* verdict and no evidence yet.
StartFetch ==
  /\ stage = "candidate"
  /\ stage' = "fetching"
  /\ failed' = FALSE
  /\ tradesPrev' = trades
  /\ UNCHANGED <<trades, cursor, evidence, verdict, rank>>

\* One page is persisted, then the cursor advances past it. A page is a single
\* trade in this model; the order (persist, then advance) is what the rule
\* CursorNotPastPersisted checks.
FetchPage ==
  /\ stage = "fetching"
  /\ failed = FALSE
  /\ cursor < MaxTrades
  /\ trades' = trades + 1
  /\ cursor' = cursor + 1
  /\ stage' = "fetching"
  /\ failed' = FALSE
  /\ tradesPrev' = trades
  /\ UNCHANGED <<evidence, verdict, rank>>

\* The fetch is interrupted (rate limit or crash). Nothing is persisted, so
\* the cursor stays consistent with the trades already stored.
FailFetch ==
  /\ stage = "fetching"
  /\ failed = FALSE
  /\ failed' = TRUE
  /\ stage' = "fetching"
  /\ tradesPrev' = trades
  /\ UNCHANGED <<trades, cursor, evidence, verdict, rank>>

\* Resume from the stored cursor. Nothing is re-fetched and nothing already
\* persisted is dropped, so trades is unchanged.
ResumeFetch ==
  /\ stage = "fetching"
  /\ failed = TRUE
  /\ failed' = FALSE
  /\ stage' = "fetching"
  /\ tradesPrev' = trades
  /\ UNCHANGED <<trades, cursor, evidence, verdict, rank>>

\* The source runs out of pages, so the history fetch is complete. This may
\* happen after any number of pages, so a wallet can finish with too few
\* trades to classify.
FinishFetch ==
  /\ stage = "fetching"
  /\ failed = FALSE
  /\ stage' = "fetched"
  /\ failed' = FALSE
  /\ tradesPrev' = trades
  /\ UNCHANGED <<trades, cursor, evidence, verdict, rank>>

\* Read the persisted trades and produce a verdict with evidence. A wallet
\* below the threshold is honestly "insufficient"; a wallet at or above it is
\* human or bot. Every verdict, including insufficient, carries evidence.
Classify ==
  /\ stage = "fetched"
  /\ stage' = "classified"
  /\ evidence' = 1
  /\ \/ trades >= Threshold /\ verdict' \in {"human", "bot"}
     \/ trades < Threshold /\ verdict' = "insufficient"
  /\ tradesPrev' = trades
  /\ UNCHANGED <<trades, cursor, rank, failed>>

\* The terminal state changes nothing; it keeps NoDeadlock from firing on a
\* correct end.
Done ==
  /\ stage = "classified"
  /\ UNCHANGED vars

Next ==
  \/ StartFetch
  \/ FetchPage
  \/ FailFetch
  \/ ResumeFetch
  \/ FinishFetch
  \/ Classify
  \/ Done

Spec == Init /\ [][Next]_vars

\* ------------------------------------------------------------------ rules

\* A wallet is never classified before its history fetch completed: a verdict
\* exists exactly when the stage is "classified".
ClassifyAfterFetch ==
  (verdict # "none") <=> (stage = "classified")

\* A verdict without evidence is not representable: every non-none verdict has
\* at least one evidence item.
VerdictHasEvidence ==
  (verdict # "none") => (evidence = 1)

\* The persisted trade count never decreases.
TradesNeverDecrease ==
  trades >= tradesPrev

\* The cursor never advances past data that was not persisted: the resume
\* point can never run ahead of the stored trades.
CursorNotPastPersisted ==
  cursor <= trades

\* A wallet with fewer trades than the threshold is never given a human or bot
\* verdict, only the insufficient one.
BelowThresholdInsufficient ==
  (verdict \in {"human", "bot"}) => (trades >= Threshold)

\* A failed fetch leaves the wallet resumable: it stays in "fetching", from
\* which ResumeFetch can pick up at the stored cursor without losing trades.
FailedFetchResumable ==
  failed => (stage = "fetching")

====
