import { AbstractPaymentProvider, MathBN } from "@medusajs/framework/utils"
import { Logger } from "@medusajs/framework/types"
import {
  InitiatePaymentInput,
  InitiatePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  RefundPaymentInput,
  RefundPaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  ProviderWebhookPayload,
  WebhookActionResult,
} from "@medusajs/framework/types"
import { readYocoEvent } from "../webhook"
import type { BigNumberInput } from "@medusajs/framework/types"
import {
  YocoOptions,
  YocoOptionsSchema,
  YocoCheckout,
  YocoRefund,
  RefundAttempt,
  YocoError,
  YocoPaymentError,
  YocoErrorCode,
} from "../types"

const YOCO_API = "https://payments.yoco.com/api"
const MIN_AMOUNT_CENTS = 200 // R2.00 minimum

function cents(amount: BigNumberInput): number {
  const value = MathBN.mult(amount, 100)
  const result = value.toNumber()
  if (!value.isInteger() || !Number.isSafeInteger(result) || result <= 0) {
    throw new Error("Expected a positive ZAR amount with cent precision")
  }
  return result
}

class YocoPaymentService extends AbstractPaymentProvider<YocoOptions> {
  static identifier = "yoco"

  protected options_: YocoOptions
  protected logger_: Logger

  constructor(container: Record<string, unknown>, options: YocoOptions) {
    super(container, options)

    // Validate options with Zod
    const validationResult = YocoOptionsSchema.safeParse(options)
    if (!validationResult.success) {
      const errors = validationResult.error.issues.map((e: any) => `${e.path.join(".")}: ${e.message}`).join(", ")
      throw new Error(`[Yoco] Configuration validation failed: ${errors}`)
    }

    this.options_ = { ...validationResult.data, refundJournal: options.refundJournal }
    this.logger_ = container.logger as Logger

    this.log("Initialized with validated configuration")
  }

  // ============================================
  // HELPERS
  // ============================================

  private log(msg: string, level: "info" | "warn" | "error" = "info") {
    if (this.options_.debug) {
      this.logger_[level](`[Yoco] ${msg}`)
    }
  }

