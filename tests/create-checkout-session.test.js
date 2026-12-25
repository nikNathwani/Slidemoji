import { beforeEach, describe, expect, it, vi } from "vitest";

// Runs the real handler and the real Stripe library. Firestore, sign-in tokens
// and Stripe's servers are stand-ins, so replies can be lost on purpose.

const { firebase, stripeApi } = vi.hoisted(() => ({
	firebase: {},
	stripeApi: {},
}));

vi.mock("../server/firebaseAdmin.js", () => ({
	getAdminDb: () => firebase.store.db,
	getAdminAuth: () => ({
		verifyIdToken: async (token) => {
			const user = firebase.tokens[token];
			if (!user) throw new Error("invalid token");
			return user;
		},
	}),
}));

vi.mock("stripe", async (importOriginal) => {
	const { default: Stripe } = await importOriginal();
	return {
		default: class extends Stripe {
			constructor(key) {
				super(key, {
					httpClient: Stripe.createFetchHttpClient((...args) =>
						stripeApi.fetch(...args),
					),
					maxNetworkRetries: 0, // skip the library's own retry delays
				});
			}
		},
	};
});

import handler from "../api/create-checkout-session.js";
import { createFakeFirestore } from "./fakeFirestore.js";

// Like the real thing, saves the first reply for each idempotency key (server
// errors included) and repeats it, even once the session has changed.
function resetStripe() {
	const saved = new Map();
	const sessions = new Map();
	const reply = ({ status, body }) => new Response(body, { status });
	const error = (status, code) => ({
		status,
		body: JSON.stringify({ error: { code, message: code } }),
	});

	Object.assign(stripeApi, {
		sessions,
		created: [], // form fields of each session made
		loseReply: false,
		busy: false,
		failing: false,
		async fetch(url, { method, headers, body }) {
			if (method === "GET") {
				const session = sessions.get(String(url).split("/").pop());
				return reply(
					session
						? { status: 200, body: JSON.stringify(session) }
						: error(404, "resource_missing"),
				);
			}

			const key = new Headers(headers).get("Idempotency-Key");
			if (stripeApi.busy) return reply(error(409, "key_in_use"));
			if (!saved.has(key)) {
				if (stripeApi.failing) {
					saved.set(key, error(500, "api_error"));
				} else {
					const id = `cs_${sessions.size + 1}`;
					const url = `https://checkout.stripe.com/${id}`;
					const session = { id, url, status: "open" };
					sessions.set(id, session);
					stripeApi.created.push(new URLSearchParams(body));
					saved.set(key, {
						status: 200,
						body: JSON.stringify(session),
					});
				}
			}
			if (stripeApi.loseReply) throw new Error("socket hang up");
			return reply(saved.get(key));
		},
	});
}

async function clickUnlock({ token = "alice-token", ...req } = {}) {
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
	await handler(
		{
			method: "POST",
			headers: {
				host: "slidemoji-git-branch.vercel.app",
				...(token && { authorization: `Bearer ${token}` }),
			},
			...req,
		},
		res,
	);
	return res;
}

