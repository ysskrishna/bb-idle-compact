# Gains audit: does warm compaction pay off?

Audit of compact-before-expiry ("warm") compaction, run on 2026-12-06 against
14 days of real use (2026-11-22 to 2026-12-06) and a small set of synthetic
test threads.

## Answers

| Question | Answer |
| --- | --- |
| Return rate | Claude Code: 4 of 18 warm compactions were followed by a message (22%); 3 of them came back after the cache would have expired (17%; with 3 of 18 the 95% interval is roughly 6% to 39%). Codex: 0 of 2 warm and 0 of 2 manual. |
| Net saving per returned thread | About +$1.90 to +$4.20 per cold return at Claude Opus 5.5 prices, and -$0.57 for the one return that came back while the cache was still warm (inferred from timing; +$1.62 if it was already cold). Across all 18 Claude Code warm compactions the fleet is about +$3.90 net after paying for the 14 that nobody came back to; that figure rests on the largest return, and without it the fleet is about -$0.30. Synthetic tests on contexts just above 100K: +$0.17 and +$0.28 at Sonnet 5.5. |
| Codex dashboard | Not checked. Listed under [Follow-ups](#follow-ups). |
| Failures | 4 of 26 compaction starts failed (15%): 3 provider rate-limit rejections and 1 compaction that did not shrink the context. All were transient. Separately, 9 warm timers fired for threads that had been deleted (HTTP 404). |
| Recommendation | Keep warm compaction on, provisionally: the sample is small. Raise the Claude Code threshold to 30% (`claudeThreshold: 30`, the default since [#21](https://github.com/ysskrishna/bb-idle-compact/issues/21)); keep everything else at its default. See [Recommendation](#5-recommendation). |

## Data and method

- **Real entries** are the plugin's own compaction log, read with
  `sqlite3 -readonly` from `plugin_kv`, cross-checked against BB's thread
  event store (also read-only) and the plugin log. They cover 22 entries:
  18 Claude Code warm, 2 Codex warm, 2 Codex manual. The query is in
  [Appendix B](#appendix-b-queries). Every test thread created for this
  audit is excluded from them.
- **Synthetic entries** come from throwaway test threads created for this
  audit, grown past the threshold, left idle until warm compaction fired,
  then sent one short follow-up. They are labelled synthetic everywhere and
  never mixed into the real figures. See [Appendix A](#appendix-a-synthetic-test-threads).
- A thread "returned" when a user message arrived after the compaction. Every
  real thread that did not return had zero turns after its compaction.

## 1. Return rate

| Provider and kind | Compactions | Returned | Rate | Returned after the cache expired |
| --- | ---: | ---: | ---: | ---: |
| Claude Code, warm | 18 | 4 | 22% | 3 (17%) |
| Codex, warm | 2 | 0 | 0% | 0 |
| Codex, manual | 2 | 0 | 0% | 0 |

The 4 Claude Code returns came back 4.5 minutes, 50 minutes, 3.9 hours and
7.1 hours after compaction. Warm compaction fires 55 minutes into a 60-minute
cache lifetime, so the 4.5-minute return most likely arrived while the
original cache was still alive (inferred from timing, not measured) and, if
so, did not need the compaction.

Several of the 14 Claude Code threads that did not return were archived
afterwards, which matches the expected pattern: a lot of idle threads are
finished work.

## 2. Net saving per returned thread

### Price assumptions

Figures use [Claude Opus 5.5 pricing](https://platform.claude.com/docs/en/about-claude/pricing)
(the model most real threads ran on): $4 per million input tokens, $20 per
million output tokens. [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
multipliers on the input price:

| Item | Multiplier | Opus 5.5 $/MTok |
| --- | ---: | ---: |
| Cache read | 0.05x | 0.20 |
| Cache write, 1-hour lifetime | 2x | 8.00 |
| Cache write, 5-minute lifetime | 1.25x | 5.00 |
| Output | - | 20.00 |

Claude Code threads in BB report a 1-hour cache lifetime, so a cold re-read
of a context is billed as a 1-hour cache write (2x). Sonnet 5.5 costs half of
Opus 5.5 at every line, so every dollar figure below halves and every ratio
stays the same. Codex prices were not checked; Codex rows are in tokens only.

### Formula

For one returned thread:

```
net = avoided re-read - compaction turn - return turn on the smaller context

avoided re-read  = tokensBefore x cold price        (cache read price if the cache was still alive)
compaction turn  = tokensBefore x cache read price + summary output x output price
return turn      = tokensAfter x cold price
```

A compaction nobody returns to costs its compaction turn and saves nothing.

**The compaction turn's own usage is not observable.** BB reports zero input
and output for every compaction turn (all 18 real entries whose last usage
row is the compaction show `in=0 out=0`). The output is estimated from the
summaries Claude Code wrote: 5,247 to 22,036 characters, roughly 1.5K to 6K
tokens, plus an analysis block Claude Code drops from the transcript. The
tables use 10K output tokens per compaction and show 5K as the low case.

**The logged return usage is not first-request usage.** `returnInputTokens`
and `returnCachedInputTokens` hold the whole return turn, and
`returnCachedInputTokens` adds cache reads and cache writes together. Three of
the four real returns logged 2.7M to 3.8M cached tokens because the return
turn ran many tool calls. They cannot be priced as they are, so the return
turn is modelled as `tokensAfter` at the cold price. The one return whose
event split is still on record matches that model: 8 uncached input, 173,555
cache read, 41,008 cache write on a 46,038-token context. Measuring it
directly is tracked in [#23](https://github.com/ysskrishna/bb-idle-compact/issues/23).

Since [#23](https://github.com/ysskrishna/bb-idle-compact/issues/23), new
entries store `returnUncachedTokens`, `returnCacheReadTokens` and
`returnCacheWriteTokens` for the first request alone. BB has no per-request
usage field, so they come from the first usage report after the return, and
only when that report covers one request: Claude Code reports once per turn,
summed over its requests, so it is recorded only for a return turn without
tool calls; Codex reports each request, so its first report after the return
is recorded when it came before the first tool call finished. Otherwise the
fields stay null and the stats keep the `tokensAfter` model. The entries
above predate this and keep their old fields.

### Real entries (Claude Code, warm, returned)

| Entry | Before | After | Idle at return | Avoided | Compaction | Return turn | Net |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| R1 | 281,111 | 46,038 | 60 min (cache alive, inferred) | $0.06 | $0.26 | $0.37 | **-$0.57** |
| R2 | 321,862 | 48,844 | 8.0 h | $2.57 | $0.26 | $0.39 | **+$1.92** |
| R3 | 366,477 | 50,803 | 1.8 h | $2.93 | $0.27 | $0.41 | **+$2.25** |
| R4 | 622,107 | 56,631 | 4.8 h | $4.98 | $0.32 | $0.45 | **+$4.20** |

Idle at return counts from the last turn before compaction. The logged
return fields for these entries are in [Appendix B](#appendix-b-queries).

R1's "cache alive" is inferred from timing, not measured. It returned about
59.5 minutes after its last turn (4.5 minutes after the compaction fired at
55), just inside the 60-minute lifetime, and BB's records cannot show
whether the original context was still cached at that moment. If it was
already cold, R1 nets **+$1.62** instead of -$0.57 (avoided $2.25), and the
central fleet net below rises from +$3.90 to about +$6.09.

Across all 18 Claude Code warm compactions:

| Scenario | Returned net | Cost of the 14 not returned | Fleet net |
| --- | ---: | ---: | ---: |
| Cold re-read at 2x, 10K output (central) | +$7.80 | -$3.91 | **+$3.90** |
| Cold re-read at 2x, 5K output | +$8.20 | -$2.51 | **+$5.70** |
| Cold re-read at 1x, 10K output | +$3.37 | -$3.91 | **-$0.54** |
| Cold re-read at 1x, 5K output | +$3.77 | -$2.51 | **+$1.26** |

The 1x rows are a floor that assumes the cold re-read is billed at the plain
input price instead of the 1-hour write price. Even there, warm compaction
roughly breaks even; at the price Claude Code actually pays it is positive.

The fleet net rests on three cold returns, and most of it on one: without R4
(+$4.20) the central fleet net is about **-$0.30**. With 3 cold returns out
of 18, the 95% interval on the cold-return rate is roughly 6% to 39%
(Wilson), so the true rate could sit well below or well above break-even.

Real Codex compactions shrank contexts by 73% to 87%. None was returned to,
so none saved anything.

### Synthetic entries

Six throwaway test threads on 2026-12-05: three compaction tests (S1 to S3),
two controls (C1, C2), and a third control that never ran a turn, so it cost 0
and is left out of the results table. The controls were never warm compacted
by the plugin: they sat below the 100K floor when they went idle. They were
not untouched, though. Claude Code's own auto-compaction ran on them while
they were grown, which is why they ended near 40K. Only two Claude Code
compaction tests (S2, S3) completed; the other Claude Code threads stayed
under the floor. The other five were each grown, left idle, and then sent one
short follow-up. All three compactions were warm and fired on schedule: 25
minutes after the last turn for Codex, 55 minutes for Claude Code. The Claude
Code test threads ran Claude Sonnet 5.5 on a 200K window, so the dollar
figures use Sonnet 5.5 prices ($2 input, $10 output, $0.10 cache read, $4
one-hour cache write per million tokens). At Opus 5.5 prices they double.

| Entry | Provider | Before | After | Idle at return | Return turn usage | Avoided | Compaction | Return turn | Net |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| S1 | Codex | 135,701 | 30,650 | 30 min | 28,677 input, 0 cached | - | - | - | 28,677 tokens read instead of about 135,701 |
| S2 | Claude Code | 112,428 | 33,376 | 66 min | 43,098 cache write | $0.45 | $0.11 | $0.17 | **+$0.17** |
| S3 | Claude Code | 121,868 | 33,678 | 86 min | 18,604 cache read, 24,460 cache write | $0.49 | $0.11 | $0.10 | **+$0.28** |
| C1 | Claude Code, control | not compacted, about 40.5K | - | 66 min | 16,775 cache read, 30,368 cache write | - | - | - | - |
| C2 | Claude Code, control | not compacted, about 40.1K | - | 66 min | 16,775 cache read, 31,086 cache write | - | - | - | - |

Compaction cost uses the same 10K-token output estimate as the real entries;
at 5K the nets are +$0.22 and +$0.33. Both returned Claude Code threads saved
money even at these small sizes, just above the 100K floor.

What the test threads add to the real data:

- **The return turn is priced from measured usage here.** Each follow-up was
  one short request, so the logged return fields are first-request usage and
  can be priced directly. S2 measured $0.17 and S3 $0.10 against $0.13 for
  the `tokensAfter` model used on the real entries, so that model is in the
  right range.
- **A cold return re-reads more than the context, minus a shared prefix.**
  Every return read 7K to 10K tokens more than the context size, and about
  17K to 19K tokens of shared prefix (system prompt and tools) were still
  cached from other threads on 3 of 4 cold returns (C1, C2, S3). The same
  applies to the re-read that compaction avoids, so the two effects cancel in
  the net and the real-entry figures stand.
- **The compaction turn's usage is still not reported.** None of the three
  compactions produced a usage row, the same as in the real data.
- **Codex:** S1's return read 28,677 uncached tokens instead of the 135,701
  it had before compaction. Whether the original Codex cache would still have
  been alive 30 minutes after the last turn is not known without the
  dashboard check, so S1 is reported in tokens only.

An earlier set of test threads was abandoned before any follow-up was sent.
It produced one Codex warm compaction (132,504 to 94,375 tokens, 29%) that was
never returned to, and two warm compaction failures at about 388K tokens that
failed within 3 seconds, the same signature as the rate-limit failures above.
They are excluded from both the real and the synthetic figures.

### Break-even return rate

The return rate at which a warm compaction pays for itself, for a context that
compacts to about 50K, at the 2x cold price:

| Context before | 5K output | 10K output |
| ---: | ---: | ---: |
| 150K | 16% | 29% |
| 200K | 12% | 20% |
| 300K | 8% | 13% |
| 500K | 6% | 8% |

The observed cold-return rate is 17%, but it rests on 3 cold returns out of
18 and its 95% interval is roughly 6% to 39%. Contexts of 300K and above
clear the point estimate (13% at 10K output) but not the bottom of the
interval; contexts around 200K sit at break-even on the point estimate.

## 3. Codex dashboard check

Not checked. The Codex usage dashboard would confirm whether Codex prompt
caching behaves like the 30-minute lifetime the plugin assumes, and what a
cached Codex token costs. Listed under [Follow-ups](#follow-ups).

## 4. Failures

From the plugin log over the same 14 days:

| Failure | Count | Cause | Impact |
| --- | ---: | --- | --- |
| `compaction of <thread> failed` | 3 | The provider rejected the request on its five-hour rate limit; each failed within 3 seconds. All 3 were warm compactions. | No tokens spent. Two of the threads compacted successfully on a later attempt. In one case BB's own "Please continue." retry finished the compaction later, but the plugin did not log it. |
| `ended without a smaller context` | 1 | The compaction turn ended without shrinking the context. | It compacted successfully an hour later. |
| `warm compaction of <thread> failed: HTTP 404 Thread not found` | 9 | A warm timer fired for a thread that had been deleted while idle. | None; log noise. |

So 4 of 26 compaction starts failed (15%), all transient. The plugin also
skipped 7 warm compactions on purpose because the thread was filed in
Thread Inbox; those are not failures.

## 5. Recommendation

Keep warm compaction on, as a provisional verdict. In the central case it pays
for itself on Claude Code (+$3.90 over 18 compactions), and each cold return
saves several times the cost of a compaction nobody comes back to. The margin
is thin, though: it rests on 3 cold returns (17%, 95% interval roughly 6% to
39%), and without the largest one (R4) the fleet net is about -$0.30. Revisit
it once return usage is measured
([#23](https://github.com/ysskrishna/bb-idle-compact/issues/23)) and more
returns are on record.

### Warm versus compacting on return only

With `warmIdle` off and `coldReturn` on, the plugin compacts only when the
user comes back after the cache expired: it holds the message, compacts, then
sends it. For a return after the cache expired, both approaches leave the
thread on the small context, so the return turn and every later turn cost the
same. The difference is the compaction turn: warm reads the context from
cache, compacting on return re-reads it cold. Warm also pays for compactions
nobody returns to, which compacting on return never runs.

A return while the cache is still alive is different. Compacting on return
does not compact it, so the thread stays on its full context and reads it
from cache. That is R1's case if its cache was alive (inferred): it would
have stayed at 281K instead of dropping to 46K. The table counts costs up to
and including the return turn, so it does not price R1's later turns on the
larger context.

| Entry or group | Warm minus compacting on return only |
| --- | ---: |
| R1 (cache alive, inferred; no compaction on return) | -$0.57 |
| R2 | +$2.51 |
| R3 | +$2.86 |
| R4 | +$4.85 |
| 14 not returned | -$3.91 |
| **All 18, central** | **+$5.74** |

Per cold return, warm saves the context size times the gap between the cold
price and the cache read price. At the 1x floor the total falls to about
+$0.69, and without R4 the central total is about +$0.89. Warm comes out
ahead of compacting on return only in every case shown, but by little once
R4 or the 2x price is taken away. Keeping both on is still right: compacting
on return catches the threads warm skipped.

Concrete settings:

```json
{
  "warmIdle": true,
  "coldReturn": true,
  "threshold": 20,
  "claudeThreshold": 30,
  "codexThreshold": 0,
  "codexTtlMinutes": 0,
  "idleMarginMinutes": 5
}
```

- **`claudeThreshold: 30`** (from 0, which inherits 20%). On a 1M-token window
  this moves the bar from 200K to 300K, where break-even drops from about 20%
  to about 13%, under the observed 17% cold-return rate, though inside its 6%
  to 39% interval. In the real data it would have skipped 5 compactions of
  165K to 272K that nobody came back to (about $1.20 at Opus 5.5) and the one
  281K return that came back while the cache was alive (inferred; -$0.57), and
  kept all three cold returns. On 200K windows the 100K floor still applies,
  so nothing changes there.
- **`threshold: 20` and `codexThreshold: 0`** stay. Codex has no returns yet,
  which is too little to raise or lower it on; decide after the dashboard
  check.
- **`idleMarginMinutes: 5`** stays. A wider margin makes early returns like
  R1 more likely; a narrower one risks missing the expiry.
- **`coldReturn: true`** stays. No compactions on return happened in the
  window, so there is no data against it.

Four returns is a small sample. `claudeThreshold: 30` is the default since
[#21](https://github.com/ysskrishna/bb-idle-compact/issues/21); it will be
revisited once return usage is logged for the first request with cache reads
and writes kept separate
([#23](https://github.com/ysskrishna/bb-idle-compact/issues/23)) and more
data exists.

## Follow-ups

- Check the Codex usage dashboard: cache lifetime and cached-token price
  ([#22](https://github.com/ysskrishna/bb-idle-compact/issues/22)).
- Log return usage for the first request only, with cache reads and cache
  writes kept separate, so the saving can be measured instead of modelled
  ([#23](https://github.com/ysskrishna/bb-idle-compact/issues/23)).
- Do not start a warm compaction while the provider is rate limited, and log a
  compaction that BB's own retry finishes ([#24](https://github.com/ysskrishna/bb-idle-compact/issues/24)).
- Cancel warm timers for deleted threads so they stop logging HTTP 404s
  ([#25](https://github.com/ysskrishna/bb-idle-compact/issues/25)).
- Raise the default Claude Code threshold to 30% ([#21](https://github.com/ysskrishna/bb-idle-compact/issues/21)): done; revisit with the data from #23.

## Appendix A: synthetic test threads

Plugin log entries for the compaction tests, read with the query in
[Appendix B](#appendix-b-queries) (thread ids replaced by entry labels,
timestamps in UTC):

```
S1 codex  warm before=135701 after=30650 at=2026-12-05T20:38:17Z returnedAt=2026-12-05T20:43:31Z returnInputTokens=28677 returnCachedInputTokens=0
S2 claude warm before=112428 after=33376 at=2026-12-05T21:09:26Z returnedAt=2026-12-05T21:20:31Z returnInputTokens=2     returnCachedInputTokens=43098
S3 claude warm before=121868 after=33678 at=2026-12-05T21:14:01Z returnedAt=2026-12-05T21:44:23Z returnInputTokens=2     returnCachedInputTokens=43064
```

Matching plugin log lines (the plugin logs the start of a compaction, not its
end):

```
2026-12-05T20:38:08Z info compacting S1 (warm, 135701 tokens)
2026-12-05T21:09:07Z info compacting S2 (warm, 112428 tokens)
2026-12-05T21:13:43Z info compacting S3 (warm, 121868 tokens)
```

### Cost of the test threads

Reported usage, summed across each thread's session resets:

| Thread | Input | Cache read | Cache write | Output | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| S1 (Codex) | 1,174,472 (1,010,103 of them cached) | - | - | 954 | 1,175,426 |
| S2 | 12 | 279,537 | 138,749 | 1,080 | 419,378 |
| S3 | 20 | 508,951 | 271,669 | 1,740 | 782,380 |
| C1 | 24 | 428,501 | 388,075 | 4,496 | 821,096 |
| C2 | 52 | 1,346,095 | 682,521 | 6,596 | 2,035,264 |
| Third control (never ran) | 0 | 0 | 0 | 0 | 0 |
| **All** | | | | | **5,233,544** |

The four Claude Code threads that ran a turn (S2, S3, C1, C2) come to about
**$6.32 at Sonnet 5.5 prices** ($0.26 cache read, $5.92 cache write, $0.14
output). The Codex thread used 1.18M tokens and is not priced. These totals
leave out the 13 Claude Code automatic compactions while the threads were
grown and the 3 warm compactions, because BB reports no usage for compaction
turns. The earlier, abandoned set of test threads reported a further 278,980
tokens; it reported usage for only a few turns, so its real cost was higher
and cannot be recovered from BB's records.

## Appendix B: queries

The plugin log, read-only:

```sh
sqlite3 -readonly ~/.bb/bb.db \
  "select value from plugin_kv where plugin_id='bb-idle-compact' and key='log';"
```

Real entries that logged a return (thread ids replaced by entry labels):

```
R1 claude warm before=281111 after=46038 returnInputTokens=8  returnCachedInputTokens=214563
R2 claude warm before=321862 after=48844 returnInputTokens=76 returnCachedInputTokens=2715409
R3 claude warm before=366477 after=50803 returnInputTokens=80 returnCachedInputTokens=3380284
R4 claude warm before=622107 after=56631 returnInputTokens=76 returnCachedInputTokens=3751453
```

Per-turn usage, read-only, from BB's event store:

```sh
sqlite3 -readonly ~/.bb/bb.db \
  "select created_at, type, data from events
   where thread_id = '<thread>'
     and type in ('thread/tokenUsage/updated', 'thread/compacted', 'turn/completed')
   order by sequence;"
```