  private async api<T>(
    endpoint: string,
    method = "GET",
    body?: object,
    idempotencyKey?: string
  ): Promise<T> {
    this.log(`${method} ${endpoint}`)

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.options_.secretKey}`,
    }

    // Add idempotency key for POST requests (prevents duplicate charges)
    if (method === "POST" && idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey
      this.log(`Using idempotency key: ${idempotencyKey}`)
    }

    try {
      const res = await fetch(`${YOCO_API}${endpoint}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      })

      const data = await res.json()

      if (!res.ok) {
        const err = data as YocoError
        this.log(`API error: ${err.errorCode} - ${err.errorMessage}`, "error")
        throw YocoPaymentError.fromYocoError(err)
      }

      return data as T
    } catch (error) {
      if (error instanceof YocoPaymentError) {
        throw error
      }
      // Network or JSON parsing errors
      this.log(`Network error: ${(error as Error).message}`, "error")
      throw new YocoPaymentError(
        "Network error communicating with Yoco",
        YocoErrorCode.NETWORK_ERROR,
        error
      )
    }
  }

  private mapStatus(status: string): "authorized" | "captured" | "canceled" | "pending" {
    const map: Record<string, "authorized" | "captured" | "canceled" | "pending"> = {
      completed: "authorized",
      cancelled: "canceled",
      expired: "canceled",
    }
    return map[status] || "pending"
  }

  async getCheckout(id: string): Promise<YocoCheckout> {
    return this.api<YocoCheckout>(`/checkouts/${encodeURIComponent(id)}`)
  }

  async expireCheckout(id: string): Promise<YocoCheckout> {
    const checkout = await this.getCheckout(id)
    if (["expired", "cancelled", "completed", "processing"].includes(checkout.status)) return checkout
    try {
      return await this.api<YocoCheckout>(`/checkouts/${encodeURIComponent(id)}/expire`, "POST")
    } catch (error) {
      const latest = await this.getCheckout(id)
      if (["expired", "cancelled", "completed", "processing"].includes(latest.status)) return latest
      throw error
    }
  }

  private async closeCheckout(data?: Record<string, unknown>) {
    const id = data?.yocoCheckoutId
    if (typeof id !== "string") return
    const checkout = await this.expireCheckout(id)
    if (checkout.status !== "expired" && checkout.status !== "cancelled") {
      throw new Error("A paid or processing Yoco checkout cannot be replaced or canceled")
    }
  }

  // ============================================
  // PAYMENT METHODS
  // ============================================

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const { amount, currency_code } = input

    try {
      const amountInCents = cents(amount)

      // Validate amount
      if (amountInCents < MIN_AMOUNT_CENTS) {
        throw new YocoPaymentError(
          `Minimum amount is R${MIN_AMOUNT_CENTS / 100}.00`,
          YocoErrorCode.API_ERROR
        )
      }

      // Validate currency
      if (currency_code.toUpperCase() !== "ZAR") {
        throw new YocoPaymentError("Only ZAR currency is supported", YocoErrorCode.API_ERROR)
      }

      const sessionId = input.data?.session_id
      if (typeof sessionId !== "string" || !sessionId) {
        throw new Error("Missing Medusa payment session ID")
      }
      const revision = typeof input.data?.yocoCheckoutId === "string" ? `-${input.data.yocoCheckoutId}` : ""
      const idempotencyKey = `initiate-${sessionId}-${amountInCents}${revision}`
      const expiresAt = typeof input.data?.expiresAt === "string" ? input.data.expiresAt : undefined
      const checkoutPayload = {
        amount: amountInCents,
        currency: "ZAR",
        metadata: { session_id: sessionId },
        externalId: sessionId,
        successUrl: this.options_.successUrl,
        cancelUrl: this.options_.cancelUrl,
        failureUrl: this.options_.failureUrl,
        expiresAt,
      }

      const checkout = await this.api<YocoCheckout>("/checkouts", "POST", checkoutPayload, idempotencyKey)

      this.log(`Payment initiated: ${checkout.id}`)

      return {
        id: checkout.id,
        data: {
          session_id: sessionId,
          yocoCheckoutId: checkout.id,
          redirectUrl: checkout.redirectUrl,
          status: checkout.status,
          amountInCents,
          expiresAt,
        },
      }
    } catch (err) {
      if (err instanceof YocoPaymentError) {
        throw new Error(`[Yoco] ${err.message}`)
      }
      throw new Error(`[Yoco] Failed to initiate payment: ${(err as Error).message}`)
    }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    let data = input.data
    if (typeof data?.yocoCheckoutId === "string") {
      const amount = cents(input.amount)
      if (input.currency_code.toUpperCase() !== "ZAR") throw new Error("Only ZAR currency is supported")
      if (data.amountInCents === amount) return { data }
      const existing = await this.getCheckout(data.yocoCheckoutId)
      if (existing.amount === amount) return { data: { ...data, amountInCents: amount } }
      await this.closeCheckout(data)
      data = { ...data, session_id: data.session_id ?? existing.metadata?.session_id }
    }
    const checkout = await this.initiatePayment({ ...input, data })
    return { data: checkout.data }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    await this.closeCheckout(input.data)
    return {
      data: input.data,
    }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const id = input.data?.yocoCheckoutId as string
    if (!id) {
      return { status: "pending" }
    }

    try {
      const checkout = await this.getCheckout(id)
      return { status: this.mapStatus(checkout.status) }
    } catch {
      return { status: "pending" }
    }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const id = input.data?.yocoCheckoutId as string

    try {
      const checkout = await this.getCheckout(id)

      return {
        status: this.mapStatus(checkout.status),
        data: {
          ...input.data,
          yocoPaymentId: checkout.paymentId,
        },
      }
    } catch (err) {
      throw new Error(`[Yoco] Failed to authorize payment: ${(err as Error).message}`)
    }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const id = input.data?.yocoCheckoutId as string

    try {
      const checkout = await this.getCheckout(id)

      if (checkout.status !== "completed") {
        throw new Error(`Payment not completed: ${checkout.status}`)
      }

      return {
        data: {
          ...input.data,
          yocoPaymentId: checkout.paymentId,
          capturedAt: new Date().toISOString(),
        },
      }
    } catch (err) {
      throw new Error(`[Yoco] Failed to capture payment: ${(err as Error).message}`)
    }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const checkoutId = input.data?.yocoCheckoutId
    const operation = input.context?.idempotency_key
    const journal = this.options_.refundJournal
    if (typeof checkoutId !== "string" || !operation || !journal) {
      throw new Error("Refunds require a checkout ID, a stable operation key and a durable refund journal")
    }
    const checkout = await this.getCheckout(checkoutId)
    const mode = this.options_.secretKey.startsWith("sk_test_") ? "test" : "live"
    if (checkout.status !== "completed" || checkout.currency !== "ZAR" ||
        checkout.processingMode !== mode || !Number.isSafeInteger(checkout.amount) || checkout.amount <= 0) {
      throw new Error("Refunds require a completed Yoco checkout in the same mode and currency")
    }
    const sessionId = input.data?.session_id ?? checkout.metadata?.session_id
    if (typeof sessionId !== "string" || !sessionId) throw new Error("Missing refund session ID")
    const amount = cents(input.amount)
    let attempt: RefundAttempt = await journal.begin(
      { checkoutId, sessionId, operation, cents: amount, status: "new" }, checkout.amount,
    )
    if (attempt.status === "new") {
      const refund = await this.api<YocoRefund>(
        `/checkouts/${encodeURIComponent(checkoutId)}/refund`, "POST",
        { amount, metadata: { operation, session_id: sessionId } },
        `refund-${checkoutId}-${operation}`
      )
      if (!refund.refundId || (refund.status !== "succeeded" && refund.status !== "pending")) {
        throw new Error("Refund was not accepted by Yoco")
      }
      attempt = await journal.record(operation, refund.refundId, refund.status)
    }
    if (attempt.status !== "succeeded") throw new Error(`Yoco refund ${attempt.status}`)
    return { data: { ...input.data, yocoRefundId: attempt.refundId, refundedAmount: amount / 100 } }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    await this.closeCheckout(input.data)
    return {
      data: {
        ...input.data,
        cancelledAt: new Date().toISOString(),
      },
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const id = input.data?.yocoCheckoutId as string
    if (!id) {
      return { data: input.data }
    }

    try {
      const checkout = await this.getCheckout(id)
      return {
        data: {
          ...input.data,
          yocoStatus: checkout.status,
          yocoPaymentId: checkout.paymentId,
        },
      }
    } catch (err) {
      throw new Error(`[Yoco] Failed to retrieve payment: ${(err as Error).message}`)
    }
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    const event = readYocoEvent(payload, this.options_.webhookSecret)
    if (!["payment.succeeded", "payment.failed", "refund.succeeded", "refund.failed", "checkout.expired"].includes(event.type)) {
      return { action: "not_supported" }
    }
    const body = event.payload
    const mode = this.options_.secretKey.startsWith("sk_test_") ? "test" : "live"
    const eventMode = body.mode ?? (event.type === "checkout.expired" ? (await this.getCheckout(body.id)).processingMode : undefined)
    if (eventMode !== mode || body.currency !== "ZAR" || !Number.isSafeInteger(body.amount) ||
        body.amount <= 0 || !body.id || event.type.split(".")[1] !== body.status) {
      throw new Error("Invalid Yoco event details")
    }
    if (event.type === "checkout.expired") return { action: "not_supported" }
    if (event.type.startsWith("refund.")) {
      if (!this.options_.refundJournal) throw new Error("Missing Yoco refund journal")
      await this.options_.refundJournal.reconcile(event)
      return { action: "not_supported" }
    }
    let session = body.metadata?.session_id
    if (!session && typeof body.metadata?.checkoutId === "string") {
      const checkout = await this.api<YocoCheckout>(`/checkouts/${encodeURIComponent(body.metadata.checkoutId)}`)
      session = checkout.metadata?.session_id
    }
    if (typeof session !== "string" || !session) throw new Error("Missing Medusa payment session reference")
    return {
      action: event.type === "payment.succeeded" ? "captured" : "failed",
      data: { session_id: session, amount: body.amount / 100 },
    }
  }
}

export default YocoPaymentService
