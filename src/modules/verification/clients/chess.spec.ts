import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderAuthError, ProviderUnavailable } from '../../../common/http.js';
import { chesscomGames, lichessGames } from './chess.js';

type Reply = { status: number; body?: unknown };

/** Answers each URL from the first matching pattern. */
function serve(routes: [RegExp, Reply][]) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const hit = routes.find(([re]) => re.test(url));
      const r = hit?.[1] ?? { status: 404, body: { message: 'not found' } };
      const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
      return Promise.resolve(new Response(body, { status: r.status }));
    }),
  );
}

const from = new Date('2026-11-03T00:00:00Z');
const to = new Date('2026-11-04T00:00:00Z');
const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const player = { username: 'ada', joined: 1, name: '', location: '' };

describe('chesscomGames', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps games inside the window and reads the result from the person\'s side', async () => {
    serve([
      [
        /games\/2026\/11$/,
        {
          status: 200,
          body: {
            games: [
              { url: 'https://www.chess.com/game/live/1', end_time: at('2026-11-03T10:00:00Z'), rated: true, white: { username: 'Ada', result: 'win' }, black: { username: 'bob', result: 'checkmated' } },
              { url: 'https://www.chess.com/game/live/2', end_time: at('2026-11-03T11:00:00Z'), rated: false, white: { username: 'bob', result: 'win' }, black: { username: 'ada', result: 'resigned' } },
              { url: 'https://www.chess.com/game/live/3', end_time: at('2026-11-03T12:00:00Z'), rated: true, white: { username: 'bob', result: 'stalemate' }, black: { username: 'ada', result: 'stalemate' } },
              { url: 'https://www.chess.com/game/live/4', end_time: at('2026-11-04T00:00:00Z'), rated: true, white: { username: 'ada', result: 'win' }, black: { username: 'bob', result: 'timeout' } },
            ],
          },
        },
      ],
    ]);
    const games = await chesscomGames('ada', from, to);
    expect(games.map((g) => [g.id, g.result, g.rated])).toEqual([
      ['1', 'win', true],
      ['2', 'loss', false],
      ['3', 'draw', true],
    ]);
  });

  it('treats a month 404 for a live account as an outage, not a reconnect', async () => {
    serve([
      [/games\/2026\/11$/, { status: 404, body: { code: 0, message: 'An internal error has occurred.' } }],
      [/player\/ada$/, { status: 200, body: player }],
    ]);
    await expect(chesscomGames('ada', from, to)).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('asks for a reconnect when the account itself is gone', async () => {
    serve([[/games\/2026\/11$/, { status: 404 }]]);
    await expect(chesscomGames('ada', from, to)).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('treats a 403 block as an outage', async () => {
    serve([[/games\/2026\/11$/, { status: 403, body: 'blocked' }]]);
    await expect(chesscomGames('ada', from, to)).rejects.toBeInstanceOf(ProviderUnavailable);
  });
});

describe('lichessGames', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('skips aborted games and reads the winner by colour', async () => {
    const lines = [
      { id: 'a', rated: true, lastMoveAt: Date.parse('2026-11-03T09:00:00Z'), status: 'mate', winner: 'black', players: { white: { user: { id: 'bob' } } } },
      { id: 'b', rated: false, lastMoveAt: Date.parse('2026-11-03T10:00:00Z'), status: 'draw', players: { white: { user: { id: 'ada' } } } },
      { id: 'c', rated: true, lastMoveAt: Date.parse('2026-11-03T11:00:00Z'), status: 'aborted', players: { white: { user: { id: 'ada' } } } },
    ];
    serve([[/games\/user\/ada/, { status: 200, body: lines.map((l) => JSON.stringify(l)).join('\n') }]]);
    const games = await lichessGames('Ada', from, to);
    expect(games.map((g) => [g.id, g.result])).toEqual([
      ['a', 'win'],
      ['b', 'draw'],
    ]);
  });

  it('treats a 403 block as an outage', async () => {
    serve([[/games\/user\/ada/, { status: 403, body: 'blocked' }]]);
    await expect(lichessGames('ada', from, to)).rejects.toBeInstanceOf(ProviderUnavailable);
  });
});
