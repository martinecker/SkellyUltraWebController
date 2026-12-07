// Uploads (FileManager.sendFile), chunk size and pause, and counting the
// device's loss reports (BBC1). Run with `npm test`.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { COMMANDS, TRANSFER_CONFIG } from "../js/constants.js";
import { intToHex } from "../js/protocol.js";
import { LossTracker } from "../js/upload.js";
import { fileInfo, frame, settle, setup } from "./helpers.js";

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
async function upload(
	state,
	fileManager,
	{
		name = "a.mp3",
		bytes = Uint8Array.of(1, 2, 3),
		chunkSize = null,
		stepMs = 100,
	} = {},
) {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		const result = fileManager.sendFile(bytes, name, chunkSize);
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

/** n bytes of file data: 0, 1, 2, ... */
const fileBytes = (n) => Uint8Array.from({ length: n }, (_, i) => i % 256);

/** A C1 frame's chunk index and data size (AA C1, index u16, data, CRC) */
const chunkOf = (hex) => ({
	index: parseInt(hex.slice(4, 8), 16),
	size: (hex.length - 10) / 2,
});

/** The chunk indexes sent, in order */
const chunkIndexes = (connection) =>
	connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SEND_DATA_CHUNK))
		.map((hex) => chunkOf(hex).index);

/** The chunk count of each C0 sent (AA C0, size u32, chunks u16, ...) */
const startChunkCounts = (connection) =>
	connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.START_SEND_DATA))
		.map((hex) => parseInt(hex.slice(12, 16), 16));

const count = (connection, tag) =>
	connection.sent.filter((sent) => sent === tag).length;

/** A loss report (BBC1 lost = 1) for a chunk */
const lossReport = (index) => frame("BBC1", `01${intToHex(index, 2)}`);

test("no answer to C2 closes the upload with C4", async () => {
	const replies = { ...UPLOAD_OK };
	delete replies[COMMANDS.END_SEND_DATA];
	const { state, connection, fileManager } = setup({ replies });

	await assert.rejects(
		upload(state, fileManager, { stepMs: 1000 }),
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
		upload(state, fileManager),
		/Device failed to confirm transfer/,
	);
	assert.equal(connection.sent.at(-1), COMMANDS.CANCEL_SEND);
});

test("a refused C0 sends no C4", async () => {
	const replies = { ...UPLOAD_OK, [COMMANDS.START_SEND_DATA]: "BBC001" };
	const { state, connection, fileManager } = setup({ replies });

	await assert.rejects(
		upload(state, fileManager),
		/Device rejected transfer start/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.CANCEL_SEND));
});

test("an upload sends C0, every chunk once, C2, C3, then refreshes", async () => {
	const { state, connection, fileManager } = setup({ replies: UPLOAD_OK });
	const bytes = fileBytes(40);

	await upload(state, fileManager, { bytes, chunkSize: 15 });

	const c0 = connection.frames.find((hex) =>
		hex.startsWith(COMMANDS.START_SEND_DATA),
	);
	assert.equal(c0.slice(4, 12), intToHex(40, 4), "file size");
	assert.deepEqual(startChunkCounts(connection), [3]);
	const chunks = connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SEND_DATA_CHUNK))
		.map(chunkOf);
	assert.deepEqual(chunks, [
		{ index: 0, size: 15 },
		{ index: 1, size: 15 },
		{ index: 2, size: 10 },
	]);
	// The data of the last chunk: bytes 30-39
	const last = connection.frames.findLast((hex) =>
		hex.startsWith(COMMANDS.SEND_DATA_CHUNK),
	);
	assert.equal(
		last.slice(8, -2),
		Buffer.from(bytes.subarray(30)).toString("hex").toUpperCase(),
	);

	const at = (tag) => connection.sent.indexOf(tag);
	assert.ok(at(COMMANDS.QUERY_CAPACITY) < at(COMMANDS.START_SEND_DATA));
	assert.ok(at(COMMANDS.SEND_DATA_CHUNK) > at(COMMANDS.START_SEND_DATA));
	assert.ok(
		at(COMMANDS.END_SEND_DATA) >
			connection.sent.lastIndexOf(COMMANDS.SEND_DATA_CHUNK),
	);
	assert.ok(at(COMMANDS.CONFIRM_FILE) > at(COMMANDS.END_SEND_DATA));
	assert.ok(
		connection.sent.lastIndexOf(COMMANDS.QUERY_FILE_LIST) >
			at(COMMANDS.CONFIRM_FILE),
	);
	assert.equal(count(connection, COMMANDS.CANCEL_SEND), 0);
});

