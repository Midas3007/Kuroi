# Findings, 22 December 2026

Everything here was measured on Monad mainnet with the read-only tools in `bot/`. Dollar figures use MON at
about $0.0078.

## 1. The Kuru/v4 route is real but tiny

| Measured | Result |
| - | - |
| All Kuru/v4 arbitrage by every bot, 24 h | 573 trades, **about $14** before gas |
| All one-transaction arbitrage on every Monad exchange, 24 h | 10,192 trades, **$51** before gas, $15 in winners' fees |
| Trades worth over $0.50 on the Kuru/v4 route, 24 h | 6 |
| Gaps visible at the end of a block, 5.6 h of blocks sampled across 7 days | 140, most gone in the next block |
| If we won every one of those | about $41 a day, but one $6 gap is 62% of it |
| If we won 1 in 10, paying no tip | about $4 a day |
| If we won 1 in 10, paying a 10% tip | $0: every try costs more than it returns |

The largest gaps went to bots that tipped 50-65% of the profit.

**Update, 25 December: most of these gaps are auctioned off.** Validators that run FastLane sell the first place in their blocks. In
that auction the winner pays inside its transaction, so its gas price looks tiny and the table above misses what it gave away. We
looked at every Kuru/v4 arbitrage over 2 cents in 700,000 blocks (about 2.4 days): 86 trades, $26.

| Where it was won | Trades | Gaps | What the winner gave up |
| - | - | - | - |
| Through FastLane | 45 | $21.46 | usually 91-108% of the gap when it was over 10 cents |
| A normal transaction in a block without the auction | 34 | $4.26 | 1-65% |
| A normal transaction in a block with it | 7 | $0.43 | |

81 of the 86 were open for at least a block, so seeing them was never the problem. A normal transaction only has a chance in the second
group, and nobody can tell from outside which kind of block comes next. Replayed on the 84 that were visible a block earlier, **every tip
from 2% to 80% loses money**. So the bot now starts from these win rates and mostly bids no tip at all, at a twentieth of a cent a try.

