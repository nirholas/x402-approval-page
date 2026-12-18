// The human's approval settles the payment before its handler runs (paying is
// the approval); the agent's poll settles only after it answered. Anything the
// service can refuse without the payment is refused first, by the route
// precheck, before the facilitator is asked anything. These tests count how
// often the in-test facilitator is asked to verify and settle.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { call, REQUEST, start, type Harness } from "./helpers.js";

let h: Harness;
before(async () => {
  h = await start();
});
after(async () => {
  await h.close();
});

async function open(): Promise<string> {
  const created = await call(h, "POST", "/requests", { body: REQUEST });
  assert.equal(created.status, 201);
  return created.json.requestId;
}

describe("paid routes refuse what they can before settlement", () => {
  it("an unpaid call for an unknown id still gets the 402 challenge with both rails", async () => {
    const poll = await call(h, "GET", "/requests/apr_nope");
    assert.equal(poll.status, 402);
    assert.equal(poll.json.x402Version, 2);
    assert.ok(poll.headers.get("payment-required"), "PAYMENT-REQUIRED header is present");
    assert.equal(poll.json.accepts.length, 2);
    const approve = await call(h, "POST", "/requests/apr_nope/approve");
    assert.equal(approve.status, 402);
    assert.equal(approve.json.accepts.length, 2);
  });

  it("a paid poll of an unknown id is a free 404", async () => {
    const before = h.calls.settle;
    const r = await call(h, "GET", "/requests/apr_nope", { paid: true });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "NOT_FOUND");
    assert.equal(h.calls.settle, before);
  });

  it("a paid approval of an unknown id is a free 404", async () => {
    const before = h.calls.settle;
    const r = await call(h, "POST", "/requests/apr_nope/approve", { paid: true });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "NOT_FOUND");
    assert.equal(h.calls.settle, before);
  });

  it("a paid approval of a declined request is a free 409", async () => {
    const id = await open();
    const declined = await call(h, "POST", `/requests/${id}/decline`, { body: { note: "no" } });
    assert.equal(declined.status, 200);
    const before = h.calls.settle;
    const r = await call(h, "POST", `/requests/${id}/approve`, { paid: true });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, "ALREADY_DECIDED");
    assert.equal(h.calls.settle, before);
  });

  it("a paid approval of a pending request settles once and returns the grant", async () => {
    const id = await open();
    const before = h.calls.settle;
    const r = await call(h, "POST", `/requests/${id}/approve`, { paid: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.payload.decision, "approved");
    assert.equal(h.calls.settle, before + 1);
  });

  it("paying an approved request again replays the same grant", async () => {
    const id = await open();
    const first = await call(h, "POST", `/requests/${id}/approve`, { paid: true });
    const second = await call(h, "POST", `/requests/${id}/approve`, { paid: true });
    assert.equal(second.status, 200);
    assert.equal(second.json.payload.grantToken, first.json.payload.grantToken);
  });

  it("a paid poll of a known request settles once", async () => {
    const id = await open();
    const before = h.calls.settle;
    const r = await call(h, "GET", `/requests/${id}`, { paid: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.payload.decision, "pending");
    assert.equal(h.calls.settle, before + 1);
  });
});

describe("x402 v2 wire details", () => {
  it("a v1 X-PAYMENT header is refused with an upgrade error and touches no facilitator", async () => {
    const id = await open();
    const before = { ...h.calls };
    const res = await fetch(`${h.base}/requests/${id}`, { headers: { "X-PAYMENT": "e30=" } });
    assert.equal(res.status, 402);
    assert.match(String(((await res.json()) as { error?: string }).error), /PAYMENT-SIGNATURE/);
    assert.deepEqual(h.calls, before);
  });

  it("the payment modal's v2 payload in X-PAYMENT is accepted and gets both receipt headers", async () => {
    const id = await open();
    const r = await call(h, "POST", `/requests/${id}/approve`, { paid: true, header: "X-PAYMENT" });
    assert.equal(r.status, 200);
    assert.equal(r.json.payload.decision, "approved");
    assert.ok(r.headers.get("payment-response"), "PAYMENT-RESPONSE is present");
    assert.equal(r.headers.get("x-payment-response"), r.headers.get("payment-response"));
  });

  it("an approval stores the settled transaction in the grant's receipt", async () => {
    const id = await open();
    await call(h, "POST", `/requests/${id}/approve`, { paid: true });
    const poll = await call(h, "GET", `/requests/${id}`, { paid: true });
    assert.equal(poll.json.payload.paymentReceipt.transaction, "0xabc");
    assert.equal(poll.json.payload.paymentReceipt.network, "eip155:84532");
    assert.equal(poll.json.payload.paymentReceipt.rail, "evm");
  });

  it("a failed settlement on approval answers 402 and leaves the request pending", async () => {
    const id = await open();
    h.failSettle.on = true;
    try {
      const r = await call(h, "POST", `/requests/${id}/approve`, { paid: true });
      assert.equal(r.status, 402);
      assert.equal(r.json.payload, undefined);
    } finally {
      h.failSettle.on = false;
    }
    const poll = await call(h, "GET", `/requests/${id}`, { paid: true });
    assert.equal(poll.json.payload.decision, "pending");
  });

  it("a failed settlement on a poll answers 402 with no outcome", async () => {
    const id = await open();
    h.failSettle.on = true;
    try {
      const r = await call(h, "GET", `/requests/${id}`, { paid: true });
      assert.equal(r.status, 402);
      assert.equal(r.json.payload, undefined);
    } finally {
      h.failSettle.on = false;
    }
  });
});