test("a file needing all the free space or more is refused", async () => {
	const replies = {
		...UPLOAD_OK,
		[COMMANDS.QUERY_CAPACITY]: `BBD2${intToHex(2, 4)}`,
	};
	const { state, connection, fileManager } = setup({ replies });

	// 1001 bytes need 2 KB (rounded up, KB = 1000 bytes)
	await assert.rejects(
		upload(state, fileManager, { bytes: fileBytes(1001) }),
		/Not enough space on the device/,
	);
	assert.equal(count(connection, COMMANDS.START_SEND_DATA), 0);

	// 1000 bytes need 1 KB
	await upload(state, fileManager, { bytes: fileBytes(1000) });
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("without an answer about the free space the upload goes ahead", async () => {
	const replies = { ...UPLOAD_OK };
	delete replies[COMMANDS.QUERY_CAPACITY];
	const { state, connection, fileManager } = setup({ replies });

	await upload(state, fileManager);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("after a loss report the upload pauses and resends from that chunk", async () => {
	const sentAt = [];
	let reported = false;
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.SEND_DATA_CHUNK]: (hex) => {
				sentAt.push(Date.now());
				if (chunkOf(hex).index !== 2 || reported) return null;
				reported = true;
				// More repeats than MAX_LOSSES at once: they count as one
				return Array(TRANSFER_CONFIG.MAX_LOSSES + 1).fill(lossReport(1));
			},
		},
	});

	await upload(state, fileManager, { bytes: fileBytes(75), chunkSize: 15 });

	// The report arrives while chunk 3 goes out
	assert.deepEqual(chunkIndexes(connection), [0, 1, 2, 3, 1, 2, 3, 4]);
	const pause = TRANSFER_CONFIG.LOSS_WAIT_MS + TRANSFER_CONFIG.RESUME_WAIT_MS;
	assert.ok(sentAt[4] - sentAt[3] >= pause, "waits before resending");
	assert.equal(count(connection, COMMANDS.START_SEND_DATA), 1, "no restart");
	assert.equal(count(connection, COMMANDS.CANCEL_SEND), 0);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("a failed BBC2 resends everything without a loss report, then C2 again", async () => {
	let ends = 0;
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.END_SEND_DATA]: () => (++ends === 1 ? "BBC201" : "BBC200"),
		},
	});

	await upload(state, fileManager, { bytes: fileBytes(45), chunkSize: 15 });

	assert.deepEqual(chunkIndexes(connection), [0, 1, 2, 0, 1, 2]);
	assert.equal(count(connection, COMMANDS.END_SEND_DATA), 2);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("a failed BBC2 resends from the last lost chunk", async () => {
	let ends = 0;
	let reported = false;
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.SEND_DATA_CHUNK]: (hex) => {
				if (chunkOf(hex).index !== 1 || reported) return null;
				reported = true;
				return lossReport(1);
			},
			[COMMANDS.END_SEND_DATA]: () => (++ends === 1 ? "BBC201" : "BBC200"),
		},
	});

	await upload(state, fileManager, { bytes: fileBytes(45), chunkSize: 15 });

	// Lost 1 (reported while 2 goes out), resent from 1; C2 failed: from 1
	assert.deepEqual(chunkIndexes(connection), [0, 1, 2, 1, 2, 1, 2]);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("3 failed BBC2s fail the attempt; after 3 attempts the upload fails with C4", async () => {
	const { state, connection, fileManager } = setup({
		replies: { ...UPLOAD_OK, [COMMANDS.END_SEND_DATA]: "BBC201" },
	});

	await assert.rejects(
		upload(state, fileManager, { bytes: fileBytes(60), chunkSize: 60 }),
		/Transfer failed after 3 attempts/,
	);

	// Each attempt with half the chunk size: 60, 30, 15 bytes
	assert.deepEqual(startChunkCounts(connection), [1, 2, 4]);
	assert.equal(
		count(connection, COMMANDS.END_SEND_DATA),
		3 * TRANSFER_CONFIG.MAX_FAILED_ENDS,
	);
	// One C4 after each failed attempt, and nothing after the last
	assert.equal(count(connection, COMMANDS.CANCEL_SEND), 3);
	assert.equal(connection.sent.at(-1), COMMANDS.CANCEL_SEND);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 0);
});

