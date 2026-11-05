import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes for the queries the app runs most: chat pages, the notification bell, the verification
 * sweep, proof-reuse checks, dashboards and the lifecycle crons. All IF NOT EXISTS, so it's safe to
 * run on a database that already has some of them.
 */
export class PerformanceIndexes1793800000000 implements MigrationInterface {
  name = 'PerformanceIndexes1793800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    // Chat: newest 50 visible messages, and older pages before a timestamp.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_messages_challenge_created_visible" ON "messages" ("challenge_id", "created_at" DESC) WHERE "hidden_at" IS NULL`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_messages_challenge_pinned" ON "messages" ("challenge_id") WHERE "pinned" AND "hidden_at" IS NULL`);
    // Notification bell: your newest, and the unread count.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_notifications_user_created" ON "notifications" ("user_id", "created_at" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_notifications_user_unread" ON "notifications" ("user_id") WHERE "read_at" IS NULL`);
    // "Same proof as another account" looks inside evidence->'fingerprints' with ?|, which needs GIN.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_verifications_fingerprints" ON "verifications" USING gin (("evidence" -> 'fingerprints'))`);
    // Settlement readiness and host views: a challenge's results by state.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_verifications_challenge_state" ON "verifications" ("challenge_id", "state")`);
    // Who's active in a challenge, and what someone's in.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_participants_challenge_status" ON "participants" ("challenge_id", "status")`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_participants_user_status" ON "participants" ("user_id", "status")`);
    // Lifecycle crons: open challenges that should start, live ones that should end.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_challenges_status_starts" ON "challenges" ("status", "starts_at")`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_challenges_status_ends" ON "challenges" ("status", "ends_at")`);
    // Proofs waiting for review, per participant and per challenge.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_proofs_participant_status" ON "proof_submissions" ("participant_id", "status")`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_proofs_challenge_status" ON "proof_submissions" ("challenge_id", "status")`);
    // Wallet history, newest first.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_credit_entries_user_created" ON "credit_entries" ("user_id", "created_at" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_ledger_entries_user_created" ON "ledger_entries" ("user_id", "created_at" DESC)`);
    // A challenge's feed, newest first.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_feed_items_challenge_created" ON "feed_items" ("challenge_id", "created_at" DESC)`);
    // Mutes are looked up per person and challenge on every post.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_chat_mutes_user_challenge" ON "chat_mutes" ("user_id", "challenge_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const name of [
      'IDX_messages_challenge_created_visible',
      'IDX_messages_challenge_pinned',
      'IDX_notifications_user_created',
      'IDX_notifications_user_unread',
      'IDX_verifications_fingerprints',
      'IDX_verifications_challenge_state',
      'IDX_participants_challenge_status',
      'IDX_participants_user_status',
      'IDX_challenges_status_starts',
      'IDX_challenges_status_ends',
      'IDX_proofs_participant_status',
      'IDX_proofs_challenge_status',
      'IDX_credit_entries_user_created',
      'IDX_ledger_entries_user_created',
      'IDX_feed_items_challenge_created',
      'IDX_chat_mutes_user_challenge',
    ]) {
      await queryRunner.query(`DROP INDEX IF EXISTS "${name}"`);
    }
  }
}
