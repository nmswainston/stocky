# stocky

A crypto trading bot built as a learning project, in deliberate phases.
Each phase earns the next one. There is no live trading and no order
placement anywhere in this codebase yet, on purpose.

Current state: collects Coinbase market data continuously, charts it,
backtests strategies against it, and paper trades them live with
fictional money. Real orders are phase 5 and gated on evidence.

## Architecture

```
Coinbase WebSocket (market_trades, heartbeats)
        |
   collector (npm run dev)
        |  trades -> DuckDB, exported daily to partitioned Parquet
        |  1m OHLCV bars -> DuckDB bars_1m
        |  read-only HTTP API + dashboard on 127.0.0.1:8787
        |
        +---> dashboard (browser)   charts, status, backtests, paper sessions
        +---> backtester (npm run backtest)   reads bars over HTTP or file
        +---> paper trader (npm run paper)    polls bars, trades fictional money
```

Three processes, one writer. DuckDB allows a single writing process, so
the collector owns the database and everything else reads through its
HTTP API. The backtester and paper trader never touch the file while
the collector runs.

## Commands

| Command | What it does |
|---|---|
| `npm run up` | Everything: collector plus every existing paper session, restarts on crash, logs to `data/logs/` |
| `npm run dev` | Collector alone, logs to the terminal |
| `npm run backtest -- --strategy sma --fast 5 --slow 20` | Backtest against collected bars (`--timeframe 15` for 15m bars, `--save` for the dashboard, `--json` for full results) |
| `npm run paper -- --strategy sma --fast 5 --slow 20` | Create or resume a paper trading session (`--timeframe 15` to trade 15m bars) |
| `npm run reconcile -- --id <session-id>` | Prove a paper session and a backtest over the same bars are identical |
| `npm run digest -- --date YYYY-MM-DD` | Write the markdown daily digest (defaults to yesterday UTC; a systemd timer runs it nightly) |
| `npm run walkforward -- --strategy sma --fast 5 --slow 20 --timeframe 60 --folds 4` | Test the same fixed strategy independently across contiguous folds of history; repeatability, not curve fit |
| `npm run research` | Stock research digest: Claude writes a cited thesis on the day's most active watchlist names plus any new finds from a wider scan. Research only, no orders (`--dry-run` to skip Claude, `--symbols AAPL,MSFT --limit 2` to narrow it, `--no-discovery` for the watchlist alone) |
| `npm run research:backtest -- --from 2023-01-01 --every 5 --hold 20 --top 5` | Replay past prices: does the screen find movers, and does a plain rule score beat SPY? No Claude calls |
| `npm run research:scorecard -- --horizon 20` | Grade saved theses against what happened next, by score, versus SPY |
| `npm run trade` | Paper executor plan: what the research scores would hold on Alpaca's PAPER sandbox, fictional money only (`--submit` places the limit day orders there; the live host does not exist in the code) |
| `npm test` | Vitest suite |
| `npm run typecheck` | tsc, no emit |

Dashboard: http://127.0.0.1:8787 while the collector runs.

A styled, printable version of this command table lives at
[docs/commands.html](docs/commands.html); double-click it to open in a
browser.

## Always-on operation

`npm run up` starts the collector and a paper runner for every session
file in `data/paper/`, restarts children with backoff when they die,
and writes their output to `data/logs/<name>.log`. Create new paper
sessions with `npm run paper` once; the supervisor adopts them on its
next start.

To start everything automatically at logon, run once from the repo:

```
powershell -ExecutionPolicy Bypass -File scripts\register-startup.ps1
```

Remove it again with the same script plus `-Remove`.

### Linux / Raspberry Pi