test("more than MAX_LOSSES losses start over with half-size chunks", async () => {
	let attempt = 0;
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.START_SEND_DATA]: () => {
				attempt += 1;
				return UPLOAD_OK[COMMANDS.START_SEND_DATA];
			},
			// The first attempt loses every chunk
			[COMMANDS.SEND_DATA_CHUNK]: (hex) =>
				attempt === 1 ? lossReport(chunkOf(hex).index) : null,
		},
	});

	await upload(state, fileManager, { bytes: fileBytes(300), chunkSize: 30 });

	assert.deepEqual(startChunkCounts(connection), [10, 20]);
	const c4 = connection.sent.indexOf(COMMANDS.CANCEL_SEND);
	const secondC0 = connection.sent.lastIndexOf(COMMANDS.START_SEND_DATA);
	assert.ok(c4 >= 0 && c4 < secondC0, "C4 before starting over");
	assert.equal(count(connection, COMMANDS.CANCEL_SEND), 1);
	assert.equal(
		count(connection, COMMANDS.END_SEND_DATA),
		1,
		"only C2 of the second attempt",
	);
	// The second attempt sends each of its 15-byte chunks once
	const second = connection.frames
		.slice(
			connection.frames.findLastIndex((hex) =>
				hex.startsWith(COMMANDS.START_SEND_DATA),
			),
		)
		.filter((hex) => hex.startsWith(COMMANDS.SEND_DATA_CHUNK))
		.map(chunkOf);
	assert.deepEqual(
		second,
		Array.from({ length: 20 }, (_, index) => ({ index, size: 15 })),
	);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 1);
});

test("an upload resumes where BBC0 says the device has data up to", async () => {
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.START_SEND_DATA]: `BBC000${intToHex(30, 4)}`,
		},
	});

	await upload(state, fileManager, { bytes: fileBytes(75), chunkSize: 15 });

	assert.deepEqual(chunkIndexes(connection), [2, 3, 4]);
});

test("cancel stops the upload and sends C4 once", async () => {
	let fileManager;
	const setupResult = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.SEND_DATA_CHUNK]: (hex) => {
				if (chunkOf(hex).index === 1) {
					setImmediate(() => fileManager.cancelTransfer());
				}
				return null;
			},
		},
	});
	fileManager = setupResult.fileManager;
	const { state, connection } = setupResult;

	await assert.rejects(
		upload(state, fileManager, { bytes: fileBytes(75), chunkSize: 15 }),
		/Transfer cancelled/,
	);
	// Cancelled while chunk 2 goes out: chunks 3 and 4 never do
	assert.deepEqual(chunkIndexes(connection), [0, 1, 2]);
	assert.equal(count(connection, COMMANDS.CANCEL_SEND), 1);
	assert.equal(count(connection, COMMANDS.END_SEND_DATA), 0);
	assert.equal(count(connection, COMMANDS.CONFIRM_FILE), 0);
});

