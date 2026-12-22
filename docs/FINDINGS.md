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
lumpy: two days brought in $8,200 of it. The bonus is valued at Aave's oracle price, before the cost of selling the
collateral, which can be large during a crash. Euler and Curvance were not measured.

The race is about speed, not tips. Of the 73 Aave liquidations worth $20 or more:

| Taken | Count | Bonus |
| - | - | - |
| In the same block the loan became unsafe | 59 | $9,884 |
| One block later | 13 | $2,963 |
| Later than that | 1 | $245 |

All 59 same-block ones landed after a Chainlink price update in that block, 42 of them within three places of it and
27 at the update's own gas price. That pattern suggests the winners saw the update before it was in a block. Ordinary
Monad nodes do not show pending transactions, so they probably have a private source. That is an inference, not
something we saw directly.

- **Without such a source** we can compete only for the "one block later" group: about $100 a day in total, shared with
  whoever wins it now.
- **With one**, the $9,884 group opens up too. Whether anyone sells that access is the question to answer first.

## 3. What changed from the original plan

- **Kuru was redeployed around 15 October 2026.** `placeAndExecuteMarketBuy(..., isMargin, isFillOrKill)` from the build
  spec is gone. Trades now settle from a balance inside Kuru's AccountCore, so the contract deposits, swaps and
  withdraws. Kuru can limit withdrawals; the owner should collect profit regularly.
- **No capital is needed.** Uniswap v4 lends the money for free within the transaction.
- **Gas use cannot be learned from receipts.** Monad charges the gas *limit* and reports that as gas used. The bot
  learns limits by estimating, then simulates the exact transaction with that exact limit.
- **An account can spend at most 10 MON on gas within three blocks** after its first transaction. The bot tracks this.
- **Any profit beats a revert.** A failed trade costs as much as a won one, so the contract's minimum is one unit
  of USDC and the bot decides beforehand whether a try is worth it.
- **Seven pairs overlap**, not just MON: WETH, cbBTC, MON, NVDAx, TSLAx, SPYx and ANTx. The stock tokens need wrapping
  for v4, which the contract handles.

## 4. The two reference repositories

**ArbHunter** (read at commit 150b11f) is for Base, with v2/v3 pools only and nothing for Kuru, v4 or Monad. It has no
licence, so no code was copied. Ideas used, written from scratch: trading off by default behind several settings that must
agree, stopping after losses in a row, a loss cap, state that survives a restart, and replaying history before
going live. Weaknesses avoided: its hot trading key also owns the contract, its live feed does not reconnect, and
its nonce is a plain counter.

**SwitchHitter** could not be opened: it is private, deleted or the link is misspelled.

## 5. What is built and what is not

Tested against real Monad state on a local fork, including the full path from gap to booked profit on a real $6.03
gap. **Nothing has been deployed, and no transaction has been sent to any live network.**

Not built: Telegram status, signed quotes (RFQ), liquidations, several gaps in one transaction, several wallets. Not
done: a testnet run. Kuru's testnet has different addresses, and we have not checked for matching v4 pools there.
