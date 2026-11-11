import { afterEach, describe, expect, it, vi } from 'vitest';
import { busy, BUSY_MESSAGE } from '../../common/groq.js';
import { AssistantService } from './assistant.service.js';

describe('Assistant limits per person', () => {
  afterEach(() => {
    delete process.env.ASSISTANT_PER_10_MIN;
    vi.restoreAllMocks();
  });

  const service = () => {
    const s = new AssistantService({} as never, {} as never, {} as never, {} as never, {} as never);
    const reply = vi.spyOn(s, 'reply').mockResolvedValue({ answer: 'ok' });
    return { s, reply };
  };
  const q = [{ role: 'user' as const, content: 'How do I withdraw?' }];

  it('answers up to the limit, then says the request is processing with a wait', async () => {
    process.env.ASSISTANT_PER_10_MIN = '2';
    const { s, reply } = service();
    expect(await s.ask('u:1', q)).toEqual({ answer: 'ok' });
    expect(await s.ask('u:1', q)).toEqual({ answer: 'ok' });
    expect(await s.ask('u:1', q)).toMatchObject({ answer: BUSY_MESSAGE, busy: true, retryAfter: expect.any(Number) });
    // Someone else isn't affected.
    expect(await s.ask('u:2', q)).toEqual({ answer: 'ok' });
    expect(reply).toHaveBeenCalledTimes(3);
  });

  it('one question at a time per person', async () => {
    const { s, reply } = service();
    let finish!: (v: { answer: string }) => void;
    reply.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const first = s.ask('ip:1.2.3.4', q);
    expect(await s.ask('ip:1.2.3.4', q)).toMatchObject({ busy: true, retryAfter: 5 });
    finish({ answer: 'ok' });
    expect(await first).toEqual({ answer: 'ok' });
  });

  it('turns a full Groq budget into the processing message, without counting it', async () => {
    process.env.ASSISTANT_PER_10_MIN = '1';
    const { s, reply } = service();
    reply.mockRejectedValueOnce(busy(12));
    expect(await s.ask('u:1', q)).toEqual({ answer: BUSY_MESSAGE, busy: true, retryAfter: 12 });
    expect(await s.ask('u:1', q)).toEqual({ answer: 'ok' });
  });
});
