#!/usr/bin/env node
/**
 * One-off script: grant (or revoke) isPremium on a Firestore user doc.
 *
 * Usage:
 *   node scripts/grant-premium.js <uid> [--revoke]
 *
 * Uses the Firebase login in .env.local, so it changes the real database.
 * If that's missing, run scripts/import-firebase-key.js first.
 */
import { getAdminDb } from "../server/firebaseAdmin.js";

const uid = process.argv[2];
const revoke = process.argv.includes("--revoke");

if (!uid) {
	console.error("Usage: node scripts/grant-premium.js <uid> [--revoke]");
	process.exit(1);
}

process.loadEnvFile(new URL("../.env.local", import.meta.url));
const db = getAdminDb();

const isPremium = !revoke;
const batch = db.batch();
batch.update(db.collection("users").doc(uid), {
	isPremium,
	premiumGrantedAt: isPremium ? new Date().toISOString() : null,
});
// Forget the finished checkout, or a refunded user couldn't buy again.
if (revoke) batch.delete(db.collection("checkouts").doc(uid));
await batch.commit();

console.log(`✅ User ${uid} isPremium=${isPremium} (premiumGrantedAt updated)`);
process.exit(0);
