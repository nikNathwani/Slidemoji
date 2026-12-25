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
		if (outcome === "paid-twice") {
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

		const now = new Date().toISOString();
		const record = {
			type: event.type,
			processedAt: now,
			uid,
			sessionId: event.data.object.id,
		};

		if (user.data().isPremium === true) {
			tx.create(eventRef, { ...record, duplicatePayment: true });
			return "paid-twice";
		}
		tx.create(eventRef, record);
		tx.update(userRef, { isPremium: true, premiumGrantedAt: now });
		return "granted";
	});
}
