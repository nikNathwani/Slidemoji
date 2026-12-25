import { Buffer } from "node:buffer";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyIdToken } from "../server/verifyIdToken.js";

// Signs tokens the way Google does, with a throwaway key served in place of
// Google's public keys.
let googleKey;
let otherKey;

beforeAll(async () => {
	googleKey = await generateKeyPair("RS256");
	otherKey = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(googleKey.publicKey)), kid: "k1" };
	vi.stubGlobal("fetch", async () => Response.json({ keys: [jwk] }));
});

beforeEach(() => {
	vi.stubEnv("FIREBASE_PROJECT_ID", "slidemoji");
});

function sign({
	key = googleKey.privateKey,
	project = "slidemoji",
	expires = "1h",
	identities = { "google.com": ["123"] },
} = {}) {
	return new SignJWT({ firebase: { identities } })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setSubject("alice")
		.setAudience(project)
		.setIssuer(`https://securetoken.google.com/${project}`)
		.setIssuedAt()
		.setExpirationTime(expires)
		.sign(key);
}

describe("verifyIdToken", () => {
	it("accepts a signed-in user", async () => {
		expect(await verifyIdToken(await sign())).toEqual({
			uid: "alice",
			isGuest: false,
		});
	});

	it("recognizes a guest", async () => {
		const token = await sign({ identities: {} });
		expect((await verifyIdToken(token)).isGuest).toBe(true);
	});

	it("rejects a token signed by someone else", async () => {
		const token = await sign({ key: otherKey.privateKey });
		await expect(verifyIdToken(token)).rejects.toThrow();
	});

	it("rejects a token for another project", async () => {
		const token = await sign({ project: "someone-elses-app" });
		await expect(verifyIdToken(token)).rejects.toThrow();
	});

	it("rejects an expired token", async () => {
		const token = await sign({ expires: "-1h" });
		await expect(verifyIdToken(token)).rejects.toThrow();
	});

	it("rejects an unsigned token", async () => {
		const [, payload] = (await sign()).split(".");
		const header = Buffer.from('{"alg":"none"}').toString("base64url");
		await expect(verifyIdToken(`${header}.${payload}.`)).rejects.toThrow();
	});

	it("rejects an empty token", async () => {
		await expect(verifyIdToken("")).rejects.toThrow();
	});
});
