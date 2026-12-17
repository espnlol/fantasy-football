import { BASE, Params, VACANCY_FIT } from './model';

/** Chosen by backtest.ts (tune 2025-26, check 2026-27): minutes lean on the last few games, per-
 * minute rates blend 200 minutes of his own last season, the opponent's allowed-to-position factor
 * at half strength (shrunk 25 games), opponent pace. Home court and back-to-backs didn't help. */
const NO_VAC: Params = { ...BASE, name: 'tuned (no teammates-out)', minHalfLife: 3, priorMinutes: 200, defWeight: 0.5, defShrinkGames: 25, paceWeight: 1 };
/** + teammates out: stats scale with the recent minutes of regulars ruled out (VACANCY_FIT). */
export const CHOSEN: Params = { ...NO_VAC, name: 'chosen', vacancy: VACANCY_FIT };

/** Model settings scored side by side by backtest.ts (first = the baseline the others compare to). */
export const VARIANTS: Params[] = [
  { ...BASE, name: 'base (season rates, minHL5)' },
  { ...BASE, name: 'ref: minHL3 prior200', minHalfLife: 3, priorMinutes: 200 },
  NO_VAC,
  CHOSEN,
];
