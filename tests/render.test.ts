import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OVERVIEW_BUDGET } from "../src/config";
import { overview as measure, renderExport, renderOverview } from "../src/render";
import { Store } from "../src/store";

test("the overview lists handoffs in one line, expands other pins, and respects its budget", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-memory-"));
	const store = new Store(join(dir, "memory.sqlite3"));
	const base = { scope: "global" as const, evidence: ["inspector-source"], author: "test" };
	store.remember({ ...base, key: "a", kind: "handoff", title: "app · import\n— verify row counts", content: "Step 3 remains.", pinned: true });
	store.remember({ ...base, key: "b", kind: "fact", title: "Essential", content: "Pinned body.", pinned: true });
	store.remember({ ...base, key: "c", kind: "fact", title: "Minor detail", content: "Indexed body.", pinned: false });
	store.remember({ ...base, scope: "project:app", key: "d", kind: "decision", title: "Local rule", content: "Indexed body.", pinned: false });
	store.remember({ ...base, scope: "project:app", key: "e", kind: "hypothesis", title: "Maybe flaky", content: "Indexed body.", pinned: false });
	const entries = store.list(["project:app", "global"]);
	store.close();
	rmSync(dir, { recursive: true });

	const overview = renderOverview(null, [], entries);
	expect(overview).toContain("save it with remember");
	expect(overview).toContain("## Open handoffs\n- [1] app · import — verify row counts\n\n## Pinned");
	expect(overview).not.toContain("Step 3 remains.");
	expect(overview).not.toContain("inspector-source");
	expect(renderExport(entries)).toContain("inspector-source");
	expect(overview).toContain("Pinned body.");
	expect(overview).toContain("Minor detail");
	expect(overview).not.toContain("Indexed body.");
	expect(overview).toContain("This list is complete.");
	// The index is grouped by scope, narrowest first, and marks only unverified entries.
	expect(overview).toMatch(/## Other entries\n\n### project:app\n- \[\d+\] Maybe flaky \(unverified\)\n- \[\d+\] Local rule\n\n### global\n- \[\d+\] Minor detail\n/);

	const cut = renderOverview(null, [], entries, { budget: 80 });
	expect(cut).toContain("app · import — verify row counts");
	expect(cut).not.toContain("Pinned body.");
	expect(cut).toContain("more lines omitted");
	expect(cut).not.toContain("This list is complete.");

	// The tree reports how much of the budget the entries use and how much was cut.
	expect(measure(null, [], entries)).toMatchObject({ budget: OVERVIEW_BUDGET, omitted: 0 });
	const tight = measure(null, [], entries, { budget: 150 });
	expect(tight.used).toBeLessThanOrEqual(150);
	expect(tight.omitted).toBeGreaterThan(0);
});
