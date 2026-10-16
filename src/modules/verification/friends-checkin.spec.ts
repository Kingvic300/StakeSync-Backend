import { describe, expect, it } from 'vitest';
import { metresBetween, ProofsService } from './proofs.service.js';

const start = new Date(Date.now() - 2 * 86_400_000);
const challenge = (cfg: object, extra: object = {}) => ({
  id: 'c1',
  slug: 'c',
  creatorId: 'host',
  orgId: null,
  providers: ['friends', 'checkin'],
  startsAt: start,
  endsAt: new Date(start.getTime() + 30 * 86_400_000),
  periodSecs: 86_400,
  periodCount: 30,
  verificationConfig: cfg,
  ...extra,
});

function service(o: { proof?: object; challenge?: object; member?: boolean; earlier?: object[]; participant?: object }) {
  const updates: Record<string, unknown>[] = [];
  const saved: Record<string, unknown>[] = [];
  const svc = new ProofsService(
    {
      findOneBy: async () => (o.proof ? { ...o.proof } : null),
      find: async () => o.earlier ?? [],
      existsBy: async () => (o.earlier ?? []).length > 0,
      update: async (_: unknown, v: Record<string, unknown>) => updates.push(v),
      create: (v: object) => v,
      save: async (v: Record<string, unknown>) => (saved.push(v), { ...v, id: 'p9', createdAt: new Date() }),
    } as never,
    {
      findOneBy: async () => ({ id: 'part1', baseline: {}, ...o.participant }),
      existsBy: async () => o.member ?? true,
      update: async (_: unknown, v: Record<string, unknown>) => updates.push(v),
    } as never,
    { findOneBy: async () => o.challenge ?? challenge({ friends: { minConfirms: 2 } }) } as never,
    {} as never,
    { findOneBy: async () => null } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { emit: () => true } as never,
    {} as never,
    {} as never,
  );
  return { svc, updates, saved };
}

const claim = (votes: Record<string, { confirm: boolean }> = {}) => ({ id: 'p1', userId: 'runner', challengeId: 'c1', kind: 'claim', status: 'pending_review', payload: { votes } });

describe('friend check', () => {
  it('needs enough members, and more confirms than denials', async () => {
    const one = service({ proof: claim() });
    await expect(one.svc.voteClaim('m1', 'p1', true)).resolves.toMatchObject({ status: 'pending_review', confirms: 1, needed: 2 });
    const two = service({ proof: claim({ m1: { confirm: true } }) });
    await expect(two.svc.voteClaim('m2', 'p1', true)).resolves.toMatchObject({ status: 'approved', confirms: 2 });
    expect(two.updates[0]).toMatchObject({ status: 'approved', reviewReason: 'Confirmed by 2 members' });
    const split = service({ proof: claim({ m1: { confirm: true }, m2: { confirm: false } }) });
    await expect(split.svc.voteClaim('m3', 'p1', false, 'I was with them, they skipped')).resolves.toMatchObject({ status: 'rejected', denies: 2 });
  });

  it('lets the host settle it alone, and never the person themselves', async () => {
    await expect(service({ proof: claim() }).svc.voteClaim('host', 'p1', true)).resolves.toMatchObject({ status: 'approved' });
    await expect(service({ proof: claim() }).svc.voteClaim('runner', 'p1', true)).rejects.toThrow(/own day/);
    await expect(service({ proof: claim(), member: false }).svc.voteClaim('stranger', 'p1', true)).rejects.toThrow(/Only members/);
    await expect(service({ proof: claim() }).svc.voteClaim('m1', 'p1', false)).rejects.toThrow(/why/);
  });
});

describe('location check-in', () => {
  const gym = { name: 'Gym', lat: 6.4281, lng: 3.4219 };
  const cfg = (extra: object = {}) => challenge({ checkin: { place: gym, radiusM: 150, ...extra } });

  it('measures distance in metres', () => {
    expect(Math.round(metresBetween(gym, { lat: 6.4281, lng: 3.4229 }))).toBe(110);
  });

  it('counts a check-in near the place and refuses one far away or too rough', async () => {
    const near = service({ challenge: cfg() });
    await expect(near.svc.submitCheckin('u1', 'c', { lat: 6.4285, lng: 3.4221, accuracy: 20 })).resolves.toMatchObject({ status: 'auto_approved', place: 'Gym' });
    await expect(service({ challenge: cfg() }).svc.submitCheckin('u1', 'c', { lat: 6.45, lng: 3.42, accuracy: 20 })).rejects.toThrow(/km from Gym/);
    await expect(service({ challenge: cfg() }).svc.submitCheckin('u1', 'c', { lat: 6.4281, lng: 3.4219, accuracy: 500 })).rejects.toThrow(/too rough/);
  });

  it('holds a suspicious location for review and says when to check out', async () => {
    const fake = service({ challenge: cfg({ minMinutes: 45 }), earlier: [{ id: 'e1', period: 0, payload: { lat: 6.4285, lng: 3.4221 } }] });
    const r = await fake.svc.submitCheckin('u1', 'c', { lat: 6.4285, lng: 3.4221, accuracy: 0 });
    expect(r.status).toBe('pending_review');
    expect(fake.saved[0].flags).toEqual(['Location accuracy looks simulated', 'Exactly the same location as an earlier day']);
    expect(r.checkOutAfter).not.toBeNull();
  });

  it('uses each person’s own place, which locks after the first check-in', async () => {
    const own = challenge({ checkin: { radiusM: 150 } });
    await expect(service({ challenge: own }).svc.submitCheckin('u1', 'c', { lat: 6.4, lng: 3.4, accuracy: 10 })).rejects.toThrow(/Save the place/);
    await expect(service({ challenge: own, participant: { baseline: { place: gym } } }).svc.submitCheckin('u1', 'c', { lat: 6.4281, lng: 3.4219, accuracy: 10 })).resolves.toMatchObject({ place: 'Gym' });
    await expect(service({ challenge: own }).svc.setCheckinPlace('u1', 'c', gym)).resolves.toMatchObject({ place: gym });
    await expect(service({ challenge: own, earlier: [{ id: 'e1' }] }).svc.setCheckinPlace('u1', 'c', gym)).rejects.toThrow(/locked/);
    await expect(service({ challenge: cfg() }).svc.setCheckinPlace('u1', 'c', gym)).rejects.toThrow(/Everyone checks in/);
  });
});
