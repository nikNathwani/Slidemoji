import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Lives outside api/ because Vercel deploys every file in api/ as a function.

const { firebase } = vi.hoisted(() => ({ firebase: {} }));
vi.mock("../server/firebaseAdmin.js", () => ({
	getAdminDb: () => firebase.store.db,
}));

import Stripe from "stripe";
import handler from "../api/stripe-webhook.js";
import { createFakeFirestore } from "./fakeFirestore.js";

const WEBHOOK_SECRET = "whsec_unit_test";

const checkoutEvent = ({ id = "evt_1", type, ...session } = {}) => ({
	id,
	object: "event",
	type: type ?? "checkout.session.completed",
	data: {
		object: {
			id: "cs_1",
			payment_status: "paid",
			metadata: { firebaseUid: "alice" },
			...session,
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

		const res = await deliver(checkoutEvent({ id: "evt_2" }));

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
