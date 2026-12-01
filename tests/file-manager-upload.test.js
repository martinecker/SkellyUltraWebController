// Uploads (FileManager.sendFile) and counting the device's loss reports
// (BBC1). Run with `npm test`.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { COMMANDS, TRANSFER_CONFIG } from "../js/constants.js";
import { LossTracker } from "../js/file-manager.js";
import { intToHex } from "../js/protocol.js";
import { settle, setup } from "./helpers.js";

test("a second upload is refused while one runs", async () => {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		const { state, connection, fileManager } = setup(); // never answers
		const bytes = Uint8Array.of(1, 2, 3);
		const runOut = async () => {
			while (state.transfer.inProgress) {
				mock.timers.tick(1000);
				await settle();
			}
		};

		const first = fileManager.sendFile(bytes, "a.mp3");
		first.catch(() => {});
		await settle();
		assert.equal(state.transfer.inProgress, true);
		const sentBefore = connection.sent.length;

		await assert.rejects(
			fileManager.sendFile(bytes, "b.mp3"),
			/A transfer is already running/,
		);
		assert.equal(connection.sent.length, sentBefore, "nothing sent for it");
		assert.equal(state.transfer.inProgress, true, "the first keeps running");

		// The first ends (the device never answers C0)
		await runOut();
		await assert.rejects(first, /Timeout waiting for BBC0/);

		// Now another upload may start
		const third = fileManager.sendFile(bytes, "c.mp3");
		third.catch(() => {});
		await settle();
		assert.equal(state.transfer.inProgress, true);
		await runOut();
	} finally {
		mock.timers.reset();
	}
});

// Replies of a device that takes a small upload without trouble
const UPLOAD_OK = {
	[COMMANDS.QUERY_CAPACITY]: `BBD2${intToHex(100000, 4)}`,
	[COMMANDS.START_SEND_DATA]: "BBC00000000000",
	[COMMANDS.END_SEND_DATA]: "BBC200",
	[COMMANDS.CONFIRM_FILE]: "BBC300",
};

// Run an upload to its end with mocked time
async function upload(state, fileManager, name, stepMs = 100) {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		const result = fileManager.sendFile(Uint8Array.of(1, 2, 3), name);
		result.catch(() => {});
		await settle();
		while (state.transfer.inProgress) {
			mock.timers.tick(stepMs);
			await settle();
		}
		return await result;
	} finally {
		mock.timers.reset();
	}
}

test("an overwrite whose settings can't be restored still succeeds", async () => {
	const { state, connection, fileManager, logs } = setup({
		replies: UPLOAD_OK,
		failTags: [COMMANDS.SET_MOVEMENT_ACTION],
	});
	state.setFile(1, { serial: 1, cluster: 1000, name: "a.mp3", action: 255 });

	await upload(state, fileManager, "a.mp3");

	assert.ok(logs.some((m) => m.includes("Failed to restore")));
	assert.ok(connection.sent.includes(COMMANDS.CONFIRM_FILE));
	assert.ok(!connection.sent.includes(COMMANDS.CANCEL_SEND), "no C4");
});

test("no answer to C2 closes the upload with C4", async () => {
	const replies = { ...UPLOAD_OK };
	delete replies[COMMANDS.END_SEND_DATA];
	const { state, connection, fileManager } = setup({ replies });

	await assert.rejects(
		upload(state, fileManager, "a.mp3", 1000),
		/Timeout waiting for transfer end/,
	);
	const c4 = connection.sent.filter((tag) => tag === COMMANDS.CANCEL_SEND);
	assert.equal(c4.length, 1);
	assert.equal(connection.sent.at(-1), COMMANDS.CANCEL_SEND);
});

test("a failed C3 closes the upload with C4", async () => {
	const replies = { ...UPLOAD_OK, [COMMANDS.CONFIRM_FILE]: "BBC301" };
	const { state, connection, fileManager } = setup({ replies });

	await assert.rejects(
		upload(state, fileManager, "a.mp3"),
		/Device failed to confirm transfer/,
	);
	assert.equal(connection.sent.at(-1), COMMANDS.CANCEL_SEND);
});

test("a refused C0 sends no C4", async () => {
	const replies = { ...UPLOAD_OK, [COMMANDS.START_SEND_DATA]: "BBC001" };
	const { state, connection, fileManager } = setup({ replies });

	await assert.rejects(
		upload(state, fileManager, "a.mp3"),
		/Device rejected transfer start/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.CANCEL_SEND));
});

test("the play order is read from the device before a new upload", async () => {
	const { state, fileManager } = setup({
		replies: { [COMMANDS.QUERY_FILE_ORDER]: "BBD1020002000100" },
	});
	state.setFile(1, { serial: 1, name: "a.mp3" });
	state.setFile(2, { serial: 2, name: "b.mp3" });
	state.updateDevice({ order: [1, 2] }); // stale

	assert.deepEqual(await fileManager.readOrderedFileNames(), [
		"b.mp3",
		"a.mp3",
	]);
	assert.deepEqual(state.device.order, [2, 1]);
});

test("without an answer the last play order read is used", async () => {
	const { state, fileManager, logs } = setup();
	state.setFile(1, { serial: 1, name: "a.mp3" });
	state.setFile(2, { serial: 2, name: "b.mp3" });
	state.updateDevice({ order: [2, 1] });

	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const names = fileManager.readOrderedFileNames();
		await settle();
		mock.timers.tick(5000);
		assert.deepEqual(await names, ["b.mp3", "a.mp3"]);
	} finally {
		mock.timers.reset();
	}
	assert.ok(logs.some((m) => m.includes("No play order from the device")));
});

const WINDOW = TRANSFER_CONFIG.REPEAT_WINDOW_MS;

test("lost = 0 is no loss", () => {
	const losses = new LossTracker();
	assert.equal(losses.note(0, 5, 0), false);
	assert.equal(losses.count, 0);
	assert.equal(losses.pending, null);
});

test("a repeat of the latest report within the window counts once", () => {
	const losses = new LossTracker();
	assert.equal(losses.note(1, 5, 1000), true);
	assert.equal(losses.note(1, 5, 1000 + WINDOW - 1), false);
	assert.equal(losses.count, 1);
	assert.equal(losses.pending, 5);
});

test("the same index after the window, or another index, counts again", () => {
	const losses = new LossTracker();
	losses.note(1, 5, 1000);
	assert.equal(losses.note(1, 5, 1000 + WINDOW), true);
	assert.equal(losses.note(1, 9, 1000 + WINDOW), true);
	assert.equal(losses.count, 3);
	assert.equal(losses.pending, 9);
});
