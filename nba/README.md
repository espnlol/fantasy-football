# NBA Player Predictor pipeline

Data and model code for the NBA Player Predictor page. It is its own package,
separate from the NFL app at the repo root, and nothing at the root builds it.

```
cd nba
npm install
npm run generate-predictor-data   # next 7 days of games -> public/predictor-data/*.json
npm run backtest                  # replays 2025-26 and 2026-27 games
npm run accuracy                  # turns the backtest into accuracy.json
```

Model: projected minutes x per-minute rates (with a prior from last season)
x opponent defense x opponent pace x a bump when teammates are out.
Data: sportsdataverse hoopR box scores plus ESPN's schedule, roster and injury feeds.
No sportsbook odds or lines are used anywhere.
