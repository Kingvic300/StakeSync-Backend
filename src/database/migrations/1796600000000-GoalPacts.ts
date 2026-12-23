import type { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `"id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`;

/** Goal Pact: goals with email check-ins and up to two accountability partners. */
export class GoalPacts1796600000000 implements MigrationInterface {
  name = 'GoalPacts1796600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "pacts" (${BASE}, "owner_id" uuid NOT NULL, "goal" character varying(200) NOT NULL, "reason" character varying(500), "rhythm" character varying(10) NOT NULL, "timezone" character varying(64) NOT NULL, "starts_on" date NOT NULL, "deadline" date NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'active', "next_check_in_at" TIMESTAMP WITH TIME ZONE, "resumed_at" TIMESTAMP WITH TIME ZONE, "show_on_profile" boolean NOT NULL DEFAULT false, "finished_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_pacts" PRIMARY KEY ("id"), CONSTRAINT "FK_pacts_owner" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_pacts_owner" ON "pacts" ("owner_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_pacts_status_next" ON "pacts" ("status", "next_check_in_at")`);

    await queryRunner.query(
      `CREATE TABLE "pact_partners" (${BASE}, "pact_id" uuid NOT NULL, "email" character varying(320) NOT NULL, "name" character varying(80), "user_id" uuid, "status" character varying(10) NOT NULL DEFAULT 'invited', "token_hash" character varying(64) NOT NULL, "invited_at" TIMESTAMP WITH TIME ZONE NOT NULL, "responded_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_pact_partners" PRIMARY KEY ("id"), CONSTRAINT "FK_pact_partners_pact" FOREIGN KEY ("pact_id") REFERENCES "pacts"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_pact_partners_pact" ON "pact_partners" ("pact_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_pact_partners_user" ON "pact_partners" ("user_id")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_pact_partners_token" ON "pact_partners" ("token_hash")`);
    // The same person can't hold two places on one pact. Expired and removed rows stay as history.
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_pact_partners_open" ON "pact_partners" ("pact_id", "email") WHERE status IN ('invited', 'accepted')`);

    await queryRunner.query(
      `CREATE TABLE "pact_check_ins" (${BASE}, "pact_id" uuid NOT NULL, "due_at" TIMESTAMP WITH TIME ZONE NOT NULL, "is_final" boolean NOT NULL DEFAULT false, "status" character varying(10) NOT NULL DEFAULT 'waiting', "answer" character varying(6), "note" character varying(500), "answered_at" TIMESTAMP WITH TIME ZONE, "missed_at" TIMESTAMP WITH TIME ZONE, "is_late" boolean NOT NULL DEFAULT false, "token_hash" character varying(64) NOT NULL, CONSTRAINT "PK_pact_check_ins" PRIMARY KEY ("id"), CONSTRAINT "UQ_pact_check_ins_due" UNIQUE ("pact_id", "due_at"), CONSTRAINT "FK_pact_check_ins_pact" FOREIGN KEY ("pact_id") REFERENCES "pacts"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_pact_check_ins_status" ON "pact_check_ins" ("status")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_pact_check_ins_token" ON "pact_check_ins" ("token_hash")`);

    await queryRunner.query(
      `CREATE TABLE "pact_reactions" (${BASE}, "check_in_id" uuid NOT NULL, "partner_id" uuid NOT NULL, "type" character varying(5) NOT NULL, CONSTRAINT "PK_pact_reactions" PRIMARY KEY ("id"), CONSTRAINT "UQ_pact_reactions_once" UNIQUE ("check_in_id", "partner_id"), CONSTRAINT "FK_pact_reactions_check_in" FOREIGN KEY ("check_in_id") REFERENCES "pact_check_ins"("id") ON DELETE CASCADE, CONSTRAINT "FK_pact_reactions_partner" FOREIGN KEY ("partner_id") REFERENCES "pact_partners"("id") ON DELETE CASCADE)`,
    );

    await queryRunner.query(
      `CREATE TABLE "pact_emails" (${BASE}, "pact_id" uuid NOT NULL, "check_in_id" uuid, "recipient" character varying(320) NOT NULL, "type" character varying(10) NOT NULL, "unique_key" character varying(160) NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'queued', "data" jsonb NOT NULL DEFAULT '{}', "attempts" integer NOT NULL DEFAULT 0, "next_attempt_at" TIMESTAMP WITH TIME ZONE NOT NULL, "sent_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_pact_emails" PRIMARY KEY ("id"), CONSTRAINT "FK_pact_emails_pact" FOREIGN KEY ("pact_id") REFERENCES "pacts"("id") ON DELETE CASCADE, CONSTRAINT "FK_pact_emails_check_in" FOREIGN KEY ("check_in_id") REFERENCES "pact_check_ins"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_pact_emails_key" ON "pact_emails" ("unique_key")`);
    await queryRunner.query(`CREATE INDEX "IDX_pact_emails_pact" ON "pact_emails" ("pact_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_pact_emails_check_in" ON "pact_emails" ("check_in_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_pact_emails_due" ON "pact_emails" ("status", "next_attempt_at")`);

    await queryRunner.query(`CREATE TABLE "pact_invite_blocks" (${BASE}, "email" character varying(320) NOT NULL, CONSTRAINT "PK_pact_invite_blocks" PRIMARY KEY ("id"))`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_pact_invite_blocks_email" ON "pact_invite_blocks" ("email")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const t of ['pact_invite_blocks', 'pact_emails', 'pact_reactions', 'pact_check_ins', 'pact_partners', 'pacts']) await queryRunner.query(`DROP TABLE "${t}"`);
  }
}
