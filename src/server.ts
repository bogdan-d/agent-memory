import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readScopes, register, resolveProject, writeScope } from "./project";
import { describeProject, renderEntries, renderEntry, renderOverview } from "./render";
import { groupName, rememberShape } from "./schema";
import type { Store } from "./store";

const INSTRUCTIONS =
	"Persistent memory shared by the coding agents on this machine. A session-start hook normally puts the agent-memory " +
	"overview and its usage guidance in your context. If it is missing, call recall with no query before using the other tools.";

// Saving rules live here rather than in the session overview: MCP tools are deferred, so these load only when an agent saves.
const REMEMBER = `Create an entry, or revise the one with the same scope and key. Revising requires expected_revision. Omit evidence to keep the existing sources.

Save only what is applicable and durable:
- applicable: it would directly change how an agent works in a future session, such as an approach the user corrected or confirmed, a standing preference, or a finding that took real investigation.
- durable: it holds across future sessions and tasks, not just this one. If you are unsure, do not save it.

That covers who the user is and how they like to work, their corrections and confirmed approaches, project goals, constraints and decisions the code and git history do not show, and pointers to external resources or environment facts they would otherwise have to restate. Do not save what the repository already records (code structure, past fixes, git history, AGENTS.md or CLAUDE.md), summaries of completed work, or secrets.

How to write it:
- Look for an existing entry first and revise it instead of adding a duplicate. Retire entries that turn out to be wrong.
- Save a pitfall as a fact when a failure recurs or when one attempt reveals a non-obvious cause and a verified workaround. Name the operation and what to do in the title. In the body, give the failure condition and what worked. If the cause or fix is still unknown, record only the repeatable symptom. Skip routine typos and isolated unexplained errors.
- Use the narrowest scope where the pitfall applies. A repository wrapper belongs to its project. A command-runner quirk shared across projects can be global. Name the affected runner so the next agent knows when the lesson applies.
- Write one point per entry in plain, complete sentences. Lead with the rule, finding or next action. One to three short sentences usually suffice. Cut opening remarks, repeated titles and accounts of how you reached the answer.
- Preserve exact commands, paths, versions and units when they matter. Spell out exceptions and required approvals. Put sources and observation dates in evidence. Keep deadlines in the body.
- Give the reason for a correction or decision in one short sentence when known. Refer to the user as "the user". Mark hypotheses as uncertain and label your own interpretations.
- Start the title with the feature, service or system the entry concerns, such as "Billing: invoices are generated nightly", so agents working on something else can skip it from the title alone.
- For a handoff, use "project · task name — next action or blocker", for example "shop-api · invoice import — verify row counts before retrying step 3". Only the title appears at startup. Use a recognizable task name, usually 2–4 words. In the body, give the current state and what the next agent needs to resume. Use short bullets for distinct steps or blockers. Retire a handoff when you pick it up.

Groups let related repositories share entries. When an entry applies to several related repositories that are not in a group yet, tell the user and offer to create one with assign_group. Create or change a group only after the user agrees.`;

const cwdShape = z
	.string()
	.optional()
	.describe("Absolute path of your working directory. Pass it when it differs from the directory the session started in.");

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (value: string) => ({ ...text(value), isError: true });

