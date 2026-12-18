/**
 * Dual-rail x402 v2 paywall — USDC on Base (EVM) *and* USDC on Solana (SVM).
 *
 * Every paid route answers an unpaid request with a single 402 that advertises
 * BOTH rails in `accepts`, in the `PAYMENT-REQUIRED` header (base64) and as the
 * JSON body. The client picks whichever one its wallet supports: an EVM agent
 * (`@x402/fetch` + viem) signs the EIP-3009 authorization, a Solana agent (or
 * the @three-ws/x402-payment-modal in a browser, which drives Phantom) signs an
 * SPL transferChecked. Neither rail is privileged.
 *
 * Verification and settlement are delegated to one x402 facilitator that
 * settles both rails (`./x402.ts`, built on the official `@x402/*` packages);
 * this server never holds a private key and never pays gas:
 *
 *   FACILITATOR_URL  default https://x402.org/facilitator on testnets
 *                    (Base Sepolia + Solana Devnet), https://facilitator.payai.network
 *                    on mainnet. The Solana fee payer comes from its /supported list.
 *
 * Settlement order is chosen per route (`settle` in the route spec):
 *
 *   "after"  (default) verify → handler → settle only if the handler answered
 *            below 400. The buyer is never charged for an error.
 *   "before" verify → settle → handler. For a route whose handler must know the
 *            funds moved before it acts and records the settled transaction
 *            (the human's approval mints a grant carrying the on-chain receipt).
 *
 * If a rail is unconfigured (no payTo for it), or the facilitator cannot settle
 * it, it is omitted from `accepts` and logged — the service runs on the rest.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";
import type { RouteSchema } from "./schemas.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

const evmRail = x402.configuredRailList().find((r) => r.rail === "evm");
const solanaRail = x402.configuredRailList().find((r) => r.rail === "solana");

/** CAIP-2 network of the EVM rail: `eip155:84532` (Base Sepolia, default) or `eip155:8453`. */
export const EVM_NETWORK = x402.toCaip2(process.env.NETWORK?.trim() || "base-sepolia");
/** CAIP-2 network of the Solana rail: follows `NETWORK` (Devnet / mainnet) unless `SOLANA_NETWORK` is set. */
export const SOLANA_NETWORK = x402.toCaip2(
  process.env.SOLANA_NETWORK?.trim() || (x402.isTestnet(EVM_NETWORK) ? "solana-devnet" : "solana"),
);

/**
 * A route's price. Usually a fixed string like "$0.001"; a function when the
 * amount depends on the request — this service prices an approval at whatever
 * the agent asked a human to authorize.
 *
 * Returning `undefined` makes the route unpayable for that request, which falls
 * straight through to the handler. Do not use it to reject requests that look
 * wrong: a paid route must answer with a 402 challenge *before* it validates
 * anything, or discovery probes (and agents sizing up the route) see a 404
 * instead of the payment requirements. Price the odd cases nominally, and use a
 * route `precheck` to refuse what can never succeed once a payment is attached.
 */
export type RoutePrice = string | ((req: Request) => string | undefined);

/**
 * One paid route: what it costs, what it is, and — for discovery — how to call
 * it. `outputSchema` is published in the 402 as the x402 v2 Bazaar discovery
 * extension (`extensions.bazaar`) so agents (and x402scan) can read the
 * invocation contract straight off the challenge; supply it from
 * `ROUTE_SCHEMAS` in `./schemas.js`.
 */
export type RouteSpec = {
  price: RoutePrice;
  description: string;
  outputSchema?: RouteSchema;
  /**
   * Refuses a request that carries a payment but can never succeed (an unknown
   * id, an already declined request). It runs after the `PAYMENT-SIGNATURE`
   * header has been read and before the facilitator is asked to verify, so the
   * caller is not charged for the refusal. An unpaid request is still
   * challenged with a 402 first, whatever the precheck would say.
   */
  precheck?: (req: Request) => RoutePrecheckProblem | null;
  /** When to settle: "after" the handler succeeded (default) or "before" it runs. */
  settle?: "after" | "before";
};

