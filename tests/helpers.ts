// Shared harness: a local in-test x402 facilitator that counts verify and settle
// calls, and the service wired to it. The service reads its environment when its
// modules load, so callers set `env` first and import the app through `start()`.

import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

export const PAYER = "0x1111111111111111111111111111111111111111";

export interface Harness {
  base: string;
  calls: { verify: number; settle: number };
  /** Set to make the in-test facilitator's /settle fail. */
  failSettle: { on: boolean };
  close(): Promise<void>;
}

/**
 * An x402 v2 PaymentPayload for the Base Sepolia entry of the route's own 402
 * challenge (the same request, sent unpaid first), base64-encoded.
 */
export async function paymentHeader(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<string> {
  const challenge = await fetch(`${base}${route}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const required = JSON.parse(
    Buffer.from(challenge.headers.get("payment-required") ?? "", "base64").toString("utf8"),
  ) as { resource: unknown; accepts: { network: string; amount: string }[] };
  const accepted = required.accepts.find((a) => a.network === "eip155:84532");
  if (!accepted) throw new Error(`no Base Sepolia entry in the 402 for ${method} ${route}`);
  const payload = {
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: {
      signature: `0x${"00".repeat(65)}`,
      authorization: {
        from: PAYER,
        to: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
        value: accepted.amount,
        validAfter: "0",
        validBefore: "99999999999",
        nonce: `0x${"00".repeat(32)}`,
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

export async function start(env: Record<string, string> = {}): Promise<Harness> {
  const calls = { verify: 0, settle: 0 };
  const failSettle = { on: false };
  const facilitator: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/supported") {
        res.end(
          JSON.stringify({
            kinds: [
              { x402Version: 2, scheme: "exact", network: "eip155:84532" },
              {
                x402Version: 2,
                scheme: "exact",
                network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
                extra: { feePayer: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5" },
              },
            ],
            extensions: [],
            signers: {},
          }),
        );
      } else if (req.url === "/verify") {
        calls.verify += 1;
        res.end(JSON.stringify({ isValid: true, payer: PAYER }));
      } else if (req.url === "/settle") {
        calls.settle += 1;
        res.end(
          JSON.stringify(
            failSettle.on
              ? { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532", payer: PAYER }
              : { success: true, transaction: "0xabc", network: "eip155:84532", payer: PAYER },
          ),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise<void>((r) => facilitator.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(facilitator.address() as AddressInfo).port}`;
  process.env.FACILITATOR_URL = url;
  process.env.NETWORK = "base-sepolia";
  process.env.SIGNING_SECRET = "test-secret";
  delete process.env.DATA_FILE;
  Object.assign(process.env, env);
  // Keep any file the service writes out of the repo.
  process.chdir(mkdtempSync(path.join(tmpdir(), "approval-test-")));

  const { app } = await import("../src/app.js");
  const service = createServer(app);
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  return {
    base,
    calls,
    failSettle,
    close: async () => {
      service.close();
      facilitator.close();
    },
  };
}

export async function call(
  h: Harness,
  method: string,
  route: string,
  opts: { body?: unknown; paid?: boolean; header?: "PAYMENT-SIGNATURE" | "X-PAYMENT" } = {},
): Promise<{ status: number; json: any; headers: Headers }> {
  const payment = opts.paid ? await paymentHeader(h.base, method, route, opts.body) : undefined;
  const res = await fetch(`${h.base}${route}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(payment ? { [opts.header ?? "PAYMENT-SIGNATURE"]: payment } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, json: await res.json(), headers: res.headers };
}

export const REQUEST = {
  agent: "agent:buyer-1",
  merchant: "Chez x402",
  description: "table for two",
  reason: "above my per-call cap",
  amountUsd: 0.05,
};
