import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Lives outside api/ because Vercel deploys every file in api/ as a function.

const { firebase } = vi.hoisted(() => ({ firebase: {} }));
vi.mock("../server/firebaseAdmin.js", () => ({
	getAdminDb: () => firebase.store.db,
}));

import Stripe from "stripe";
import handler from "../api/stripe-webhook.js";
import { createFakeFirestore } from "./fakeFirestore.js";

const WEBHOOK_SECRET = "whsec_unit_test";

const checkoutEvent = ({
	id = "evt_1",
	type,
	sessionId = "cs_1",
	...session
} = {}) => ({
	id,
	object: "event",
	type: type ?? "checkout.session.completed",
	data: {
		object: {
			id: sessionId,
			payment_status: "paid",
			metadata: { firebaseUid: "alice" },
			...session,
		},
	},
});

const refundEvent = ({ id = "evt_refund_1", ...charge } = {}) => ({
	id,
	object: "event",
	type: "charge.refunded",
	data: {
		object: {
			id: "ch_1",
			payment_intent: "pi_1",
			refunded: true,
			...charge,
		},
	},
});

// Sends the event the way Stripe does: raw body, signed header.
async function deliver(event, { secret = WEBHOOK_SECRET } = {}) {
	const payload = JSON.stringify(event);
	const req = Readable.from([Buffer.from(payload)]);
	req.method = "POST";
	req.headers = {
		"stripe-signature": new Stripe(
			"sk_live_placeholder",
		).webhooks.generateTestHeaderString({ payload, secret }),
	};

	const res = {
		status(code) {
			this.statusCode = code;
			return this;
		},
		json(body) {
			this.body = body;
			return this;
		},
	};
	await handler(req, res);
	return res;
}

