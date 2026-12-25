// Capture a screenshot of the viewer for agent and manual browser checks.
//
// Drives Chrome over the DevTools protocol and waits for the document to
// render. Chrome's `--virtual-time-budget` flag must not be used against lmv:
// the page keeps the `/api/watch` event stream open, virtual time never
// advances past a pending request, and Chrome hangs until it is killed.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const USAGE = `Usage: bun run screenshot [inputs and lmv options...] [options]

Starts lmv from source on a free port, captures the rendered document in
headless Chrome, and prints the PNG path. Inputs default to docs/demo.md.

Options:
  --out <path>   PNG path (default: a new file under the system temp dir)
  --size <WxH>   Viewport size (default: 1200x1600)
  --dark         Emulate a dark system theme
  --full         Capture the whole document, not only the viewport
  --url <path>   Path and query to open (default: /)

Set CHROME_BIN to use a specific Chrome or Chromium executable.`;

const DEADLINE_MS = 20000;
const CHROME_CANDIDATES = [
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
];

function takeValue(args: string[], index: number): string {
	const value = args[index + 1];
	if (value === undefined) throw new Error(`${args[index]} needs a value`);
	return value;
}

function parseOptions(args: string[]) {
	const options = {
		out: "",
		width: 1200,
		height: 1600,
		dark: false,
		full: false,
		url: "/",
		lmvArgs: [] as string[],
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--out") options.out = resolve(takeValue(args, i++));
		else if (arg === "--url") options.url = takeValue(args, i++);
		else if (arg === "--dark") options.dark = true;
		else if (arg === "--full") options.full = true;
		else if (arg === "--size") {
			const match = /^(\d+)x(\d+)$/.exec(takeValue(args, i++));
			if (!match) throw new Error("--size expects WIDTHxHEIGHT, e.g. 390x844");
			options.width = Number(match[1]);
			options.height = Number(match[2]);
		} else options.lmvArgs.push(arg);
	}
	if (options.lmvArgs.every((arg) => arg.startsWith("-"))) {
		options.lmvArgs.unshift("docs/demo.md");
	}
	return options;
}

async function findChrome(): Promise<string> {
	const candidates = process.env.CHROME_BIN
		? [process.env.CHROME_BIN]
		: CHROME_CANDIDATES;
	for (const candidate of candidates) {
		if (candidate.includes("/")) {
			if (await Bun.file(candidate).exists()) return candidate;
		} else {
			const found = Bun.which(candidate);
			if (found) return found;
		}
	}
	throw new Error("Chrome not found. Set CHROME_BIN to its executable.");
}

/** Retry `attempt` until it returns a value; `check` may throw to stop early. */
async function poll<T>(
	what: string,
	attempt: () => Promise<T | undefined>,
	check: () => void = () => {},
) {
	const deadline = Date.now() + DEADLINE_MS;
	while (Date.now() < deadline) {
		check();
		const value = await attempt().catch(() => undefined);
		if (value !== undefined) return value;
		await Bun.sleep(50);
	}
	throw new Error(`Timed out after ${DEADLINE_MS}ms waiting for ${what}`);
}

/** Minimal DevTools protocol client: one request, one matching reply. */
function connect(webSocketUrl: string) {
	const socket = new WebSocket(webSocketUrl);
	const pending = new Map<number, (result: Record<string, unknown>) => void>();
	const failed = new Map<number, (error: Error) => void>();
	let nextId = 0;
	socket.addEventListener("message", (event) => {
		const message: unknown = JSON.parse(String(event.data));
		if (typeof message !== "object" || message === null) return;
		const { id, result, error } = message as Record<string, unknown>;
		if (typeof id !== "number") return;
		if (error) failed.get(id)?.(new Error(JSON.stringify(error)));
		else if (typeof result === "object" && result !== null) {
			pending.get(id)?.(result as Record<string, unknown>);
		}
		pending.delete(id);
		failed.delete(id);
	});
	const opened = new Promise<void>((resolveOpen, rejectOpen) => {
		socket.addEventListener("open", () => resolveOpen());
		socket.addEventListener("error", () =>
			rejectOpen(new Error("DevTools connection failed")),
		);
	});
	return {
		async send(method: string, params: Record<string, unknown> = {}) {
			await opened;
			const id = ++nextId;
			return new Promise<Record<string, unknown>>((resolveSend, rejectSend) => {
				pending.set(id, resolveSend);
				failed.set(id, rejectSend);
				socket.send(JSON.stringify({ id, method, params }));
			});
		},
		close: () => socket.close(),
	};
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
	console.log(USAGE);
	process.exit(0);
}
const options = parseOptions(args);
const chrome = await findChrome();
const workdir = await mkdtemp(join(tmpdir(), "lmv-screenshot-"));
const out = options.out || join(workdir, "screenshot.png");
const serverLog = join(workdir, "server.log");

// The CLI requires a nonzero port. Reserve an available one before spawning.
const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
const origin = `http://localhost:${reservation.port}`;
reservation.stop(true);

