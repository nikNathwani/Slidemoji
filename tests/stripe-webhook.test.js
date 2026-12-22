import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Lives outside api/ because Vercel deploys every file in api/ as a function.

// In-memory stand-in for the parts of Firestore the webhook uses. Like the real
// thing, a batch checks every write first, then applies all of them or none.
const { store, fakeDb } = vi.hoisted(() => {
	const store = { docs: new Map(), failUserWrites: false };

	const fail = (code, message) => Object.assign(new Error(message), { code });

	function commit(writes) {
		for (const { op, path } of writes) {
			if (op === "create" && store.docs.has(path)) {
				throw fail(6, "ALREADY_EXISTS");
			}
			if (op === "update" && store.failUserWrites) {
				throw fail(14, "UNAVAILABLE");
			}
			if (op === "update" && !store.docs.has(path)) {
				throw fail(5, "NOT_FOUND");
			}
		}
		for (const { path, data } of writes) {
			store.docs.set(path, { ...store.docs.get(path), ...data });
		}
	}

	const fakeDb = {
		collection: (name) => ({
			doc: (id) => {
				const path = `${name}/${id}`;
				return {
					path,
					create: async (data) =>
						commit([{ op: "create", path, data }]),
					update: async (data) =>
						commit([{ op: "update", path, data }]),
				};
			},
		}),
		batch: () => {
			const writes = [];
			return {
				create: ({ path }, data) =>
					writes.push({ op: "create", path, data }),
				update: ({ path }, data) =>
					writes.push({ op: "update", path, data }),
				commit: async () => commit(writes),
			};
		},
	};
	return { store, fakeDb };
});

vi.mock("firebase-admin/app", () => ({
	cert: vi.fn(),
	getApps: () => [{}],
	initializeApp: vi.fn(),
}));
vi.mock("firebase-admin/firestore", () => ({ getFirestore: () => fakeDb }));

import Stripe from "stripe";
import handler from "../api/stripe-webhook.js";

const WEBHOOK_SECRET = "whsec_unit_test";

const checkoutEvent = (metadata = { firebaseUid: "alice" }) => ({
	id: "evt_1",
	object: "event",
	type: "checkout.session.completed",
	data: { object: { metadata } },
});

// Sends the event the way Stripe does in live mode: raw body, signed header.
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
	beforeEach(() => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_placeholder");
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
		vi.stubEnv("FIREBASE_PROJECT_ID", "test");
		vi.stubEnv("FIREBASE_CLIENT_EMAIL", "test");
		vi.stubEnv("FIREBASE_PRIVATE_KEY", "test");

		store.docs.clear();
		store.docs.set("users/alice", { isPremium: false });
		store.failUserWrites = false;
	});

	const alice = () => store.docs.get("users/alice");
	const isRecorded = () => store.docs.has("processedStripeEvents/evt_1");

	it("grants premium and records the event", async () => {
		const res = await deliver(checkoutEvent());

		expect(res.statusCode).toBe(200);
		expect(alice().isPremium).toBe(true);
		expect(isRecorded()).toBe(true);
	});

	it("grants premium on Stripe's retry after the first attempt fails", async () => {
		store.failUserWrites = true;
		const first = await deliver(checkoutEvent());
		expect(first.statusCode).toBe(500); // non-2xx makes Stripe retry
		expect(alice().isPremium).toBe(false);
		expect(isRecorded()).toBe(false);

		store.failUserWrites = false;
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
	});

	it("does not record an event with no user attached as handled", async () => {
		const res = await deliver(checkoutEvent({}));

		expect(res.statusCode).toBe(400);
		expect(isRecorded()).toBe(false);
	});

	it("rejects an event with a bad signature", async () => {
		const res = await deliver(checkoutEvent(), { secret: "whsec_wrong" });

		expect(res.statusCode).toBe(400);
		expect(alice().isPremium).toBe(false);
	});
});
