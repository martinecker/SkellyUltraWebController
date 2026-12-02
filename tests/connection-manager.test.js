// The write queue (sends go out one at a time), notification handlers and
// waiting for replies.
// Run with `npm test` (node:test).

import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { ConnectionManager } from "../js/connection-manager.js";
import { TIMEOUTS } from "../js/constants.js";
import { StateManager } from "../js/state-manager.js";

// A connection whose writes take a while, like Web Bluetooth's, and that
// fails if a write starts while another is still going (as Chrome does)
function slowConnection({ failOn = null } = {}) {
	return {
		busy: false,
		sent: [],
		async send(bytes) {
			if (this.busy) {
				throw new Error("GATT operation already in progress");
			}
			this.busy = true;
			await new Promise((resolve) => setTimeout(resolve, 5));
			this.busy = false;
			if (bytes[0] === failOn) {
				throw new Error(`write ${bytes[0]} failed`);
			}
			this.sent.push(bytes[0]);
		},
	};
}

afterEach(() => {
	mock.timers.reset();
	mock.restoreAll();
});

function manager(connection) {
	const cm = new ConnectionManager(new StateManager(), () => {});
	cm.activeConnection = connection;
	return cm;
}

test("sends started together go out one after another, in order", async () => {
	const connection = slowConnection();
	const cm = manager(connection);
	await Promise.all([1, 2, 3, 4].map((n) => cm.send(Uint8Array.of(n))));
	assert.deepEqual(connection.sent, [1, 2, 3, 4]);
});

test("a failed send rejects its caller only, the next ones still go out", async () => {
	const connection = slowConnection({ failOn: 2 });
	const cm = manager(connection);
	const results = await Promise.allSettled(
		[1, 2, 3].map((n) => cm.send(Uint8Array.of(n))),
	);
	assert.deepEqual(
		results.map((r) => r.status),
		["fulfilled", "rejected", "fulfilled"],
	);
	assert.equal(results[1].reason.message, "write 2 failed");
	assert.deepEqual(connection.sent, [1, 3]);
});

test("send without a connection rejects", async () => {
	const cm = new ConnectionManager(new StateManager(), () => {});
	await assert.rejects(cm.send(Uint8Array.of(1)), /No active connection/);
});

test("a queued send goes to the connection it was made on", async () => {
	const first = slowConnection();
	const second = slowConnection();
	const cm = manager(first);
	const a = cm.send(Uint8Array.of(1));
	const b = cm.send(Uint8Array.of(2));
	cm.activeConnection = second;
	const c = cm.send(Uint8Array.of(3));
	await Promise.all([a, b, c]);
	assert.deepEqual(first.sent, [1, 2]);
	assert.deepEqual(second.sent, [3]);
});

test("a failed connect leaves no active connection", async () => {
	const cm = new ConnectionManager(new StateManager(), () => {});
	cm.bleManager = {
		async connect() {
			throw new Error("GATT connect failed");
		},
	};
	await assert.rejects(cm.connect({ type: "direct" }), /GATT connect failed/);
	assert.equal(cm.activeConnection, null);
	assert.equal(cm.connectionType, null);
	assert.equal(cm.isConnected(), false);
});

test("pause holds back the next write, not the caller", async () => {
	const connection = slowConnection();
	const times = [];
	const send = connection.send.bind(connection);
	connection.send = async (bytes) => {
		await send(bytes);
		times.push(performance.now());
	};
	const cm = manager(connection);
	const started = performance.now();
	await cm.send(Uint8Array.of(1));
	cm.pause(40);
	assert.ok(performance.now() - started < 30, "pause doesn't wait itself");
	await cm.send(Uint8Array.of(2));
	assert.deepEqual(connection.sent, [1, 2]);
	assert.ok(times[1] - times[0] >= 40, `gap ${times[1] - times[0]} ms`);
});

test("sendLatest replaces a queued write with the same key", async () => {
	const connection = slowConnection();
	const cm = manager(connection);
	const writes = [
		cm.send(Uint8Array.of(1)), // going out first
		cm.sendLatest("volume", Uint8Array.of(10)),
		cm.sendLatest("volume", Uint8Array.of(11)),
		cm.sendLatest("volume", Uint8Array.of(12)),
	];
	await Promise.all(writes);
	assert.deepEqual(connection.sent, [1, 12]);
});

test("sendLatest leaves a write that is already going out alone", async () => {
	const connection = slowConnection();
	const cm = manager(connection);
	const first = cm.sendLatest("volume", Uint8Array.of(10));
	await new Promise((resolve) => setImmediate(resolve)); // 10 starts
	const second = cm.sendLatest("volume", Uint8Array.of(11));
	await Promise.all([first, second]);
	assert.deepEqual(connection.sent, [10, 11]);
});

test("sendLatest keeps its place among other sends and keys", async () => {
	const connection = slowConnection();
	const cm = manager(connection);
	await Promise.all([
		cm.send(Uint8Array.of(1)),
		cm.sendLatest("volume", Uint8Array.of(10)),
		cm.send(Uint8Array.of(2)),
		cm.sendLatest("brightness:0", Uint8Array.of(20)),
		cm.sendLatest("volume", Uint8Array.of(11)),
		cm.sendLatest("brightness:0", Uint8Array.of(21)),
	]);
	assert.deepEqual(connection.sent, [1, 11, 2, 21]);
});

