// Lists admin accounts, or sets one person's admin role, straight in the database. For when nobody
// can do it in the admin app (only a super admin can change roles there), e.g. the first super admin.
//
//   node scripts/admin-role.mjs                          list everyone with admin access
//   node scripts/admin-role.mjs you@example.com "Super admin"
//   node scripts/admin-role.mjs you@example.com none     remove admin access
//
// Uses DATABASE_URL from .env. The change is written to the audit log, like one made in the app.
import 'dotenv/config';
import pg from 'pg';

const ROLES = ['Super admin', 'Moderator', 'Risk analyst', 'Support', 'Finance (view only)'];
const [email, role] = process.argv.slice(2);

const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: /sslmode=require|neon\.tech/.test(process.env.DATABASE_URL ?? '') ? { rejectUnauthorized: false } : undefined });
await db.connect();
try {
  if (!email) {
    const { rows } = await db.query(`SELECT email, name, admin_role FROM users WHERE admin_role IS NOT NULL ORDER BY created_at`);
    if (!rows.length) console.log('Nobody has admin access yet.');
    for (const r of rows) console.log(`${r.admin_role.padEnd(20)} ${r.email}  (${r.name})`);
  } else {
    const next = role === 'none' ? null : role;
    if (next !== null && !ROLES.includes(next)) throw new Error(`Role must be one of: ${ROLES.join(', ')}, or none`);
    const { rows } = await db.query(`SELECT id, admin_role FROM users WHERE lower(email) = lower($1)`, [email]);
    if (!rows.length) throw new Error(`No account with ${email}. Sign up with that email first.`);
    if (rows[0].admin_role === 'Super admin' && next !== 'Super admin') {
      const { rows: supers } = await db.query(`SELECT count(*)::int AS n FROM users WHERE admin_role = 'Super admin'`);
      if (supers[0].n <= 1) throw new Error('That is the last super admin. Make someone else super admin first.');
    }
    await db.query('BEGIN');
    await db.query(`UPDATE users SET admin_role = $1 WHERE id = $2`, [next, rows[0].id]);
    await db.query(
      `INSERT INTO audit_entries (id, actor_id, actor_name, action, target, reason, meta, created_at, updated_at)
       VALUES (gen_random_uuid(), NULL, 'System (script)', $1, $2, 'Set from scripts/admin-role.mjs', '{}', now(), now())`,
      [next ? `Set admin role: ${next}` : 'Removed admin access', email.toLowerCase()],
    );
    await db.query('COMMIT');
    console.log(`${email}: ${rows[0].admin_role ?? 'no admin access'} → ${next ?? 'no admin access'}. Sign out of the admin app and back in to see it.`);
  }
} catch (e) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await db.end();
}
