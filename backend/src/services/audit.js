// Audit trail for staff access and changes (C14). Details must never include visitor
// names, phone numbers, coordinates, passwords, or tokens.
export function createAudit({ db, clock }) {
  const insert = db.prepare(
    `INSERT INTO audit_log (at, staff_id, action, target_type, target_id, detail)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  return {
    record(action, { staffId = null, targetType = null, targetId = null, detail = null } = {}) {
      insert.run(
        new Date(clock.now()).toISOString(),
        staffId,
        action,
        targetType,
        targetId === null ? null : String(targetId),
        detail === null ? null : JSON.stringify(detail),
      );
    },

    list({ limit = 100, before } = {}) {
      const rows = before
        ? db
            .prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?')
            .all(before, limit)
        : db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
      return rows.map((row) => ({
        id: row.id,
        at: row.at,
        staffId: row.staff_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        detail: row.detail ? JSON.parse(row.detail) : null,
      }));
    },
  };
}
