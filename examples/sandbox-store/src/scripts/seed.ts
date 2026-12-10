import type { ExecArgs } from "@medusajs/framework/types"
import { Modules, ProductStatus } from "@medusajs/framework/utils"
import { createRegionsWorkflow, createSalesChannelsWorkflow, createProductsWorkflow, updateStoresWorkflow } from "@medusajs/medusa/core-flows"
import { prepare } from "../../journal"

export default async function seed({ container }: ExecArgs) {
  await prepare()
  const [store] = await container.resolve(Modules.STORE).listStores()
  const sales = container.resolve(Modules.SALES_CHANNEL)
  let [channel] = await sales.listSalesChannels({ name: "Yoco Sandbox" })
  if (!channel) {
    const { result } = await createSalesChannelsWorkflow(container).run({ input: { salesChannelsData: [{ name: "Yoco Sandbox" }] } })
    channel = result[0]
  }
  await updateStoresWorkflow(container).run({ input: { selector: { id: store.id }, update: {
    name: "Yoco Sandbox", default_sales_channel_id: channel.id,
    supported_currencies: [{ currency_code: "zar", is_default: true }]
  } } })
  const regions = await container.resolve(Modules.REGION).listRegions({ name: "South Africa" })
  if (!regions.length) await createRegionsWorkflow(container).run({ input: { regions: [{
    name: "South Africa", currency_code: "zar", countries: ["za"], payment_providers: ["pp_yoco_yoco"]
  }] } })
  const products = await container.resolve(Modules.PRODUCT).listProducts({ handle: "sandbox-pass" })
  if (!products.length) await createProductsWorkflow(container).run({ input: { products: [{
    title: "Sandbox pass", handle: "sandbox-pass", status: ProductStatus.PUBLISHED,
    options: [{ title: "Access", values: ["Standard"] }], sales_channels: [{ id: channel.id }],
    variants: [{ title: "Standard", sku: "YOCO-PASS", manage_inventory: false,
      options: { Access: "Standard" }, prices: [{ amount: 250, currency_code: "zar" }] }]
  }] } })
}
