const { defineConfig } = require("@medusajs/framework/utils")
const { journal, databaseUrl } = require("./journal")

if (!process.env.YOCO_SECRET_KEY?.startsWith("sk_test_")) throw new Error("This store requires a Yoco test key")

module.exports = defineConfig({
  admin: { disable: true },
  projectConfig: {
    databaseUrl,
    databaseDriverOptions: { connection: { ssl: false } },
    http: {
      storeCors: "http://127.0.0.1:19102", adminCors: "", authCors: "",
      jwtSecret: process.env.JWT_SECRET || require("node:crypto").randomBytes(32).toString("hex"),
      cookieSecret: process.env.COOKIE_SECRET || require("node:crypto").randomBytes(32).toString("hex"),
    },
  },
  modules: [{
    resolve: "@medusajs/medusa/payment",
    options: { providers: [{
      resolve: "medusa-payment-yoco", id: "yoco",
      options: {
        secretKey: process.env.YOCO_SECRET_KEY,
        webhookSecret: process.env.YOCO_WEBHOOK_SECRET,
        refundJournal: journal,
      },
    }] },
  }],
})
