import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { getAdminDb } from "../server/firebaseAdmin.js";
import { verifyIdToken } from "../server/verifyIdToken.js";

/**
 * POST /api/create-checkout-session
 *
 * Returns { url }: the Stripe payment page for the signed-in user.
 * On failure returns { error }, a message the paywall can show.
 *
 * Header: Authorization: Bearer <Firebase ID token>. Nothing else is read from
 * the browser, so it can't choose who the purchase is for or where Stripe
 * sends people afterwards.
 *
 * Each user has one record, checkouts/{uid}, so a lost reply, a reload or a
 * second tab leads back to the same payment page, which can only be paid once.
 * Premium itself is granted by /api/stripe-webhook. See docs/PAYMENT_DESIGN.md.
 */

const LIVE_SITE = "https://slidemoji.vercel.app";

/** A "no" with a reason the user should see. */
class Refusal extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

export default async function handler(req, res) {
	if (req.method !== "POST") {
		return res.status(405).json({ error: "Method not allowed" });
	}

	try {
		const uid = await getSignedInUid(req);
		const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
		const session = await getCheckoutSession(stripe, uid, getOrigin(req));

		if (session.status === "complete") {
			throw new Refusal(
				409,
				"We have your payment. Your archive is unlocking.",
			);
		}
		return res.status(200).json({ url: session.url });
	} catch (err) {
		if (err instanceof Refusal) {
			return res.status(err.status).json({ error: err.message });
		}
		console.error("[create-checkout-session]", err.message);
		return res
			.status(500)
			.json({ error: "Couldn't start checkout. Please try again." });
	}
}

async function getSignedInUid(req) {
	const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];

	let user;
	try {
		user = await verifyIdToken(token ?? "");
	} catch (err) {
		console.error("[create-checkout-session] Bad token:", err.message);
		throw new Refusal(401, "Please reload the page and try again.");
	}
	// A purchase on a guest account would be lost with the browser's data.
	if (user.isGuest) {
		throw new Refusal(403, "Sign in with Google to unlock the archive.");
	}
	return user.uid;
}

// Where Stripe sends people back to. Only previews and local development use
// the request's own address, so the return page matches where they signed in.
function getOrigin(req) {
	if (process.env.NODE_ENV === "development") {
		return `http://${req.headers.host}`;
	}
	if (process.env.VERCEL_ENV === "preview") {
		return `https://${req.headers.host}`;
	}
	return LIVE_SITE;
}

/** Returns the user's open or completed session, creating one if needed. */
async function getCheckoutSession(stripe, uid, origin) {
	let attempt = await getAttempt(uid);
	let session = await getSessionForAttempt(stripe, uid, attempt, origin);

	if (!session || session.status === "expired") {
		attempt = await getAttempt(uid, { replacing: attempt.attemptId });
		session = await getSessionForAttempt(stripe, uid, attempt, origin);
	}
	if (!session || session.status === "expired") {
		throw new Error("New checkout session is already unusable");
	}
	return session;
}

/**
 * Returns the user's current checkout attempt, starting one if there is none.
 * An attempt is saved before Stripe is called, so requests that overlap or
 * follow a lost reply all share one attemptId.
 *
 * Pass `replacing` to swap out a dead attempt. If another request has already
 * replaced it, that newer attempt is returned instead.
 */
function getAttempt(uid, { replacing = null } = {}) {
	const db = getAdminDb();
	const userRef = db.collection("users").doc(uid);
	const checkoutRef = db.collection("checkouts").doc(uid);

	return db.runTransaction(async (tx) => {
		const [user, checkout] = await tx.getAll(userRef, checkoutRef);

		// The webhook updates this record, so it has to exist before paying.
		if (!user.exists) {
			throw new Refusal(409, "Please reload the page and try again.");
		}
		if (user.data().isPremium === true) {
			throw new Refusal(409, "You already have the full archive.");
		}

		const current = checkout.data();
		if (current && current.attemptId !== replacing) return current;

		const attempt = {
			attemptId: randomUUID(),
			sessionId: null,
			createdAt: new Date().toISOString(),
		};
		tx.set(checkoutRef, attempt);
		return attempt;
	});
}

/** Returns the attempt's session, or null if Stripe doesn't know it. */
async function getSessionForAttempt(stripe, uid, attempt, origin) {
	let { sessionId } = attempt;
	if (!sessionId) {
		sessionId = await createSession(stripe, uid, attempt, origin);
		await saveSessionId(uid, attempt, sessionId);
	}

	// Always ask for the current status: for a reused key, Stripe repeats its
	// original reply, which says "open" even if the session has since ended.
	try {
		return await stripe.checkout.sessions.retrieve(sessionId);
	} catch (err) {
		// E.g. a test-mode session: test and live share one database.
		if (err.code === "resource_missing") return null;
		throw err;
	}
}

async function createSession(stripe, uid, attempt, origin) {
	try {
		const session = await stripe.checkout.sessions.create(
			{
				mode: "payment",
				// No payment_method_types: newer Stripe API versions reject it.
				// Payment methods come from the Stripe Dashboard settings instead.
				line_items: [
					{ price: process.env.STRIPE_PRICE_ID, quantity: 1 },
				],
				// Tells the webhook whose record to update
				metadata: { firebaseUid: uid },
				success_url: `${origin}/?payment=success`,
				cancel_url: `${origin}/?payment=cancelled`,
			},
			// Same key, same session: Stripe won't create a second one.
			{ idempotencyKey: attempt.attemptId },
		);
		return session.id;
	} catch (err) {
		// Stripe's reply never arrived, or (409) an earlier request with this key
		// is still running: keep the attempt, so the next click reuses the key.
		// Any other error is final, and Stripe would repeat it for this key.
		const outcomeUnknown =
			err.type === "StripeConnectionError" || err.statusCode === 409;
		if (!outcomeUnknown) {
			await getAttempt(uid, { replacing: attempt.attemptId });
		}
		throw err;
	}
}

function saveSessionId(uid, { attemptId }, sessionId) {
	const db = getAdminDb();
	const checkoutRef = db.collection("checkouts").doc(uid);

	return db.runTransaction(async (tx) => {
		const checkout = await tx.get(checkoutRef);
		if (checkout.data()?.attemptId === attemptId) {
			tx.update(checkoutRef, { sessionId });
		}
	});
}