**Against your own test** ("go ahead only if gaps are still profitable after paying full price for the races we
would lose"), this route does not pass on one week of samples. The week-long watch can confirm or overturn that.

What these numbers miss: the gap replay sees only the state at the end of each block, and rival trades are counted
only when both sides happen in one transaction. A crash day would look very different from this week.

## 2. Liquidations are far bigger

| Last 30 days | Count | Liquidators' bonus | Winners' gas and tips |
| - | - | - | - |
| Aave v3 | 372 | **$13,760** | $53 |
| Morpho Blue | 279 | $1,820 | $6 |

That is about $500 a day against $14, with 29 Aave liquidations over $100 making up 80% of the Aave total. It is
lumpy: two days brought in $8,200 of it. FastLane bids are not in the last column: of the 139 worth over $5, 17 were won that way
($2,617 of $15,434), for $1,662 in bids. The rest were normal transactions. The bonus is valued at Aave's oracle price, before the cost of selling the
collateral. Euler and Curvance were not measured.

Selling costs less than feared. The bot's planner was run on the block before six real liquidations worth $2,459
together, and kept $2,234 (91%) after selling the collateral and repaying. Selling through two pools at once helps on
the big ones: $510 against $430 for the best single pool on the $602 case.

The race is about speed, not tips. Of the 73 Aave liquidations worth $20 or more:

| Taken | Count | Bonus |
| - | - | - |
| In the same block the loan became unsafe | 59 | $9,884 |
| One block later | 13 | $2,963 |
| Later than that | 1 | $245 |

All 59 same-block ones landed after a Chainlink price update in that block, 42 of them within three places of it and
27 at the update's own gas price.

**How the winners do it: they keep trying.** An earlier version of this page guessed they had a private view of pending
transactions. The chain shows something simpler. In all 14 of the largest same-block wins, the winning contract had failed tries in
the 16 blocks before. For ten of them we counted every try in the last minute: 15 to 715 each, about $9 in all, for $6,687 of bonus. A
failed try costs about a fifth of a cent. None of the 59 paid more than the price update did, because that would have put
them in front of it.

**Waiting until a loan is unsafe is mostly too late.** The bot needs about half a second from seeing an unsafe loan to a checked
transaction, which is one to three blocks. So the "one block later" group, about $100 a day in total, is an upper limit that we
would share with faster bots, not an estimate of income.

**So Kuroi now tries early too, but only when the odds are good.** Two things make that possible:

- Updates come on a beat: about every 33 blocks (10 s) for ETH and BTC and every 100 (30 s) for MON, with skipped beats when little
  has changed and extra ones when the price runs.
- The next answer can be seen coming on exchanges. Prices on Monad are no use for this. In a crash Kuru's MON book empties
  and Uniswap falls 1% behind, just when it matters.

**The order inside a block, 26 December.** A try only wins if it lands right behind the price update, and that follows rules we could
check: the highest gas price goes first, and at the same price the highest gas *limit*. None of 1,229 pairs broke this. (Transactions
through FastLane sit above it all, see below.)

- An update pays the base fee it last saw plus exactly 2 gwei, with a gas limit of 500,000. If it gets stuck, it is resent for exactly
  1.2 times that. This explains all but 4 of 398 updates in busy blocks. One feed, `0xf8196f`, does neither and is left out.
- The base fee follows a public formula, so the bot works out the next one from the block it just saw.
- So a try has to pay *the same* price with a lower gas limit. More lands in front of the update and fails, less lands behind rivals.
- In a crash the price of the next update is one of several. The bot sends a small ladder of tries at the likeliest ones, highest
  first. An empty transaction with a gas limit of 499,999 goes ahead of them, so that they cannot run before their turn.

We replayed the minutes before each of the 59 through the same code (`pnpm backtest`), showing it only what was known at the time. This
now includes random delays, transactions stuck behind each other, Monad's 10 MON reserve and the real place in the block:

| Daily budget for tries | In the race | First in line | Bonus | Cost of the tries |
| - | - | - | - | - |
| One try at a time, as before | | 0.1 of 59 | $6 | about $4 |
| $1 (default) | 11.7 of 59 | 2.1 | $171 | $6.02 |
| $2 | 12.2 of 59 | 2.1 | $171 | $8.23 |
| $5 | 14.0 of 59 | 3.2 | $585 | $11.65 |

An earlier version of this page had $3,700 for $1 a day. That counted being in the right block as enough, and it is not.

Read these with care:

- They are averages of 20 runs. A few large loans make most of the money, so a real month can easily bring nothing.
- The cost covers only the 2.5 minutes before liquidations that did happen. Tries for loans that recover cost extra.
- The size of the ladder and how picky to be were tuned on these same 59, and rivals adapt.
- They fell on 10 of 29 days, and 86% of the money on two of them. Most days will bring nothing.
- Several wallets sending side by side would do better ($5 a day: about $1,000 with two). That is not built.

Watch mode makes the tries on paper and logs who took each loan. How often we would win can only be learned with real tries.

**Loans that stay open: FastLane's auction, 26 December.** Validators that run FastLane sell the top of their blocks. A bid is an ordinary
transaction to its contract, which calls ours. Ours does the trade, sells part of the profit for MON, pays the bid and keeps the rest,
or everything is undone. A losing bid costs only its gas, about a tenth of a cent.

Of the 14 loans worth over $5 that stayed open for at least a block ($3,208), 13 could be read. Six went to ordinary transactions,
which any bid beats. The other seven went through FastLane, for 16%, 73%, 74%, 89%, 93%, 95% and 133% of the bonus. The one for 16% was worth $1,141.

| Bid, as part of the bonus | Ahead of | Left for us |
| - | - | - |
| 5% | 6 of 13 | $652 |
| 20% | 7 of 13 | $1,462 |
| 50% | 7 of 13 | $914 |
| 80% | 9 of 13 | $422 |

So the bot starts at a fifth and learns from its own results. This is the most that bid could have kept, for a bot that is always in time.
We assume half of that. Without the one $1,141 loan the 20% row is $549.

For price gaps it is far smaller. A bid of 40% would have been ahead in 17 of 48 blocks with the auction, for about $0.28 a day. The
bot bids there too, because the code is the same and a losing bid is so cheap.

## 3. Signed quotes look thin so far

In a few minutes of asking KyberSwap for prices on WETH, cbBTC and MON ($300 and $2,000, both directions) and comparing
them with Kuru and v4, the best round trip was still 13 bps short of breaking even. That is a very small sample. The
bot now records every comparison, so the live log will settle it.

KyberSwap's quotes cannot use v4 pools here: v4 can be entered once per transaction and our contract is already
inside it. 1inch and 0x need API keys and are not connected.

**Two more places checked on 25 December 2026, neither added:**

- **1inch.** Its router is on Monad and the contract could use it, but the free plan takes 0.30% of each swap, and the best edge
  in the bot's KyberSwap logs that afternoon was 0.04%. In samples of about 4 hours of blocks, 3 transactions filled a 1inch order.
- **Crystal**, an order book quoted almost only by one market maker. Of our seven pairs it only has MON. Over 200,000 blocks (17
  hours), 68 gaps against v4 were worth more than gas, $4.27 in all. Kuru offered $2.13 of that in the same blocks, so Crystal
  adds $2.14, for someone who wins every one. Most were gone within a block. No gap against Kuru was found after 216 Kuru trades.

**How fast a bid has to be (measured from the host on 26 December 2026).** The bot sent itself 78 empty transactions, at set times
after a block arrived. One that lands in the next block competes for the gap; one block later the gap is usually gone.

| Left this long after the block | Landed in the next block |
|---|---|
| 0 to 120 ms, to all nodes at once | 33 of 36 |
| 160 ms | 4 of 6 |
| 200 ms | 2 of 6 |

Through one node only, at 0 ms: rpc2, rpc3 and Monad's own node 6 of 6 each, rpc 5 of 6, rpc1 3 of 6. Six tries each is a small sample.

- The bot's first bid, for a $0.43 gap, came a block late. About 20 rival bids were in the block before it. Its second, for
  $9.82, was in time and lost: rivals bid up to 1,460 MON where the whole gap was worth about 1,130 to us.
- The nodes drop a quiet web connection, and a question over the block feed's open one takes 8-25 ms from the host against 28-55
  ms. Prices are now read over it first, and every transaction goes out over all five as well as over the web.
- The bot used to run each trade once more before sending. Now it keeps a gas list for each pair and direction, renewed about
  every 5 minutes, and sends at once. The trade is then checked on the same block, and if it was not real that gap rests.
- A list comes from a trade that would lose money, which stops early: 296,000 gas against 676,000 for the winning one on
  a real $6 gap. So 700,000 is added, for about $0.0006.
- Monad's own feed (`monadNewHeads`) is no faster than the ordinary one: 1 ms at the median over 114 blocks.
- Larger trades would not have helped. Without the $2,000 limit the $9.82 gap was worth $10.10, and five others the same as with it.

## 4. What changed from the original plan

- **Kuru was redeployed around 15 October 2026.** `placeAndExecuteMarketBuy(..., isMargin, isFillOrKill)` from the build
  spec is gone. Trades now settle from a balance inside Kuru's AccountCore, so the contract deposits, swaps and
  withdraws. Kuru can limit withdrawals, so the bot takes profit out every day.
- **No capital is needed.** Uniswap v4 lends the money for free within the transaction.
- **Gas use cannot be learned from receipts.** Monad charges the gas *limit* and reports that as gas used. The bot
  learns limits by estimating, then simulates the exact transaction with that exact limit.
- **An account can spend at most 10 MON on gas within three blocks**, not counting its first transaction. The bot tracks this,
  and cuts a liquidation's bid to what is left rather than skip it.
- **Any profit beats a revert.** A failed trade costs as much as a won one, so the contract's minimum is one unit
  of USDC and the bot decides beforehand whether a try is worth it.
- **Seven pairs overlap**, not just MON: WETH, cbBTC, MON, NVDAx, TSLAx, SPYx and ANTx. The stock tokens need wrapping
  for v4, which the contract handles.

- **Written in TypeScript.** One planning document preferred Rust or TypeScript and the other wanted to decide after a
  watch run. We measured it: the bot's own work takes 0.65 ms per block (1.64 ms at worst in a hundred), while one question to a node takes
  about 81 ms. Rust would save about half a millisecond out of 480.

## 5. The two reference repositories

**ArbHunter** (read at commit 150b11f) is for Base, with v2/v3 pools only and nothing for Kuru, v4 or Monad. It has no
licence, so no code was copied. Ideas used, written from scratch: trading off by default behind several settings that must
agree, stopping after losses in a row, a loss cap, state that survives a restart, and replaying history before
going live. Weaknesses avoided: its hot trading key also owns the contract, its live feed does not reconnect, and
its nonce is a plain counter.

**SwitchHitter** could not be opened: it is private, deleted or the link is misspelled.

## 6. What is built and what is not

Built: Kuru/v4 arbitrage, signed-quote arbitrage through KyberSwap, and Aave v3 and Morpho Blue liquidations, in one
contract and one bot, with bids in FastLane's auction for all three. Tested against real Monad state on local forks:

- the full live path on a real $6.03 gap: the bot deploys its contract, trades, books the profit and sends it home;
- eight real past liquidations, on both lenders, selling through v4, v3, Curve and Kuru;
- a stolen executor key with a hostile router, market or pool cannot take profit held in the contract;
- bids through FastLane's real contract, for a loan and two gaps, won and lost.

The bot has been live since 25 December 2026.

Limits worth knowing:

- Early tries cover Aave only. On Morpho the bot still waits until a loan is unsafe.
- Some Morpho price feeds announce a change in ways the bot does not recognise, so it also reads all close loans every 11
  blocks (3 s).
- In a crash the bot watches the 200 largest loans near their line and leaves the rest.
- Some collateral cannot be sold on Monad at all. The bot sees those loans, values them at $0 and leaves them.
- The free nodes allow 20 requests a second each, but only 5 batches, and a list with one question counts as a batch. At 12 a second
  three of them refused 170 of 180 such lists, and none of 180 plain questions. The bot used to send lists.
- We plan with about 12 calls a second each. The bot stays well under that and reads a block's changes in about
  45 ms at the median from the host (110 ms before it moved there). A paid node would mostly buy reliability: free ones already
  deliver transactions to the next block.
- The block header flagged every price change in 700 blocks checked and every loan change in 400, so 60-75% of price
  reads could be skipped.
- Hosting: about 130 GB a month when only watching, by Railway's own meter over 15 quiet minutes, with 80 MB of memory and 3% of a
  processor. That is about $8. Live mode would have been about $12, because it asked two nodes at once. With the helpers on chain, tighter
  loan lists, and two nodes only when a price just moved, we expect about 70 GB and $5. That is an estimate from one quiet minute, not yet
  seen on a bill. Busy days cost more.
- Aave liquidations of tokens with no pool in the bot's table are skipped. Morpho ones fall back to KyberSwap.

Not built: several trading wallets. Not done: a testnet run. Kuru's testnet has
different addresses, and we have not checked for matching v4 pools, Aave or Morpho there.
