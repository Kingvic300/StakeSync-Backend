import { fetchJson, fetchText, ProviderAuthError, ProviderUnavailable } from '../../../common/http.js';

// Chess.com's published-data API and Lichess's public API are both free and need no key.
// Chess.com asks callers to send a User-Agent with a contact address.
const UA = { 'User-Agent': 'Stake-Sync/1.0 (stakesync2@gmail.com)' };

/** A finished game, the same shape for both sites. */
export interface ChessGame {
  id: string;
  endedAt: Date;
  /** win, loss or draw, from the person's side */
  result: 'win' | 'loss' | 'draw';
  rated: boolean;
  /** Full moves played (0 when the site didn't say) */
  moves: number;
  /** The other player's username, lower case */
  opponent: string;
}

/** Full moves in a PGN: "1. e4 e5 2. Nf3" is 2. Move numbers with "..." are continuations, not new moves. */
export function pgnMoves(pgn: string | undefined) {
  if (!pgn) return 0;
  const body = pgn.replace(/\[[^\]]*\]/g, '').replace(/\{[^}]*\}/g, '');
  return (body.match(/(^|\s)\d+\.(?!\.)/g) ?? []).length;
}

const notFound = (e: unknown) => e instanceof Error && /HTTP 404/.test(e.message);

/**
 * Neither site takes credentials from us, so a 401/403 is a block on our side (Cloudflare, rate
 * limit), never the person's fault. Report it as an outage so the day is retried, not a reconnect.
 */
function blocked(provider: string, e: unknown): never {
  if (e instanceof ProviderAuthError) throw new ProviderUnavailable(provider, `HTTP ${e.status ?? 403}`);
  throw e;
}

// ---------- Chess.com ----------

export interface ChesscomPlayer {
  username: string;
  /** Profile fields the person can edit, where the one-time ownership code goes. */
  name: string;
  location: string;
  joined: number;
}

export async function chesscomPlayer(username: string): Promise<ChesscomPlayer | null> {
  const u = await fetchJson<{ username: string; name?: string; location?: string; joined: number }>(
    `https://api.chess.com/pub/player/${encodeURIComponent(username.toLowerCase())}`,
    { headers: UA, provider: 'chesscom' },
  ).catch((e: unknown) => {
    if (notFound(e)) return null;
    return blocked('chesscom', e);
  });
  return u && { username: u.username, name: u.name ?? '', location: u.location ?? '', joined: u.joined };
}

/** Games that ended in [from, to). Chess.com files games by month, so each month in the window is read. */
export async function chesscomGames(username: string, from: Date, to: Date): Promise<ChessGame[]> {
  const me = username.toLowerCase();
  const out: ChessGame[] = [];
  const cur = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (cur < to) {
    const mm = String(cur.getUTCMonth() + 1).padStart(2, '0');
    const res = await fetchJson<{
      games: { url: string; end_time: number; rated: boolean; pgn?: string; white: { username: string; result: string }; black: { username: string; result: string } }[];
    }>(`https://api.chess.com/pub/player/${encodeURIComponent(me)}/games/${cur.getUTCFullYear()}/${mm}`, { headers: UA, provider: 'chesscom' }).catch(async (e: unknown) => {
      if (!notFound(e)) return blocked('chesscom', e);
      // Chess.com also answers 404 ("An internal error has occurred") for some live accounts'
      // current month, e.g. very active players. Only a missing profile means the account is gone.
      if (!(await chesscomPlayer(me))) throw new ProviderAuthError('chesscom');
      throw new ProviderUnavailable('chesscom', `HTTP 404 for ${cur.getUTCFullYear()}/${mm} games`);
    });
    for (const g of res.games) {
      const at = new Date(g.end_time * 1000);
      if (at < from || at >= to) continue;
      const side = g.white.username.toLowerCase() === me ? g.white : g.black;
      const other = side === g.white ? g.black : g.white;
      // Chess.com results: "win", or a reason for the loss/draw (checkmated, resigned, agreed, stalemate, ...).
      const draw = ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'].includes(side.result);
      out.push({ id: g.url.split('/').pop() ?? g.url, endedAt: at, result: side.result === 'win' ? 'win' : draw ? 'draw' : 'loss', rated: g.rated, moves: pgnMoves(g.pgn), opponent: other.username.toLowerCase() });
    }
    cur.setUTCMonth(cur.getUTCMonth() + 1);
  }
  return out;
}

// ---------- Lichess ----------

export interface LichessUser {
  username: string;
  bio: string;
  createdAt: number;
}

export async function lichessUser(username: string): Promise<LichessUser | null> {
  const u = await fetchJson<{ username: string; createdAt: number; disabled?: boolean; profile?: { bio?: string } }>(
    `https://lichess.org/api/user/${encodeURIComponent(username)}`,
    { headers: UA, provider: 'lichess' },
  ).catch((e: unknown) => {
    if (notFound(e)) return null;
    return blocked('lichess', e);
  });
  if (!u || u.disabled) return null;
  return { username: u.username, bio: u.profile?.bio ?? '', createdAt: u.createdAt };
}

/** Games that ended in [from, to), newest first (at most 300). */
export async function lichessGames(username: string, from: Date, to: Date): Promise<ChessGame[]> {
  const me = username.toLowerCase();
  const q = new URLSearchParams({ since: String(from.getTime()), until: String(to.getTime()), max: '300', moves: 'true', clocks: 'false', evals: 'false', opening: 'false' });
  const text = await fetchText(`https://lichess.org/api/games/user/${encodeURIComponent(me)}?${q}`, {
    headers: { ...UA, Accept: 'application/x-ndjson' },
    provider: 'lichess',
    timeoutMs: 30_000,
  }).catch((e: unknown) => {
    if (notFound(e)) throw new ProviderAuthError('lichess');
    return blocked('lichess', e);
  });
  const out: ChessGame[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const g = JSON.parse(line) as { id: string; rated: boolean; lastMoveAt: number; status: string; winner?: 'white' | 'black'; moves?: string; players: { white?: { user?: { id: string } }; black?: { user?: { id: string } } } };
    // Aborted games never really started.
    if (g.status === 'aborted' || g.status === 'started' || g.status === 'created') continue;
    const at = new Date(g.lastMoveAt);
    if (at < from || at >= to) continue;
    const color = g.players.white?.user?.id === me ? 'white' : 'black';
    const plies = g.moves ? g.moves.trim().split(/\s+/).length : 0;
    const opponent = (color === 'white' ? g.players.black?.user?.id : g.players.white?.user?.id) ?? 'anonymous';
    out.push({ id: g.id, endedAt: at, result: !g.winner ? 'draw' : g.winner === color ? 'win' : 'loss', rated: g.rated, moves: Math.ceil(plies / 2), opponent });
  }
  return out;
}