/**
 * A device with a.mp3 (movement 255, cluster 1000), b.mp3 and c.mp3,
 * played c, a, b. Deleting a moves b and c down one serial; the upload
 * adds a.mp3 again as serial 3 with a new cluster and movement `newAction`
 * (what the device keeps of the restore).
 */
function replacingDevice({
	records = 3,
	deleteReply = "BBC700",
	confirmReply = "BBC300",
	newAction = 255,
	failTags = [],
	deleteSilently = false,
	storeAnyway = false,
} = {}) {
	let phase = "before"; // then "deleted", "uploaded"
	const order = (serials) =>
		`BBD1${intToHex(serials.length, 1)}${serials.map((s) => intToHex(s, 2)).join("")}`;
	const env = setup({
		failTags,
		replies: {
			...UPLOAD_OK,
			// A delete frees a record, an upload takes one
			[COMMANDS.QUERY_CAPACITY]: () =>
				`BBD2${intToHex(100000, 4)}${intToHex(phase === "deleted" ? records - 1 : records, 1)}00`,
			[COMMANDS.DELETE_FILE]: () => {
				if (deleteReply === "BBC700") phase = "deleted";
				// Deleted, but the reply is lost
				return deleteSilently ? null : deleteReply;
			},
			[COMMANDS.CONFIRM_FILE]: () => {
				// storeAnyway: stored, but the end reported as failed
				if (confirmReply === "BBC300" || storeAnyway) phase = "uploaded";
				return confirmReply;
			},
			[COMMANDS.QUERY_FILE_LIST]: () => {
				const files = [
					...(phase === "before" ? [{ name: "a.mp3", cluster: 1000 }] : []),
					{ name: "b.mp3", cluster: 1002 },
					{ name: "c.mp3", cluster: 1003 },
					...(phase === "uploaded"
						? [{ name: "a.mp3", cluster: 1010, action: newAction }]
						: []),
				];
				return files.map((file, i) =>
					fileInfo({ ...file, serial: i + 1, total: files.length }),
				);
			},
			// After the delete the device keeps a's entry (c, b, b), then
			// mangles the order on upload
			[COMMANDS.QUERY_FILE_ORDER]: () =>
				({
					before: order([3, 1, 2]),
					deleted: order([2, 1, 1]),
					uploaded: order([3, 2, 1]),
				})[phase],
		},
	});
	env.state.setFile(1, {
		serial: 1,
		cluster: 1000,
		name: "a.mp3",
		action: 255,
	});
	return env;
}

/** The C9 frames sent: [total, position, serial] */
const orderWrites = (connection) =>
	connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SET_FILE_ORDER))
		.map((hex) => [
			parseInt(hex.slice(4, 6), 16),
			parseInt(hex.slice(6, 8), 16),
			parseInt(hex.slice(8, 12), 16),
		]);

test("a replace deletes the old file first and restores its settings and place", async () => {
	const { state, connection, fileManager, logs } = replacingDevice({
		newAction: 2,
	});

	await upload(state, fileManager);

	// C7 for the old file's serial and cluster, before C0
	const c7 = connection.frames.findIndex((hex) =>
		hex.startsWith(COMMANDS.DELETE_FILE),
	);
	assert.ok(c7 >= 0, "deleted");
	assert.ok(
		connection.frames[c7].startsWith(
			`${COMMANDS.DELETE_FILE}${intToHex(1, 2)}${intToHex(1000, 4)}`,
		),
	);
	assert.ok(c7 < connection.sent.indexOf(COMMANDS.START_SEND_DATA));
	// The movement is sent again for the new file's cluster after C3
	const restore = connection.frames.find((hex) =>
		hex.startsWith(COMMANDS.SET_MOVEMENT_ACTION),
	);
	assert.ok(restore, "movement restored");
	assert.ok(
		connection.frames.indexOf(restore) >
			connection.sent.indexOf(COMMANDS.CONFIRM_FILE),
	);
	assert.ok(restore.includes(intToHex(1010, 4)), "for the new cluster");
	// c, a, b with the serials after the replace
	assert.deepEqual(orderWrites(connection), [
		[3, 1, 2],
		[3, 2, 3],
		[3, 3, 1],
	]);
	assert.ok(
		logs.some(
			(line) =>
				line.includes("did not fully stick") &&
				line.includes("movement (expected 255, got 2)"),
		),
	);
});

