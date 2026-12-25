import Stripe from "stripe";
import { getAdminDb } from "../server/firebaseAdmin.js";

// Vercel/Node.js: disable automatic body parsing so we get the raw bytes.
// Stripe signature verification REQUIRES the raw unparsed body — if Vercel's
// built-in body parser runs first, the stream is already consumed and
// constructEvent() will throw a signature error even with the correct secret.
export const config = {
	api: {
		bodyParser: false,
	},
};

/**
 * POST /api/stripe-webhook
 *
 * Receives Stripe events and updates Firestore accordingly.
 * Must receive the raw (unparsed) request body for signature verification.
 *
 * Sets isPremium: true on the user doc once the money has arrived:
 *   checkout.session.completed               → paid straight away
 *   checkout.session.async_payment_succeeded → a slower payment method cleared
 *
 * Sets it back to false once a payment is fully refunded (charge.refunded),
 * unless the user has another payment that wasn't.
 *
 * Environment variables required (server-side only, never prefix with VITE_):
 *   STRIPE_SECRET_KEY
 *   STRIPE_WEBHOOK_SECRET     — from Stripe Dashboard > Webhooks
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_CLIENT_EMAIL
 *   FIREBASE_PRIVATE_KEY      — include the full key with literal \n newlines
 */

const PAYMENT_EVENTS = [
	"checkout.session.completed",
	"checkout.session.async_payment_succeeded",
];
// Also sent for partial refunds; only full ones count here.
const REFUND_EVENT = "charge.refunded";

// Vercel's Node.js runtime does not pre-parse the body for serverless functions,
// so we can read the raw bytes directly from the request stream — exactly what
// Stripe needs to verify the webhook signature.
function readRawBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

export default async function handler(req, res) {
	console.log("[stripe-webhook] Request received:", req.method);

	if (req.method !== "POST") {
		return res.status(405).json({ error: "Method not allowed" });
	}

	// Diagnose missing env vars immediately — each one has a distinct log
	const envStatus = {
		STRIPE_SECRET_KEY: !!process.env.STRIPE_SECRET_KEY,
		STRIPE_WEBHOOK_SECRET: !!process.env.STRIPE_WEBHOOK_SECRET,
		FIREBASE_PROJECT_ID: !!process.env.FIREBASE_PROJECT_ID,
		FIREBASE_CLIENT_EMAIL: !!process.env.FIREBASE_CLIENT_EMAIL,
		FIREBASE_PRIVATE_KEY: !!process.env.FIREBASE_PRIVATE_KEY,
	};
	console.log("[stripe-webhook] Env vars present:", envStatus);
	const missingVars = Object.entries(envStatus)
		.filter(([, present]) => !present)
		.map(([key]) => key);
	if (missingVars.length > 0) {
		console.error("[stripe-webhook] Missing env vars:", missingVars);
		return res
			.status(500)
			.json({ error: `Missing env vars: ${missingVars.join(", ")}` });
	}

	const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
	const rawBody = await readRawBody(req);
	console.log("[stripe-webhook] Raw body length:", rawBody.length);

	const signature = req.headers["stripe-signature"];
	console.log("[stripe-webhook] Signature header present:", !!signature);

	// `vercel dev` may parse the body before we can read the raw bytes, and
	// `stripe listen` changes its signing secret on every login, so local
	// development skips the signature check. Deployed code never does, previews
	// included: they share the live site's database.
	const isLocalDev = process.env.NODE_ENV === "development";

	let event;
	if (isLocalDev) {
		try {
			event =
				rawBody.length > 0 ? JSON.parse(rawBody.toString()) : req.body;
			console.log(
				"[stripe-webhook] DEV: sig verification skipped, event type:",
				event?.type,
			);
		} catch (err) {
			console.error(
				"[stripe-webhook] Failed to parse event body:",
				err.message,
			);
			return res.status(400).json({ error: "Invalid event body" });
		}
	} else {
		try {
			event = stripe.webhooks.constructEvent(
				rawBody,
				signature,
				process.env.STRIPE_WEBHOOK_SECRET,
			);
			console.log("[stripe-webhook] Event verified:", event.type);
		} catch (err) {
			console.error(
				"[stripe-webhook] Signature verification failed:",
				err.message,
			);
			return res.status(400).json({ error: "Webhook signature invalid" });
		}
	}

	let db;
	try {
		db = getAdminDb();
	} catch (err) {
		console.error(
			"[stripe-webhook] Firebase Admin init failed:",
			err.message,
		);
		console.error(
			"[stripe-webhook] Check FIREBASE_PRIVATE_KEY — it must include",
			"the full PEM header/footer and use literal \\\\n for newlines.",
		);
		return res
			.status(500)
			.json({ error: "Firebase Admin initialization failed" });
	}

	if (event.type === REFUND_EVENT) {
		return handleRefund(stripe, db, event, res);
	}

	if (!PAYMENT_EVENTS.includes(event.type)) {
		console.log("[stripe-webhook] Unhandled event type:", event.type);
		return res.status(200).json({ received: true });
	}

	const session = event.data.object;
	if (session.payment_status !== "paid") {
		// Checkout is finished but the money hasn't arrived. Stripe sends
		// async_payment_succeeded if it does.
		console.log("[stripe-webhook] Not paid yet:", session.id);
		return res.status(200).json({ received: true });
	}

	const firebaseUid = session.metadata?.firebaseUid;
	if (!firebaseUid) {
		console.error(
			"[stripe-webhook] Missing firebaseUid in session metadata",
		);
		return res
			.status(400)
			.json({ error: "Missing firebaseUid in session metadata" });
	}

	try {
		const outcome = await recordPayment(db, event, firebaseUid);
		if (outcome === "already-handled") {
			console.log(
				`[stripe-webhook] Duplicate event ${event.id}, skipping`,
			);
			return res.status(200).json({ received: true, duplicate: true });
		}
		if (outcome === "already-refunded") {
			console.log(
				`[stripe-webhook] ${session.id} was already refunded, no premium`,
			);
		} else if (outcome === "paid-twice") {
			console.error(
				`[stripe-webhook] ${firebaseUid} already had premium. Refund ${session.id} in Stripe.`,
			);
		} else {
			console.log(
				`[stripe-webhook] ✅ Premium granted to user ${firebaseUid}`,
			);
		}
		return res.status(200).json({ received: true });
	} catch (err) {
		// A non-2xx reply makes Stripe send the event again.
		console.error("[stripe-webhook] Failed to grant premium:", err.message);
		return res.status(500).json({ error: "Failed to update user record" });
	}
}

