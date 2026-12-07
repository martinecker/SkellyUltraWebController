// The device holds at most 10 play order entries: position 11 and up is
// written over its live settings (PROTOCOL.md section 11 in the HA repo).
// Nothing may write more, and a too-long order read from a device is shown
// and fixed. Run with `npm test`.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
	COMMANDS,
	DEVICE_PROFILES,
	DEVICE_TYPES,
	MAX_PLAY_ORDER_LENGTH,
} from "../js/constants.js";
import { saneLiveSettings } from "../js/file-manager.js";
import { playOrderFull } from "../js/file-table.js";
import {
	intToHex,
	parsePlayOrder,
	parsePlayOrderLength,
} from "../js/protocol.js";
import { fileInfo, frame, liveStatus, settle, setup } from "./helpers.js";

/** A BBD1 reply as the device sends it: always 27 bytes */
function orderReply(serials) {
	const body =
		intToHex(serials.length, 1) +
		serials
			.slice(0, 11)
			.map((s) => intToHex(s, 2))
			.join("");
	return frame("BBD1", body.padEnd(48, "0"));
}

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

/** The C9 frames sent: [total, position, serial] */
const orderFrames = (connection) =>
	connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SET_FILE_ORDER))
		.map((hex) => [
			parseInt(hex.slice(4, 6), 16),
			parseInt(hex.slice(6, 8), 16),
			parseInt(hex.slice(8, 12), 16),
		]);

// ---- reading the order ------------------------------------------------------

test("the reply is read by its count, at most 11 serials, never the CRC", () => {
	for (const count of [0, 5, 10, 11, 12, 14]) {
		const reply = orderReply(range(count));
		assert.equal(reply.length, 54, "27 bytes");
		assert.deepEqual(parsePlayOrder(reply), range(Math.min(count, 11)));
		assert.equal(parsePlayOrderLength(reply), count);
	}
	// With 14 entries the CRC came after 11 serials and was read as file 4
	const reply = `${orderReply(range(14)).slice(0, -2)}04`;
	assert.deepEqual(parsePlayOrder(reply), range(11));
});

test("a too-long order read from the device is flagged for repair", () => {
	const { state, parser, logs } = setup();
	parser.parse(orderReply(range(12)));
	assert.deepEqual(state.device.order, range(11));
	assert.equal(state.device.orderLength, 12);
	assert.equal(state.device.orderRepairNeeded, true);
	assert.ok(logs.some((line) => line.includes("has 12 entries")));

	// The flag stays once the order fits: the settings weren't sent yet
	parser.parse(orderReply(range(3)));
	assert.equal(state.device.orderLength, 3);
	assert.equal(state.device.orderRepairNeeded, true);
});

// ---- writing the order ------------------------------------------------------

function withFiles(state, count) {
	for (const serial of range(count)) {
		state.setFile(serial, { serial, name: `f${serial}.mp3` });
	}
}

test("an order of 11 is refused before anything is sent", async () => {
	const { state, connection, fileManager } = setup();
	withFiles(state, 11);
	await assert.rejects(fileManager.setFileOrder(range(11)), /1 to 10 files/);
	await assert.rejects(fileManager.setFileOrder([]), /1 to 10 files/);
	assert.deepEqual(connection.sent, []);
});

test("an order of 10 is written", async () => {
	const { state, connection, fileManager } = setup();
	withFiles(state, 10);
	await fileManager.setFileOrder(range(10));
	assert.equal(orderFrames(connection).length, MAX_PLAY_ORDER_LENGTH);
});

test("an 11th file can't be enabled, an enabled one can move", () => {
	assert.equal(playOrderFull(range(10), 11), true);
	assert.equal(playOrderFull(range(10), 3), false);
	assert.equal(playOrderFull(range(9), 11), false);
});

/** 12 files, all in the play order the device reports; deleting f1 */
function deviceWithTwelveEnabled(reportedAfter = 10) {
	const after = range(11).map((i) => `f${i + 1}.mp3`);
	const env = setup({
		replies: {
			[COMMANDS.DELETE_FILE]: "BBC70000",
			[COMMANDS.QUERY_FILE_LIST]: after.map((name, i) =>
				fileInfo({ serial: i + 1, total: after.length, name }),
			),
			[COMMANDS.QUERY_FILE_ORDER]: orderReply(range(reportedAfter)),
		},
	});
	for (const serial of range(12)) {
		env.state.setFile(serial, {
			serial,
			cluster: 1000 + serial,
			name: `f${serial}.mp3`,
		});
	}
	env.parser.parse(orderReply(range(12)));
	env.state.updateDevice({ version: "v68" });
	env.parser.parse(
		liveStatus({ lights: "33FF0000FF3300".repeat(6), eyeIcon: 0x41 }),
	);
	return env;
}

