import express from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderApprovalPage } from "./page.js";
import { paymentReceipt, paywall, type RoutePrices } from "./payments.js";
import { ROUTE_SCHEMAS } from "./schemas.js";
import { liveManifest, rails as liveRails, X402_CORS } from "./x402.js";
import {
  ApprovalError,
  approveProblem,
  approve,
  create,
  decline,
  get,
  outcome,
  pollProblem,
  priceFor,
  recent,
  toPublic,
  verifyArtifact,
} from "./service.js";

/** The request id in `/requests/:id` and `/requests/:id/approve`. */
function idOf(req: express.Request): string {
  return String(req.path.split("/")[2] ?? "");
}

function problemOf(e: ApprovalError | null): { status: number; body: unknown } | null {
  return e ? { status: e.status, body: { error: e.code, message: e.message } } : null;
}

/**
 * Paid routes.
 *
 * The agent's poll (GET on a request) is a fixed $0.001 for the current signed
 * outcome. The human's approval route is priced at whatever the agent asked them
 * to authorize, so the 402 challenge is itself the invoice.
 *
 * Both routes challenge first and look the request up afterwards: an unpaid call
 * always gets a 402 with both rails in `accepts`, even for an id that does not
 * exist, because that is what discovery probes and unfamiliar agents need to
 * see. An id that is unknown or already decided cannot be invoiced, so it is
 * challenged at `NOMINAL_PRICE`. Once a call carries a payment, the `precheck`
 * refuses what can never succeed (an unknown id, a declined or expired request)
 * with a 404 / 409 before anything is verified. An already approved request
 * still settles at the nominal price and replays its grant.
 *
 * The poll settles only after it answered (a read). The approval settles
 * *before* its handler: paying is the approval, so the grant must only be
 * minted for money that actually moved, and it records the settled transaction.
 */
export const PRICES: RoutePrices = {
  "GET /requests/*": {
    price: "$0.001",
    description: "Signed approval outcome — approved (with grant + receipt), declined, pending, or expired",
    precheck: (req) => problemOf(pollProblem(idOf(req))),
    ...ROUTE_SCHEMAS["GET /requests/*"],
  },
  "POST /requests/*/approve": {
    price: (req) => priceFor(String(req.path.split("/")[2] ?? "")),
    description: "Human approval — paying this is the approval; returns the signed grant",
    precheck: (req) => problemOf(approveProblem(idOf(req))),
    // Settle first: the handler mints an irreversible grant that carries the
    // settled transaction, so it must only run once the funds have moved.
    settle: "before",
    ...ROUTE_SCHEMAS["POST /requests/*/approve"],
  },
};

export const app = express();
app.use(express.json({ limit: "256kb" }));

// The approval page is same-origin, but keep CORS permissive so an operator can
// host the page somewhere else and still point the modal here.
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  // PAYMENT-SIGNATURE for x402 v2 clients; X-PAYMENT for the payment modal 1.2.x,
  // which sends a v2 payload under the old name and reads X-PAYMENT-RESPONSE.
  res.setHeader(
    "Access-Control-Allow-Headers",
    [...X402_CORS.allowHeaders, "X-PAYMENT", "Idempotency-Key", "X-Idempotency-Key"].join(", "),
  );
  res.setHeader("Access-Control-Expose-Headers", [...X402_CORS.exposeHeaders, "X-PAYMENT-RESPONSE"].join(", "));
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

// Browser Solana checkout. Phantom signs serialized transactions rather than
// typed data, so the payment modal POSTs here to have the SPL transferChecked
// built (`prepare`) and the signed tx wrapped into an x402 v2 payment payload
// (`encode`). This is checkout construction only — verification and settlement
// happen in payments.ts through the x402 facilitator, like every other rail.
// The EVM lane needs nothing server-side.
await mountSolanaCheckout(app);

// Dual-rail x402: both paid routes offer USDC on Base *and* USDC on Solana.
app.use(paywall(PRICES));

// Discovery manifest with the live rails (networks, payTo, facilitator) —
// before express.static, which would serve the static file as-is. Read on first
// use from the working directory, like the other files under public/.
let manifest: Record<string, unknown> | null = null;
app.get("/.well-known/x402", async (_req, res, next) => {
  try {
    manifest ??= JSON.parse(
      readFileSync(join(process.cwd(), "public", ".well-known", "x402"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    next();
    return;
  }
  res.type("application/json").send(JSON.stringify(await liveManifest(manifest), null, 2));
});

app.use(express.static(join(process.cwd(), "public"), { dotfiles: "allow", index: false }));

// ---------------------------------------------------------------- free routes

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "x402-approval-page", rails: liveRails().map((r) => r.network) });
});

