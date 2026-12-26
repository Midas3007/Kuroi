# Kuroi

Trading bot for Monad with three strategies in one contract, all paid for with borrowed money:

- **dex**: price gaps between the Kuru order books and Uniswap v4 pools
- **rfq**: KyberSwap quotes that are better than Kuru or v4
- **liquidations**: loans on Aave v3 and Morpho Blue that fall below their safety line

**Status: the bot runs on Railway in live mode and trades with its own contracts since 25 December 2026. Trading is off by default.** What we measured, and how much each strategy can
realistically earn, is in [docs/FINDINGS.md](docs/FINDINGS.md).

| Folder | What it is |
| - | - |
| `bot/` | The bot and the research tools (TypeScript, Node 22.18+) |
| `contracts/src/KuroiArb.sol` | The trading contract |
| `contracts/src/KuroiSplit.sol` | Pays the costs, then shares the profit between wallets |
| `contracts/src/lens/` | Read-only helpers that run inside an `eth_call`. In live mode the bot puts two of them on chain |
| `docs/FINDINGS.md` | What we measured, and what changed from the original plan |

## Watch

Needs no key, contract, money or paid node.

```bash
cd bot && pnpm install
```

```bash
pnpm watch
```

It listens to five nodes at once and, every block, checks what changed among 7 pairs and the loans close to
their line. It asks KyberSwap for a price every 1.5 seconds. Everything goes to `bot/data/live/`: each gap, who took it and
what they paid, each quote, and what each liquidation would have earned us. After a restart it fills in up to 1,500
missed price blocks (7 minutes) and every missed borrower.

Then get the go / no-go numbers:

```bash
pnpm report data/live/watch-*
```

## Early tries

Most large liquidations are won in the same block as the price update that allows them, by bots that send their
transaction before they know it will work. A failed try costs a fraction of a cent. Kuroi does this for Aave loans, but only when
it expects a try to earn more than it costs:

- **When:** Chainlink's updates on Monad come on a beat, and the bot learns it.
- **Where to:** the next answer follows the price on exchanges, which the bot reads from Binance's free public feed.
- **What:** the sale is worked out beforehand, while the loan is still healthy.
- **For how much:** a try only wins right behind the price update, so it pays exactly the same gas price. The bot sends a few at the
  likeliest prices.
- **How much:** at most `KUROI_DAILY_TRIES_USD` a day ($1), inside the daily loss limit. Each try names the storage it will touch,
  which nearly halves its gas.

While only watching it does all this on paper, and logs every liquidation anyone makes with whether it would have been in
the race. To replay it on past ones, run `pnpm liquidations --days 30`, `pnpm liqtiming`, then `pnpm backtest`.

## FastLane's auction

