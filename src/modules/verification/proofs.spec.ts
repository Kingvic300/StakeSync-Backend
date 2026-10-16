import { photoMetadataFlags, reviewAgainstRules } from './auto-review.js';
import { videoRecordedAt, videoType } from './video-meta.js';
import { countReps, ProofsService } from './proofs.service.js';

const cycle = (low: number, high: number) => [high, (high + low) / 2, low, (high + low) / 2, high];

describe('server-side rep counting', () => {
  it('counts full push-up cycles', () => {
    expect(countReps(Array.from({ length: 10 }, () => cycle(70, 170)).flat(), 'pushups')).toBe(10);
  });

  it('ignores half reps that never go low enough', () => {
    expect(countReps(Array.from({ length: 10 }, () => cycle(110, 170)).flat(), 'pushups')).toBe(0);
  });

  it('counts push-ups that bottom out where the app counts them (just under 95°)', () => {
    expect(countReps(Array.from({ length: 5 }, () => cycle(93, 158)).flat(), 'pushups')).toBe(5);
  });

  it('counts squats and sit-ups the way the app does', () => {
    expect(countReps(Array.from({ length: 4 }, () => cycle(90, 170)).flat(), 'squats')).toBe(4);
    // Sit-ups: lying back opens the hip past 120°, sitting up closes it under 70°.
    expect(countReps(Array.from({ length: 3 }, () => [130, 60, 130]).flat(), 'situps')).toBe(3);
  });

  it('needs hysteresis: jitter around one threshold is one rep at most', () => {
    expect(countReps([170, 85, 95, 85, 95, 85, 160], 'pushups')).toBe(1);
  });
});

describe('host review', () => {
  const proof = { id: 'p1', userId: 'runner', challengeId: 'c1', status: 'pending_review' };
  const setup = (challenge: object, member: object | null = null) => {
    const updated: unknown[] = [];
    const svc = new ProofsService(
      { findOneBy: async () => ({ ...proof }), update: async (_: unknown, v: unknown) => updated.push(v) } as never,
      {} as never,
      { findOneBy: async () => ({ id: 'c1', creatorId: 'creator', orgId: null, ...challenge }) } as never,
      {} as never,
      { findOneBy: async () => member } as never,
      {} as never,
      {} as never,
      {} as never,
      { log: async () => undefined } as never,
      { emit: () => true } as never,
      {} as never,
      {} as never,
    );
    return { svc, updated };
  };

  it('lets the creator approve a submission', async () => {
    const { svc, updated } = setup({});
    await expect(svc.hostReview('creator', 'p1', true, 'Looks good')).resolves.toEqual({ status: 'approved' });
    expect(updated).toHaveLength(1);
  });

  it('refuses people who don’t host the challenge', async () => {
    const { svc, updated } = setup({});
    await expect(svc.hostReview('stranger', 'p1', false, 'Nope')).rejects.toThrow(/host/);
    expect(updated).toHaveLength(0);
  });

  it('never lets anyone review their own submission', async () => {
    const { svc } = setup({ creatorId: 'runner' });
    await expect(svc.hostReview('runner', 'p1', true, 'Mine')).rejects.toThrow(/your own/);
  });

  it('lets admins of the hosting organization review, but not moderators or members', async () => {
    await expect(setup({ orgId: 'o1' }, { role: 'Admin' }).svc.hostReview('admin', 'p1', true, 'Fine')).resolves.toEqual({ status: 'approved' });
    await expect(setup({ orgId: 'o1' }, { role: 'Moderator' }).svc.hostReview('mod', 'p1', true, 'Fine')).rejects.toThrow(/host/);
    await expect(setup({ orgId: 'o1' }, { role: 'Member' }).svc.hostReview('member', 'p1', true, 'Fine')).rejects.toThrow(/host/);
  });
});