test("a delete keeps the first 10 of a too-long order and repairs the settings", async () => {
	const { state, connection, fileManager } = deviceWithTwelveEnabled();
	assert.equal(await fileManager.deleteFileKeepingOrder(1, 1001), true);
	await settle(); // the order the device reports afterwards
	// f2..f11, renumbered 1..10
	assert.deepEqual(
		orderFrames(connection).map(([total, , serial]) => [total, serial]),
		range(10).map((serial) => [10, serial]),
	);
	assert.ok(connection.sent.includes(COMMANDS.SET_ALL_LIGHTS));
	assert.equal(state.device.orderLength, 10);
	assert.equal(state.device.orderRepairNeeded, false);
});

test("the flag stays while the device still reports a too-long order", async () => {
	// The device ignored the order writes; its reply arrives during the restore
	const { state, fileManager } = deviceWithTwelveEnabled(12);
	const restore = fileManager.restoreLiveSettings.bind(fileManager);
	fileManager.restoreLiveSettings = async () => {
		await settle();
		await restore();
	};
	assert.equal(await fileManager.deleteFileKeepingOrder(1, 1001), true);
	await settle();
	assert.equal(state.device.orderLength, 12);
	assert.equal(state.device.orderRepairNeeded, true);
});

test("a failed repair after a delete keeps the flag", async () => {
	const { state, connection, fileManager, logs } = deviceWithTwelveEnabled();
	state.updateLive({ lights: [] }); // not read yet
	assert.equal(await fileManager.deleteFileKeepingOrder(1, 1001), true);
	assert.equal(orderFrames(connection).length, 10);
	assert.equal(state.device.orderRepairNeeded, true);
	assert.ok(
		logs.some((line) => line.includes("sending the live settings failed")),
	);
});

// ---- uploads ----------------------------------------------------------------

/**
 * Ten files f0..f9, all enabled, which the page knows. The device also has
 * the files in `before` (the page's list doesn't show them yet) and gets
 * the ones in `added` with the upload. With `noList` it sends no
 * list, with `noOrder` no play order.
 */
function deviceWithTenEnabled({
	before = [],
	added = [],
	noList = false,
	noOrder = false,
}) {
	const names = range(10).map((i) => `f${i}.mp3`);
	let uploaded = false;
	let deleted = null; // the serial deleted
	const env = setup({
		replies: {
			// The device leaves a full order alone, for a new file too
			[COMMANDS.QUERY_FILE_ORDER]: () =>
				noOrder ? null : orderReply(range(10)),
			[COMMANDS.QUERY_FILE_LIST]: () => {
				if (noList) return null;
				const kept = [...names, ...before].filter((_, i) => deleted !== i + 1);
				const all = [...kept, ...(uploaded ? added : [])];
				return all.map((name, i) =>
					fileInfo({
						serial: i + 1,
						total: all.length,
						name,
						eyeIcon: name === "hidden.mp3" ? 5 : 1,
					}),
				);
			},
			// The settings record count isn't the number of files: it only
			// limits uploads, at 30
			[COMMANDS.QUERY_CAPACITY]: `BBD2${intToHex(100000, 4)}${intToHex(25, 1)}00`,
			[COMMANDS.DELETE_FILE]: (hex) => {
				deleted = parseInt(hex.slice(4, 8), 16);
				return "BBC700";
			},
			[COMMANDS.START_SEND_DATA]: "BBC00000000000",
			[COMMANDS.END_SEND_DATA]: "BBC200",
			[COMMANDS.CONFIRM_FILE]: () => {
				uploaded = true;
				return "BBC300";
			},
		},
	});
	names.forEach((name, i) => {
		env.state.setFile(i + 1, { serial: i + 1, name });
	});
	env.state.setPlayOrder(range(10));
	return env;
}

async function upload(state, fileManager, name) {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		const result = fileManager.sendFile(Uint8Array.of(1, 2, 3), name);
		result.catch(() => {});
		await settle();
		while (state.transfer.inProgress) {
			mock.timers.tick(100);
			await settle();
		}
		return await result;
	} finally {
		mock.timers.reset();
	}
}

test("a new file with 10 enabled goes first and the last one is disabled", async () => {
	const { state, connection, fileManager, logs } = deviceWithTenEnabled({
		added: ["new.mp3"],
	});
	await upload(state, fileManager, "new.mp3");
	assert.deepEqual(
		orderFrames(connection).map(([total, , serial]) => [total, serial]),
		[11, ...range(9)].map((serial) => [10, serial]),
	);
	assert.ok(logs.some((line) => line.includes("f10.mp3 was disabled")));
});

