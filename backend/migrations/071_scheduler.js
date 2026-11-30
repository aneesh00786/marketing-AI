/**
 * Scheduler: the workspace's calendar of demos, appointments, meetings, calls and tasks (replaces the old Demos list,
 * which worked only in workspace 1 and kept dates as text).
 *
 * scheduler_events: one row per event, always in one workspace. start_at / end_at are UTC; timezone is the zone the
 * event was planned in (shown with it). An event can be assigned to a member and linked to a lead. Old appointments
 * are copied in once (date "YYYY-MM-DD" + time "HH:MM", read as UTC, one hour long); the old table is left as it is.
 * Reversible: down() drops the table.
 */
module.exports = {
  id: '071_scheduler',
  async up(db) {
    await db.ensureTable('scheduler_events', `CREATE TABLE scheduler_events (
      id INT AUTO_INCREMENT PRIMARY KEY,
      workspace_id INT NOT NULL,
      title VARCHAR(200) NOT NULL,
      event_type VARCHAR(20) NOT NULL DEFAULT 'meeting',
      start_at DATETIME NOT NULL,
      end_at DATETIME NOT NULL,
      all_day TINYINT(1) NOT NULL DEFAULT 0,
      timezone VARCHAR(64) NULL,
      location VARCHAR(500) NULL,
      description TEXT NULL,
      lead_id INT NULL,
      contact_name VARCHAR(255) NULL,
      contact_email VARCHAR(255) NULL,
      contact_phone VARCHAR(50) NULL,
      assigned_user_id INT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'scheduled',
      reminder_minutes INT NULL,
      legacy_appointment_id INT NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL,
      KEY idx_sched_ws_start (workspace_id, start_at),
      KEY idx_sched_ws_assignee (workspace_id, assigned_user_id, start_at),
      KEY idx_sched_lead (workspace_id, lead_id),
      UNIQUE KEY uq_sched_legacy (legacy_appointment_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // The old Demos bookings, where their date and time can be read.
    const rows = await db.query("SELECT id, workspace_id, customer_name, contact_name, phone, service, date, time, status, notes FROM appointments WHERE date REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'").catch(() => []);
    for (const a of rows) {
      const t = /^(\d{1,2}):(\d{2})/.exec(String(a.time || ''));
      const start = `${a.date} ${t ? `${t[1].padStart(2, '0')}:${t[2]}` : '09:00'}:00`;
      const status = /cancel/i.test(a.status || '') ? 'cancelled' : /complet/i.test(a.status || '') ? 'completed' : 'scheduled';
      await db.query(`INSERT IGNORE INTO scheduler_events (workspace_id, title, event_type, start_at, end_at, contact_name, contact_phone, description, status, legacy_appointment_id, created_at)
        VALUES (?, ?, 'demo', ?, DATE_ADD(?, INTERVAL 1 HOUR), ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
      [a.workspace_id || 1, `${a.service || 'Demo'}${a.customer_name ? ` · ${a.customer_name}` : ''}`.slice(0, 200), start, start,
        a.contact_name || a.customer_name || null, a.phone || null, a.notes || null, status, a.id]).catch(() => null);
    }
  },
  async down(db) {
    await db.query('DROP TABLE IF EXISTS scheduler_events').catch(() => null);
  }
};