/** A refusal the paywall sends, free of charge, instead of settling. */
export type RoutePrecheckProblem = { status: number; body: unknown };

export type RoutePrices = Record<string, RouteSpec>;

/**
 * Settlement receipt kept on `res.locals.x402`. Same fields as the old
 * `X-PAYMENT-RESPONSE` receipt, so a stored grant keeps its shape; `network` is
 * now CAIP-2. `transaction` is empty until the payment settles.
 */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  network: string;
  transaction: string;
  payer: string | null;
}

/** Human-readable summary for the startup banner. */
export function railSummary(): string[] {
  const lines: string[] = [];
  lines.push(
    evmRail
      ? `  rail evm     ${String(evmRail.network).padEnd(40)} USDC → ${evmRail.payTo}`
      : "  rail evm     disabled — PAY_TO_ADDRESS is not a 0x address",
  );
  lines.push(
    solanaRail
      ? `  rail solana  ${String(solanaRail.network).padEnd(40)} USDC → ${solanaRail.payTo}`
      : "  rail solana  disabled — SOLANA_PAY_TO_ADDRESS is not a base58 address",
  );
  lines.push(`  facilitator  ${x402.facilitatorUrl()} (both rails)`);
  if (x402.usingDefaultPayTo()) {
    lines.push("  note: using suite default payTo — set PAY_TO_ADDRESS / SOLANA_PAY_TO_ADDRESS to receive funds yourself");
  }
  return lines;
}

/** Build the `accepts` array advertised in a 402 (one `exact` USDC entry per active rail). */
export function buildAccepts(price: string): Promise<x402.PaymentRequirements[]> {
  return x402.buildAccepts({ price, maxTimeoutSeconds: 60 });
}

/** Absolute URL of the request, used as the x402 `resource` identifier. */
function resourceUrl(req: Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "http";
  return `${proto}://${req.get("host")}${req.baseUrl}${req.path}`;
}

/** The matched route with its price resolved to a concrete amount for this request. */
type MatchedRoute = {
  price: string;
  description: string;
  outputSchema?: RouteSchema;
  precheck?: RouteSpec["precheck"];
  settle: "after" | "before";
};

function matchRoute(prices: RoutePrices, req: Request): MatchedRoute | undefined {
  const path = req.baseUrl + req.path;
  for (const [pattern, cfg] of Object.entries(prices)) {
    const [verb, rawPath] = pattern.split(/\s+/);
    if (verb !== "*" && verb.toUpperCase() !== req.method.toUpperCase()) continue;
    const rx = new RegExp(`^${rawPath.replace(/\*/g, "[^/]+").replace(/\//g, "\\/")}\\/?$`);
    if (!rx.test(path)) continue;
    const price = typeof cfg.price === "function" ? cfg.price(req) : cfg.price;
    if (price === undefined) return undefined;
    return {
      price,
      description: cfg.description,
      outputSchema: cfg.outputSchema,
      precheck: cfg.precheck,
      settle: cfg.settle ?? "after",
    };
  }
  return undefined;
}

/**
 * Read the payer's payment. x402 v2 clients send it in `PAYMENT-SIGNATURE`.
 *
 * The approval page uses `@three-ws/x402-payment-modal` 1.2.x, which builds an
 * x402 v2 `PaymentPayload` but still sends it in the old `X-PAYMENT` header
 * (and reads the receipt from `X-PAYMENT-RESPONSE`). So an `X-PAYMENT` header
 * is accepted only when it carries a v2 payload; a real v1 payload still gets
 * the upgrade error from `readPayment`.
 */
function readPayerPayment(req: Request): x402.ReadPaymentResult & { legacyHeader?: boolean } {
  const legacy = req.header("x-payment");
  if (legacy && !req.header("payment-signature")) {
    try {
      const payload = JSON.parse(Buffer.from(legacy, "base64").toString("utf8")) as x402.PaymentPayload;
      if (payload?.x402Version === x402.X402_VERSION && payload.accepted && payload.payload) {
        return { status: "ok", payload, legacyHeader: true };
      }
    } catch {
      // not base64 JSON: fall through to the standard upgrade error
    }
  }
  return x402.readPayment(req);
}

