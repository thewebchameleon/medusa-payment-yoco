import { createHmac } from "node:crypto"
import { YocoPaymentService, createRefundJournal, prepareRefundJournal } from "../index"
import type { RefundAttempt, RefundJournal, YocoWebhookEvent } from "../types"

const secret = "whsec_" + Buffer.from("local-test-fixture").toString("base64")
const data = { session_id: "payses_local", yocoCheckoutId: "ch_local" }
function signed(type: YocoWebhookEvent["type"], amount: number, id: string, offset = 0) {
  const timestamp = String(Math.floor(Date.now() / 1000) + offset)
  const body = { id: "evt_" + id, type, payload: { id, amount, mode: "test", currency: "ZAR",
    status: type.split(".")[1], metadata: { session_id: data.session_id } } }
  const rawData = JSON.stringify(body, null, 2)
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update("delivery." + timestamp + "." + rawData).digest("base64")
  return { rawData, data: {}, headers: { "webhook-id": "delivery", "webhook-timestamp": timestamp, "webhook-signature": "v1," + signature } }
}
afterEach(() => jest.restoreAllMocks())
function provider(refundJournal?: RefundJournal) {
  return new YocoPaymentService({}, { secretKey: "sk_test_fixture", debug: false, webhookSecret: secret, refundJournal })
}

test("capture requires completed checkout and preserves the Yoco payment reference", async () => {
  let status = "started"
  jest.spyOn(global, "fetch").mockImplementation(async () => Response.json({ status, paymentId: "pay", amount: 25000 }))
  const service = provider()
  expect(await service.getPaymentStatus({ data })).toEqual({ status: "pending" })
  await expect(service.capturePayment({ data })).rejects.toThrow("not completed")
  status = "completed"
  expect(await service.authorizePayment({ data })).toMatchObject({ status: "authorized", data: { yocoPaymentId: "pay" } })
  expect(await service.capturePayment({ data })).toMatchObject({ data: { ...data, yocoPaymentId: "pay" } })
  expect(await service.retrievePayment({ data })).toMatchObject({ data: { yocoStatus: "completed" } })
})

