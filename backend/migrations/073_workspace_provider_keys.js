/**
 * Each workspace connects its own AI and third-party accounts (OpenAI, Gemini, Groq, OpenRouter, ElevenLabs, fal,
 * Runway, Google Places) and buys credit from those providers directly; the platform's own keys are never used for a
 * workspace. Usage is still recorded per workspace (usage_ledger) for the Usage page.
 *
 * workspace_provider_keys: one row per workspace and provider. The API key is encrypted (lib/secretBox); only its
 *   last 4 characters are kept in clear, to show which key is saved. settings_json: non-secret options (model,
 *   ElevenLabs agent and voice). status: connected | invalid (as last checked) | unverified (saved, not checked).
 * workspace_ai_settings: which connected provider a workspace uses first for AI writing and for images.
 * voice_sessions: each Mark voice agent conversation (ElevenLabs conversation id). Its length is read from ElevenLabs
 *   once the conversation is over and recorded as usage (voice_agent_minutes).
 * Also drops the short-lived credit tables (monthly allowances and top-ups), which are no longer used.
 * Reversible: down() drops the three tables.
 */
module.exports = {
  id: '073_workspace_provider_keys',
  async up(db) {
    await db.ensureTable('workspace_provider_keys', `CREATE TABLE workspace_provider_keys (
      workspace_id INT NOT NULL,
      provider VARCHAR(32) NOT NULL,
      key_ciphertext TEXT NOT NULL,
      key_last4 VARCHAR(8) NULL,
      settings_json TEXT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'unverified',
      status_message VARCHAR(500) NULL,
      checked_at DATETIME NULL,
      created_by INT NULL,
      updated_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (workspace_id, provider)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.ensureTable('workspace_ai_settings', `CREATE TABLE workspace_ai_settings (
      workspace_id INT PRIMARY KEY,
      text_provider VARCHAR(32) NULL,
      image_provider VARCHAR(32) NULL,
      updated_by INT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.ensureTable('voice_sessions', `CREATE TABLE voice_sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      workspace_id INT NOT NULL,
      user_id INT NULL,
      conversation_id VARCHAR(128) NOT NULL,
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME NULL,
      duration_seconds INT NULL,
      recorded TINYINT(1) NOT NULL DEFAULT 0,
      checks INT NOT NULL DEFAULT 0,
      UNIQUE KEY uq_voice_sessions_conv (conversation_id),
      KEY idx_voice_sessions_open (workspace_id, recorded, started_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.ensureIndex('usage_ledger', 'idx_usage_ledger_ws_cat_time', 'KEY idx_usage_ledger_ws_cat_time (workspace_id, category, created_at)');
    for (const t of ['workspace_credit_events', 'workspace_credit_settings', 'credit_service_settings']) await db.query(`DROP TABLE IF EXISTS ${t}`).catch(() => null);
  },
  async down(db) {
    for (const t of ['voice_sessions', 'workspace_ai_settings', 'workspace_provider_keys']) await db.query(`DROP TABLE IF EXISTS ${t}`).catch(() => null);
  }
};
