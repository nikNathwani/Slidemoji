import { createRemoteJWKSet, jwtVerify } from "jose";

// firebase-admin/auth does this too, but it depends on a package (jwks-rsa)
// that crashes Vercel functions with ERR_REQUIRE_ESM.

// Google's public keys for Firebase sign-ins, fetched and cached by jose
const googleKeys = createRemoteJWKSet(
	new URL(
		"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
	),
);

/**
 * Checks a Firebase ID token and returns who it belongs to. Throws unless it
 * was signed by Google, for this project, and hasn't expired.
 * https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 */
export async function verifyIdToken(token) {
	const projectId = process.env.FIREBASE_PROJECT_ID;
	if (!projectId) throw new Error("FIREBASE_PROJECT_ID is not set");

	const { payload } = await jwtVerify(token, googleKeys, {
		algorithms: ["RS256"],
		audience: projectId,
		issuer: `https://securetoken.google.com/${projectId}`,
		requiredClaims: ["exp", "iat", "sub"],
	});
	if (!payload.sub) throw new Error("Token has no user");

	return {
		uid: payload.sub,
		// Guests have no linked sign-in method
		isGuest: Object.keys(payload.firebase?.identities ?? {}).length === 0,
	};
}
