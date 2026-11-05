import { fetchJson } from '../../../common/http.js';

// Todoist's official API (v1). People paste their personal API token (Settings → Integrations →
// Developer), so there's no app to register. The token is stored encrypted, like OAuth tokens.
const API = 'https://api.todoist.com/api/v1';

export async function todoistUser(token: string) {
  return fetchJson<{ id: string; email: string; full_name: string }>(`${API}/user`, { headers: { Authorization: `Bearer ${token}` }, provider: 'todoist' });
}

export interface CompletedTask {
  id: string;
  content: string;
  completedAt: Date;
  /** When the task was created, when Todoist says */
  addedAt?: Date;
  projectId?: string;
}

/** Tasks completed in [since, until), following pages (at most 1,000 tasks). */
export async function todoistCompleted(token: string, since: Date, until: Date, projectId?: string): Promise<CompletedTask[]> {
  const out: CompletedTask[] = [];
  let cursor: string | null = null;
  do {
    const q = new URLSearchParams({ since: since.toISOString(), until: until.toISOString(), limit: '200', ...(projectId ? { project_id: projectId } : {}), ...(cursor ? { cursor } : {}) });
    const r: { items: { id: string; content: string; completed_at: string; added_at?: string; project_id?: string }[]; next_cursor: string | null } = await fetchJson(
      `${API}/tasks/completed/by_completion_date?${q}`,
      { headers: { Authorization: `Bearer ${token}` }, provider: 'todoist' },
    );
    out.push(...r.items.map((t) => ({ id: t.id, content: t.content, completedAt: new Date(t.completed_at), addedAt: t.added_at ? new Date(t.added_at) : undefined, projectId: t.project_id })));
    cursor = r.next_cursor;
  } while (cursor && out.length < 1000);
  return out;
}