A Pi 3 B+ or later handles collection comfortably; use 64-bit
Raspberry Pi OS **Lite** (Node and DuckDB need ARM64, and the desktop
would waste the Pi 3's 1 GB of RAM). Prefer a USB SSD or
high-endurance card for `data/` — continuous writes wear cheap
microSD cards out.

```
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
git clone https://github.com/nmswainston/stocky.git ~/stocky
cd ~/stocky && npm ci
sudo cp scripts/stocky.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stocky
```

The unit sets `STOCKY_HOST=0.0.0.0` so the dashboard is reachable at
`http://<pi-address>:8787` from the LAN (the API is read-only; remove
that line for loopback-only plus an SSH tunnel). Logs:
`journalctl -u stocky -f`. On a 1 GB Pi keep it to the collector plus
a couple of paper sessions, and run backtests from another machine
against the Pi's API.

### Docker (self-hosted server)

On a bigger Linux box, run Stocky in Docker instead. The always-on
container runs the supervisor, a separate job runs the weekday stock
research, and `data/` plus `.env` stay on the host:

```
cp .env.example .env   # fill in keys, chmod 600
docker compose up -d --build
docker compose --profile jobs run --rm research --dry-run
```

The dashboard is published on loopback only; use Tailscale to read it
on a phone. Full steps, the systemd timer, moving data over from a Pi,
and backups are in [docs/server.md](docs/server.md).

## Data layout

```
data/
  stocky.duckdb          current-day trades + all 1m bars (single writer: collector)
  parquet/trades/        completed days, hive partitioned by date and symbol
  backtests/             saved backtest results (JSON, rendered by the dashboard)
  paper/                 paper session state files (JSON, atomic writes)
  logs/                  supervisor child logs
  digests/               crypto digests and research-YYYY-MM-DD.md stock digests
  research/YYYY-MM-DD/   theses, snapshots, prompts and cost for each research run
  research/scorecard.json  track record for the research page, refreshed each scheduled run
  research/cache/edgar/  SEC responses, reused for 20 hours
```

## Stock research (research only)

The first step toward stocks. Every weekday morning it reads prices and
news from Alpaca's free market data feed and filings plus quarterly
figures from SEC EDGAR for a watchlist, screens for the names where
something happened, and asks Claude for a short thesis on those, scored
from -5 to +5. It writes a markdown digest that shows up in the
dashboard's Daily digest picker. Nothing here can place an order:
`src/research/no-orders.test.ts` fails the build if a trading endpoint
appears in the module.

```
Alpaca market data (bars, news) + SEC EDGAR (filings, XBRL facts)
        |
   discover: scan about 100 more large US stocks, add up to 3 with unusual moves, volume, news or 8-Ks
        |
   collect: daily bars for the watchlist, new finds + SPY, 7 days of news, 120 days of filings
        |
   screen: plain math ranks unusual moves, volume, news and fresh 10-Q/10-K filings
        |
   research: Claude (no tools) reads one snapshot, returns JSON with cited points
        |
   check: code drops uncited points and made-up source ids, zeroes unsupported scores
        |
   digest: data/digests/research-YYYY-MM-DD.md (+ everything behind it in data/research/)
```

The rules that keep it honest:

- **Cite or drop.** Every fact in a snapshot has a source id. A thesis
  point that cites nothing real is removed, and the digest says so.
- **No lookahead.** Nothing stamped at or after the run time reaches the
  prompt, and filings use the first report of each quarter, not later
  restatements.
- **Hard spend cap.** Before each call the worst case (whole prompt plus
  every allowed output token) is checked against the daily budget.
- **Traceable.** Each run saves the exact prompts, snapshots and token
  counts, so any score can be traced back to what it was based on.
- **Remembers itself.** Each prompt includes the model's most recent
  live thesis on that stock and how the stock has done against SPY
  since, so write-ups build on each other instead of starting cold
  every day. Context only, never citable, and an as-of replay never
  sees a thesis from its future.

### Setup

1. Copy `.env.example` to `.env` and fill in the Alpaca keys (from the
   Paper trading dashboard; only market data is used), an Anthropic API
   key, and an SEC user agent with your email. Needs Node 20.12 or newer
   for the built-in `.env` loader.
2. Try it without spending anything: `npm run research -- --dry-run`.
   It fetches the data, builds the prompts into
   `data/research/<date>/prompts/`, and estimates tokens.
3. One real stock: `npm run research -- --symbols AAPL --limit 1`
   (about 4 cents on Claude Sonnet 5.5).
4. Daily: install `scripts/stocky-research.service` and `.timer` (runs
   weekdays at 12:30 UTC, 5:30 AM in Phoenix). For an alert when the
   scheduled run fails or never starts, create a healthchecks.io check
   on that schedule and set `RESEARCH_HEARTBEAT_URL` in `.env`; see
   `.env.example`.
5. Read it: open `/research.html` on the dashboard (linked from the
   header). One card per thesis with its score, the points for and
   against, and numbered sources you can tap; the watchlist table sits
   below. It is read only, works on a phone, and follows the phone's
   light or dark mode.
6. Optional: a phone push when the scheduled run finishes, with the
   day's scores and a tap-through to the page. Set `RESEARCH_NTFY_URL`
   (an ntfy topic URL) and `RESEARCH_PAGE_URL` in `.env`; see
   `.env.example`.

### Discovery (new finds)

The watchlist is only what you already know about, so each run first
scans a wider list of large US stocks (about 100, roughly the S&P 100,
in `src/research/universe.ts`) for the few where something happened:

- **Large and liquid only.** A name needs a last close of at least $10,
  steady daily trading, and a bar in the last week. No penny stocks,
  nothing halted or delisted.
- **Same yardstick as the watchlist.** It uses the same interest score:
  the size of the 5 day move against the stock's normal noise, volume
  against its 20 day average, fresh news stories and fresh 8-K, 10-Q or
  10-K filings. Only names scoring 2 or more qualify, so a quiet day adds
  nothing.
- **Up to 3 a day** join the day's list, marked "new find" in the digest
  and "New" on the phone page, each with the reason it was picked.
- **No extra Claude spend.** New finds compete with the watchlist for
  the same 8 daily theses and the same $0.75 cap. A fresh 10-Q forces a
  look only for watchlist names, so earnings season elsewhere cannot
  crowd out the names you chose.
- **Light on the free data limits.** Prices go in batches of 50 symbols,
  news is one bulk query, and SEC filings are checked only for the 25
  busiest names (paced and cached by the EDGAR client).

Settings, all optional in `.env`: `RESEARCH_DISCOVERY=off` turns it off,
`RESEARCH_DISCOVERY_ADD=3` sets how many to add,
`RESEARCH_DISCOVERY_MIN_INTEREST=2` sets the bar, and
`STOCKY_DISCOVERY_UNIVERSE=...` replaces the list (for example with the
whole S&P 500). A `--symbols` run skips discovery.

### Small caps

`RESEARCH_UNIVERSE=small` swaps the scan list for about 200 smaller,
lesser-known US names (small and mid caps, curated for liquidity), and
`both` scans the two lists together. The liquidity floor loosens to a
$5 close and about $500k of average daily IEX volume, which is roughly
$12M or more across the whole market, still far from penny-stock
territory. Honest caveats: the free IEX feed carries only a few percent
of US trading, so prices and volume ratios are noisier for thin names,
news coverage is sparser, and the built-in list is point-in-time, so
names that get acquired or delisted simply stop producing bars and drop
out of the scan. EDGAR fundamentals work the same at every size.

### Backtest and scorecard

Two honest ways to check the research, neither of which spends on Claude:

- `npm run research:backtest` replays past daily bars. It tests the parts
  that are plain rules: whether the screen points at stocks that then
  move, and whether a simple momentum score (trend versus SPY plus
  distance from the 50 day average) beats SPY after 10 bps a round trip.
  That score is the bar Claude has to clear.
- `npm run research:scorecard` grades saved theses: the stock's return
  minus SPY's over the next 20 sessions, grouped by score. Positive
  theses should beat SPY and negative ones should trail it.

The same grading feeds the research page's Track record panel: each
scheduled run refreshes `data/research/scorecard.json` with live theses
graded at 5, 20 and 60 sessions (as-of replays excluded), and
`/research.html` shows hit rate and average excess per score bucket.
The theses only deserve attention once that panel says they beat a coin
flip.

### Paper executor (phase 5, step one)

`npm run trade` turns the research scores into a tiny paper portfolio
on Alpaca's PAPER sandbox, fictional money on the broker's own test
environment, as a live forward test of the exact signal the scorecard
grades: hold the verified theses scoring +2 or better (up to 5 names,
equal weight), close what drops out. Nothing else.

The safety posture, strongest guarantee first: the live trading host
does not exist anywhere in `src/trade`, and `paper-only.test.ts` fails
the build if it ever appears (the mirror of research's no-orders
guard, which now also forbids research from importing the executor).
Dry run is the default and `--submit` must be typed every time. Limit
day orders only, whole shares, longs only, no margin; a gap through
the limit band means no fill today, never a chase. Hard caps on total
and per-order notional, an optional symbol allowlist, client order ids
that make reruns collide harmlessly at the broker, and an append-only
journal in `data/trade/`. Going live someday is a deliberate, reviewed
change with its own gate: the scorecard proving the signal first.

To run it automatically each weekday, install
`scripts/stocky-trade.service` next to the research units: the
research service triggers it through `OnSuccess=`, so paper orders are
placed only after a research run that actually succeeded. The
installed unit uses `--submit`; remove that flag there for an
automatic plan-only run. The ntfy push reports anything submitted.

Claude itself is not backtested on purpose. A model shown a 2024 snapshot
already knows how 2024 ended, so its old theses look smarter than they
were. The real test is the live digests, graded forward. `npm run
research -- --as-of 2025-03-03 --limit 3` exists as a cheap smoke test of
the pipeline on past dates; those runs are saved under
`data/research/as-of/`, marked, and reported separately.

The watchlist is today's large caps, picked with hindsight
(survivorship bias), so every backtest on it flatters the strategy.

Defaults: 20 large US stocks plus up to 3 new finds, 8 researched a day, Claude Sonnet 5.5,
$0.75 a day cap (roughly $5 to $15 a month in practice). All settings
are in `src/research/config.ts` and can be overridden in `.env`.
Setting `RESEARCH_BUDGET_MODEL` (for example Haiku, about 20x cheaper)
routes every pick after the top `RESEARCH_PREMIUM_PER_DAY` to it, so
the same cap covers more names; each saved thesis records which model
wrote it.

## Design rules that keep the numbers honest

- **No look-ahead, structurally.** A strategy only ever sees closed bars
  up to the current one through a bounds-checked window, and a decision
  on bar N can only fill at bar N+1's open. The replay loop's shape
  (settle, mark, decide, queue) enforces this; adversarial tests pin it.
- **One fill implementation.** Backtests and paper trading share the
  exact sizing, fee, slippage, and rounding code. A test proves a paper
  session folded over the same bars is bit-identical to a backtest, and
  `npm run reconcile` demonstrates it on live data.
- **Exact money.** Prices and sizes are decimal strings end to end,
  accounted in scaled bigints. Floats appear only in summary ratios.
- **Fees and slippage always against the trader.** 60 bps taker on the
  post-slippage notional, both sides of every round trip. Gross vs net
  is reported separately so friction is never hidden.
- **Gaps are reported, never repaired.** Missing minutes stay missing
  in charts, backtests, aggregations, and paper sessions.
- **Purity is enforced, not assumed.** The engine can run every
  strategy decision twice on cloned state and reject nondeterminism or
  state mutation; the paper trader always does.

## Phases

1. **Collector** (done): WebSocket ingestion, reconnect with backoff,
   sequence gap detection, DuckDB plus Parquet storage.
2. **Backtester** (done): strategy interface, replay engine, fees,
   slippage, metrics, Vitest.
3. **Dashboard** (done): candlesticks, live status, backtest and paper
   visualization, served by the collector.
4. **Paper trading** (done): live bars, fictional fills, baseline
   comparison, crash recovery by replay.
5. **Live orders** (not started): gated on a strategy beating
   buy-and-hold in paper for weeks. Key custody, idempotent orders,
   reconciliation, kill switch. Deliberately last.

## Dependencies

10 of a self-imposed budget of 12: ws, @duckdb/node-api, pino,
lightweight-charts, @anthropic-ai/sdk, and dev: typescript, tsx,
vitest, @types/node, @types/ws. Alpaca and SEC EDGAR are called with
plain fetch, and Claude's JSON is checked by hand rather than with a
schema library, to stay inside the budget.
