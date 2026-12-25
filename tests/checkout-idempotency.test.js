import { beforeEach, describe, expect, it, vi } from "vitest";

// Runs the real client request code, the real API handler and the real Stripe
// library together. Only the two network hops (browser → API, API → Stripe) are
// faked, so a reply can be "lost" on either one.

const { stripeApi, stripeFetch } = vi.hoisted(() => {
	const stripeApi = {};

	const reply = ({ status, body }) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});

	// Stand-in for Stripe's API. Like the real thing, it saves the first result
	// for each idempotency key (server errors included) and replays it.
	async function stripeFetch(_url, { headers }) {
		const key = new Headers(headers).get("Idempotency-Key");
		stripeApi.keys.push(key);

		if (stripeApi.keyInUse) {
			// Not saved: the first request with this key is still running.
			return reply({ status: 409, body: { error: { message: "busy" } } });
		}
		if (!stripeApi.saved.has(key)) {
			if (stripeApi.failing) {
				stripeApi.saved.set(key, {
					status: 500,
					body: { error: { type: "api_error", message: "oops" } },
				});
			} else {
				const id = `cs_${++stripeApi.sessionCount}`;
				stripeApi.saved.set(key, {
					status: 200,
					body: { id, url: `https://checkout.stripe.com/${id}` },
				});
			}
		}
		if (stripeApi.loseReply) throw new Error("socket hang up");
		return reply(stripeApi.saved.get(key));
	}
	return { stripeApi, stripeFetch };
});

vi.mock("stripe", async (importOriginal) => {
	const { default: Stripe } = await importOriginal();
	return {
		default: class extends Stripe {
			constructor(key) {
				super(key, {
					httpClient: Stripe.createFetchHttpClient(stripeFetch),
					maxNetworkRetries: 0, // skip the library's own retry delays
				});
			}
		},
	};
});

import handler from "../api/create-checkout-session.js";

let browser;

// Browser → API: calls the handler directly, then delivers or loses its reply.
async function browserFetch(_url, { body }) {
	let status;
	let json;
	const res = {
		status(code) {
			status = code;
			return this;
		},
		json(data) {
			json = data;
			return this;
		},
	};
	await handler({ method: "POST", body: JSON.parse(body) }, res);

	if (browser.loseReply) throw new TypeError("Failed to fetch");
	if (browser.gatewayTimeout) {
		return new Response("Gateway Timeout", { status: 504 });
	}
	return new Response(JSON.stringify(json), { status });
}

describe("checkout idempotency key", () => {
	let clickUnlock;

	beforeEach(async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_placeholder");
		vi.stubEnv("STRIPE_PRICE_ID", "price_test");
		vi.stubGlobal("fetch", browserFetch);
		vi.useRealTimers();

		browser = { loseReply: false, gatewayTimeout: false };
		Object.assign(stripeApi, {
			keys: [],
			saved: new Map(),
			sessionCount: 0,
			failing: false,
			keyInUse: false,
			loseReply: false,
		});

		// A fresh copy of the module, as after a page load.
		vi.resetModules();
		const { requestCheckoutUrl } =
			await import("../src/payment/checkoutRequest.js");
		clickUnlock = (uid = "alice") =>
			requestCheckoutUrl(uid, "https://slidemoji.test");
	});

	it.each([
		["our server's reply is lost", () => browser, "loseReply"],
		["our server times out", () => browser, "gatewayTimeout"],
		["Stripe's reply is lost", () => stripeApi, "loseReply"],
	])("reuses the key and session when %s", async (_name, target, flag) => {
		target()[flag] = true;
		await expect(clickUnlock()).rejects.toThrow();
		expect(stripeApi.sessionCount).toBe(1);

		target()[flag] = false;
		const url = await clickUnlock();

		expect(url).toBe("https://checkout.stripe.com/cs_1");
		expect(stripeApi.sessionCount).toBe(1);
		expect(stripeApi.keys[1]).toBe(stripeApi.keys[0]);
	});

	it("reuses the key while Stripe is still working on the first request", async () => {
		stripeApi.keyInUse = true;
		await expect(clickUnlock()).rejects.toThrow();

		stripeApi.keyInUse = false;
		await clickUnlock();

		expect(stripeApi.keys[1]).toBe(stripeApi.keys[0]);
	});

	it("uses a new key for a new attempt after a session was returned", async () => {
		const first = await clickUnlock();
		const second = await clickUnlock();

		expect(second).not.toBe(first);
		expect(stripeApi.keys[1]).not.toBe(stripeApi.keys[0]);
	});

	it("never reuses one user's key for another user", async () => {
		browser.loseReply = true;
		await expect(clickUnlock("alice")).rejects.toThrow();

		browser.loseReply = false;
		await clickUnlock("bob");

		expect(stripeApi.keys[1]).not.toBe(stripeApi.keys[0]);
	});

	it("does not get stuck replaying a saved Stripe error", async () => {
		stripeApi.failing = true;
		await expect(clickUnlock()).rejects.toThrow();

		stripeApi.failing = false;
		const url = await clickUnlock();

		expect(url).toBe("https://checkout.stripe.com/cs_1");
		expect(stripeApi.keys[1]).not.toBe(stripeApi.keys[0]);
	});

	it("recovers when the lost reply was itself a saved Stripe error", async () => {
		stripeApi.failing = true;
		browser.loseReply = true;
		await expect(clickUnlock()).rejects.toThrow();

		// Same key, so Stripe replays the error once. Now we know the outcome.
		stripeApi.failing = false;
		browser.loseReply = false;
		await expect(clickUnlock()).rejects.toThrow();
		expect(stripeApi.keys[1]).toBe(stripeApi.keys[0]);

		await expect(clickUnlock()).resolves.toBe(
			"https://checkout.stripe.com/cs_1",
		);
	});

	it("stops reusing an old key before its session can expire", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		browser.loseReply = true;
		await expect(clickUnlock()).rejects.toThrow();

		vi.advanceTimersByTime(60 * 60 * 1000);
		browser.loseReply = false;
		await clickUnlock();

		expect(stripeApi.keys[1]).not.toBe(stripeApi.keys[0]);
	});
});
