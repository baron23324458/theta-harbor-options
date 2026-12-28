# theta-harbor-options

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/baron23324458/theta-harbor-options/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/baron23324458/theta-harbor-options/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Defined-risk options credit-spread bot for the make.fun predicted.gg options
race. It sells ~0.16-delta put and call credit spreads (iron-condor wings) on
SPY and QQQ US listed options and on Deribit BTC_USDC options, harvesting
theta decay across the five NYSE sessions while capping every tail with a long
wing. Sizing is by max-loss budget per spread, with a daily profit latch,
day-loss brake and peak-drawdown brake, because the race scores annualized
MPPM(gamma=10) over the five daily splits: steady small gains beat lumpy ones.

Every race order is a single-leg option order tagged `mf1.<commit8>.<n>`.
`PREDICTED.json` binds the entry to its fresh predicted.gg agent by signed
order receipt. No API keys or secrets are in this repository.

## Run it

```sh
# bind once (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node node/bind.mjs
# live bot (outside the sandbox)
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> BOT_STATE=/path/outside/repo/state.json node node/bot.mjs
# tests
node test/bot.test.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json`.

---

<sub>Entered on
[make.fun](https://make.fun/?ref=m34anskv&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for
cash rewards</sub>
