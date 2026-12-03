#!/usr/bin/env bun
// The memory tree in a native window. The tree server runs in a worker, because the webview's event loop blocks the main thread.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Store } from "./store";
import { tree } from "./tree";

// Window class and desktop file name; they must match for the taskbar to show the app's icon.
const APP_ID = "agent-memory";

declare const self: Worker;

async function open(): Promise<void> {
	const worker = new Worker(import.meta.url);
	const url = await new Promise<string>((resolve, reject) => {
		worker.onmessage = (event: MessageEvent<string>) => resolve(event.data);
		worker.onerror = reject;
	});
	// GTK takes the Wayland app ID and X11 window class from the program name, which would otherwise be "bun".
	const glib = dlopen("libglib-2.0.so.0", { g_set_prgname: { args: [FFIType.ptr], returns: FFIType.void } });
	glib.symbols.g_set_prgname(cString(APP_ID));

	// webview-bun is used only for its prebuilt libwebview (GTK 4, WebKitGTK 6.0); its TypeScript wrapper fails strict checks.
	const { symbols: webview } = dlopen(Bun.resolveSync(`webview-bun/build/libwebview-${process.arch}.so`, import.meta.dir), {
		webview_create: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
		webview_set_title: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
		webview_set_size: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.void },
		webview_navigate: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
		webview_run: { args: [FFIType.ptr], returns: FFIType.void },
	});
	const view = webview.webview_create(0, null);
	if (!view) throw new Error("could not create the window");
	webview.webview_set_title(view, cString("Agent memory"));
	webview.webview_set_size(view, 1440, 900, 0);
	webview.webview_navigate(view, cString(url));
	webview.webview_run(view);
	process.exit(0);
}

const cString = (value: string) => ptr(new TextEncoder().encode(`${value}\0`));

// Adds a launcher to the application menu and the desktop.
async function install(): Promise<void> {
	const bun = Bun.which("bun") ?? process.execPath;
	const entry = `[Desktop Entry]
Type=Application
Name=Agent memory
Comment=Browse and edit agent memories
Exec="${bun}" "${import.meta.path}"
Icon=${join(import.meta.dir, "..", "assets", "agent-memory.svg")}
Terminal=false
Categories=Development;
StartupWMClass=${APP_ID}
`;
	const desktop = Bun.spawnSync(["xdg-user-dir", "DESKTOP"]).stdout.toString().trim() || join(homedir(), "Desktop");
	for (const dir of [join(homedir(), ".local", "share", "applications"), desktop]) {
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${APP_ID}.desktop`);
		await Bun.write(file, entry);
		// Desktops treat a launcher as trusted only when it is executable.
		chmodSync(file, 0o755);
		console.log(file);
	}
}

if (!Bun.isMainThread) self.postMessage(tree(new Store(), 0).url.href);
else if (process.argv[2] === "install") await install();
else await open();
