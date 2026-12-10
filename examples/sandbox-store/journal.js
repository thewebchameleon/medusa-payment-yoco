const { Pool } = require("pg")
const databaseUrl = process.env.DATABASE_URL || "postgres://postgres:yoco_local_dev@127.0.0.1:55451/yoco_sandbox"
const db = new Pool({ connectionString: databaseUrl, allowExitOnIdle: true })
const { createRefundJournal, prepareRefundJournal } = require("medusa-payment-yoco")
const journal = createRefundJournal(db)
async function prepare() {
  await prepareRefundJournal(db)
  await db.query(`
    CREATE TABLE IF NOT EXISTS yoco_receipt (
      event_id text PRIMARY KEY, object_id text NOT NULL, event_type text NOT NULL,
      cents bigint NOT NULL, received_at timestamptz NOT NULL DEFAULT now(), UNIQUE(object_id, event_type)
    )
  `)
}
module.exports = { db, databaseUrl, journal, prepare }