test("journal requires a matching persisted operation or refund before accepting an outcome", async () => {
  const client = { query: jest.fn(), release: jest.fn() }
  const db = { query: jest.fn(), connect: async () => client }
  await prepareRefundJournal(db)
  const journal = createRefundJournal(db)
  const attempt: RefundAttempt = { operation: "op", sessionId: "session", checkoutId: "ch", status: "new", cents: 5000 }
  const original = { ...attempt, created_at: new Date() }
  client.query.mockImplementation(async (sql) => sql.includes("WHERE operation=") ? { rows: [original] } : {})
  await expect(journal.begin({ ...attempt, cents: 6000 }, 25000)).rejects.toThrow("different details")
  original.created_at = new Date(0)
  await expect(journal.begin(attempt, 25000)).rejects.toThrow("expired")
  original.created_at = new Date()
  expect(await journal.begin(attempt, 25000)).toMatchObject(attempt)
  db.query.mockResolvedValueOnce({ rowCount: 0 })
  await expect(journal.record("op","other","pending")).rejects.toThrow("does not match")
  const row = { ...attempt, refundId: "r", status: "pending" }
  db.query.mockResolvedValueOnce({ rowCount: 1, rows: [row] })
  expect(await journal.record("op","r","pending")).toEqual(row)
  db.query.mockResolvedValueOnce({ rowCount: 0 })
  const failure = JSON.parse(signed("refund.failed",5000,"r").rawData)
  await expect(journal.reconcile(failure)).rejects.toThrow("Unmatched")
  db.query.mockResolvedValueOnce({ rowCount: 1 })
  await journal.reconcile(failure)
  expect(db.query.mock.lastCall[1]).toEqual(["r","failed",undefined,data.session_id,5000])
})
test("a pending refund blocks a different operation and successful refunds count against the checkout", async () => {
  let budget = { reserved: 5000, in_progress: true }
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql: string) => {
      if (sql.includes("SUM(cents)")) return { rows: [budget], rowCount: 1 }
      if (sql.includes("INSERT INTO")) return { rows: [{ operation: "final" }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
  }
  const journal = createRefundJournal({ query: client.query, connect: async () => client })
  const final: RefundAttempt = { operation: "final", sessionId: "session", checkoutId: "ch", status: "new", cents: 20000 }
  await expect(journal.begin(final, 25000)).rejects.toThrow("in progress")
  budget = { reserved: 5000, in_progress: false }
  await expect(journal.begin({ ...final, cents: 20001 }, 25000)).rejects.toThrow("remaining captured")
  await expect(journal.begin(final, 25000)).resolves.toMatchObject({ operation: "final" })
  expect(client.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO"))).toHaveLength(1)
  expect(client.release).toHaveBeenCalledTimes(3)
})
test("checkout and update use the Medusa session and ZAR major units", async () => {
  const call = jest.spyOn(global, "fetch").mockResolvedValue(new Response())
  const response = () => new Response(JSON.stringify({ id: "ch_local", status: "created" }))
  call.mockImplementation(async (url, opts) => {
    if (String(url).endsWith("/expire")) return Response.json({ status: "expired" })
    if (opts?.method === "GET") return Response.json({ status: "started", amount: 25000 })
    return response()
  })
  const input = { data, amount: { value: "250.00" }, currency_code: "zar" }
  const service = provider()
  expect((await service.initiatePayment(input)).data).toMatchObject(data)
  await service.updatePayment({ ...input, amount: "250.01" })
  expect(call.mock.calls.filter(([,opts]) => opts?.body).map(([,opts]) => JSON.parse(opts!.body as string).amount)).toEqual([25000,25001])
  expect(call.mock.calls.some(([url]) => String(url).endsWith("/expire"))).toBe(true)
  expect(JSON.parse(call.mock.calls[0][1]!.body as string).externalId).toBe(data.session_id)
  await expect(service.initiatePayment({ ...input, data: {} })).rejects.toThrow("session")
  await expect(service.initiatePayment({ ...input, amount: 2.001 })).rejects.toThrow("precision")
})
test("an unchanged checkout stays open and a completed checkout cannot be deleted", async () => {
  const call = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ status: "completed" }))
  const service = provider()
  const existing = { ...data, amountInCents: 25000 }
  await expect(service.updatePayment({ data: existing, amount: 250, currency_code: "zar" })).resolves.toEqual({ data: existing })
  expect(call).not.toHaveBeenCalled()
  await expect(service.deletePayment({ data: existing })).rejects.toThrow("cannot be replaced")
  expect(call).toHaveBeenCalledTimes(1)
})
test("authenticated success and decline use the signed bytes and return R250", async () => {
  const service = provider()
  for (const type of ["payment.succeeded","payment.failed"] as const) {
    const event = signed(type, 25000, "pay_test")
    const expected = { action: type.endsWith("succeeded") ? "captured" : "failed", data: { session_id: data.session_id, amount: 250 } }
    expect(await service.getWebhookActionAndData(event)).toEqual(expected)
    expect(await service.getWebhookActionAndData(event)).toEqual(expected)
    await expect(service.getWebhookActionAndData({ ...event, rawData: event.rawData + " " })).rejects.toThrow("signature")
    await expect(service.getWebhookActionAndData(signed(type, 25000, "pay_test", -300))).rejects.toThrow("timestamp")
  }
})
test("refund timeout retry uses the same key, pending waits for confirmation, final refund uses a separate key", async () => {
  const rows = new Map<string, RefundAttempt>()
  const journal: RefundJournal = {
    async begin(a) { if (!rows.has(a.operation)) rows.set(a.operation, a); return rows.get(a.operation)! },
    async record(operation, refundId, status) { return Object.assign(rows.get(operation)!, { refundId, status }) },
    async reconcile(event) {
      const row = [...rows.values()].find(r => r.refundId === event.payload.id && r.cents === event.payload.amount)
      if (!row) throw new Error("Unknown refund")
      row.status = event.type === "refund.succeeded" ? "succeeded" : "failed"
    },
  }
  let post = 0
  const call = jest.spyOn(global, "fetch").mockImplementation(async (_url, opts) => {
    if (opts?.method === "GET") return Response.json({ status: "completed", currency: "ZAR", amount: 25000, processingMode: "test" })
    if (++post === 1) throw new Error("response lost")
    return post === 2 ? Response.json({ refundId: "r50", status: "pending" }) : Response.json({ refundId: "r200", status: "succeeded" })
  })
  const service = provider(journal)
  const refund = (amount: number, key: string) => service.refundPayment({ data, amount, context: { idempotency_key: key } })
  await expect(refund(50,"first")).rejects.toThrow("Network")
  await expect(refund(50,"first")).rejects.toThrow("pending")
  const confirmation = signed("refund.succeeded",5000,"r50")
  await service.getWebhookActionAndData(confirmation)
  await service.getWebhookActionAndData(confirmation)
  expect((await refund(50,"first")).data?.refundedAmount).toBe(50)
  expect((await refund(200,"last")).data?.refundedAmount).toBe(200)
  const requests = call.mock.calls.filter(([,opts]) => opts?.method === "POST")
    .map(([,opts]) => ({ cents: JSON.parse(opts!.body as string).amount, key: (opts!.headers as Record<string,string>)["Idempotency-Key"] }))
  expect(requests[0]).toEqual(requests[1])
  expect(requests[1].key).not.toBe(requests[2].key)
  expect(requests.map(r => r.cents)).toEqual([5000,5000,20000])
  expect([...rows.values()].reduce((sum,r) => sum + r.cents,0)).toBe(25000)
})
