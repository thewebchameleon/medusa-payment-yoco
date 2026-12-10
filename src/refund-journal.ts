import type { RefundJournal } from "./types"

// A pg Pool or PoolClient satisfies this interface.
interface Database {
  query(sql: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>
}

const columns = 'checkout_id AS "checkoutId", session_id AS "sessionId", operation, cents::float8 AS cents, refund_id AS "refundId", status'
export async function prepareRefundJournal(db: Database) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS yoco_refund_attempt (
      operation text PRIMARY KEY, checkout_id text NOT NULL, session_id text NOT NULL,
      cents bigint NOT NULL CHECK (cents > 0), status text NOT NULL DEFAULT 'new', refund_id text UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `)
}
export function createRefundJournal(db: Database): RefundJournal {
  return {
    async begin(a) {
      const result = await db.query(`INSERT INTO yoco_refund_attempt (operation,checkout_id,session_id,cents)
        VALUES ($1,$2,$3,$4) ON CONFLICT (operation) DO UPDATE SET operation = EXCLUDED.operation
        WHERE yoco_refund_attempt.checkout_id = EXCLUDED.checkout_id AND yoco_refund_attempt.cents = EXCLUDED.cents
        AND yoco_refund_attempt.session_id = EXCLUDED.session_id
        RETURNING ${columns}, created_at`, [a.operation,a.checkoutId,a.sessionId,a.cents])
      const row = result.rows[0]
      if (!row) throw new Error("Refund operation reused for different details")
      if (row.status === "new" && Date.now() - row.created_at.getTime() >= 23 * 3600000) throw new Error("Check Yoco before retrying an expired refund key")
      return row
    },
    async record(operation, refundId, status) {
      const r = await db.query(`UPDATE yoco_refund_attempt SET refund_id=$2,
        status=CASE WHEN status IN ('new','pending') THEN $3 ELSE status END
        WHERE operation=$1 AND (refund_id IS NULL OR refund_id=$2) RETURNING ${columns}`, [operation, refundId, status])
      if (!r.rowCount) throw new Error("Refund ID does not match the operation")
      return r.rows[0]
    },
    async reconcile(event) {
      const p = event.payload
      const r = await db.query(`UPDATE yoco_refund_attempt SET refund_id=$1,status=$2 WHERE
        (refund_id=$1 OR (refund_id IS NULL AND operation=$3 AND session_id=$4))
        AND cents=$5 AND (status IN ('new','pending') OR status=$2) RETURNING operation`,
        [p.id,p.status,p.metadata?.operation,p.metadata?.session_id,p.amount])
      if (!r.rowCount) throw new Error("Unmatched or conflicting Yoco refund notification")
    },
  }
}
