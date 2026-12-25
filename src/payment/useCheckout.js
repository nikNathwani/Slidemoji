import { useState } from "react";
import { useAuth } from "../auth/useAuth";
import { requestCheckoutUrl } from "./checkoutRequest";

/**
 * useCheckout - initiates a Stripe Checkout session for the premium upgrade.
 *
 * Usage:
 *   const { startCheckout, isRedirecting, error } = useCheckout();
 *   <button onClick={startCheckout} disabled={isRedirecting}>Go Premium</button>
 *
 * Flow:
 *   1. POST /api/create-checkout-session with the user's Firebase UID
 *      (see checkoutRequest.js for how a retry avoids a second session)
 *   2. Receive the Stripe Checkout URL
 *   3. Redirect the user to Stripe's hosted checkout page
 *   4. After payment, Stripe calls /api/stripe-webhook
 *   5. Webhook sets isPremium: true on the user's Firestore doc
 *   6. useSubscription() picks up the change via the existing onSnapshot stream
 *
 * Test card (Stripe test mode): 4242 4242 4242 4242, any future date, any CVC
 */
export function useCheckout() {
	const { user } = useAuth();
	const [isRedirecting, setIsRedirecting] = useState(false);
	const [error, setError] = useState(null);

	async function startCheckout() {
		if (!user) {
			setError("You must be signed in to upgrade.");
			return;
		}

		setIsRedirecting(true);
		setError(null);

		try {
			const url = await requestCheckoutUrl(
				user.uid,
				window.location.origin,
			);

			// Redirect to Stripe's hosted checkout page
			window.location.href = url;
		} catch (err) {
			setError(err.message);
			setIsRedirecting(false);
		}
	}

	return { startCheckout, isRedirecting, error };
}