app.get("/skill.md", (_req, res) => {
  res.type("text/markdown").sendFile(join(process.cwd(), "skill.md"));
});

/**
 * POST /requests — free.
 *
 * Opening a request costs nothing: an agent that has already hit its cap should
 * not have to spend more to ask for help. Returns the link to send a human, the
 * poll URL, and the agentToken (shown once).
 */
app.post("/requests", (req, res) => {
  try {
    res.status(201).json(create(req.body || {}, baseUrl(req)));
  } catch (e) {
    handleError(res, e);
  }
});

// Free — the human declines. Never charge someone to say no.
app.post("/requests/:id/decline", (req, res) => {
  try {
    res.json(decline(req.params.id, req.body?.note, req.body?.agentToken));
  } catch (e) {
    handleError(res, e);
  }
});

// Free — verify any artifact this service signed.
app.post("/verify", (req, res) => {
  const { payload, signature } = req.body || {};
  if (payload === undefined || typeof signature !== "string") {
    res.status(400).json({ error: "INVALID_REQUEST", message: "send { payload, signature }" });
    return;
  }
  res.json(verifyArtifact(payload, signature));
});

// Free — the page a human opens. Server-rendered so they see this request.
app.get("/a/:id", (req, res) => {
  try {
    res.type("html").send(renderApprovalPage(toPublic(get(req.params.id)), baseUrl(req)));
  } catch (e) {
    if (e instanceof ApprovalError) {
      res.status(e.status).type("html").send(notFoundPage(req.params.id));
      return;
    }
    handleError(res, e);
  }
});

// Free — recent requests, for the demo gallery. Never leaks agentToken or grantToken.
app.get("/requests", (req, res) => {
  res.json({ requests: recent(Number(req.query.limit) || 20) });
});

// ---------------------------------------------------------------- paid routes

/**
 * POST /requests/:id/approve — priced at the request's own amount.
 *
 * The paywall has already verified and settled the human's payment by the time
 * this handler runs (this route settles first), so reaching it *is* the
 * approval. The signed grant goes back in the same response, and the
 * settlement receipt rides in PAYMENT-RESPONSE; the grant stores the same
 * receipt (rail, network, transaction, payer), which is what the agent will see
 * on its next poll.
 */
app.post("/requests/:id/approve", (req, res) => {
  try {
    const receipt = paymentReceipt(res);
    res.json(approve(req.params.id, receipt ? { ...receipt } : null));
  } catch (e) {
    handleError(res, e);
  }
});

// GET /requests/:id ($0.001) — the agent's poll. Snapshot in, snapshot out.
app.get("/requests/:id", (req, res) => {
  try {
    res.json(outcome(req.params.id));
  } catch (e) {
    handleError(res, e);
  }
});

// The demo gallery.
app.get("/", (_req, res) => {
  res.sendFile(join(process.cwd(), "public", "index.html"));
});

// -------------------------------------------------------------------- helpers

function baseUrl(req: express.Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "http";
  return `${proto}://${req.get("host")}`;
}

function handleError(res: express.Response, e: unknown): void {
  if (e instanceof ApprovalError) {
    res.status(e.status).json({ error: e.code, message: e.message });
    return;
  }
  console.error(e);
  res.status(500).json({ error: "INTERNAL", message: "unexpected error" });
}

function notFoundPage(id: string): string {
  return `<!doctype html><meta charset="utf-8"><title>No such request</title>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:80px auto;padding:0 20px;line-height:1.6">
<h1 style="font-size:22px">No such approval request</h1>
<p style="color:#5a6270">Nothing here matches <code>${id.replace(/[<&]/g, "")}</code>. The link may be mistyped, or the
request may have been created on a different deployment.</p>
</body>`;
}

/**
 * Mounts the payment modal's Solana checkout router if the optional packages are
 * installed. Missing them disables Phantom checkout and nothing else — the EVM
 * rail and the whole agent-facing API keep working.
 */
async function mountSolanaCheckout(target: express.Express): Promise<void> {
  try {
    const mod = await import("@three-ws/x402-payment-modal/server/express");
    target.all(
      "/api/x402-checkout",
      mod.x402CheckoutRouter({
        rpcUrl: process.env.SOLANA_RPC_URL,
        devnetRpcUrl: process.env.SOLANA_DEVNET_RPC_URL,
      }),
    );
  } catch {
    console.warn(
      "[x402] Solana browser checkout not mounted — install @three-ws/x402-payment-modal, @solana/web3.js and @solana/spl-token to enable Phantom checkout. The Base rail is unaffected.",
    );
  }
}
