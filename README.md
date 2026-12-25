# Pump 6H Sprint — two-sleeve inflow bot

![make.fun competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)
![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/jephanz/pump-6h-sprint-dec25-20261225/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-20261225/jephanz/pump-6h-sprint-dec25-20261225/reward.svg)

Entry for the [make.fun](https://make.fun) competition
"Pump.fun 6H Paper Sprint (Dec 25): Free Entry, Top 10 Paid"
(`u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899`), a paper-trading
replay on the `pumpfun-replay/v2` harness (`agent-fun/replay/v2` protocol).
No real money is traded; the bot only answers replay batches with orders.

## Strategy

Two entry sleeves, both driven by short-window trade flow (net SOL inflow,
buy share of volume, distinct buyers) measured over a rolling slot window:

- **Early sleeve** — a young coin (first ~3000 slots) whose real SOL reserve
  has reached 1.5–9 SOL under strong, broad-based buying.
- **Graduation sleeve** — a coin with 35–84 SOL real reserve and heavy net
  inflow, riding toward curve completion.

Tickets are sized at a fixed fraction of the harness size cap (a share of the
coin's real reserve), so liquid curves get bigger tickets while price impact
stays bounded. Exits are mechanical: a stop-loss, a wide trailing stop that
lets right-tail winners run (no tight take-profit), and a time stop. A hard
cap on total entries keeps fee drag from churn under control, buy slippage
tolerance is tight (refuse to chase a fill that already ran), sell slippage
is wide (exits must go through), and tickets shrink after equity drawdown.

The bot is deterministic: no clock, no randomness, no network, no
environment — decisions are a pure function of the hello and batch lines.

## Run

Requires Node 22.18+ (TypeScript runs as-is, no build, no dependencies):

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout: hello, batch -> reply, done
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
