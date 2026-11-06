import { describe, expect, it } from 'vitest';
import { publicConfig, sanitizeVerificationConfig } from '../challenges/verification-config.js';
import { ReadingAdapter } from '../verification/adapters/proof.adapters.js';
import type { AdapterContext } from '../verification/adapters/adapter.js';
import { bookFormat, paginate, titleFromName } from './books.js';
import { ReadingService } from './reading.service.js';

const bookId = '0b6f4d2a-5f0e-4a51-9c1e-2b7e2f0c9a11';
const q = { q: 'Who wrote it?', options: ['Ada', 'Grace'], answer: 1 };

describe('reading settings', () => {
  it('keeps a valid plan and fills defaults', () => {
    const c = sanitizeVerificationConfig({ reading: { bookId, plan: [[1, 10], [11, 20]] } });
    expect(c.reading).toMatchObject({ plan: [[1, 10], [11, 20]], minMinutes: 30, quiz: 'ai', passPercent: 60, attempts: 2, questionsPerDay: 5 });
    expect(c.reading?.questions).toBeUndefined();
  });

  it('rejects broken plans and questions', () => {
    expect(() => sanitizeVerificationConfig({ reading: { plan: [[1, 2]] } })).toThrow();
    expect(() => sanitizeVerificationConfig({ reading: { bookId, plan: [[5, 2]] } })).toThrow();
    expect(() => sanitizeVerificationConfig({ reading: { bookId, plan: [[1, 2]], quiz: 'host' } })).toThrow();
    expect(() => sanitizeVerificationConfig({ reading: { bookId, plan: [[1, 2]], quiz: 'host', questions: [[{ ...q, answer: 5 }]] } })).toThrow();
    expect(() => sanitizeVerificationConfig({ reading: { bookId, plan: [[1, 2]], quiz: 'host', questions: [[{ ...q, options: ['Ada', 'ada'] }]] } })).toThrow();
  });

  it('hides host answers from the public settings', () => {
    const c = sanitizeVerificationConfig({ reading: { bookId, plan: [[1, 2]], quiz: 'host', questions: [[q]] } });
    expect(c.reading?.questions).toHaveLength(1);
    expect(publicConfig(c).reading?.questions).toBeUndefined();
    expect(JSON.stringify(publicConfig(c))).not.toContain('Grace');
  });
});

describe('books', () => {
  it('detects formats from content', () => {
    expect(bookFormat(Buffer.from('%PDF-1.7 …'), 'x.bin')).toBe('pdf');
    expect(bookFormat(Buffer.from('hello'), 'notes.md')).toBe('md');
    expect(() => bookFormat(Buffer.from('hello'), 'virus.exe')).toThrow();
    expect(() => bookFormat(Buffer.from([0x68, 0, 0x69]), 'fake.txt')).toThrow();
  });

  it('splits long text into pages at paragraph breaks', () => {
    const para = 'word '.repeat(100).trim();
    const pages = paginate(Array.from({ length: 20 }, () => para).join('\n\n'));
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.every((p) => p.length <= 1900)).toBe(true);
    expect(pages.join(' ').split('word').length - 1).toBe(2000);
  });

  it('makes a title from the file name', () => {
    expect(titleFromName('atomic_habits-v2.pdf')).toBe('Atomic habits v2');
  });
});

describe('ReadingAdapter', () => {
  const to = new Date('2026-11-05T00:00:00Z');
  const ctx = (proofs: unknown[], now: Date) => ({ proofs, now, to }) as unknown as AdapterContext;
  const a = new ReadingAdapter();

  it('verifies a passed quiz, fails a failed one, waits during the day', async () => {
    expect((await a.day(ctx([{ status: 'auto_approved', note: 'Pages 1–10', durationSec: 1800, value: 80, payload: {} }], to))).outcome).toBe('verified');
    expect((await a.day(ctx([{ status: 'rejected', reviewReason: 'Quiz score 40%', payload: {} }], to))).outcome).toBe('failed');
    expect((await a.day(ctx([], new Date(to.getTime() - 3600_000)))).outcome).toBe('waiting');
    expect((await a.day(ctx([], to))).outcome).toBe('failed');
  });
});

describe('PDF chunks', () => {
  it('splits a book into chunks of CHUNK_PAGES pages, keeping every page in order', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const { splitPdf, CHUNK_PAGES } = await import('./books.js');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 20; i++) doc.addPage([300, 400]).drawText(`Page ${i}`, { x: 40, y: 200, size: 24, font });
    const chunks = await splitPdf(Buffer.from(await doc.save()));
    expect(CHUNK_PAGES).toBe(8);
    expect(chunks.map((c) => [c.index, c.firstPage, c.lastPage])).toEqual([
      [0, 1, 8],
      [1, 9, 16],
      [2, 17, 20],
    ]);
    for (const c of chunks) {
      const back = await PDFDocument.load(c.data);
      expect(back.getPageCount()).toBe(c.lastPage - c.firstPage + 1);
      expect(c.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    }
  });
});

describe('reading time', () => {
  function reader(lastPingAgoSecs: number | null) {
    const row = { activeSecs: 600, lastPingAt: lastPingAgoSecs === null ? null : new Date(Date.now() - lastPingAgoSecs * 1000), lastCheckAt: new Date(), checkAskedAt: null, checkToken: null, pagesSeen: [] as number[] };
    const svc = Object.create(ReadingService.prototype) as ReadingService & Record<string, unknown>;
    Object.assign(svc, {
      todayRow: async () => ({ cfg: {}, row, pages: [1, 75] }),
      progress: { save: async () => row },
      progressView: () => ({ activeSecs: row.activeSecs }),
    });
    return { svc, row };
  }

  it('counts the time between two close pings', async () => {
    const { svc, row } = reader(30);
    await svc.ping('u', 'c', 1);
    expect(row.activeSecs).toBe(630);
    expect(row.lastPingAt).not.toBeNull();
  });

  it('counts up to a pause, then stops the clock', async () => {
    const { svc, row } = reader(20);
    await svc.ping('u', 'c', 1, true);
    expect(row.activeSecs).toBe(620);
    expect(row.lastPingAt).toBeNull();
  });

  it('never counts the time away: the first ping after a pause starts a new stretch', async () => {
    const { svc, row } = reader(null);
    await svc.ping('u', 'c', 1);
    expect(row.activeSecs).toBe(600);
    expect(row.lastPingAt).not.toBeNull();
  });

  it('records every page shown since the last ping, not just the current one, within today\'s range', async () => {
    const { svc, row } = reader(30);
    await svc.ping('u', 'c', 18, false, [11, 12, 13, 14, 15, 16, 17, 99, 0]);
    expect(row.pagesSeen).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
  });

  it('counts nothing for a gap longer than a ping can be late', async () => {
    const { svc, row } = reader(300);
    await svc.ping('u', 'c', 1);
    expect(row.activeSecs).toBe(600);
  });
});