/**
 * Records the event and grants premium in one transaction: either both are
 * saved or neither is. So a failed grant never leaves the event marked as
 * handled, Stripe's retry can finish the job, and an event that was already
 * recorded is safe to skip.
 */
function recordPayment(db, event, uid) {
	const eventRef = db.collection("processedStripeEvents").doc(event.id);
	const userRef = db.collection("users").doc(uid);

	return db.runTransaction(async (tx) => {
		const [handled, user] = await tx.getAll(eventRef, userRef);
		if (handled.exists) return "already-handled";
		if (!user.exists) throw new Error(`No user record for ${uid}`);

		const sessionId = event.data.object.id;
		const { refunded } = await getPaymentHistory(tx, db, uid);

		const now = new Date().toISOString();
		const record = { type: event.type, processedAt: now, uid, sessionId };

		// Stripe doesn't promise to deliver events in order.
		if (refunded.has(sessionId)) {
			tx.create(eventRef, record);
			return "already-refunded";
		}
		if (user.data().isPremium === true) {
			tx.create(eventRef, { ...record, duplicatePayment: true });
			return "paid-twice";
		}
		tx.create(eventRef, record);
		tx.update(userRef, { isPremium: true, premiumGrantedAt: now });
		return "granted";
	});
}

async function handleRefund(stripe, db, event, res) {
	const charge = event.data.object;
	if (!charge.refunded || !charge.payment_intent) {
		console.log("[stripe-webhook] Not a full refund:", charge.id);
		return res.status(200).json({ received: true });
	}

	try {
		// The charge doesn't say who bought it, but its checkout session does.
		const { data } = await stripe.checkout.sessions.list({
			payment_intent: charge.payment_intent,
			limit: 1,
		});
		const uid = data[0]?.metadata?.firebaseUid;
		if (!uid) {
			console.log("[stripe-webhook] No user for refund:", charge.id);
			return res.status(200).json({ received: true });
		}

		const outcome = await recordRefund(db, event, uid, data[0].id);
		console.log(`[stripe-webhook] Refund for ${uid}: ${outcome}`);
		return res.status(200).json({ received: true });
	} catch (err) {
		// A non-2xx reply makes Stripe send the event again.
		console.error("[stripe-webhook] Failed to record refund:", err.message);
		return res.status(500).json({ error: "Failed to record refund" });
	}
}

/** Records the refund and removes premium together, like recordPayment. */
function recordRefund(db, event, uid, sessionId) {
	const eventRef = db.collection("processedStripeEvents").doc(event.id);
	const userRef = db.collection("users").doc(uid);
	const checkoutRef = db.collection("checkouts").doc(uid);

	return db.runTransaction(async (tx) => {
		const [handled, user, checkout] = await tx.getAll(
			eventRef,
			userRef,
			checkoutRef,
		);
		if (handled.exists) return "already-handled";
		const { paid, refunded } = await getPaymentHistory(tx, db, uid);

		tx.create(eventRef, {
			type: event.type,
			processedAt: new Date().toISOString(),
			uid,
			sessionId,
		});

		// Forget the refunded checkout, or the user couldn't buy again. Leave any
		// other one alone: it may still be open for payment.
		if (checkout.data()?.sessionId === sessionId) tx.delete(checkoutRef);

		const stillPaid = [...paid].some(
			(id) => id !== sessionId && !refunded.has(id),
		);
		if (stillPaid) return "kept premium, another payment stands";
		if (user.data()?.isPremium !== true) return "had no premium";

		tx.update(userRef, { isPremium: false, premiumGrantedAt: null });
		return "premium removed";
	});
}

/** The user's checkout sessions that were paid, and those later refunded. */
async function getPaymentHistory(tx, db, uid) {
	const events = await tx.get(
		db.collection("processedStripeEvents").where("uid", "==", uid),
	);
	const paid = new Set();
	const refunded = new Set();
	for (const doc of events.docs) {
		const { type, sessionId } = doc.data();
		(type === REFUND_EVENT ? refunded : paid).add(sessionId);
	}
	return { paid, refunded };
}
