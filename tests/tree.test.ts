import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Entry, type Project } from "../src/store";
import { tree, type OverviewPreview } from "../src/tree";
import { encode } from "gpt-tokenizer/encoding/o200k_base";

test("the tree page lists projects and regroups them, validating group names and refusing other origins", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-memory-"));
	const store = new Store(join(dir, "memory.sqlite3"));
	store.registerProject({ id: "web", name: "web", group: "shop", remote: "github.com/acme/web", path: join(dir, "web") });
	store.registerProject({ id: "api", name: "api", group: null, remote: null, path: join(dir, "api") });
	const server = tree(store);
	const url = (path: string) => new URL(path, server.url);
	const regroup = (id: string, body: unknown, origin = server.url.origin) =>
		fetch(url(`/api/projects/${id}/group`), { method: "PUT", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

	try {
		for (const path of ["/", "/global", "/global/new", "/ungrouped", "/group/shop", "/project/web/overview", "/entry/1/edit"]) {
			const page = await fetch(url(path));
			expect(page.status).toBe(200);
			expect(await page.text()).toContain("<title>Agent memory tree</title>");
		}
		expect((await fetch(url("/api/missing"))).status).toBe(404);
		expect(((await (await fetch(url("/api/projects"))).json()) as Project[]).map((project) => [project.id, project.group])).toEqual([
			["api", null],
			["web", "shop"],
		]);

		expect((await regroup("api", { group: "shop" }, "http://evil.example")).status).toBe(403);
		for (const group of ["Shop", "-shop", "a".repeat(41), "shop group", ""]) expect((await regroup("api", { group })).status).toBe(400);
		expect((await regroup("api", {})).status).toBe(400);
		expect((await regroup("nope", { group: "shop" })).status).toBe(404);

		// Only the group changes; the rest of the project is kept.
		expect(await (await regroup("api", { group: "shop" })).json()).toEqual({ id: "api", name: "api", group: "shop", remote: null, path: join(dir, "api") });
		expect(await (await regroup("web", { group: null })).json()).toMatchObject({ id: "web", group: null, remote: "github.com/acme/web" });
		expect(store.projects().map((project) => [project.id, project.group])).toEqual([
			["web", null],
			["api", "shop"],
		]);
		// A memory can quote a tokenizer marker literally, including in the shared global scope.
		store.remember({ scope: "global", key: "marker", kind: "fact", title: "Literal <|endoftext|>", content: "Example.", evidence: [], pinned: false, author: "test" });
		// The overview is the one the project's agents get at session start.
		store.remember({ scope: "group:shop", key: "deploy", kind: "fact", title: "Deploy with make", content: "make deploy", evidence: [], pinned: false, author: "test" });
		const overview = (await (await fetch(url("/api/projects/api/overview"))).json()) as OverviewPreview;
		expect(overview.text).toContain("Project: api · group: shop");
		expect(overview.text).toMatch(/### group:shop\n- \[\d+\] Deploy with make\n/);
		expect(overview.omitted).toBe(0);
		expect((await fetch(url("/api/projects/nope/overview"))).status).toBe(404);
		const outside = (await (await fetch(url("/api/overview"))).json()) as OverviewPreview;
		expect(outside.text).toContain("Project: none here");
		expect(outside.text).not.toContain("Deploy with make");
		for (const preview of [overview, outside]) {
			expect(preview.estimatedTokens).toBe(encode(preview.text, { disallowedSpecial: new Set() }).length);
		}

		// A new group exists as soon as a project is put in it, and becomes a scope entries can use.
		await regroup("web", { group: "new-group" });
		expect(await (await fetch(url("/api/scopes"))).json()).toEqual(["global", "group:new-group", "group:shop", "project:api", "project:web"]);
	} finally {
		await server.stop(true);
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the tree lists, creates, revises, moves, retires and deletes entries, and refuses writes from other origins", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-memory-"));
	const store = new Store(join(dir, "memory.sqlite3"));
	const saved = store.remember({ scope: "global", key: "editor", kind: "decision", title: "Use tabs", content: "Tabs.", evidence: [], pinned: false, author: "cli" });
	if (!saved.ok) throw new Error("setup failed");
	store.registerProject({ id: "web", name: "web", group: "shop", remote: null, path: join(dir, "web") });
	const server = tree(store);
	const url = (path: string) => new URL(path, server.url);
	const write = (path: string, method: string, body: unknown, origin = server.url.origin) =>
		fetch(url(path), { method, headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
	const created = { scope: "group:shop", key: "deploy", kind: "fact", title: "Deploy with make", content: "make deploy" };
	const revision = { kind: "decision", title: "Use spaces", content: "Spaces.", evidence: ["user decision"], pinned: true, expected_revision: 1 };

	try {
		expect(((await (await fetch(url("/api/entries"))).json()) as Entry[]).map((entry) => entry.title)).toEqual(["Use tabs"]);

		expect((await write("/api/entries/1", "PUT", revision, "http://evil.example")).status).toBe(403);
		expect((await write("/api/entries/1/retire", "POST", null, "http://evil.example")).status).toBe(403);
		expect((await write("/api/entries", "POST", created, "http://evil.example")).status).toBe(403);
		expect((await write("/api/entries/1", "DELETE", null, "http://evil.example")).status).toBe(403);

		expect(await (await fetch(url("/api/scopes"))).json()).toEqual(["global", "group:shop", "project:web"]);
		expect((await write("/api/entries", "POST", { ...created, scope: "project:other" })).status).toBe(400);
		const response = await write("/api/entries", "POST", created);
		expect(response.status).toBe(201);
		const deploy = (await response.json()) as Entry;
		expect(deploy).toMatchObject({ scope: "group:shop", revision: 1, author: "inspector", evidence: [], pinned: false });
		const duplicate = await write("/api/entries", "POST", created);
		expect(duplicate.status).toBe(409);
		expect(((await duplicate.json()) as { entry: Entry }).entry.id).toBe(deploy.id);

		const revised = (await (await write("/api/entries/1", "PUT", revision)).json()) as Entry;
		expect(revised).toMatchObject({ revision: 2, title: "Use spaces", pinned: true, author: "inspector" });
		expect((await write("/api/entries/1", "PUT", revision)).status).toBe(409);

		expect(((await (await write("/api/entries/1/retire", "POST", null)).json()) as Entry).retired).toBe(true);
		expect(((await (await fetch(url("/api/entries/1/history"))).json()) as Entry[]).map((entry) => entry.revision)).toEqual([1, 2, 3]);

		const move = (scope: string, expected_revision: number) => write(`/api/entries/${deploy.id}/move`, "POST", { scope, expected_revision });
		expect((await move("project:other", 1)).status).toBe(400);
		expect((await move("project:web", 2)).status).toBe(409);
		expect((await (await move("project:web", 1)).json()) as Entry).toMatchObject({ id: deploy.id, scope: "project:web", revision: 2 });

		expect((await write(`/api/entries/${deploy.id}`, "DELETE", null)).status).toBe(409);
		expect((await write("/api/entries/1", "DELETE", null)).status).toBe(204);
		expect((await write("/api/entries/1", "DELETE", null)).status).toBe(404);
		expect(store.history(1)).toEqual([]);
		// The key is free again once the entry is gone.
		expect((await write("/api/entries", "POST", { ...created, scope: "global", key: "editor" })).status).toBe(201);
	} finally {
		await server.stop(true);
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
