import type { MigrationInterface, QueryRunner } from 'typeorm';

/** PDF books stored in small chunks, so the reader loads a few pages at a time. */
export class ReadingBookChunks1793100000000 implements MigrationInterface {
  name = 'ReadingBookChunks1793100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "reading_book_chunks" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "book_id" uuid NOT NULL, "index" integer NOT NULL, "first_page" integer NOT NULL, "last_page" integer NOT NULL, "size_bytes" integer NOT NULL, "data" bytea NOT NULL, CONSTRAINT "UQ_reading_book_chunks_book_index" UNIQUE ("book_id", "index"), CONSTRAINT "PK_reading_book_chunks" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_reading_book_chunks_book" ON "reading_book_chunks" ("book_id") `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "reading_book_chunks"`);
  }
}
