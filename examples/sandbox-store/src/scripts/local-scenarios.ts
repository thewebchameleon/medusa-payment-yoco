import assert from "node:assert/strict"
import { createHmac, randomUUID } from "node:crypto"
import { Modules } from "@medusajs/framework/utils"
import type { ExecArgs } from "@medusajs/framework/types"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { createCheckout } from "./checkout"
import { POST } from "../api/yoco/webhook/route"
import { db } from "../../journal"

// This process uses its own fixture key and never forwards requests to Yoco.
export default async function localScenarios({ container }: ExecArgs) {
  assert.equal(process.env.YOCO_SECRET_KEY, "sk_test_local_fixture")
  const secret = process.env.YOCO_WEBHOOK_SECRET!
  const checkouts = new Map<string, any>()
  const refunds = new Map<string, any>()
  const original = global.fetch
  global.fetch = async (url, opts) => {
    const path = new URL(String(url)).pathname
    const body = opts?.body ? JSON.parse(String(opts.body)) : {}
    let result
    if (path === "/api/checkouts" && opts?.method === "POST") {
      const id = "local_ch_" + randomUUID()
      result = { ...body, id, status: "created", redirectUrl: "https://example.invalid/local" }
      checkouts.set(id, result)
    } else if (path.endsWith("/refund")) {
      const key = (opts!.headers as Record<string,string>)["Idempotency-Key"]
      if (!refunds.has(key)) refunds.set(key, { ...body, refundId: "local_rf_" + randomUUID(), status: "pending" })
      result = refunds.get(key)
    } else {
      result = checkouts.get(path.split("/").pop()!)
    }
    assert.ok(result, "unexpected outbound request")
    return Response.json(result)
  }
  const payments = container.resolve(Modules.PAYMENT)
  async function deliver(type: string, id: string, amount: number, metadata: object) {
    const rawBody = JSON.stringify({ id: "local_evt_" + id, type, payload: {
      id, amount, metadata, mode: "test", currency: "ZAR", status: type.split(".")[1],
    } })
    const timestamp = String(Math.floor(Date.now()/1000))
    const sig = createHmac("sha256",Buffer.from(secret.slice(6),"base64")).update("local." + timestamp + "." + rawBody).digest("base64")
    const req = { scope: container, rawBody, headers: { "webhook-id": "local", "webhook-timestamp": timestamp, "webhook-signature": "v1," + sig } }
    let status = 0
    let duplicate = false
    const res = { sendStatus(s: number) { status = s }, status(s: number) { status = s; return this }, json(x: any) { duplicate = x.duplicate } }
    await POST(req as any,res as any)
    assert.equal(status,200)
    return duplicate
  }
  try {
    const paid = await createCheckout({ container })
    const checkout = checkouts.get(paid.checkout)
    assert.equal(checkout.amount,25000)
    Object.assign(checkout,{ status: "completed", paymentId: "local_pay_" + randomUUID() })
    const metadata = { ...checkout.metadata, checkoutId: checkout.id }
    assert.equal(await deliver("payment.succeeded",checkout.paymentId,25000,metadata),false)
    assert.equal(await deliver("payment.succeeded",checkout.paymentId,25000,metadata),true)
    const [payment] = await payments.listPayments({ payment_session_id: paid.session },{ relations: ["captures"] })
    assert.deepEqual(payment.captures?.map(c => Number(c.amount)),[250])
    const orders = await db.query("SELECT order_id FROM order_cart WHERE cart_id=$1 AND deleted_at IS NULL",[paid.cart])
    assert.equal(orders.rowCount,1)
    for (const amount of [50,200]) {
      const operation = "local_op_" + randomUUID()
      const run = () => refundPaymentWorkflow(container).run({ input: { payment_id: payment.id, amount, idempotency_key: operation } })
      await assert.rejects(run, (err: any) => { assert.match(err.message || JSON.stringify(err), /Yoco refund pending/i); return true })
      if (amount === 50) await assert.rejects(run, (err: any) => { assert.match(err.message || JSON.stringify(err), /Yoco refund pending/i); return true })
      const refund = [...refunds.values()].find(r => r.metadata.operation === operation)
      assert.equal(refund.amount,amount*100)
      await deliver("refund.succeeded",refund.refundId,refund.amount,refund.metadata)
      assert.equal(await deliver("refund.succeeded",refund.refundId,refund.amount,refund.metadata),true)
    }
    const final = await payments.retrievePayment(payment.id,{ relations:["refunds"] })
    assert.deepEqual(final.refunds!.map(r => Number(r.amount)).sort((a,b) => a-b),[50,200])
    assert.equal(refunds.size,2)
    const declined = await createCheckout({ container })
    await deliver("payment.failed","local_decline_" + randomUUID(),25000,{ session_id: declined.session, checkoutId: declined.checkout })
    assert.equal((await payments.retrievePaymentSession(declined.session)).status,"error")
    assert.equal((await payments.listPayments({ payment_session_id: declined.session })).length,0)
    console.log(JSON.stringify({ source: "local simulated gateway", orders: orders.rowCount, capturesZar:[250], refundsZar:[50,200], netZar:0, declined:"error", duplicate:"ignored" }))
  } finally { global.fetch = original }
}
