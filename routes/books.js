// Businesses, the people in them, and the site admin's user list.
import { Router } from 'express';
import { createBook, tx } from '../lib/db.js';
import { hashPassword, tempPassword, validEmail } from '../lib/auth.js';
import { ROLES, can, need } from '../lib/access.js';
import { cleanProfile } from '../lib/profile.js';

const cleanBook = b => ({
  id: b.id, name: b.name, kind: b.kind, legal_name: b.legal_name, address: b.address, email: b.email,
  phone: b.phone, invoice_footer: b.invoice_footer, next_invoice_no: b.next_invoice_no, profile: cleanProfile(b.profile || {}),
});

export function booksRoutes(pool, loadBook) {
  const r = Router();

  r.get('/api/me', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.kind, m.role FROM book_members m JOIN books b ON b.id = m.book_id
       WHERE m.user_id = $1 ORDER BY lower(b.name)`, [req.user.id]);
    res.json({ id: req.user.id, email: req.user.email, name: req.user.name, isAdmin: req.user.is_admin, books: rows });
  });

  // Anyone signed in can start a business; they become its owner.
  r.post('/api/books', async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const kind = req.body?.kind === 'personal' ? 'personal' : 'business';
    if (!name) return res.status(400).json({ error: 'Give the business a name.' });
    const id = await tx(pool, c => createBook(c, { name, kind, ownerId: req.user.id }));
    res.json({ id });
  });

  r.get('/api/b/:bookId', loadBook, (req, res) => res.json({ book: cleanBook(req.book), role: req.role }));

  r.patch('/api/b/:bookId', loadBook, need('settings'), async (req, res) => {
    const b = { ...req.book };
    for (const k of ['name', 'legal_name', 'address', 'email', 'phone', 'invoice_footer']) {
      if (req.body?.[k] !== undefined) b[k] = String(req.body[k]).slice(0, k === 'address' || k === 'invoice_footer' ? 600 : 120);
    }
    if (req.body?.next_invoice_no !== undefined) b.next_invoice_no = Math.max(1, parseInt(req.body.next_invoice_no, 10) || 1);
    if (!b.name.trim()) return res.status(400).json({ error: 'Name required.' });
    // The CPA profile: merged over what's saved, so a form that sends part of it keeps the rest.
    const profile = req.body?.profile && typeof req.body.profile === 'object' ? cleanProfile({ ...(req.book.profile || {}), ...req.body.profile }) : null;
    await pool.query(`UPDATE books SET name=$2, legal_name=$3, address=$4, email=$5, phone=$6, invoice_footer=$7, next_invoice_no=$8, profile = COALESCE($9, profile) WHERE id=$1`,
      [b.id, b.name.trim(), b.legal_name, b.address, b.email, b.phone, b.invoice_footer, b.next_invoice_no, profile && JSON.stringify(profile)]);
    res.json({ ok: true, profile });
  });

  r.delete('/api/b/:bookId', loadBook, need('owner'), async (req, res) => {
    if (String(req.body?.confirm || '') !== req.book.name) return res.status(400).json({ error: 'Type the business name exactly to confirm.' });
    await pool.query('DELETE FROM books WHERE id = $1', [req.book.id]);
    res.json({ ok: true });
  });

  // People ------------------------------------------------------------
  r.get('/api/b/:bookId/members', loadBook, async (req, res) => {
    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.name, m.role, m.added_at, u.must_change_password AS pending
       FROM book_members m JOIN users u ON u.id = m.user_id WHERE m.book_id = $1
       ORDER BY array_position(ARRAY['owner','manager','bookkeeper','viewer'], m.role), lower(u.email)`, [req.book.id]);
    res.json({ members: rows });
  });

  // Add someone. If they have no login yet, one is created with a temporary
  // password that is shown once, for you to pass on.
  r.post('/api/b/:bookId/members', loadBook, need('settings'), async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const role = ROLES.includes(req.body?.role) ? req.body.role : 'viewer';
    if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (role === 'owner' && !can(req.role, 'owner')) return res.status(403).json({ error: 'Only an owner can add another owner.' });
    const result = await tx(pool, async c => {
      let { rows: [user] } = await c.query('SELECT id FROM users WHERE email = $1', [email]);
      let temp = null;
      if (!user) {
        temp = tempPassword();
        ({ rows: [user] } = await c.query(
          'INSERT INTO users (email, name, pass_hash, must_change_password) VALUES ($1, $2, $3, true) RETURNING id', [email, name, await hashPassword(temp)]));
      }
      const { rows: [existing] } = await c.query('SELECT role FROM book_members WHERE book_id = $1 AND user_id = $2', [req.book.id, user.id]);
      if (existing) return { already: existing.role };
      await c.query('INSERT INTO book_members (book_id, user_id, role) VALUES ($1, $2, $3)', [req.book.id, user.id, role]);
      return { userId: user.id, tempPassword: temp };
    });
    if (result.already) return res.status(409).json({ error: `${email} already has ${result.already} access here. Change their access in the list instead.` });
    res.json({ ok: true, email, role, ...result });
  });

  async function guardChange(req, res, targetId, newRole) {
    const { rows: [target] } = await pool.query('SELECT role FROM book_members WHERE book_id = $1 AND user_id = $2', [req.book.id, targetId]);
    if (!target) { res.status(404).json({ error: 'Not a member.' }); return null; }
    const touchesOwner = target.role === 'owner' || newRole === 'owner';
    if (touchesOwner && !can(req.role, 'owner')) { res.status(403).json({ error: 'Only an owner can change an owner.' }); return null; }
    if (target.role === 'owner' && newRole !== 'owner') {
      const { rows: [{ n }] } = await pool.query("SELECT COUNT(*)::int n FROM book_members WHERE book_id = $1 AND role = 'owner'", [req.book.id]);
      if (n <= 1) { res.status(400).json({ error: 'A business needs at least one owner. Make someone else an owner first.' }); return null; }
    }
    return target;
  }

  r.patch('/api/b/:bookId/members/:userId', loadBook, need('settings'), async (req, res) => {
    const role = req.body?.role;
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown access level.' });
    const userId = Number(req.params.userId);
    if (!(await guardChange(req, res, userId, role))) return;
    await pool.query('UPDATE book_members SET role = $3 WHERE book_id = $1 AND user_id = $2', [req.book.id, userId, role]);
    res.json({ ok: true });
  });

  r.delete('/api/b/:bookId/members/:userId', loadBook, async (req, res) => {
    const userId = Number(req.params.userId);
    const self = userId === req.user.id; // anyone may leave, unless they're the last owner
    if (!self && !can(req.role, 'settings')) return res.status(403).json({ error: "Your access level can't remove people." });
    if (!(await guardChange(req, res, userId, null))) return;
    await pool.query('DELETE FROM book_members WHERE book_id = $1 AND user_id = $2', [req.book.id, userId]);
    res.json({ ok: true });
  });

  // Site admin ----------------------------------------------------------
  const admin = (req, res, next) => (req.user.is_admin ? next() : res.status(403).json({ error: 'Site admins only.' }));

  r.get('/api/admin/users', admin, async (req, res) => {
    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.name, u.is_admin, u.must_change_password AS pending, u.created_at,
         COALESCE(json_agg(json_build_object('id', b.id, 'name', b.name, 'role', m.role) ORDER BY lower(b.name)) FILTER (WHERE b.id IS NOT NULL), '[]') AS books,
         (SELECT MAX(expires_at) - interval '30 days' FROM sessions s WHERE s.user_id = u.id) AS last_sign_in
       FROM users u LEFT JOIN book_members m ON m.user_id = u.id LEFT JOIN books b ON b.id = m.book_id
       GROUP BY u.id ORDER BY lower(u.email)`);
    res.json({ users: rows });
  });

  r.post('/api/admin/users/:id/reset-password', admin, async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: 'Change your own password from the account menu.' });
    const temp = tempPassword();
    const { rowCount } = await pool.query('UPDATE users SET pass_hash = $2, must_change_password = true WHERE id = $1', [id, await hashPassword(temp)]);
    if (!rowCount) return res.status(404).json({ error: 'No such user.' });
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    res.json({ tempPassword: temp });
  });

  r.patch('/api/admin/users/:id', admin, async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: "You can't change your own admin status." });
    await pool.query('UPDATE users SET is_admin = $2 WHERE id = $1', [id, !!req.body?.is_admin]);
    res.json({ ok: true });
  });

  r.delete('/api/admin/users/:id', admin, async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: "You can't delete your own login." });
    // Don't strand a business with no owner.
    const { rows } = await pool.query(
      `SELECT b.name FROM book_members m JOIN books b ON b.id = m.book_id WHERE m.user_id = $1 AND m.role = 'owner'
       AND (SELECT COUNT(*) FROM book_members o WHERE o.book_id = m.book_id AND o.role = 'owner') = 1`, [id]);
    if (rows.length) return res.status(400).json({ error: `They are the only owner of ${rows.map(r => r.name).join(', ')}. Add another owner there first.` });
    await pool.query('DELETE FROM users WHERE id = $1', [id]);
    res.json({ ok: true });
  });

  return r;
}
