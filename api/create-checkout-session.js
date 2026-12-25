import Stripe from "stripe";

/**
 * POST /api/create-checkout-session
 *
 * Creates a Stripe Checkout session for the premium upgrade.
 * Returns { url } — redirect the user to this URL to complete payment.
 *
 * Body: { uid: string, returnUrl: string, checkoutRequestId: string }
 *
 * On failure returns { error }, plus outcomeUnknown: true if Stripe may have
 * created the session anyway.
 *
 * After successful payment, Stripe calls /api/stripe-webhook which
 * sets isPremium: true on the user's Firestore doc.
 */
export default async function handler(req, res) {
	if (req.method !== "POST") {
		return res.status(405).json({ error: "Method not allowed" });
	}

	const { uid, returnUrl, checkoutRequestId } = req.body ?? {};

	if (!uid || typeof uid !== "string") {
		return res.status(400).json({ error: "uid is required" });
	}
	if (!returnUrl || typeof returnUrl !== "string") {
		return res.status(400).json({ error: "returnUrl is required" });
	}
	if (!checkoutRequestId || typeof checkoutRequestId !== "string") {
		return res.status(400).json({ error: "checkoutRequestId is required" });
	}
	// Validate returnUrl is a legitimate https URL to prevent open-redirect attacks
	let parsedReturnUrl;
	try {
		parsedReturnUrl = new URL(returnUrl);
	} catch {
		return res.status(400).json({ error: "returnUrl is not a valid URL" });
	}
	if (parsedReturnUrl.protocol !== "https:") {
		return res.status(400).json({ error: "returnUrl must use https" });
	}

	if (!process.env.STRIPE_SECRET_KEY) {
		return res.status(500).json({ error: "Stripe is not configured" });
	}

	// Log key mode (test vs live) to help diagnose env var issues
	console.log(
		"[create-checkout-session] Key mode:",
		process.env.STRIPE_SECRET_KEY.slice(0, 9),
	);
	console.log(
		"[create-checkout-session] Price ID:",
		process.env.STRIPE_PRICE_ID,
	);
	console.log("[create-checkout-session] uid:", uid);

	const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

	try {
		// Build success/cancel URLs safely so any existing query params on
		// returnUrl are preserved rather than overwritten by ?key=value string concat.
		const successUrl = new URL(parsedReturnUrl);
		successUrl.searchParams.set("payment", "success");
		const cancelUrl = new URL(parsedReturnUrl);
		cancelUrl.searchParams.set("payment", "cancelled");

		const session = await stripe.checkout.sessions.create(
			{
				mode: "payment", // one-time purchase; change to "subscription" for recurring
				// No payment_method_types: newer Stripe API versions reject it.
				// Payment methods come from the Stripe Dashboard settings instead.
				line_items: [
					{
						price: process.env.STRIPE_PRICE_ID,
						quantity: 1,
					},
				],
				metadata: {
					// Stored on the session so the webhook can find the right Firestore user
					firebaseUid: uid,
				},
				success_url: successUrl.toString(),
				cancel_url: cancelUrl.toString(),
			},
			// The client resends the same checkoutRequestId when it doesn't know
			// how the last request ended, so Stripe returns the original session
			// instead of creating a second one. See src/payment/checkoutRequest.js.
			{ idempotencyKey: checkoutRequestId },
		);

		return res.status(200).json({ url: session.url });
	} catch (err) {
		console.error("Stripe create-checkout-session error:", err.message);
		// Stripe's reply never arrived, or (409) the first request with this key
		// is still running. The client should retry with the same key. Any other
		// error is Stripe's final answer for this key, so a retry needs a new one.
		const outcomeUnknown =
			err.type === "StripeConnectionError" || err.statusCode === 409;
		return res.status(500).json({
			error: "Failed to create checkout session",
			outcomeUnknown,
		});
	}
}