test("a replace whose settings can't be restored still succeeds", async () => {
	const { state, connection, fileManager, logs } = replacingDevice({
		failTags: [COMMANDS.SET_MOVEMENT_ACTION],
	});

	await upload(state, fileManager);

	assert.ok(logs.some((m) => m.includes("Failed to restore")));
	assert.ok(connection.sent.includes(COMMANDS.CONFIRM_FILE));
	assert.ok(!connection.sent.includes(COMMANDS.CANCEL_SEND), "no C4");
});

test("a new file is refused at 30 settings records", async () => {
	const { state, connection, fileManager } = replacingDevice({ records: 30 });
	await assert.rejects(
		upload(state, fileManager, { name: "new.mp3" }),
		/holds 30 file settings records/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.START_SEND_DATA));
});

test("a replace may go ahead at 30 records, since the delete frees one", async () => {
	const { state, connection, fileManager } = replacingDevice({ records: 30 });
	await upload(state, fileManager);
	assert.ok(connection.sent.includes(COMMANDS.DELETE_FILE));
	assert.ok(connection.sent.includes(COMMANDS.CONFIRM_FILE));
});

test("a replace at 31 records is refused before the delete", async () => {
	const { state, connection, fileManager } = replacingDevice({ records: 31 });
	await assert.rejects(upload(state, fileManager), /holds 31 file settings/);
	assert.ok(!connection.sent.includes(COMMANDS.DELETE_FILE));
	assert.ok(!connection.sent.includes(COMMANDS.START_SEND_DATA));
});

test("a replace stops if the device doesn't delete the old file", async () => {
	const { state, connection, fileManager } = replacingDevice({
		deleteReply: "BBC701",
	});
	await assert.rejects(
		upload(state, fileManager),
		/didn't delete the old a.mp3/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.START_SEND_DATA));
});

test("a failed upload after the delete says so and puts the order right", async () => {
	const { state, connection, fileManager } = replacingDevice({
		confirmReply: "BBC301",
	});
	await assert.rejects(upload(state, fileManager), /old file was deleted/);
	// c, b with the serials after the delete
	assert.deepEqual(orderWrites(connection), [
		[2, 1, 2],
		[2, 2, 1],
	]);
	assert.equal(state.hasFileName("a.mp3"), null);
});

test("a timed-out delete that went through puts the order right", async () => {
	const { state, connection, fileManager } = replacingDevice({
		deleteSilently: true,
	});
	await assert.rejects(
		upload(state, fileManager, { stepMs: 1000 }),
		/Timeout waiting for BBC7.*old file was deleted/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.START_SEND_DATA));
	assert.deepEqual(orderWrites(connection), [
		[2, 1, 2],
		[2, 2, 1],
	]);
});

test("a replace that landed despite a failed end is restored", async () => {
	const { state, connection, fileManager } = replacingDevice({
		confirmReply: "BBC301",
		storeAnyway: true,
		newAction: 2,
	});
	await assert.rejects(upload(state, fileManager), /new one is on the device/);
	// Restored to the new file's cluster, and c, a, b again
	assert.ok(
		connection.frames.some(
			(hex) =>
				hex.startsWith(COMMANDS.SET_MOVEMENT_ACTION) &&
				hex.includes(intToHex(1010, 4)),
		),
	);
	assert.deepEqual(orderWrites(connection), [
		[3, 1, 2],
		[3, 2, 3],
		[3, 3, 1],
	]);
});

