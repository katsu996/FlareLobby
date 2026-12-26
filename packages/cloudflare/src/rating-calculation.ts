import { elo, glicko2, type RatingResult } from "@flarelobby/core";
import type {
  RatingConfiguration,
  TeamMatchResultRegistrationInput,
} from "./rating.js";
import {
  requireRatingRow,
  toRatingResult,
  type RatingRow,
} from "./rating-storage.js";

type Config = Required<RatingConfiguration>;
type Opponent = Pick<RatingRow, "value" | "deviation" | "volatility">;

function createCalculator(config: Config) {
  const engine =
    config.algorithm === "glicko-2"
      ? glicko2({
          initialRating: config.initialRating,
          initialRatingDeviation: config.initialRatingDeviation,
          tau: config.tau,
          volatility: config.volatility,
        })
      : elo({ initialRating: config.initialRating, kFactor: config.kFactor });
  return (a: RatingRow, b: Opponent, result: RatingResult) => {
    const input = { ratingA: a.value, ratingB: b.value, result };
    return "tau" in engine
      ? engine.calculate({
          ...input,
          deviationA: a.deviation ?? engine.initialRatingDeviation,
          deviationB: b.deviation ?? engine.initialRatingDeviation,
          volatilityA: a.volatility ?? engine.volatility,
          volatilityB: b.volatility ?? engine.volatility,
        })
      : engine.calculate(input);
  };
}

export function calculateDuel(
  config: Config,
  a: RatingRow,
  b: RatingRow,
  result: RatingResult,
) {
  return createCalculator(config)(a, b, result);
}

export function calculateTeamParticipants(
  config: Config,
  rows: readonly RatingRow[],
  input: TeamMatchResultRegistrationInput,
) {
  const calculate = createCalculator(config);
  const byId = new Map(rows.map((row) => [row.playerId, row]));
  const member = (id: string) => requireRatingRow(byId.get(id));
  const a = input.playerAIds.map(member);
  const b = input.playerBIds.map(member);

  // Glicko-2 の仮想対戦相手には相手チームの平均 RD・ボラティリティを使う。
  function average(team: readonly RatingRow[]): Opponent {
    const mean = (read: (row: RatingRow) => number) =>
      team.reduce((sum, row) => sum + read(row), 0) / team.length;
    return {
      value: mean((row) => row.value),
      deviation: mean((row) => row.deviation ?? config.initialRatingDeviation),
      volatility: mean((row) => row.volatility ?? config.volatility),
    };
  }

  function participants(
    slot: "A" | "B",
    teamId: string,
    team: readonly RatingRow[],
    opponent: Opponent,
    score: RatingResult,
  ) {
    return team.map((row) => {
      const result = calculate(row, opponent, score);
      return {
        slot,
        playerId: row.playerId,
        teamId,
        score,
        ratingBefore: row.value,
        versionBefore: row.version,
        delta: result.deltaA,
        updatedDeviation:
          "updatedDeviationA" in result ? result.updatedDeviationA : null,
        updatedVolatility:
          "updatedVolatilityA" in result ? result.updatedVolatilityA : null,
      };
    });
  }

  return [
    ...participants("A", input.teamAId, a, average(b), input.result),
    ...participants(
      "B",
      input.teamBId,
      b,
      average(a),
      toRatingResult(1 - input.result),
    ),
  ];
}
