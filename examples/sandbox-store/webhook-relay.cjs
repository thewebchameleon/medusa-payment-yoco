const http = require("node:http")
const { setTimeout: delay } = require("node:timers/promises")

// The quick tunnel forwards only this endpoint. The store authenticates the original bytes.
http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/yoco/webhook") {
    res.writeHead(404).end()
    return
  }
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 65536) { res.writeHead(413).end(); return }
      chunks.push(chunk)
    }
    const headers = { "content-type": "application/json" }
    for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
      if (typeof req.headers[name] === "string") headers[name] = req.headers[name]
    }
    const body = Buffer.concat(chunks)
    const forward = () => fetch("http://127.0.0.1:19102/yoco/webhook", { method: "POST", headers, body })
    if (process.argv.includes("--test-redelivery")) await delay(8000)
    const response = await forward()
    if (response.ok && process.argv.includes("--test-redelivery")) {
      const replay = await forward()
      console.log(new Date().toISOString(), "Redelivery", replay.status, (await replay.text()).trim())
    }
    res.writeHead(response.status).end()
  } catch { res.writeHead(502).end() }
}).listen(19103, "127.0.0.1")
