import type { ExecArgs } from "@medusajs/framework/types"
import { Modules } from "@medusajs/framework/utils"
import { createCartWorkflow, createPaymentCollectionForCartWorkflow, createPaymentSessionsWorkflow } from "@medusajs/medusa/core-flows"

export async function createCheckout({ container }: Pick<ExecArgs,"container">) {
  const [variant] = await container.resolve(Modules.PRODUCT).listProductVariants({ sku: "YOCO-PASS" })
  const [region] = await container.resolve(Modules.REGION).listRegions({ name: "South Africa" })
  const { result: cart } = await createCartWorkflow(container).run({ input: {
    region_id: region.id, email: "sandbox@example.invalid",
    shipping_address: { first_name: "Sandbox", last_name: "Buyer", country_code: "za", city: "Cape Town", address_1: "1 Test Road", postal_code: "8000" },
    items: [{ variant_id: variant.id, quantity: 1 }]
  } })
  const { result: collection } = await createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } })
  if (Number(collection.amount) !== 250 || collection.currency_code !== "zar") throw new Error("Expected exactly R250")
  const { result: session } = await createPaymentSessionsWorkflow(container).run({ input: {
    payment_collection_id: collection.id, provider_id: "pp_yoco_yoco"
  } })
  return { cart: cart.id, session: session.id, checkout: String(session.data?.yocoCheckoutId), url: session.data?.redirectUrl }
}

export default async function checkout(args: ExecArgs) {
  console.log(JSON.stringify(await createCheckout(args)))
}
