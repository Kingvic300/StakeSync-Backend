import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes for the paginated revenue feed, the history pages and the photo duplicate check: each reads the newest rows
 * of one kind first, so these let Postgres stop after one page instead of scanning the table.
 */
export class FeedIndexes1795500000000 implements MigrationInterface {
  name = 'FeedIndexes1795500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_credit_entries_kind_created" ON "credit_entries" ("kind", "created_at" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_purchases_status_settled" ON "purchases" ("status", "settled_at" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_withdrawals_status_paid" ON "withdrawals" ("status", "paid_at" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_proof_submissions_kind_created" ON "proof_submissions" ("kind", "created_at" DESC)`);
    // History pages: newest decision first.
    await q(`CREATE INDEX IF NOT EXISTS "IDX_proof_submissions_decided" ON "proof_submissions" ((COALESCE("reviewed_at", "created_at")) DESC, "id" DESC) WHERE "status" <> 'pending_review'`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_disputes_decided" ON "disputes" ((COALESCE("decided_at", "updated_at")) DESC, "id" DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS "IDX_credit_entries_created" ON "credit_entries" ("created_at" DESC, "id" DESC)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS "IDX_credit_entries_created"`);
    await q(`DROP INDEX IF EXISTS "IDX_disputes_decided"`);
    await q(`DROP INDEX IF EXISTS "IDX_proof_submissions_decided"`);
    await q(`DROP INDEX IF EXISTS "IDX_proof_submissions_kind_created"`);
    await q(`DROP INDEX IF EXISTS "IDX_withdrawals_status_paid"`);
    await q(`DROP INDEX IF EXISTS "IDX_purchases_status_settled"`);
    await q(`DROP INDEX IF EXISTS "IDX_credit_entries_kind_created"`);
  }
}
