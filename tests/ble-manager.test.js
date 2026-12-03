// BLEManager notifications and disconnect. Run with `npm test`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BLEManager } from "../js/ble-manager.js";
import { StateManager } from "../js/state-manager.js";

function bleManager() {
	const logs = [];
	const received = [];
	let disconnects = 0;
	const ble = new BLEManager(new StateManager(), (line) => logs.push(line), {
		onNotification: (hex) => received.push(hex),
		onDisconnect: () => disconnects++,
	});
	return { ble, logs, received, disconnects: () => disconnects };
}

test("a notification is read from its DataView's own bytes only", () => {
	const { ble, received } = bleManager();
	// The DataView covers bytes 2..4 of a bigger buffer
	const buffer = Uint8Array.of(0x11, 0x22, 0xbb, 0xc6, 0x01, 0x33).buffer;
	ble.handleNotification({ target: { value: new DataView(buffer, 2, 3) } });
	assert.deepEqual(received, ["BBC601"]);
});

test("disconnect cleans up once, not again from the GATT event", async () => {
	const { ble, logs, disconnects } = bleManager();
	const listeners = new Set();
	const device = {
		gatt: {
			connected: true,
			disconnect() {
				this.connected = false;
				// Chrome fires gattserverdisconnected for a disconnect we asked for
				for (const listener of listeners) listener();
			},
		},
		addEventListener: (_type, listener) => listeners.add(listener),
		removeEventListener: (_type, listener) => listeners.delete(listener),
	};
	ble.device = device;
	device.addEventListener("gattserverdisconnected", ble.handleDisconnect);
	await ble.disconnect();
	assert.equal(logs.filter((line) => line === "Disconnected").length, 1);
	assert.equal(disconnects(), 1, "reported once");
});

test("commands are written without response when AE01 offers it", async () => {
	const { ble } = bleManager();
	const writes = [];
	const characteristic = (properties) => ({
		properties,
		writeValueWithoutResponse: async (bytes) =>
			writes.push(["without", [...bytes]]),
		writeValueWithResponse: async (bytes) => writes.push(["with", [...bytes]]),
	});
	ble.device = { gatt: { connected: true } };

	ble.writeCharacteristic = characteristic({
		write: true,
		writeWithoutResponse: true,
	});
	await ble.send(Uint8Array.of(0xaa, 0xe0));
	ble.writeCharacteristic = characteristic({ write: true });
	await ble.send(Uint8Array.of(0xaa, 0xe1));
	assert.deepEqual(writes, [
		["without", [0xaa, 0xe0]],
		["with", [0xaa, 0xe1]],
	]);
});
