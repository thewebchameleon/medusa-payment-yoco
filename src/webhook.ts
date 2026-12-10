import { createHmac, timingSafeEqual } from "node:crypto"
import type { ProviderWebhookPayload } from "@medusajs/framework/types"
import type { YocoWebhookEvent } from "./types"

export function readYocoEvent(input: ProviderWebhookPayload["payload"], secret?: string): YocoWebhookEvent {
  const { headers, rawData } = input
  const id = headers["webhook-id"]
  const timestamp = headers["webhook-timestamp"]
  const signatures = headers["webhook-signature"]
  if (!secret?.startsWith("whsec_") || typeof id !== "string" || !id ||
      typeof timestamp !== "string" || !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 180 ||
      typeof signatures !== "string" || !(typeof rawData === "string" || Buffer.isBuffer(rawData))) {
    throw new Error("Invalid Yoco webhook credentials or timestamp")
  }
  const key = Buffer.from(secret.slice(6), "base64")
  if (!key.length) throw new Error("Invalid Yoco signing secret")
  const expected = createHmac("sha256", key).update(id + "." + timestamp + ".").update(rawData).digest("base64")
  const valid = signatures.split(/\s+/).some(token => {
    const candidate = Buffer.from(token)
    const match = Buffer.from("v1," + expected)
    return candidate.length === match.length && timingSafeEqual(candidate, match)
  })
  if (!valid) throw new Error("Invalid Yoco webhook signature")
  const event = JSON.parse(rawData.toString()) as YocoWebhookEvent
  if (!event?.id || !event.type || !event.payload) throw new Error("Invalid Yoco event")
  return event
}