export function createServer(store: Store): McpServer {
	const server = new McpServer({ name: "agent-memory", version: "0.2.0" }, { instructions: INSTRUCTIONS });
	const author = () => server.server.getClientVersion()?.name ?? "mcp";
	const projectAt = (cwd: string | undefined) => resolveProject(store, cwd ?? process.cwd());
	const projectNamed = (id: string) => {
		const known = store.projects();
		const project = known.find((candidate) => candidate.id === id);
		if (!project) throw new Error(`No project ${id}. Projects with memory: ${known.map((candidate) => candidate.id).join(", ") || "none"}.`);
		return project;
	};

	server.registerTool(
		"recall",
		{
			description:
				"Search memory for the current project, or one named by ID, plus its group and global scope. Without a query, returns the overview: open handoffs, pinned entries and an index of the rest. Call once per task, not for each step or follow-up.",
			inputSchema: {
				query: z.string().optional().describe("Free text. Any word may match; best matches come first."),
				project: z.string().optional().describe("ID of a project to read instead of the one you are working in."),
				cwd: cwdShape,
			},
			annotations: { readOnlyHint: true },
		},
		({ query, project: id, cwd }) => {
			const project = id ? projectNamed(id) : projectAt(cwd);
			const scopes = readScopes(project);
			// Another project's overview leaves out the guidance, which the agent already has from its own.
			if (!query?.trim()) return text(renderOverview(project, store.projects(), store.list(scopes), { guidance: !id }));
			const found = store.search(scopes, query);
			return text(`${describeProject(project, store.projects())}\n\n${found.length ? renderEntries(found) : "No matching entries."}`);
		},
	);

	server.registerTool(
		"get",
		{
			description: "Fetch complete entries by id, including retired ones.",
			inputSchema: {
				ids: z.array(z.number().int().positive()).min(1).max(20),
				include_evidence: z.boolean().default(false).describe("Include saved sources when you need to verify an entry or follow a reference."),
			},
			annotations: { readOnlyHint: true },
		},
		({ ids, include_evidence }) => {
			const entries = store.get(ids);
			return entries.length ? text(renderEntries(entries, include_evidence)) : failure(`No entries with ids ${ids.join(", ")}.`);
		},
	);

	server.registerTool(
		"remember",
		{
			description: REMEMBER,
			inputSchema: { ...rememberShape, cwd: cwdShape },
		},
		({ cwd, scope, expected_revision, ...fields }) => {
			const result = store.remember({
				...fields,
				scope: writeScope(store, scope, cwd ?? process.cwd()),
				author: author(),
				...(expected_revision === undefined ? {} : { expectedRevision: expected_revision }),
			});
			if (result.ok) return text(`Saved.\n\n${renderEntry(result.entry)}`);
			if (!result.current) return failure("No entry with this scope and key exists. Omit expected_revision to create it.");
			return failure(
				`Not saved: this key already holds revision ${result.current.revision}. Reconcile with the current entry below, then retry with expected_revision=${result.current.revision}.\n\n${renderEntry(result.current)}`,
			);
		},
	);

	server.registerTool(
		"retire",
		{
			description:
				"Retire an entry that is wrong, obsolete, or a handoff that has been picked up. It leaves recall but keeps its history.",
			inputSchema: { id: z.number().int().positive() },
		},
		({ id }) => {
			const entry = store.retire(id, author());
			return entry ? text(`Retired.\n\n${renderEntry(entry)}`) : failure(`No entry with id ${id}.`);
		},
	);

	server.registerTool(
		"register_project",
		{
			description:
				"Give a folder outside git its own project memory. Everything beneath the folder belongs to the project. Call it only after the user has agreed to the folder. Git repositories need no registration.",
			inputSchema: { path: z.string().describe("Absolute path of the project's root folder.") },
		},
		({ path }) => {
			const project = register(store, path);
			return text(`Registered project ${project.id} at ${project.path}.`);
		},
	);

	server.registerTool(
		"assign_group",
		{
			description:
				"Put projects in a group so they share group-scoped entries, creating the group if needed. Call it only after the user has agreed to the group and its members.",
			inputSchema: {
				group: groupName
					.nullable()
					.describe("Group name. null removes the projects from their group."),
				paths: z.array(z.string()).min(1).max(50).describe("Absolute paths of the repositories or directories to assign."),
			},
		},
		({ group, paths }) => {
			const assigned = paths.map((path) => register(store, path, { group }));
			if (!group) return text(`No longer in a group: ${assigned.map((project) => project.id).join(", ")}.`);
			const members = store.projects().filter((project) => project.group === group);
			return text(`Group ${group} now holds: ${members.map((project) => project.id).join(", ")}.`);
		},
	);

	return server;
}

export async function serve(store: Store): Promise<void> {
	await createServer(store).connect(new StdioServerTransport());
}