test("a file whose name differs in case isn't replaced", async () => {
	const { state, connection, fileManager } = replacingDevice();
	await upload(state, fileManager, { name: "A.mp3" });
	assert.ok(!connection.sent.includes(COMMANDS.DELETE_FILE));
});

test("a replace needs the device's file list", async () => {
	const replies = { ...UPLOAD_OK };
	const { state, connection, fileManager } = setup({ replies });
	state.setFile(1, { serial: 1, cluster: 1000, name: "a.mp3" });
	await assert.rejects(
		upload(state, fileManager, { stepMs: 1000 }),
		/Couldn't read the device's file list to replace a.mp3/,
	);
	assert.ok(!connection.sent.includes(COMMANDS.DELETE_FILE));
});

test("a new file is put first in the play order the device had", async () => {
	let uploaded = false;
	const { state, connection, fileManager } = setup({
		replies: {
			...UPLOAD_OK,
			[COMMANDS.CONFIRM_FILE]: () => {
				uploaded = true;
				return UPLOAD_OK[COMMANDS.CONFIRM_FILE];
			},
			[COMMANDS.QUERY_FILE_ORDER]: () =>
				!uploaded
					? "BBD10200010002" // before: a, b
					: "BBD103000200030003", // after: b, new, new (the device's mistake)
			// The device's list gets new.mp3 with the upload
			[COMMANDS.QUERY_FILE_LIST]: () =>
				uploaded
					? [
							fileInfo({ serial: 1, total: 3, name: "a.mp3" }),
							fileInfo({ serial: 2, total: 3, name: "b.mp3" }),
							fileInfo({ serial: 3, total: 3, name: "new.mp3" }),
						]
					: [
							fileInfo({ serial: 1, total: 2, name: "a.mp3" }),
							fileInfo({ serial: 2, total: 2, name: "b.mp3" }),
						],
		},
	});
	state.setFile(1, { serial: 1, name: "a.mp3" });
	state.setFile(2, { serial: 2, name: "b.mp3" });

	await upload(state, fileManager, { name: "new.mp3" });

	// C9: enabled count, position, serial
	const c9 = connection.frames
		.filter((hex) => hex.startsWith(COMMANDS.SET_FILE_ORDER))
		.map((hex) => [
			parseInt(hex.slice(4, 6), 16),
			parseInt(hex.slice(6, 8), 16),
			parseInt(hex.slice(8, 12), 16),
		]);
	assert.deepEqual(c9, [
		[3, 1, 3],
		[3, 2, 1],
		[3, 3, 2],
	]);
});

test("chunk size: an override within 15-500, else MTU - 8 up to 500, else 250", () => {
	const { connection, fileManager } = setup();
	assert.equal(fileManager.uploader.getChunkSize(), 250, "MTU unknown");
	connection.getMtuSize = () => 247;
	assert.equal(fileManager.uploader.getChunkSize(), 239);
	connection.getMtuSize = () => 600;
	assert.equal(fileManager.uploader.getChunkSize(), 500);
	assert.equal(fileManager.uploader.getChunkSize(15), 15);
	assert.equal(fileManager.uploader.getChunkSize(500), 500);
	assert.equal(fileManager.uploader.getChunkSize(14), 500, "too small: auto");
	assert.equal(fileManager.uploader.getChunkSize(501), 500, "too large: auto");
});

test("chunk pause: an override within 10-1000 ms, else 100 ms", () => {
	const { fileManager } = setup();
	assert.equal(fileManager.uploader.getChunkDelay(), 100);
	assert.equal(fileManager.uploader.getChunkDelay(10), 10);
	assert.equal(fileManager.uploader.getChunkDelay(1000), 1000);
	assert.equal(fileManager.uploader.getChunkDelay(9), 100);
	assert.equal(fileManager.uploader.getChunkDelay(1001), 100);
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