describe('unreviewed proofs', () => {
  const DAY = 86_400;
  // A 10-day challenge that started 3 days ago, with a 2-day dispute window.
  const now = new Date('2026-10-13T12:00:00Z');
  const challenge = {
    id: 'c1',
    startsAt: new Date(now.getTime() - 3 * DAY * 1000),
    periodSecs: DAY,
    periodCount: 10,
    disputeWindowSecs: 2 * DAY,
    verificationConfig: { camera: { exercise: 'pushups', reps: 50 } },
  };
  // A clean push-up set done midway through the given day.
  const set = (period: number) => {
    const at = new Date(challenge.startsAt.getTime() + (period + 0.5) * DAY * 1000);
    return { kind: 'camera', value: 40, durationSec: 60, createdAt: at, payload: { exercise: 'pushups', startedAt: at.toISOString(), recount: 40, samples: 600 } };
  };
  const run = async (period: number, flags: string[] = [], at = now, extra: object = {}) => {
    const updates: unknown[] = [];
    const emitted: unknown[] = [];
    const svc = new ProofsService(
      {
        find: async () => [{ id: 'p1', userId: 'u1', challengeId: 'c1', period, flags, status: 'pending_review', ...set(period), ...extra }],
        update: async (_: unknown, v: unknown) => (updates.push(v), { affected: 1 }),
      } as never,
      {} as never,
      { findBy: async () => [challenge] } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { emit: (...a: unknown[]) => emitted.push(a) } as never,
      {} as never,
      {} as never,
    );
    return { n: await svc.approveOverdue(at), updates, emitted };
  };

  it('checks a proof against the challenge rules once the host’s 24 hours have passed, and approves it if it passes', async () => {
    // Day 1 ended 2 days ago.
    const r = await run(0);
    expect(r.n).toBe(1);
    expect(r.updates[0]).toMatchObject({ status: 'approved', payload: { autoReview: { passed: true } } });
    expect(r.emitted).toHaveLength(1);
  });

  it('rejects an unreviewed proof that breaks the challenge rules, naming the rule', async () => {
    const r = await run(0, [], now, { payload: { ...set(0).payload, exercise: 'squats' } });
    expect(r.updates[0]).toMatchObject({ status: 'rejected' });
    expect((r.updates[0] as { reviewReason: string }).reviewReason).toMatch(/exercise is push-ups/);
  });

  it('leaves it with the host while the window is still open', async () => {
    // Day 3 ended at "now - 0 days"; the window runs another 24 hours.
    expect((await run(2)).n).toBe(0);
  });

  it('still auto-approves a proof picked only for a random spot check', async () => {
    expect((await run(0, ['Random quality check'])).updates[0]).toMatchObject({ status: 'approved' });
  });

  it('never auto-approves a flagged proof, even after the host’s window', async () => {
    expect((await run(0, ['120 reps in 30 seconds, faster than people can do them'])).n).toBe(0);
  });

  it('rejects a flagged proof nobody confirmed by the final cutoff, leaving time to dispute', async () => {
    // Settlement is 12 days after the start; the cutoff leaves 24 hours of the 2-day dispute window.
    const late = new Date(challenge.startsAt.getTime() + 11 * DAY * 1000 + 3600_000);
    const r = await run(0, ['120 reps in 30 seconds, faster than people can do them'], late);
    expect(r.updates[0]).toMatchObject({ status: 'rejected' });
    expect((r.updates[0] as { reviewReason: string }).reviewReason).toMatch(/Dispute the day/);
    // Not yet at the cutoff: still waiting for a person.
    const early = new Date(challenge.startsAt.getTime() + 11 * DAY * 1000 - 3600_000);
    expect((await run(0, ['120 reps in 30 seconds, faster than people can do them'], early)).n).toBe(0);
  });
});

