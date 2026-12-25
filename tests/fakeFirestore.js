// In-memory stand-in for the parts of Firestore the API uses. Like the real
// thing, a transaction applies all of its writes or none of them, and
// overlapping transactions behave as if they ran one after another.
export function createFakeFirestore() {
	const docs = new Map();
	const fake = { docs, failWritesTo: null, db: null };
	const fail = (code, message) => Object.assign(new Error(message), { code });

	const snapshot = (path) => ({
		exists: docs.has(path),
		data: () => docs.get(path),
	});

	function commit(writes) {
		for (const { op, path } of writes) {
			if (fake.failWritesTo && path.startsWith(fake.failWritesTo)) {
				throw fail(14, "UNAVAILABLE");
			}
			if (op === "create" && docs.has(path)) {
				throw fail(6, "ALREADY_EXISTS");
			}
			if (op === "update" && !docs.has(path)) {
				throw fail(5, "NOT_FOUND");
			}
		}
		for (const { op, path, data } of writes) {
			if (op === "delete") {
				docs.delete(path);
				continue;
			}
			docs.set(
				path,
				op === "update" ? { ...docs.get(path), ...data } : data,
			);
		}
	}

	let queue = Promise.resolve();
	fake.db = {
		collection: (name) => ({
			doc: (id) => ({ path: `${name}/${id}` }),
			where: (field, _equals, value) => ({
				matches: (path) =>
					path.startsWith(`${name}/`) &&
					docs.get(path)[field] === value,
			}),
		}),
		runTransaction(run) {
			const result = queue.then(async () => {
				const writes = [];
				const write =
					(op) =>
					({ path }, data) =>
						writes.push({ op, path, data });
				const value = await run({
					get: async ({ path, matches }) =>
						matches
							? {
									docs: [...docs.keys()]
										.filter(matches)
										.map(snapshot),
								}
							: snapshot(path),
					getAll: async (...refs) =>
						refs.map((r) => snapshot(r.path)),
					create: write("create"),
					set: write("set"),
					update: write("update"),
					delete: write("delete"),
				});
				commit(writes);
				return value;
			});
			queue = result.catch(() => {});
			return result;
		},
	};
	return fake;
}