test("a failed sendLatest write rejects every caller it carried", async () => {
	const connection = slowConnection({ failOn: 11 });
	const cm = manager(connection);
	const results = await Promise.allSettled([
		cm.sendLatest("volume", Uint8Array.of(10)),
		cm.sendLatest("volume", Uint8Array.of(11)),
		cm.send(Uint8Array.of(1)),
	]);
	assert.deepEqual(
		results.map((r) => r.status),
		["rejected", "rejected", "fulfilled"],
	);
	assert.deepEqual(connection.sent, [1]);
});

// A manager whose direct BLE connect succeeds without a device
function connectable() {
	const cm = new ConnectionManager(new StateManager(), () => {});
	cm.bleManager.connect = async () => {};
	cm.bleManager.disconnect = async () => {};
	cm.bleManager.isConnected = () => true;
	return cm;
}

// A notification from the device through the BLE backend
function notify(cm, ...bytes) {
	const value = new DataView(Uint8Array.from(bytes).buffer);
	cm.bleManager.handleNotification({ target: { value } });
}

test("handlers added before connecting get notifications, once even after a reconnect", async () => {
	const cm = connectable();
	const got = [];
	cm.onNotification((hex) => got.push(hex));

	await cm.connect({ type: "direct" });
	notify(cm, 0xbb, 0xe5, 0x10);
	await cm.connect({ type: "direct" });
	notify(cm, 0xbb, 0xe5, 0x20);
	assert.deepEqual(got, ["BBE510", "BBE520"]);
});

test("an unsubscribed handler gets nothing more, even after a reconnect", async () => {
	const cm = connectable();
	await cm.connect({ type: "direct" });
	const got = [];
	const stop = cm.onNotification((hex) => got.push(hex));
	notify(cm, 0xbb, 0xe5, 0x10);

	stop();
	notify(cm, 0xbb, 0xe5, 0x20);
	await cm.connect({ type: "direct" });
	notify(cm, 0xbb, 0xe5, 0x30);
	assert.deepEqual(got, ["BBE510"]);
});

test("handlers see a reply before its waiter is answered", async () => {
	const cm = connectable();
	await cm.connect({ type: "direct" });
	// What each handler call sees: the notification, and whether the reply
	// is still waited for
	const seen = [];
	cm.onNotification((hex) => seen.push([hex, cm.waiters.length]));
	const reply = cm.waitForResponse("BBC0");
	notify(cm, 0xbb, 0xe5, 0x10); // not the one waited for
	notify(cm, 0xbb, 0xc0, 0x00);
	assert.equal(await reply, "BBC000");
	assert.deepEqual(seen, [
		["BBE510", 1],
		["BBC000", 1],
	]);
	assert.equal(cm.waiters.length, 0);
});

test("every waiter for a prefix gets the reply, once", async () => {
	const cm = connectable();
	await cm.connect({ type: "direct" });
	const a = cm.waitForResponse("BBC7");
	const b = cm.waitForResponse("BBC7");
	notify(cm, 0xbb, 0xc7, 0x00);
	notify(cm, 0xbb, 0xc7, 0x01);
	assert.deepEqual(await Promise.all([a, b]), ["BBC700", "BBC700"]);
	assert.equal(cm.waiters.length, 0);
});

test("a failing handler doesn't stop the others or the waiters", async () => {
	const cm = connectable();
	await cm.connect({ type: "direct" });
	const got = [];
	const error = mock.method(console, "error", () => {});
	cm.onNotification(() => {
		throw new Error("broken");
	});
	cm.onNotification((hex) => got.push(hex));
	const reply = cm.waitForResponse("BBC0");
	notify(cm, 0xbb, 0xc0, 0x00);
	assert.equal(await reply, "BBC000");
	assert.deepEqual(got, ["BBC000"]);
	assert.equal(error.mock.callCount(), 1);
});

test("waitForResponse without a timeout waits TIMEOUTS.ACK", async () => {
	mock.timers.enable({ apis: ["setTimeout"] });
	const cm = connectable();
	await cm.connect({ type: "direct" });
	let settled = false;
	const wait = cm.waitForResponse("BBC0").finally(() => {
		settled = true;
	});
	wait.catch(() => {});
	mock.timers.tick(TIMEOUTS.ACK - 1);
	await Promise.resolve();
	assert.equal(settled, false);
	mock.timers.tick(1);
	await assert.rejects(wait, /Timeout waiting for BBC0/);
	assert.equal(cm.waiters.length, 0);
});

test("a dropped connection fails the replies waited for", async () => {
	const cm = connectable();
	await cm.connect({ type: "direct" });
	const wait = cm.waitForResponse("BBC0");
	cm.bleManager.handleDisconnect(); // gattserverdisconnected
	await assert.rejects(wait, /Disconnected/);
});

test("waitForResponse without a connection rejects", async () => {
	const cm = new ConnectionManager(new StateManager(), () => {});
	await assert.rejects(cm.waitForResponse("BBC0"), /No active connection/);
});
