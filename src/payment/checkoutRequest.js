// One purchase attempt = one checkoutRequestId, which the server passes to
// Stripe as the idempotency key. If we never learn how a request ended, the
// next click resends the same key, and Stripe returns the session it already
// made instead of making a second one.
//
// Once we get a definite answer, the attempt is over and the next click gets a
// new key. That matters because Stripe replays the first result for a reused
// key: keeping it after an error would repeat that error, and keeping it after
// success could lead back to a cancelled, expired or paid session.
//
// Kept in memory, outside React, so it survives closing the paywall but not a
// page reload. A reload can therefore leave a spare unpaid session at Stripe,
// which charges nothing and expires by itself.
let pendingAttempt = null; // { id, uid, startedAt }

// Stripe forgets keys, and expires sessions, 24 hours after creating them.
// Stop reusing a key long before that.
const MAX_ATTEMPT_AGE_MS = 60 * 60 * 1000;

function getAttempt(uid) {
	const canReuse =
		pendingAttempt?.uid === uid &&
		Date.now() - pendingAttempt.startedAt < MAX_ATTEMPT_AGE_MS;
	if (!canReuse) {
		pendingAttempt = {
			id: crypto.randomUUID(),
			uid,
			startedAt: Date.now(),
		};
	}
	return pendingAttempt;
}

/** Asks the server for a Checkout Session and returns its Stripe URL. */
export async function requestCheckoutUrl(uid, returnUrl) {
	const attempt = getAttempt(uid);

	// If this throws (e.g. the connection drops), the attempt stays pending.
	const res = await fetch("/api/create-checkout-session", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			uid,
			returnUrl,
			checkoutRequestId: attempt.id,
		}),
	});

	// Parse JSON safely — a non-JSON response (e.g. a gateway timeout, or a 404
	// from Vite dev server when API routes aren't served) would otherwise throw
	// an opaque error. It isn't our server's answer, so the attempt stays pending.
	let data;
	try {
		data = await res.json();
	} catch {
		throw new Error(
			`Server returned an unexpected response (${res.status}). ` +
				"API routes require 'vercel dev' locally.",
		);
	}

	// outcomeUnknown: our server couldn't tell whether Stripe made the session.
	if (!data.outcomeUnknown && pendingAttempt === attempt) {
		pendingAttempt = null;
	}

	if (!res.ok) {
		throw new Error(data.error ?? "Checkout failed");
	}
	return data.url;
}