describe('rule check for unreviewed proofs', () => {
  const start = new Date('2026-10-01T00:00:00Z');
  const c = { startsAt: start, periodSecs: 86_400, verificationConfig: { camera: { exercise: 'pushups', reps: 50 } } } as never;
  const photo = (over: object = {}) =>
    ({ kind: 'photo', period: 2, createdAt: new Date('2026-10-03T18:00:00Z'), takenAt: new Date('2026-10-03T17:55:00Z'), fileKey: 'k', flags: [], payload: {}, ...over }) as never;
  const sharp = { width: 1200, height: 900, stdev: 40 };

  it('passes a clear photo taken and sent on the right day', () => {
    expect(reviewAgainstRules(photo(), c, sharp).passed).toBe(true);
  });

  it('fails a photo taken on an earlier day', () => {
    const r = reviewAgainstRules(photo({ takenAt: new Date('2026-09-30T12:00:00Z') }), c, sharp);
    expect(r.passed).toBe(false);
    expect(r.checks.find((x) => !x.ok)?.rule).toBe('Taken during day 3');
  });

  it('fails a blank or tiny image', () => {
    expect(reviewAgainstRules(photo(), c, { width: 1200, height: 900, stdev: 1 }).passed).toBe(false);
    expect(reviewAgainstRules(photo(), c, { width: 120, height: 90, stdev: 40 }).passed).toBe(false);
  });

  it('fails a photo whose file can’t be read', () => {
    expect(reviewAgainstRules(photo(), c, null).passed).toBe(false);
  });

  it('checks a video’s length and recording day instead of its pixels', () => {
    const clip = (over: object = {}) => photo({ payload: { media: 'video' }, durationSec: 20, ...over })
    expect(reviewAgainstRules(clip(), c, null).passed).toBe(true)
    expect(reviewAgainstRules(clip({ durationSec: 90 }), c, null).checks.find((x) => !x.ok)?.rule).toBe('Between 2 and 60 seconds long')
    expect(reviewAgainstRules(clip({ takenAt: new Date('2026-09-28T10:00:00Z') }), c, null).passed).toBe(false)
  });

  it('accepts a photo without a capture time, using when it was sent', () => {
    expect(reviewAgainstRules(photo({ takenAt: null }), c, sharp).passed).toBe(true);
  });
});

describe('photo metadata', () => {
  const w = { start: new Date('2026-10-05T00:00:00Z'), end: new Date('2026-10-06T00:00:00Z'), day: 5, now: new Date('2026-10-05T20:00:00Z') }
  const m = (over: object = {}) => ({ takenAt: new Date('2026-10-05T19:00:00Z'), modifiedAt: null, zoned: true, software: null, ...over })

  it('passes a photo taken that day', () => {
    expect(photoMetadataFlags(m(), w)).toEqual([])
  })

  it('reports how far before the day an old photo was taken', () => {
    expect(photoMetadataFlags(m({ takenAt: new Date('2026-10-02T09:00:00Z') }), w)[0]).toMatch(/3 days before day 5/)
  })

  it('gives photos without a timezone room for the camera clock', () => {
    expect(photoMetadataFlags(m({ takenAt: new Date('2026-10-04T16:00:00Z'), zoned: false }), w)).toEqual([])
    expect(photoMetadataFlags(m({ takenAt: new Date('2026-10-04T16:00:00Z'), zoned: true }), w)).toHaveLength(1)
  })

  it('flags capture times in the future, later edits and editing apps', () => {
    expect(photoMetadataFlags(m({ takenAt: new Date('2026-10-08T00:00:00Z') }), w).join()).toMatch(/in the future/)
    expect(photoMetadataFlags(m({ modifiedAt: new Date('2026-10-05T23:30:00Z') }), w).join()).toMatch(/Edited 5 hours after/)
    expect(photoMetadataFlags(m({ software: 'Adobe Photoshop 25.0' }), w).join()).toMatch(/editing app/)
    expect(photoMetadataFlags(m({ software: 'iOS 18.1' }), w)).toEqual([])
  })
})

describe('video metadata', () => {
  /** A minimal MP4: an ftyp box, then an mvhd box holding the recording time. */
  const mp4 = (when: Date, brand = 'isom') => {
    const ftyp = Buffer.alloc(16)
    ftyp.writeUInt32BE(16, 0)
    ftyp.write('ftyp', 4, 'latin1')
    ftyp.write(brand, 8, 'latin1')
    const mvhd = Buffer.alloc(20)
    mvhd.writeUInt32BE(20, 0)
    mvhd.write('mvhd', 4, 'latin1')
    mvhd.writeUInt32BE(Math.floor(when.getTime() / 1000) + 2_082_844_800, 12)
    return Buffer.concat([ftyp, mvhd])
  }

  it('reads when an MP4 was recorded', () => {
    expect(videoRecordedAt(mp4(new Date('2026-10-05T08:30:00Z')))?.toISOString()).toBe('2026-10-05T08:30:00.000Z')
  })

  it('recognises clips by their bytes, not their claimed type', () => {
    expect(videoType(mp4(new Date()))).toBe('video/mp4')
    expect(videoType(mp4(new Date(), 'qt  '))).toBe('video/quicktime')
    expect(videoType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('video/webm')
    expect(videoType(Buffer.from('not a video at all'))).toBeNull()
  })

  it('has no date for clips without a clock', () => {
    expect(videoRecordedAt(mp4(new Date('1904-01-01T00:00:00Z')))).toBeNull()
  })
})