describe("stripe-webhook", () => {
	let store;

	beforeEach(() => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_placeholder");
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
		vi.stubEnv("FIREBASE_PROJECT_ID", "test");
		vi.stubEnv("FIREBASE_CLIENT_EMAIL", "test");
		vi.stubEnv("FIREBASE_PRIVATE_KEY", "test");

		store = firebase.store = createFakeFirestore();
		store.docs.set("users/alice", { isPremium: false });
	});

	const alice = () => store.docs.get("users/alice");
	const record = (id = "evt_1") =>
		store.docs.get(`processedStripeEvents/${id}`);

	it("grants premium and records the event", async () => {
		const res = await deliver(checkoutEvent());

		expect(res.statusCode).toBe(200);
		expect(alice().isPremium).toBe(true);
		expect(record()).toMatchObject({ uid: "alice", sessionId: "cs_1" });
		expect(record()).not.toHaveProperty("duplicatePayment");
	});

	it("grants premium on Stripe's retry after the first attempt fails", async () => {
		store.failWritesTo = "users/";
		const first = await deliver(checkoutEvent());
		expect(first.statusCode).toBe(500); // non-2xx makes Stripe retry
		expect(alice().isPremium).toBe(false);
		expect(record()).toBeUndefined();

		store.failWritesTo = null;
		const retry = await deliver(checkoutEvent());
		expect(retry.statusCode).toBe(200);
		expect(alice().isPremium).toBe(true);
	});

	it("skips an event that was already handled", async () => {
		await deliver(checkoutEvent());
		const { premiumGrantedAt } = alice();

		const res = await deliver(checkoutEvent());

		expect(res.statusCode).toBe(200);
		expect(res.body.duplicate).toBe(true);
		expect(alice().premiumGrantedAt).toBe(premiumGrantedAt);
		expect(record()).not.toHaveProperty("duplicatePayment");
	});

	it("waits for the money before granting premium", async () => {
		const res = await deliver(checkoutEvent({ payment_status: "unpaid" }));
		expect(res.statusCode).toBe(200);
		expect(alice().isPremium).toBe(false);

		await deliver(
			checkoutEvent({
				id: "evt_2",
				type: "checkout.session.async_payment_succeeded",
			}),
		);
		expect(alice().isPremium).toBe(true);
	});

	it("flags a second payment so it can be refunded", async () => {
		await deliver(checkoutEvent());
		const { premiumGrantedAt } = alice();

		const res = await deliver(
			checkoutEvent({ id: "evt_2", sessionId: "cs_2" }),
		);

		expect(res.statusCode).toBe(200);
		expect(record("evt_2").duplicatePayment).toBe(true);
		expect(alice().premiumGrantedAt).toBe(premiumGrantedAt);
	});

	it("asks Stripe to retry if the user has no record", async () => {
		store.docs.delete("users/alice");
		const res = await deliver(checkoutEvent());

		expect(res.statusCode).toBe(500);
		expect(record()).toBeUndefined();
	});

	it("does not record an event with no user attached as handled", async () => {
		const res = await deliver(checkoutEvent({ metadata: {} }));

		expect(res.statusCode).toBe(400);
		expect(record()).toBeUndefined();
	});

	it("ignores other kinds of event", async () => {
		const res = await deliver(
			checkoutEvent({ type: "checkout.session.expired" }),
		);

		expect(res.statusCode).toBe(200);
		expect(alice().isPremium).toBe(false);
	});

	describe("refunds", () => {
		const { sessions } = new Stripe("sk_live_placeholder").checkout;
		let lookUp;

		beforeEach(() => {
			// pi_1 paid for cs_1, pi_2 for cs_2
			lookUp = vi
				.spyOn(Object.getPrototypeOf(sessions), "list")
				.mockImplementation(async ({ payment_intent }) => ({
					data: [
						{
							id: payment_intent.replace("pi", "cs"),
							metadata: { firebaseUid: "alice" },
						},
					],
				}));
		});
		afterEach(() => vi.restoreAllMocks());

		const buy = (n = 1) =>
			deliver(checkoutEvent({ id: `evt_${n}`, sessionId: `cs_${n}` }));
		const refund = (n = 1, charge) =>
			deliver(
				refundEvent({
					id: `evt_refund_${n}`,
					payment_intent: `pi_${n}`,
					...charge,
				}),
			);

		it("removes premium and lets the user buy again", async () => {
			await buy();
			store.docs.set("checkouts/alice", { sessionId: "cs_1" });

			const res = await refund();

			expect(res.statusCode).toBe(200);
			expect(alice()).toMatchObject({
				isPremium: false,
				premiumGrantedAt: null,
			});
			expect(store.docs.has("checkouts/alice")).toBe(false);

			await buy(2);
			expect(alice().isPremium).toBe(true);
		});

		it("keeps premium after a partial refund", async () => {
			await buy();
			const res = await refund(1, { refunded: false });

			expect(res.statusCode).toBe(200);
			expect(alice().isPremium).toBe(true);
		});

		it.each([
			[1, 2],
			[2, 1],
		])(
			"after a double payment, refunding %i keeps premium until %i is refunded too",
			async (first, second) => {
				await buy(1);
				await buy(2);

				await refund(first);
				expect(alice().isPremium).toBe(true);

				await refund(second);
				expect(alice().isPremium).toBe(false);
			},
		);

		it("doesn't undo a newer purchase when a refund event is late or repeated", async () => {
			await buy(1);
			await refund(1);
			await buy(2);
			store.docs.set("checkouts/alice", { sessionId: "cs_2" });

			const repeat = await refund(1);
			await deliver(refundEvent({ id: "evt_other" }));

			expect(repeat.statusCode).toBe(200);
			expect(alice().isPremium).toBe(true);
			expect(store.docs.has("checkouts/alice")).toBe(true);
		});

		it("doesn't grant premium if the refund arrives before the payment", async () => {
			await refund();
			const res = await buy();

			expect(res.statusCode).toBe(200);
			expect(alice().isPremium).toBe(false);
		});

		it("finishes the job on Stripe's retry", async () => {
			await buy();
			store.docs.set("checkouts/alice", { sessionId: "cs_1" });
			store.failWritesTo = "users/";
			expect((await refund()).statusCode).toBe(500);
			expect(alice().isPremium).toBe(true);
			expect(record("evt_refund_1")).toBeUndefined();
			expect(store.docs.has("checkouts/alice")).toBe(true);

			store.failWritesTo = null;
			lookUp.mockRejectedValueOnce(new Error("Stripe is down"));
			expect((await refund()).statusCode).toBe(500);

			expect((await refund()).statusCode).toBe(200);
			expect(alice().isPremium).toBe(false);
		});

		it("ignores a refund that isn't for a Slidemoji checkout", async () => {
			await buy();
			lookUp.mockResolvedValue({ data: [] });

			expect((await refund()).statusCode).toBe(200);
			expect(alice().isPremium).toBe(true);
		});

		it("rejects a forged refund", async () => {
			await buy();
			const res = await deliver(refundEvent(), { secret: "whsec_wrong" });

			expect(res.statusCode).toBe(400);
			expect(alice().isPremium).toBe(true);
		});
	});

	// Previews use a test key but share the live site's database.
	it.each([
		["production", "sk_live_placeholder"],
		["preview", "sk_test_placeholder"],
	])("rejects a bad signature on %s", async (env, key) => {
		vi.stubEnv("VERCEL_ENV", env);
		vi.stubEnv("STRIPE_SECRET_KEY", key);
		const res = await deliver(checkoutEvent(), { secret: "whsec_wrong" });

		expect(res.statusCode).toBe(400);
		expect(alice().isPremium).toBe(false);
	});
});
