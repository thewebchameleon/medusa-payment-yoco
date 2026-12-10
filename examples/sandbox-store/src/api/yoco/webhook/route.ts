import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { processPaymentWorkflow, refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { readYocoEvent } from "medusa-payment-yoco"
import { db } from "../../../../journal"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const payload = { rawData: req.rawBody as Buffer, headers: req.headers, data: {} }
  let event
  try { event = readYocoEvent(payload, process.env.YOCO_WEBHOOK_SECRET) }
  catch { return res.sendStatus(403) }
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const body = event.payload
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [body.id])
    const previous = await client.query("SELECT 1 FROM yoco_receipt WHERE event_id=$1 OR (object_id=$2 AND event_type=$3)", [event.id, body.id, event.type])
    if (previous.rowCount) {
      await client.query("COMMIT")
      return res.status(200).json({ duplicate: true })
    }
    const payments = req.scope.resolve(Modules.PAYMENT)
    const action = await payments.getWebhookActionAndData({ provider: "yoco_yoco", payload })
    if (action.data) {
      const session = await payments.retrievePaymentSession(action.data.session_id)
      if (session.provider_id !== "pp_yoco_yoco" || session.currency_code !== "zar" || Number(session.amount) !== Number(action.data.amount)) {
        throw new Error("Payment does not match the Medusa session")
      }
      if (typeof body.metadata?.checkoutId === "string" && body.metadata.checkoutId !== session.data?.yocoCheckoutId) {
        throw new Error("Checkout does not match the active session")
      }
      if (action.action === "captured") {
        const [payment] = await payments.listPayments({ payment_session_id: session.id }, { relations: ["captures"] })
        if (!payment?.captured_at) await processPaymentWorkflow(req.scope).run({ input: action })
      } else if (action.action === "failed" && session.status === "pending") {
        await payments.updatePaymentSession({ id: session.id, data: session.data, amount: session.amount, currency_code: session.currency_code, status: "error" })
      }
    } else if (event.type === "refund.succeeded") {
      const { rows: [attempt] } = await client.query("SELECT * FROM yoco_refund_attempt WHERE refund_id=$1 AND status='succeeded'", [body.id])
      if (!attempt) throw new Error("Missing refund attempt")
      const [payment] = await payments.listPayments({ payment_session_id: attempt.session_id })
      // Resume the original keyed operation. The provider reads its durable outcome.
      const settled = await client.query(`SELECT 1 FROM refund WHERE payment_id=$1 AND deleted_at IS NULL
        AND status='succeeded' AND (id=$2 OR idempotency_key=$2)`, [payment.id, attempt.operation])
      if (!settled.rowCount) await refundPaymentWorkflow(req.scope).run({ input: { payment_id: payment.id, amount: Number(attempt.cents)/100, idempotency_key: attempt.operation } })
    }
    await client.query("INSERT INTO yoco_receipt(event_id,object_id,event_type,cents) VALUES ($1,$2,$3,$4)", [event.id,body.id,event.type,body.amount])
    await client.query("COMMIT")
    return res.sendStatus(200)
  } catch (error) {
    await client.query("ROLLBACK")
    req.scope.resolve("logger").error(error instanceof Error ? error.message : "Webhook processing failed")
    return res.sendStatus(503)
  } finally { client.release() }
}
