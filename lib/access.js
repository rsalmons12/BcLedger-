// Who can do what inside a business ("book").
export const ROLES = ['viewer', 'bookkeeper', 'manager', 'owner'];
const LEVEL = { viewer: 1, bookkeeper: 2, manager: 3, owner: 4 };

// read: see everything; write: day-to-day bookkeeping; settings: categories,
// budgets, business profile, people; owner: delete the business, manage owners.
export const NEED = { read: 1, write: 2, settings: 3, owner: 4 };
export const can = (role, action) => (LEVEL[role] || 0) >= NEED[action];

// Loads req.book and req.role for /api/b/:bookId/*, and enforces read access.
export function loadBook(pool) {
  return async (req, res, next) => {
    const bookId = Number(req.params.bookId);
    if (!Number.isInteger(bookId)) return res.status(404).json({ error: 'Not found' });
    const { rows: [row] } = await pool.query(
      `SELECT b.*, m.role FROM books b JOIN book_members m ON m.book_id = b.id AND m.user_id = $2 WHERE b.id = $1`, [bookId, req.user.id]);
    if (!row) return res.status(404).json({ error: 'That business was not found, or you no longer have access to it.' });
    req.role = row.role;
    delete row.role;
    req.book = row;
    // Anything that changes data needs at least bookkeeper; routes ask for more where needed.
    const leaving = req.method === 'DELETE' && req.path === `/members/${req.user.id}`; // anyone may leave
    if (!['GET', 'HEAD'].includes(req.method) && !can(req.role, 'write') && !leaving) {
      return res.status(403).json({ error: 'You have view-only access to this business.' });
    }
    next();
  };
}

export function need(action) {
  return (req, res, next) => (can(req.role, action) ? next() : res.status(403).json({ error: `Your access level (${req.role}) can't do that here.` }));
}