describe("create-checkout-session", () => {
	let store;

	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("VERCEL_ENV", "production");
		vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_placeholder");
		vi.stubEnv("STRIPE_PRICE_ID", "price_test");
		resetStripe();

		store = firebase.store = createFakeFirestore();
		store.docs.set("users/alice", { isPremium: false });
		store.docs.set("users/bob", { isPremium: false });
		const google = { identities: { "google.com": ["1"] } };
		firebase.tokens = {
			"alice-token": { uid: "alice", firebase: google },
			"bob-token": { uid: "bob", firebase: google },
			"guest-token": { uid: "guest", firebase: { identities: {} } },
		};
	});

	const PAGE_1 = "https://checkout.stripe.com/cs_1";
	const PAGE_2 = "https://checkout.stripe.com/cs_2";

	describe("who can buy", () => {
		it.each([
			["no token", null, 401],
			["an invalid token", "forged", 401],
			["a guest", "guest-token", 403],
		])("refuses %s", async (_name, token, status) => {
			const res = await clickUnlock({ token });

			expect(res.statusCode).toBe(status);
			expect(stripeApi.created).toHaveLength(0);
		});

		it("takes the buyer from the token, not the request", async () => {
			await clickUnlock({ body: { uid: "bob" } });

			const [session] = stripeApi.created;
			expect(session.get("metadata[firebaseUid]")).toBe("alice");
		});

		it("refuses someone who already has premium", async () => {
			store.docs.set("users/alice", { isPremium: true });
			const res = await clickUnlock();

			expect(res.statusCode).toBe(409);
			expect(stripeApi.created).toHaveLength(0);
		});

		it("refuses someone with no user record", async () => {
			store.docs.delete("users/alice");
			const res = await clickUnlock();

			expect(res.statusCode).toBe(409);
			expect(stripeApi.created).toHaveLength(0);
		});
	});

	describe("one payable checkout per user", () => {
		it("returns to the same page after a cancel, reload or second tab", async () => {
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
			expect(stripeApi.sessions.size).toBe(1);
		});

		it("gives simultaneous clicks the same page", async () => {
			const replies = await Promise.all([
				clickUnlock(),
				clickUnlock(),
				clickUnlock(),
			]);

			expect(replies.map((r) => r.body.url)).toEqual([
				PAGE_1,
				PAGE_1,
				PAGE_1,
			]);
			expect(stripeApi.sessions.size).toBe(1);
		});

		it("gives different users different pages", async () => {
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
			const bob = await clickUnlock({ token: "bob-token" });
			expect(bob.body.url).toBe(PAGE_2);
		});

		it("finds the original session after Stripe's reply is lost", async () => {
			stripeApi.loseReply = true;
			expect((await clickUnlock()).statusCode).toBe(500);
			expect(stripeApi.sessions.size).toBe(1);

			stripeApi.loseReply = false;
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
			expect(stripeApi.sessions.size).toBe(1);
		});

		it("finds the original session after our own save fails", async () => {
			await clickUnlock();
			const { attemptId } = store.docs.get("checkouts/alice");
			store.docs.set("checkouts/alice", { attemptId, sessionId: null });

			expect((await clickUnlock()).body.url).toBe(PAGE_1);
			expect(stripeApi.sessions.size).toBe(1);
		});

		it("keeps the attempt while Stripe is still working on it", async () => {
			stripeApi.busy = true;
			expect((await clickUnlock()).statusCode).toBe(500);
			const { attemptId } = store.docs.get("checkouts/alice");

			stripeApi.busy = false;
			await clickUnlock();
			expect(store.docs.get("checkouts/alice").attemptId).toBe(attemptId);
		});

		it("doesn't get stuck repeating a saved Stripe error", async () => {
			stripeApi.failing = true;
			expect((await clickUnlock()).statusCode).toBe(500);

			stripeApi.failing = false;
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
		});
	});

	describe("a checkout that has ended", () => {
		it("refuses another payment once one is complete", async () => {
			await clickUnlock();
			stripeApi.sessions.get("cs_1").status = "complete";

			const res = await clickUnlock();
			expect(res.statusCode).toBe(409);
			expect(res.body.url).toBeUndefined();
			expect(stripeApi.sessions.size).toBe(1);
		});

		it("starts one new checkout after the old one expires", async () => {
			await clickUnlock();
			stripeApi.sessions.get("cs_1").status = "expired";

			const replies = await Promise.all([clickUnlock(), clickUnlock()]);
			expect(replies.map((r) => r.body.url)).toEqual([PAGE_2, PAGE_2]);
			expect(stripeApi.sessions.size).toBe(2);
		});

		it("notices a session that expired after a lost reply", async () => {
			stripeApi.loseReply = true;
			await clickUnlock();
			stripeApi.sessions.get("cs_1").status = "expired";

			stripeApi.loseReply = false;
			expect((await clickUnlock()).body.url).toBe(PAGE_2);
		});

		it("starts over if Stripe doesn't know the session", async () => {
			store.docs.set("checkouts/alice", {
				attemptId: "from-test-mode",
				sessionId: "cs_test_other",
			});
			expect((await clickUnlock()).body.url).toBe(PAGE_1);
		});
	});

	// The request always comes from slidemoji-git-branch.vercel.app here.
	// Locally, `vercel dev` sets NODE_ENV but not VERCEL_ENV.
	it.each([
		["production", "production", "https://slidemoji.vercel.app"],
		["production", "preview", "https://slidemoji-git-branch.vercel.app"],
		["development", undefined, "http://slidemoji-git-branch.vercel.app"],
		[undefined, undefined, "https://slidemoji.vercel.app"],
	])(
		"with %s / %s, sends people back to %s",
		async (node, vercel, origin) => {
			vi.stubEnv("NODE_ENV", node);
			vi.stubEnv("VERCEL_ENV", vercel);
			await clickUnlock({ body: { returnUrl: "https://evil.example" } });

			const [session] = stripeApi.created;
			expect(session.get("success_url")).toBe(
				`${origin}/?payment=success`,
			);
			expect(session.get("cancel_url")).toBe(
				`${origin}/?payment=cancelled`,
			);
		},
	);
});
