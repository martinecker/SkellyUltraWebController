// FileManager: the file list refresh always ends, even when the device's play
// order (BBD1) or a write is lost; waiting for files; deleting (and keeping
// the play order); setting the play order. Run with
// `npm test` (node:test).

import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { COMMANDS, TIMEOUTS } from "../js/constants.js";
import { utf16leHex } from "../js/protocol.js";
import { fileInfo, settle, setup } from "./helpers.js";

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
afterEach(() => mock.timers.reset());

test("the play order ends the refresh", async () => {
	const { state, connection, fileManager, parser, logs } = setup();
	await fileManager.refreshFileList();
	parser.parse(fileInfo({ serial: 1, total: 2, name: "a.mp3" }));
	parser.parse(fileInfo({ serial: 2, total: 2, name: "b.mp3" }));
	await settle();
	assert.deepEqual(connection.sent, [
		COMMANDS.QUERY_FILE_LIST,
		COMMANDS.QUERY_CAPACITY,
		COMMANDS.QUERY_FILE_ORDER,
	]);
	assert.equal(state.files.activeFetch, true);

	parser.parse("BBD1020001000200");
	assert.equal(state.files.activeFetch, false);
	assert.deepEqual(state.device.order, [1, 2]);
	assert.deepEqual(fileManager.orderedFileNames(), ["a.mp3", "b.mp3"]);

	// No late timeout warning afterwards
	mock.timers.tick(TIMEOUTS.FILE_ORDER + TIMEOUTS.FILE_LIST);
	assert.ok(!logs.some((line) => line.includes("timeout")));
});

test("without a play order the refresh ends after FILE_ORDER", async () => {
	const { state, fileManager, parser } = setup();
	await fileManager.refreshFileList();
	parser.parse(fileInfo({ serial: 1, total: 1, name: "a.mp3" }));
	await settle();
	assert.equal(state.files.activeFetch, true);

	mock.timers.tick(TIMEOUTS.FILE_ORDER - 1);
	assert.equal(state.files.activeFetch, true);
	mock.timers.tick(1);
	assert.equal(state.files.activeFetch, false);
	assert.equal(state.files.items.size, 1);
});

test("a failed play order query ends the refresh right away", async () => {
	const { state, fileManager, parser } = setup({
		failTags: [COMMANDS.QUERY_FILE_ORDER],
	});
	await fileManager.refreshFileList();
	parser.parse(fileInfo({ serial: 1, total: 1, name: "a.mp3" }));
	await settle();
	assert.equal(state.files.activeFetch, false);
});

test("a failed file list query ends the refresh and doesn't throw", async () => {
	const { state, fileManager } = setup({
		failTags: [COMMANDS.QUERY_FILE_LIST],
	});
	await fileManager.refreshFileList();
	assert.equal(state.files.activeFetch, false);
});

test("file infos after the list is complete don't ask for the order again", async () => {
	const { connection, fileManager, parser } = setup();
	await fileManager.refreshFileList();
	parser.parse(fileInfo({ serial: 1, total: 1, name: "a.mp3" }));
	parser.parse(fileInfo({ serial: 1, total: 1, name: "a.mp3" }));
	await settle();
	assert.equal(
		connection.sent.filter((tag) => tag === COMMANDS.QUERY_FILE_ORDER).length,
		1,
	);
});

test("waiting for a file ends as soon as its info arrives", async () => {
	const { fileManager, parser } = setup();
	await fileManager.refreshFileList();
	const waiting = fileManager.waitForFileByName("b.mp3");
	parser.parse(fileInfo({ serial: 1, total: 2, name: "a.mp3" }));
	parser.parse(fileInfo({ serial: 2, total: 2, name: "b.mp3" }));
	const file = await waiting;
	assert.equal(file?.serial, 2);
});

test("waiting for the refresh ends with the play order", async () => {
	const { fileManager, parser } = setup();
	await fileManager.refreshFileList();
	const waiting = fileManager.waitForFileListRefresh();
	parser.parse(fileInfo({ serial: 1, total: 1, name: "a.mp3" }));
	await settle();
	parser.parse("BBD101000100");
	assert.equal(await waiting, true);
});

test("waiting for files that never come times out", async () => {
	const { state, fileManager } = setup();
	const waiting = fileManager.waitForFilesByName(["missing.mp3"], 1000);
	mock.timers.tick(1000);
	assert.equal(await waiting, false);
	// The waiter is gone: no observers left behind
	assert.equal(state.observers.get("files")?.size ?? 0, 0);
	assert.equal(state.observers.get("fileArrived")?.size ?? 0, 0);
});

test("delete sends C7 with serial and cluster and reports success", async () => {
	const { connection, fileManager } = setup({
		replies: { [COMMANDS.DELETE_FILE]: "BBC70000" },
	});
	assert.equal(await fileManager.deleteFile(3, 0x1234), true);
	assert.match(connection.frames[0], /^AAC7000300001234/);
});

test("delete reports a failed BBC7", async () => {
	const { fileManager } = setup({
		replies: { [COMMANDS.DELETE_FILE]: "BBC70100" },
	});
	assert.equal(await fileManager.deleteFile(3, 1), false);
});

test("delete throws without an answer or when the send fails", async () => {
	const { fileManager } = setup();
	const unanswered = fileManager.deleteFile(3, 1);
	await settle();
	mock.timers.tick(TIMEOUTS.ACK);
	await assert.rejects(unanswered, /Timeout/);

	const failing = setup({ failTags: [COMMANDS.DELETE_FILE] }).fileManager;
	await assert.rejects(failing.deleteFile(3, 1), /GATT operation failed/);
});

