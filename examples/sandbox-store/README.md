# Standalone Yoco sandbox store

This Medusa 2.23.2 store sells one digital sandbox pass for R250. It uses a dedicated PostgreSQL database and the provider at the root of this repository. The hosted card form belongs to the Yoco test account configured in Windows.

## Run locally

Use Node 22.22 or later. From the provider folder, install dependencies and run `npm run build`. From this folder, run `npm ci --legacy-peer-deps`.

The local database uses the named Docker volume `yoco-sandbox-pgdata-19102`. For an existing installation, start its container with `docker start yoco-sandbox-postgres-19102`. On a fresh installation, create it once.

```powershell
docker run -d --name yoco-sandbox-postgres-19102 -p 127.0.0.1:55451:5432 -e POSTGRES_DB=yoco_sandbox -e POSTGRES_PASSWORD=yoco_local_dev -v yoco-sandbox-pgdata-19102:/var/lib/postgresql/data postgres:16-alpine
.\run.ps1 migrate
.\run.ps1 seed
.\run.ps1 start
```

In another shell, run `.\run.ps1 checkout` to create a cart, initiate its Medusa payment session and print its Yoco test checkout URL. The launcher reads `YOCO_SECRET_KEY` and `YOCO_WEBHOOK_SECRET` from the Windows user environment. The checkout script creates a new cart on every run.

## Webhook testing

The Medusa endpoint is `POST /yoco/webhook` on loopback port 19102. Start `node webhook-relay.cjs` and point an HTTPS tunnel at loopback port 19103. Register the tunnel's `/yoco/webhook` URL using the Checkout API, save the signing secret in the Windows user environment, and restart Medusa. A new tunnel address requires a new or updated registration. Remove the temporary registration and stop the tunnel when testing is complete.

For the browser-close and duplicate test, run the relay with `--test-redelivery`. It waits eight seconds before forwarding the original signed bytes and then forwards them once more after a successful response. The database records one receipt per event or per object and event type. Inspect the order, payment, capture and receipts by their IDs. A decline can leave the checkout open for another attempt. Yoco's registration API lists the selectable events. [Checkout webhooks](https://developer.yoco.com/api-reference/checkout-api/webhooks/register-webhook)

## Local regression run

With the database running, use a new shell in this folder. These process-only fixture values isolate this run from Yoco. The script exercises the actual Medusa cart, payment and refund workflows with a simulated gateway.

```powershell
$env:YOCO_SECRET_KEY = 'sk_test_local_fixture'
$env:YOCO_WEBHOOK_SECRET = 'whsec_bG9jYWwtZml4dHVyZS1vbmx5'
.\node_modules\.bin\medusa.cmd exec ./src/scripts/local-scenarios.ts
```

A passing run records one R250 capture and order, a duplicate acknowledgment, a declined session, and Medusa refunds of R50 and R200. Refunds use a persisted operation key and signed terminal events. Yoco documents checkout refunds as a live-key feature. [Yoco refund guide](https://developer.yoco.com/guides/online-payments/refunding-a-payment)

## Verification on 10–11 December 2026

| Scenario | Yoco sandbox observation | Standalone Medusa observation |
| --- | --- | --- |
| R250 payment | Completed for 25,000 ZAR cents | The signed payment notification produced one R250 capture and one order. The regular browser did not record its close time. |
| Duplicate delivery | The test relay forwarded each original signed notification a second time | Both replays returned HTTP 200 with `duplicate: true`. Each checkout produced one capture and one order. |
| Intended decline | The second R250 checkout also completed for 25,000 cents | The second signed success notification produced a separate order. Decline handling passed with a local simulated failure event. |
| R50 refund and retry on the first payment | Both 5,000-cent requests returned HTTP 400. Yoco marked the second response as a replay of the same key. | Zero successful refunds on that payment. |
| R200 refund on the first payment | The separate 20,000-cent request returned HTTP 400 | Zero successful refunds on that payment. |

Across both sandbox checkouts Medusa captured R500 in test payments. The local regression run used a separate R250 payment and recorded exactly two refunds of R50 and R200, with a net of R0. All 17 provider tests passed. Yoco requires a live-key checkout for a completed refund. [Refund guide](https://developer.yoco.com/guides/online-payments/refunding-a-payment)
