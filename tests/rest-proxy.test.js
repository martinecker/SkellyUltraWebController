// RestProxy: notification polling. Run with `npm test`.

import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { RestProxy } from "../js/rest-proxy.js";
import { StateManager } from "../js/state-manager.js";

afterEach(() => mock.timers.reset());

// --- Polling, with fetch answered by a scripted REST server ---

const settle = async () => {
	for (let i = 0; i < 5; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
};

function reply(body, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText: status === 200 ? "OK" : "Error",
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

// polls: replies for /ble/notifications in turn; once they run out, a poll
// waits (like a long poll with nothing new) until it is aborted
function fakeServer(polls = []) {
	const server = { connects: [], pollUrls: [], waitingPolls: 0 };
	globalThis.fetch = async (url, options = {}) => {
		const path = new URL(url).pathname;
		if (path === "/ble/connect") {
			server.connects.push(JSON.parse(options.body));
			return reply({
				success: true,
				session_id: `s${server.connects.length}`,
				address: "AA:BB:CC:DD:EE:FF",
				name: "Skelly",
				mtu: 247,
			});
		}
		if (path === "/ble/notifications") {
			server.pollUrls.push(url);
			const next = polls.shift();
			if (next) return next;
			server.waitingPolls += 1;
			return new Promise((_resolve, reject) => {
				options.signal?.addEventListener("abort", () => {
					server.waitingPolls -= 1;
					const error = new Error("aborted");
					error.name = "AbortError";
					reject(error);
				});
			});
		}
		return reply({ success: true });
	};
	return server;
}

async function connectedProxy(polls) {
	mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const server = fakeServer(polls);
	const state = new StateManager();
	const logs = [];
	const received = [];
	const disconnects = [];
	const proxy = new RestProxy(state, (line) => logs.push(line), {
		onNotification: (hex) => received.push(hex),
		onDisconnect: () => disconnects.push(true),
	});
	await proxy.connect("http://proxy:8765");
	await settle();
	return { server, state, proxy, received, logs, disconnects };
}

const notification = (sequence, data) => ({ sequence, data });

test("each notification is handled once, polling from next_sequence", async () => {
	const { server, received } = await connectedProxy([
		reply({
			notifications: [notification(1, "BBC000"), notification(2, "BBC100")],
			next_sequence: 3,
		}),
		// An older server sends 2 again
		reply({
			notifications: [notification(2, "BBC100"), notification(3, "BBC200")],
			next_sequence: 4,
		}),
	]);
	mock.timers.tick(100);
	await settle();
	mock.timers.tick(100);
	await settle();
	assert.deepEqual(received, ["BBC000", "BBC100", "BBC200"]);
	const since = server.pollUrls.map((url) =>
		new URL(url).searchParams.get("since"),
	);
	assert.deepEqual(since, ["0", "3", "4"]);
});

test("notifications arrive as uppercase hex without spaces; odd hex is dropped", async () => {
	const error = mock.method(console, "error", () => {});
	try {
		const { received } = await connectedProxy([
			reply({
				notifications: [notification(1, "bb c0 00"), notification(2, "BBC")],
				next_sequence: 3,
			}),
		]);
		assert.deepEqual(received, ["BBC000"]);
		assert.equal(error.mock.callCount(), 1);
	} finally {
		error.mock.restore();
	}
});

test("an expired session means disconnected", async () => {
	const { proxy, state } = await connectedProxy([
		reply({ error: "Invalid session_id" }, 400),
	]);
	assert.equal(proxy.isConnected(), false);
	assert.equal(state.device.connected, false);
});

test("three polling errors in a row mean disconnected", async () => {
	const { proxy, disconnects } = await connectedProxy([
		reply({}, 500),
		reply({}, 500),
		reply({}, 500),
	]);
	assert.equal(proxy.isConnected(), true, "one error isn't enough");
	mock.timers.tick(2000);
	await settle();
	assert.equal(proxy.isConnected(), true, "two errors aren't enough");
	assert.equal(disconnects.length, 0);
	mock.timers.tick(2000);
	await settle();
	assert.equal(proxy.isConnected(), false);
	assert.equal(disconnects.length, 1, "the disconnect is reported");
});

test("reconnecting during the pause between polls leaves one poller", async () => {
	// The first poll answers at once, so the loop sleeps 100 ms
	const { server, proxy } = await connectedProxy([
		reply({ notifications: [], next_sequence: 0 }),
	]);
	await proxy.disconnect();
	await proxy.connect("http://proxy:8765");
	await settle();
	mock.timers.tick(100); // the old loop wakes up
	await settle();
	assert.equal(server.waitingPolls, 1);
	assert.ok(
		server.pollUrls.every((url, i) => i === 0 || url.includes("session_id=s2")),
		"later polls are for the new session only",
	);
});

test("a MAC address connects by address, anything else by name", async () => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const server = fakeServer();
	const proxy = new RestProxy(new StateManager(), () => {});
	await proxy.connect("http://proxy:8765/", "aa:bb:cc:dd:ee:ff");
	await proxy.disconnect();
	await proxy.connect("http://proxy:8765", " Ultra Skelly ");
	await proxy.disconnect();
	await proxy.connect("http://proxy:8765");
	await proxy.disconnect();
	assert.deepEqual(server.connects, [
		{ address: "aa:bb:cc:dd:ee:ff" },
		{ name_filter: "Ultra Skelly" },
		{},
	]);
});

// --- Requests: JSON POSTs and the errors they end in ---

test("commands go as JSON POSTs with the session", async () => {
	const { proxy } = await connectedProxy();
	const sent = [];
	const poll = globalThis.fetch;
	globalThis.fetch = async (url, options) => {
		if (new URL(url).pathname !== "/ble/send_command")
			return poll(url, options);
		sent.push({
			url,
			method: options.method,
			headers: options.headers,
			body: JSON.parse(options.body),
		});
		return reply({ success: true });
	};
	await proxy.send(Uint8Array.of(0xaa, 0xe0));
	assert.deepEqual(sent, [
		{
			url: "http://proxy:8765/ble/send_command",
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: { session_id: "s1", command: "AAE0" },
		},
	]);
	await proxy.disconnect();
});

test("failed requests: unreachable server, HTTP error, success false", async () => {
	const proxy = new RestProxy(new StateManager(), () => {});
	const consoleError = console.error;
	console.error = () => {};
	try {
		globalThis.fetch = async () => {
			throw new TypeError("Failed to fetch");
		};
		await assert.rejects(proxy.scanDevices("http://proxy:8765"), {
			message: /^Cannot connect to http:\/\/proxy:8765\. Please check/,
		});
		globalThis.fetch = async () => {
			throw new Error("socket hang up");
		};
		await assert.rejects(proxy.scanDevices("http://proxy:8765"), {
			message: "Network error: socket hang up",
		});

		globalThis.fetch = async () => reply({ error: "busy" }, 503);
		await assert.rejects(proxy.connect("http://proxy:8765"), {
			message: 'HTTP 503: Error - {"error":"busy"}',
		});
		assert.equal(proxy.isConnected(), false);

		globalThis.fetch = async () =>
			reply({ success: false, error: "No device" });
		await assert.rejects(proxy.connect("http://proxy:8765"), {
			message: "No device",
		});
		globalThis.fetch = async () => reply({ success: false });
		await assert.rejects(proxy.scanDevices("http://proxy:8765"), {
			message: "Scan failed",
		});
	} finally {
		console.error = consoleError;
	}
});