Many validators on Monad sell the first place in their blocks through [FastLane](https://www.fastlane.xyz). When a gap or an unsafe loan
is open, the bot compares an ordinary transaction with a bid and sends the one with the better odds. The bid is part of what the trade
earns, paid in the same transaction. If the bid loses, everything is undone and only gas is spent. It starts at a fifth of the profit for loans and
two fifths for gaps, and learns from its own results. Contracts deployed before 26 December 2026 cannot bid; `KUROI_REPLACE` below moves to
a new one.

## Nodes

The bot runs on Monad's free public nodes.

- **Blocks** come from five nodes at once; the first copy wins.
- **Prices and loans are only read when they change.** Every block header says which contracts logged something, so the
  bot reads just the pairs that moved, and loans only after a price feed updates. It reads everything every 33 blocks anyway.
- **A node that fails twice in a row rests for a minute** and the others take over.
- **Trades** are sent to every node at once. Arbitrage goes one at a time and each loan goes one at a time, but they never
  wait for each other.
- **A gap is checked in one step.** Profit, gas and access list are asked for at the same time, because most gaps last one block. The
  log says why when a gap was not traded.
- **`KUROI_PROBE`** set to any new value measures once, at the next start, how many blocks later a transaction lands. It takes about
  two minutes, during which the bot does not trade, and a tenth of a cent.
- **`MONAD_PRIVATE_URL`** is an optional node with your own key, used only for the last check before a trade and for sending
  it. A free plan is enough. If its plan runs out, the public nodes carry on.

Every 10 minutes the log shows how much data was sent. Railway charges $0.05 per GB for it, which is most of the hosting cost.
In live mode the bot first puts its two read-only helpers on chain, once, for about 0.22 MON. Until then their code goes along with
every request, which is about 60% of the traffic.

## Research tools

All read-only.

| Command | Answers |
| - | - |
| `pnpm replay --hours 168` | Which gaps existed over the past week |
| `pnpm rivals --hours 24` | Who took Kuru/v4 gaps, and what they kept |
| `pnpm losers` | What rival contracts spend in total, failed transactions included |
| `pnpm census --hours 24` | All one-transaction arbitrage on every Monad exchange |
| `pnpm liquidations --days 30` | Aave and Morpho liquidations, and their profit (about 11 minutes) |
| `pnpm borrowers` | Rebuilds the list of Aave borrowers the bot starts from (hours; resumes if stopped) |
| `pnpm liqtiming` | How long those liquidations were open before someone took them |
| `pnpm backtest --top 59` | Whether early tries would have been in the race for them, and at what cost |

## Tests

```bash
cd bot && pnpm test && pnpm typecheck
```

The next two need [Foundry](https://getfoundry.sh) 1.8+ and read real Monad state. They send nothing to it.

```bash
git submodule update --init
```

```bash
cd bot && pnpm test:fork
```

```bash
cd contracts && MONAD_RPC_URL=https://rpc.monad.xyz forge test
```

After changing a contract, run `forge build` and then `pnpm abi`: the bot deploys the bytecode saved in
`bot/src/generated/`.

## Running it on Railway

The repository deploys as it is (`Dockerfile`, `railway.json`). The service needs a **volume mounted at `/data`**: the bot's
wallet key lives there, and without a volume the bot refuses to trade.

1. Deploy with no variables. It only watches.
2. Set `KUROI_OWNER` to the address of a wallet you control and `KUROI_MODE=live`. The bot makes its own wallet and prints its
   address in the log with how much MON it needs. The owner cannot be changed later.
3. Send MON to that address. Within a minute the bot deploys its contract and starts trading.

All settings are in [bot/.env.example](bot/.env.example).

**Who can do what.** The owner wallet controls the contract. The bot's key can only fire trades and send
the profit *where it was fixed to go at deployment*: the owner, or the contract that shares it. Someone who steals the bot's key can waste
its gas money. When the profit is shared, they can also draw the daily gas refill (at most 300 MON a day by default, about $2.50) until
you revoke the key. They cannot take anything else.

**Payouts.** Once a day, soon after midnight UTC, the bot sends out all profit. Tokens worth less than `KUROI_PAYOUT_MIN_USD` ($1)
wait for a later day. A stopped bot pays nothing until it is resumed or retired; the money waits in the contract.

## Sharing the profit

To share the profit, set `KUROI_SPLIT` before the first live start, and include your own wallet:

```
KUROI_SPLIT=0xYou:28,0xAna:24,0xBen:24,0xEve:24
```

Only the proportions count. The bot then deploys `KuroiSplit` along with the trading contract, and pays it every day; it passes the money
on in the same minute.

**Costs come out first**, so the bot can keep running on its own. The contract works them out itself, in this order:

1. **Gas.** The bot's wallet is filled back up to `KUROI_GAS_TARGET_MON` (300). A cut in USDC is swapped to MON by the bot, at no worse than 2%
   below Aave's price. If half the gas is gone in the middle of a busy day, the bot does an extra payout at once.
2. **Hosting.** `KUROI_HOSTING_USD_MONTH` ($15), by the second, goes to `KUROI_HOSTING_WALLET`, or to
   `KUROI_OWNER` if that is empty, because Railway only takes cards. It comes out of USDC
   profit. What a poor day cannot cover stays due and is taken from the next profit.

Everything after that is shared. Good to know:

- **No private key is needed for it**, so the owner's key stays offline. The bot can start a payment, but not choose where it goes.
- **The shares and costs are fixed.** Nobody can change them, the owner included, and profit already earned can only go to the members. Everyone can
  check this on a block explorer. Whoever runs the bot can still stop it, or start a new one with new shares for future profit.
- **A member can move their own share** to a new wallet with `changeWallet`. Nobody else can, so a lost wallet keeps its share until the
  shares are set anew.
- **If one wallet cannot receive a token**, its part is set aside for it to `claim` and the others are paid as usual.
- **To set new shares or costs, or to move to a newer trading contract**, set `KUROI_REPLACE` to the address of the contract that shares the profit now. The bot
  pays everyone what is there, keeps its gas, and deploys new contracts for about 1 MON.
- **People are paid in the tokens that were earned**, mostly USDC and WMON, on Monad. Use wallets whose keys you hold. An exchange's deposit
  address may not credit them.
- **The first MON** has to come from someone. After that, refills need profit: if the bot earns less than it spends, it runs dry and only watches.

## Telegram

A panel with the day's result, gas, and a switch for each kind of trade. It works while only watching, too.

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token. Use a new bot: two programs cannot share one token.
2. Put the token in `KUROI_TELEGRAM_TOKEN` in Railway's variables, nowhere else.
3. The log shows a link. Open it and press Start. Whoever does that first becomes the only person the bot listens to, so do not share it.

- **Switches and Pause** work at once and survive restarts. A trade that was already sent cannot be called back. Watching, and the daily
  payout with its gas refill, go on during a pause.
- **Starting again** asks for a second tap. A loss limit that is used up stays used up until 00:00 UTC.
- **Tries budget** sets what early tries may spend a day: $1, $2, $5 or what the settings say. The daily loss limit grows by as much. Going up asks
  for a second tap, going down does not.
- **It cannot** send money, or change the shares or who owns anything. Someone who takes over your Telegram account can switch
  trading on and off and raise that budget to $5, nothing more.
- **It writes to you** when it wins, pays out, runs low on gas, stops itself, sees no new blocks or comes back after being offline, and once
  a day with a summary. It cannot tell you that it is offline while it is: if "Updated" on the panel is old, it is.
- **For each friend in `KUROI_SPLIT`:** they open the bot's link (shown under Money), press Start and send their wallet address. If it is one
  of the wallets, they get wins, payouts with their own share, the daily summary, and word when the bot stops or is back. They get no
  buttons, and `/stop` ends it. You are told who signed up. Addresses are public, so if it is not them, tap Remove.
- **For a group:** add the bot and send `/friends` there. The group gets the daily summary and payouts, and has no buttons.
  `/friends_off` ends it.
- **To connect another account**, make a new token. The old account is then forgotten.

If Telegram is down, trading carries on and messages wait.

## Stopping it

**To stop it**, any one of these is enough:

- Tap Pause in Telegram. This stops trades, not payouts.
- Set `KUROI_MODE=watch`.
- From the owner wallet, call `setExecutor(address(0))`. The contract refuses every trade, even with a stolen key.
- It stops itself at the daily loss limit ($2 by default) or if a transaction gets stuck for good, and stays stopped until you
  tap Start again in Telegram or set `KUROI_RESUME` to a new value.

After 12 losing trades in a row arbitrage rests for an hour and then carries on by itself. It also stops trading for as long as it cannot
save its state, for example because the disk is full.

**The logs** grow by 13-31 MB a day. Finished days are compressed to about a tenth. If the volume still fills up, the oldest
`watch-` file goes first. `trades-` files are never deleted.

**To collect everything**, set `KUROI_MODE=retire`. The bot pays out all profit and its leftover MON (to
everyone if the profit is shared, otherwise to the owner), then stops. Do this
before deleting the service or its volume.
