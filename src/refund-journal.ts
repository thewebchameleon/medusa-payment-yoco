import type { RefundJournal } from "./types"

// A pg Pool or PoolClient satisfies this interface.
interface Database {
  query(sql: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>
}

interface Pool extends Database {
  connect(): Promise<Database & { release(): void }>
}

export class YocoRefundMismatchError extends Error {}

const columns = 'checkout_id AS "checkoutId", session_id AS "sessionId", operation, cents::float8 AS cents, refund_id AS "refundId", status'
export async function prepareRefundJournal(db: Database) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS yoco_refund_attempt (
      operation text PRIMARY KEY, checkout_id text NOT NULL, session_id text NOT NULL,
      cents bigint NOT NULL CHECK (cents > 0), status text NOT NULL DEFAULT 'new', refund_id text UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS yoco_refund_attempt_checkout_idx ON yoco_refund_attempt(checkout_id);
  `)
}
export function createRefundJournal(db: Pool): RefundJournal {
  return {
    async begin(a, capturedCents) {
      const client = await db.connect()
      try {
        await client.query("BEGIN")
        await client.query("SET LOCAL lock_timeout = '3s'")
        await client.query("SELECT pg_advisory_xact_lock(hashtext('yoco-refund'), hashtext($1))", [a.checkoutId])
        let { rows: [row] } = await client.query(
          `SELECT ${columns}, created_at FROM yoco_refund_attempt WHERE operation=$1`, [a.operation],
        )
        if (row) {
          if (row.checkoutId !== a.checkoutId || row.sessionId !== a.sessionId || row.cents !== a.cents) {
            throw new Error("Refund operation reused for different details")
          }
          if (row.status === "new" && Date.now() - row.created_at.getTime() >= 23 * 3600000) {
            throw new Error("Check Yoco before retrying an expired refund key")
          }
        } else {
          const { rows: [budget] } = await client.query(`
            SELECT COALESCE(SUM(cents) FILTER (WHERE status <> 'failed'), 0)::float8 AS reserved,
              COALESCE(bool_or(status IN ('new','pending')), false) AS in_progress
            FROM yoco_refund_attempt WHERE checkout_id=$1`, [a.checkoutId],
          )
          if (budget.in_progress) throw new Error("A Yoco refund is in progress. Retry its original operation.")
          if (budget.reserved + a.cents > capturedCents) throw new Error("Refund exceeds the remaining captured amount at Yoco")
          const inserted = await client.query(`
            INSERT INTO yoco_refund_attempt(operation,checkout_id,session_id,cents)
            VALUES ($1,$2,$3,$4) RETURNING ${columns}`, [a.operation, a.checkoutId, a.sessionId, a.cents],
          )
          row = inserted.rows[0]
        }
        await client.query("COMMIT")
        return row
      } catch (error) {
        await client.query("ROLLBACK")
        throw error
      } finally {
        client.release()
      }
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
      if (!r.rowCount) throw new YocoRefundMismatchError("Unmatched or conflicting Yoco refund notification")
    },
  }
}
