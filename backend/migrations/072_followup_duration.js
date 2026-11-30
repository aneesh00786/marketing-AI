/**
 * Lead follow-ups on the calendar: an optional length (minutes), so a scheduled call, meeting, demo or appointment
 * shows its real span in the Scheduler (default there: 60 minutes for meetings, demos and appointments, 30 otherwise).
 * Reversible: down() drops the column.
 */
module.exports = {
  id: '072_followup_duration',
  async up(db) {
    await db.ensureColumn('lead_followups', 'duration_minutes', 'INT NULL');
  },
  async down(db) {
    await db.query('ALTER TABLE lead_followups DROP COLUMN duration_minutes').catch(() => null);
  }
};