// A device with a.mp3, b.mp3, c.mp3, d.mp3 (serials 1-4), play order
// d, a, b, c, that deletes b and renumbers c and d to 2 and 3. `replies`
// and `failTags` override its replies (fakeConnection options).
function deviceWithFourFiles({ replies = {}, failTags = [] } = {}) {
	const names = ["a.mp3", "b.mp3", "c.mp3", "d.mp3"];
	const after = ["a.mp3", "c.mp3", "d.mp3"];
	const ctx = setup({
		replies: {
			[COMMANDS.DELETE_FILE]: "BBC70000",
			[COMMANDS.QUERY_FILE_LIST]: after.map((name, i) =>
				fileInfo({ serial: i + 1, total: after.length, name }),
			),
			// The device's own order after the delete: a, c
			[COMMANDS.QUERY_FILE_ORDER]: "BBD1020001000200",
			...replies,
		},
		failTags,
	});
	names.forEach((name, i) => {
		ctx.state.setFile(i + 1, { serial: i + 1, cluster: 1001 + i, name });
	});
	ctx.state.updateDevice({ order: [4, 1, 2, 3] });
	return ctx;
}

// C9 frames: [enabled count, position, serial]
const orderFrames = (connection) =>
	connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SET_FILE_ORDER))
		.map((hex) => [
			parseInt(hex.slice(4, 6), 16),
			parseInt(hex.slice(6, 8), 16),
			parseInt(hex.slice(8, 12), 16),
		]);

test("a delete keeps the play order of the other files under their new serials", async () => {
	const { connection, fileManager } = deviceWithFourFiles();

	assert.equal(await fileManager.deleteFileKeepingOrder(2, 1002), true);

	assert.equal(connection.sent[0], COMMANDS.DELETE_FILE);
	assert.ok(
		connection.sent.indexOf(COMMANDS.QUERY_FILE_LIST) <
			connection.sent.indexOf(COMMANDS.SET_FILE_ORDER),
	);
	// d, a, c with d and c renumbered
	assert.deepEqual(orderFrames(connection), [
		[3, 1, 3],
		[3, 2, 1],
		[3, 3, 2],
	]);
});

test("a failed delete leaves the list and the play order alone", async () => {
	const { connection, fileManager } = deviceWithFourFiles({
		replies: { [COMMANDS.DELETE_FILE]: "BBC70100" },
	});

	assert.equal(await fileManager.deleteFileKeepingOrder(2, 1002), false);
	assert.deepEqual(connection.sent, [COMMANDS.DELETE_FILE]);
});

test("without the refreshed list the play order is left as it is", async () => {
	// The delete is answered, the file list and play order queries aren't
	const { connection, fileManager, logs } = deviceWithFourFiles({
		replies: {
			[COMMANDS.QUERY_FILE_LIST]: null,
			[COMMANDS.QUERY_FILE_ORDER]: null,
		},
	});

	const result = fileManager.deleteFileKeepingOrder(2, 1002);
	await settle();
	await settle();
	mock.timers.tick(TIMEOUTS.FILE_LIST);
	assert.equal(await result, true);
	assert.ok(connection.sent.includes(COMMANDS.QUERY_FILE_LIST));
	assert.ok(!connection.sent.includes(COMMANDS.SET_FILE_ORDER));
	assert.ok(logs.some((line) => line.includes("play order update skipped")));
});

test("a failing play order after a delete is logged, the delete still counts", async () => {
	const { connection, fileManager, logs } = deviceWithFourFiles({
		failTags: [COMMANDS.SET_FILE_ORDER],
	});

	assert.equal(await fileManager.deleteFileKeepingOrder(2, 1002), true);
	assert.ok(connection.sent.includes(COMMANDS.QUERY_FILE_LIST));
	assert.ok(
		logs.some((line) =>
			line.includes("Failed to set the play order after the delete"),
		),
	);
});

test("setFileOrder sends C9 per file (count, position, serial, name), then asks for the order", async () => {
	const { state, connection, fileManager } = setup();
	state.setFile(1, { serial: 1, name: "a.mp3" });
	state.setFile(2, { serial: 2, name: "b.mp3" });

	await fileManager.setFileOrder([2, 1]);

	assert.deepEqual(connection.sent, [
		COMMANDS.SET_FILE_ORDER,
		COMMANDS.SET_FILE_ORDER,
		COMMANDS.QUERY_FILE_ORDER,
	]);
	const [first, second] = connection.frames;
	assert.equal(first.slice(4, 12), "02010002");
	// Name: length (marker + name bytes), marker, UTF-16LE
	assert.ok(first.endsWith(`0C5C55${utf16leHex("b.mp3")}`, first.length - 2));
	assert.equal(second.slice(4, 12), "02020001");
	assert.ok(second.endsWith(`0C5C55${utf16leHex("a.mp3")}`, second.length - 2));
});

test("setFileOrder sends nothing if a file is unknown or has no name", async () => {
	const { state, connection, fileManager } = setup();
	state.setFile(1, { serial: 1, name: "a.mp3" });
	state.setFile(2, { serial: 2, name: " " });

	await fileManager.setFileOrder([1, 3]);
	await fileManager.setFileOrder([1, 2]);
	assert.deepEqual(connection.sent, []);
});