/** The browser modal reads its receipt from the old header name: mirror it there. */
function mirrorReceipt(res: Response, legacyHeader: boolean | undefined): void {
  const receipt = res.getHeader("PAYMENT-RESPONSE");
  if (legacyHeader && receipt) res.setHeader("X-PAYMENT-RESPONSE", receipt);
}

/**
 * Express middleware. `prices` maps `"<VERB> /path"` (with `*` wildcards for
 * path params) to a price string and a human description.
 */
export function paywall(prices: RoutePrices): RequestHandler {
  if (!evmRail && !solanaRail) {
    console.error("[x402] no payment rail is configured — every paid route will return 402 forever");
  }

  return async function paywallMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const route = matchRoute(prices, req);
    if (!route) {
      next();
      return;
    }

    // Let browser clients read the challenge and the receipt (both header names).
    res.setHeader(
      "Access-Control-Expose-Headers",
      [...x402.X402_CORS.exposeHeaders, "X-PAYMENT-RESPONSE"].join(", "),
    );

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req),
      description: route.description,
      mimeType: "application/json",
    };
    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await buildAccepts(route.price);
    } catch (e) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: `Cannot reach the x402 facilitator: ${(e as Error).message}`,
      });
      return;
    }
    const extensions = x402.bazaarExtension(route.outputSchema);
    const challenge = async (error: string): Promise<void> =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    // 1. Read the base64-JSON x402 v2 payment payload.
    const payment = readPayerPayment(req);
    if (payment.status === "none") {
      await challenge("Payment required — pay in USDC on Base or Solana; your client picks the rail.");
      return;
    }
    if (payment.status === "invalid") {
      await challenge(payment.error);
      return;
    }

    // 2. Match it back to one of the rails we actually offered.
    const requirement = x402.matchRequirement(accepts, payment.payload);
    if (!requirement) {
      await challenge("PAYMENT-SIGNATURE does not match any offered payment requirement");
      return;
    }

    // 3. Refuse what can never succeed before asking the facilitator anything.
    const problem = route.precheck?.(req);
    if (problem) {
      res.status(problem.status).json(problem.body);
      return;
    }

    // 4. Verify with the facilitator.
    try {
      const verification = await x402.verifyPayment(payment.payload, requirement);
      if (!verification.isValid) {
        await challenge(`Payment rejected: ${verification.invalidReason ?? "unknown reason"}`);
        return;
      }
      const receipt: PaymentReceipt = {
        success: true,
        rail: x402.isSolana(requirement.network) ? "solana" : "evm",
        network: requirement.network,
        transaction: "",
        payer: verification.payer ?? null,
      };
      res.locals.x402 = receipt;

      if (route.settle === "before") {
        // 5a. Settle first: the handler acts on funds that have actually moved
        // and records the settled transaction.
        const settlement = await x402.settlePayment(payment.payload, requirement);
        if (!settlement.success) {
          await challenge(`Settlement failed: ${settlement.errorReason ?? "unknown reason"}`);
          return;
        }
        receipt.transaction = settlement.transaction;
        receipt.payer = settlement.payer ?? receipt.payer;
        x402.setPaymentResponse(res, settlement);
        mirrorReceipt(res, payment.legacyHeader);
        next();
        return;
      }

      // 5b. Settle after: only if the handler answered below 400.
      x402.settleOnSuccess(res, payment.payload, requirement, {
        onSettled: (settlement) => {
          receipt.transaction = settlement.transaction;
          receipt.payer = settlement.payer ?? receipt.payer;
          mirrorReceipt(res, payment.legacyHeader);
        },
      });
      next();
    } catch (e) {
      await challenge(`Facilitator error: ${(e as Error).message}`);
    }
  };
}

/** The payment for the current request, if any. */
export function paymentReceipt(res: Response): PaymentReceipt | null {
  return (res.locals?.x402 as PaymentReceipt | undefined) ?? null;
}
