import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Money integrity (security audit 2026-11-05):
 * - `purchases`: every Paystack checkout is recorded with its locked price before it opens (H4).
 * - One sponsorship per Solana transaction, so a signature can't confirm several (C1).
 * - One USDC send per transaction signature (L1).
 * - `credit_entries` is append-only, and `ledger_entries` can only move a pending row to its outcome:
 *   amounts, owners, kinds and refs never change and nothing is deleted (M4). Corrections are new rows.
 *
 * If duplicate signatures already exist, that unique index is skipped with a warning rather than
 * failing the deploy; see below.
 */
export class MoneyIntegrity1793900000000 implements MigrationInterface {
  name = 'MoneyIntegrity1793900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(
      `CREATE TABLE "purchases" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "reference" character varying(100) NOT NULL, "currency" character varying(8) NOT NULL, "amount_minor" numeric(20,0) NOT NULL, "credits" numeric(20,0) NOT NULL, "paid_minor" numeric(20,0), "status" character varying(10) NOT NULL DEFAULT 'pending', "detail" character varying(300), "settled_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_purchases" PRIMARY KEY ("id"), CONSTRAINT "CHK_purchases_positive" CHECK ("amount_minor" > 0 AND "credits" > 0))`,
    );
    await q(`CREATE INDEX "IDX_purchases_user" ON "purchases" ("user_id")`);
    await q(`CREATE UNIQUE INDEX "IDX_purchases_reference" ON "purchases" ("reference")`);
    await q(`CREATE INDEX "IDX_purchases_status" ON "purchases" ("status")`);

    // A unique index can't be built over existing duplicates. Those rows are exactly what the audit
    // found and need a manual look, but they mustn't stop the API booting: skip that index, say so
    // loudly, and rely on the app-level checks (which refuse any new duplicate) until it's cleaned up.
    const unique = async (name: string, table: string, column: string, where: string) => {
      const [{ n }] = (await queryRunner.query(`SELECT count(*)::int AS n FROM (SELECT "${column}" FROM "${table}" WHERE ${where} GROUP BY "${column}" HAVING count(*) > 1) d`)) as { n: number }[];
      if (n > 0) {
        console.warn(`[migration] ${name} skipped: ${n} duplicate ${table}.${column} value(s). Investigate them, then create the index by hand.`);
        return;
      }
      await q(`CREATE UNIQUE INDEX "${name}" ON "${table}" ("${column}") WHERE ${where}`);
    };
    await unique('UQ_sponsor_contributions_signature', 'sponsor_contributions', 'signature', `"signature" IS NOT NULL`);
    await unique('UQ_sponsor_contributions_fee_signature', 'sponsor_contributions', 'fee_signature', `"fee_signature" IS NOT NULL`);
    await unique('UQ_ledger_entries_sent_signature', 'ledger_entries', 'signature', `"kind" = 'sent' AND "signature" IS NOT NULL`);

    await q(`CREATE OR REPLACE FUNCTION money_rows_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% is append-only: rows cannot be deleted', TG_TABLE_NAME;
  END IF;
  IF TG_TABLE_NAME = 'credit_entries' THEN
    RAISE EXCEPTION 'credit_entries is append-only: add a correcting entry instead';
  END IF;
  -- ledger_entries: only a pending (or failed) row may move to its outcome.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.ref IS DISTINCT FROM OLD.ref OR NEW.challenge_id IS DISTINCT FROM OLD.challenge_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ledger_entries: amount, owner, kind and ref never change';
  END IF;
  IF OLD.status = 'confirmed' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.signature IS DISTINCT FROM OLD.signature) THEN
    RAISE EXCEPTION 'ledger_entries: a confirmed entry is final';
  END IF;
  RETURN NEW;
END $$`);
    await q(`CREATE TRIGGER "TRG_credit_entries_append_only" BEFORE UPDATE OR DELETE ON "credit_entries" FOR EACH ROW EXECUTE FUNCTION money_rows_append_only()`);
    await q(`CREATE TRIGGER "TRG_ledger_entries_append_only" BEFORE UPDATE OR DELETE ON "ledger_entries" FOR EACH ROW EXECUTE FUNCTION money_rows_append_only()`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TRIGGER IF EXISTS "TRG_ledger_entries_append_only" ON "ledger_entries"`);
    await q(`DROP TRIGGER IF EXISTS "TRG_credit_entries_append_only" ON "credit_entries"`);
    await q(`DROP FUNCTION IF EXISTS money_rows_append_only()`);
    await q(`DROP INDEX IF EXISTS "UQ_ledger_entries_sent_signature"`);
    await q(`DROP INDEX IF EXISTS "UQ_sponsor_contributions_fee_signature"`);
    await q(`DROP INDEX IF EXISTS "UQ_sponsor_contributions_signature"`);
    await q(`DROP TABLE "purchases"`);
  }
}