test("a replace of a file the list didn't show leaves a full order", async () => {
	// The device's own list has the file: it's replaced
	const { state, connection, fileManager } = deviceWithTenEnabled({
		before: ["hidden.mp3"],
		added: ["hidden.mp3"],
	});
	await upload(state, fileManager, "hidden.mp3");
	assert.deepEqual(orderFrames(connection), []);
	// Its settings from the device's list are sent again, to its cluster
	assert.ok(
		connection.frames.some((hex) =>
			hex.startsWith(`${COMMANDS.SET_EYE_ICON}0500${intToHex(1011, 4)}`),
		),
	);
});

test("without the device's file list the play order is left alone", async () => {
	const { state, connection, fileManager, logs } = deviceWithTenEnabled({
		added: ["new.mp3"],
		noList: true,
	});
	await upload(state, fileManager, "new.mp3");
	assert.deepEqual(orderFrames(connection), []);
	assert.ok(logs.some((line) => line.includes("won't be put right")));
});

test("without the device's play order the cached one isn't used", async () => {
	const { state, connection, fileManager } = deviceWithTenEnabled({
		added: ["new.mp3"],
		noOrder: true,
	});
	await upload(state, fileManager, "new.mp3");
	assert.deepEqual(orderFrames(connection), []);
});

// ---- fixing a too-long order ----------------------------------------------

test("broken live lights and eye icon are reset, good ones kept", () => {
	const profile = DEVICE_PROFILES[DEVICE_TYPES.SKELLY];
	const good = {
		effectMode: 3,
		brightness: 10,
		r: 1,
		g: 2,
		b: 3,
		colorCycle: 1,
		effectSpeed: 4,
	};
	const broken = { ...good, effectMode: 0x33, colorCycle: 0x33 };
	const { lights, eyeIcon } = saneLiveSettings(profile, {
		lights: [broken, good, broken],
		eyeIcon: 0x41,
	});
	assert.equal(lights.length, profile.lights.length, "only its channels");
	assert.deepEqual(lights[0], {
		...broken,
		effectMode: 1,
		brightness: 255,
		r: 255,
		g: 255,
		b: 255,
		colorCycle: 0,
	});
	assert.deepEqual(lights[1], good);
	assert.equal(eyeIcon, 1);
	assert.equal(
		saneLiveSettings(profile, { lights: [], eyeIcon: 5 }).eyeIcon,
		5,
	);
});

test("the fix keeps the first 10 files and sends the live settings again", async () => {
	let order = range(12);
	const { state, connection, fileManager, parser } = setup({
		replies: {
			[COMMANDS.QUERY_FILE_ORDER]: () => orderReply(order),
			[COMMANDS.SET_FILE_ORDER]: (hex) => {
				const total = parseInt(hex.slice(4, 6), 16);
				if (parseInt(hex.slice(6, 8), 16) === total) order = range(total);
				return null;
			},
		},
	});
	withFiles(state, 12);
	state.updateDevice({ version: "v68" });
	parser.parse(orderReply(order));
	parser.parse(
		liveStatus({ lights: "33FF0000FF3300".repeat(6), eyeIcon: 0x41 }),
	);

	await fileManager.fixPlayOrder();

	assert.deepEqual(
		orderFrames(connection).map(([total, , serial]) => [total, serial]),
		range(10).map((serial) => [10, serial]),
	);
	// Lights (one F1) and the eye icon, no movement
	assert.ok(connection.sent.includes(COMMANDS.SET_ALL_LIGHTS));
	assert.ok(connection.sent.includes(COMMANDS.SET_EYE_ICON));
	assert.ok(!connection.sent.includes(COMMANDS.SET_MOVEMENT_ACTION));
	assert.equal(state.device.orderLength, 10);
	assert.equal(state.device.orderRepairNeeded, false);
	assert.equal(state.live.lights[0].effectMode, 1);
	assert.equal(state.live.eyeIcon, 1);
});

test("the fix refuses until the live settings were read", async () => {
	const { state, fileManager, parser } = setup({
		replies: { [COMMANDS.QUERY_FILE_ORDER]: orderReply(range(3)) },
	});
	withFiles(state, 3);
	parser.parse(orderReply(range(12)));
	parser.parse(orderReply(range(3)));
	await assert.rejects(fileManager.fixPlayOrder(), /haven't been read/);
	assert.equal(state.device.orderRepairNeeded, true);
});
