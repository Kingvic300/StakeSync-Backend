import { Injectable } from '@nestjs/common';
import type { ChessConfig } from '../../challenges/entities/challenge.entities.js';
import { chesscomGames, lichessGames, type ChessGame } from '../clients/chess.js';
import { plural, type AdapterContext, type CountResult, type DayResult, type VerificationAdapter } from './adapter.js';

/** Finished games on Chess.com or Lichess. Creators can ask for rated games or wins only. */
abstract class ChessAdapter implements VerificationAdapter {
  abstract readonly key: 'chesscom' | 'lichess';
  protected abstract readonly site: string;
  protected abstract games(username: string, from: Date, to: Date): Promise<ChessGame[]>;

  private config(ctx: AdapterContext): ChessConfig {
    return ctx.challenge.verificationConfig[this.key] ?? { minGames: 1 };
  }

  private async qualifying(ctx: AdapterContext) {
    const cfg = this.config(ctx);
    const games = await this.games(ctx.account!, ctx.from, ctx.to);
    return games.filter((g) => (!cfg.ratedOnly || g.rated) && (!cfg.winsOnly || g.result === 'win'));
  }

  private noun(ctx: AdapterContext) {
    const cfg = this.config(ctx);
    return `${cfg.ratedOnly ? 'rated ' : ''}${cfg.winsOnly ? 'win' : 'game'}`;
  }

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = this.config(ctx).minGames ?? 1;
    const games = await this.qualifying(ctx);
    const noun = this.noun(ctx);
    if (games.length >= min) {
      const wins = games.filter((g) => g.result === 'win').length;
      return {
        outcome: 'verified',
        detail: `${plural(games.length, noun)} on ${this.site}${this.config(ctx).winsOnly ? '' : ` (${wins} won)`}`,
        evidence: { games: games.map((g) => ({ id: g.id, result: g.result, rated: g.rated, endedAt: g.endedAt })) },
        fingerprints: games.map((g) => `${this.key}:${g.id}`),
        units: games.length,
      };
    }
    return { outcome: 'failed', detail: `${games.length} of ${plural(min, noun)} on ${this.site}`, evidence: { found: games.length } };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const games = await this.qualifying(ctx);
    return { total: games.length, detail: `${plural(games.length, this.noun(ctx))} on ${this.site}`, fingerprints: games.map((g) => `${this.key}:${g.id}`) };
  }
}

@Injectable()
export class ChesscomAdapter extends ChessAdapter {
  readonly key = 'chesscom' as const;
  protected readonly site = 'Chess.com';
  protected games = chesscomGames;
}

@Injectable()
export class LichessAdapter extends ChessAdapter {
  readonly key = 'lichess' as const;
  protected readonly site = 'Lichess';
  protected games = lichessGames;
}
