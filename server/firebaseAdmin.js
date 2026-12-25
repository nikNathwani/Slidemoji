import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

// Shared by the functions in api/. Lives outside api/ because Vercel deploys
// every file in there as its own endpoint.

// Initialize once per cold start (Vercel reuses instances).
function init() {
	if (getApps().length > 0) return;
	initializeApp({
		credential: cert({
			projectId: process.env.FIREBASE_PROJECT_ID,
			clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
			// Vercel stores private keys with escaped newlines; unescape them
			privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
		}),
	});
}

export function getAdminAuth() {
	init();
	return getAuth();
}

export function getAdminDb() {
	init();
	return getFirestore();
}