const server = Bun.spawn({
	cmd: [
		"bun",
		"run",
		"src/cli.ts",
		...options.lmvArgs,
		"--no-open",
		"--port",
		String(new URL(origin).port),
	],
	env: { ...process.env, NODE_ENV: "development" },
	stdout: Bun.file(serverLog),
	stderr: Bun.file(serverLog),
});
const profile = join(workdir, "chrome-profile");
const browser = Bun.spawn({
	cmd: [
		chrome,
		"--headless=new",
		"--remote-debugging-port=0",
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--hide-scrollbars",
		"about:blank",
	],
	stdout: "ignore",
	stderr: "ignore",
});

let passed = false;
try {
	await poll(
		"the lmv server",
		async () => {
			const response = await fetch(origin, {
				signal: AbortSignal.timeout(1000),
			});
			return response.ok ? true : undefined;
		},
		() => {
			if (server.exitCode !== null) {
				const log = readFileSync(serverLog, "utf8").trim();
				throw new Error(
					`lmv exited during startup (${server.exitCode})\n${log}`,
				);
			}
		},
	);
	const debugPort = await poll("Chrome's DevTools port", async () => {
		const file = Bun.file(join(profile, "DevToolsActivePort"));
		if (!(await file.exists())) return undefined;
		const port = Number((await file.text()).split("\n")[0]);
		return Number.isInteger(port) && port > 0 ? port : undefined;
	});
	const pageSocketUrl = await poll("a Chrome page", async () => {
		const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
		const targets: unknown = await response.json();
		if (!Array.isArray(targets)) return undefined;
		for (const target of targets) {
			if (
				typeof target === "object" &&
				target !== null &&
				"type" in target &&
				target.type === "page" &&
				"webSocketDebuggerUrl" in target &&
				typeof target.webSocketDebuggerUrl === "string"
			) {
				return target.webSocketDebuggerUrl;
			}
		}
		return undefined;
	});

	const page = connect(pageSocketUrl);
	await page.send("Emulation.setDeviceMetricsOverride", {
		width: options.width,
		height: options.height,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await page.send("Emulation.setEmulatedMedia", {
		features: [
			{
				name: "prefers-color-scheme",
				value: options.dark ? "dark" : "light",
			},
		],
	});
	await page.send("Page.navigate", {
		url: new URL(options.url, origin).href,
	});
	// Rendered means the document has content, fonts have loaded, and a frame
	// has been painted since.
	const rendered = `(async () => {
		if (!document.querySelector(".markdown-content > *")) return false;
		await document.fonts.ready;
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		return true;
	})()`;
	const evaluateRendered = async () => {
		const { result } = await page.send("Runtime.evaluate", {
			expression: rendered,
			awaitPromise: true,
			returnByValue: true,
		});
		const value =
			typeof result === "object" && result !== null && "value" in result
				? result.value
				: undefined;
		return value === true ? true : undefined;
	};
	await poll("the document to render", evaluateRendered);
	if (options.full) {
		// The document scrolls inside the shell, not the page, so grow the
		// viewport by the tallest scroll overflow instead of capturing beyond it.
		const { result } = await page.send("Runtime.evaluate", {
			expression: `Math.max(0, ...Array.from(document.querySelectorAll("*"), (el) => el.scrollHeight - el.clientHeight))`,
			returnByValue: true,
		});
		const overflow =
			typeof result === "object" && result !== null && "value" in result
				? Number(result.value)
				: 0;
		await page.send("Emulation.setDeviceMetricsOverride", {
			width: options.width,
			height: options.height + overflow,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await evaluateRendered();
	}
	const { data } = await page.send("Page.captureScreenshot", { format: "png" });
	if (typeof data !== "string") throw new Error("Chrome returned no image");
	await Bun.write(out, Buffer.from(data, "base64"));
	page.close();
	passed = true;
	console.log(out);
} catch (error) {
	console.error(error);
	console.error(`Server log retained at ${serverLog}`);
	process.exitCode = 1;
} finally {
	for (const child of [browser, server]) {
		child.kill();
		await Promise.race([child.exited, Bun.sleep(2000)]);
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
	// Keep the directory when it holds the screenshot or a failure's log.
	if (passed && options.out) {
		await rm(workdir, { recursive: true, force: true });
	} else {
		await rm(profile, { recursive: true, force: true });
	}
}
