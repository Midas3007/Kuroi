# Kuroi

Arbitrage bot for Monad. It looks for price gaps between the Kuru order books and Uniswap v4 pools, and can
close them in one transaction with borrowed money.

**Status: watching only.** Nothing is deployed and trading is off by default. Read
[docs/FINDINGS.md](docs/FINDINGS.md) before turning it on: so far the numbers say this route is too small.

| Folder | What it is |
| - | - |
| `bot/` | The bot and the research tools (TypeScript, Node 22.18+) |
| `contracts/src/KuroiArb.sol` | The trading contract |
| `contracts/src/lens/GapLens.sol` | Read-only gap finder. Runs inside an `eth_call`, never deployed |
| `docs/FINDINGS.md` | What we measured, and what changed from the original plan |

## Watch

Needs no key, contract, money or paid node.

```bash
cd bot && pnpm install
```

```bash
pnpm watch
```

It listens to five nodes at once, checks all 7 pairs in both directions every block, and records each gap, how
long it lasted, who took it and what they paid, in `bot/data/live/`. If it stops, start it again: it fills in up
to 3,000 missed blocks (15 minutes) and marks anything older as missed.

Then get the go / no-go numbers:

```bash
pnpm report data/live/watch-*.jsonl
```

## Research tools

All read-only.

| Command | Answers |
| - | - |
| `pnpm replay --hours 168` | Which gaps existed over the past week |
| `pnpm rivals --hours 24` | Who took Kuru/v4 gaps, and what they kept |
| `pnpm losers` | What rival contracts spend in total, failed transactions included |
| `pnpm census --hours 24` | All one-transaction arbitrage on every Monad exchange |
| `pnpm liquidations --days 30` | Aave and Morpho liquidations, and their profit (about 11 minutes) |
| `pnpm liqtiming` | How long those liquidations were open before someone took them |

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

## Going live, if the numbers ever say so

1. Make two new wallets. The **owner** (cold, ideally hardware) controls the contract and collects profit. The
   **executor** (hot) can only fire trades on routes the owner approved. A thief with the executor key can burn
   its gas money but cannot withdraw profit or add a route.
2. Dry-run the deployment with one route. Add `--broadcast` to do it for real.

   ```bash
   cd contracts && MONAD_RPC_URL=https://rpc.monad.xyz EXECUTOR=0x... ROUTES=2 forge script script/Deploy.s.sol --rpc-url monad --account <owner keystore>
   ```

3. Fund the executor with a little over 10 MON, fill in `bot/.env` from `bot/.env.example`, and run `pnpm watch`.

**To stop it**, any one of these is enough:

- Create a file called `STOP` in the data folder. No new trades are sent.
- From the owner wallet, call `setExecutor(address(0))`. The contract refuses every trade, even with a stolen key.
- It stops itself at the daily loss limit, after 12 losses in a row, or if a transaction gets stuck. It then stays
  stopped until you delete `safety.json`.

**To collect profit**, from the owner wallet: `sweep(USDC)` for trades that bought on Kuru first, and
`withdrawKuru(USDC, amount)` for trades that bought on v4 first.
