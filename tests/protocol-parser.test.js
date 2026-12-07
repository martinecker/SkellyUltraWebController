// The parser: file info (BBD0) in both firmware layouts, live status (BBE1)
// with and without the scene byte, device parameters (BBE0), volume, names,
// version, playback, play order, capacity and the shared light block. Run
// with `npm test` (node:test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolParser, parseLights } from "../js/protocol-parser.js";
import { asciiHex, fileInfo, frame, liveStatus, setup } from "./helpers.js";

const LIGHT = "03C8102030010A"; // pulsing, 200, rgb 10/20/30, cycle on, speed 10
const LIGHT_OBJECT = {
	effectMode: 3,
	brightness: 200,
	r: 0x10,
	g: 0x20,
	b: 0x30,
	colorCycle: 1,
	effectSpeed: 10,
};

// Serial 2 of 3, cluster 1002, action 0x06, eye icon 5, position 7
const FILE = {
	serial: 2,
	total: 3,
	cluster: 1002,
	action: 6,
	lights: LIGHT.repeat(6),
	eyeIcon: 5,
	position: 7,
};

test("BBD0 with the scene byte (marker at byte 58)", () => {
	const { state, parser } = setup();
	parser.parse(fileInfo({ ...FILE, scene: 2, name: "song.mp3" }));
	const file = state.getFile(2);
	assert.equal(file.cluster, 1002);
	assert.equal(file.totalFiles, 3);
	assert.equal(file.action, 6);
	assert.equal(file.lights.length, 6);
	assert.deepEqual(file.lights[5], LIGHT_OBJECT);
	assert.equal(file.eyeIcon, 5);
	assert.equal(file.scene, 2);
	assert.equal(file.dbPos, 7);
	assert.equal(file.name, "song.mp3");
});

test("BBD0 without the scene byte (v66, marker at byte 57)", () => {
	const { state, parser } = setup();
	parser.parse(fileInfo({ ...FILE, scene: null, name: "old.mp3" }));
	const file = state.getFile(2);
	assert.equal(file.eyeIcon, 5);
	assert.equal(file.scene, null);
	assert.equal(file.dbPos, 7);
	assert.equal(file.name, "old.mp3");
});

test("BBE1 with the scene byte", () => {
	const { state, parser } = setup();
	parser.parse(
		liveStatus({ action: 6, lights: LIGHT.repeat(6), eyeIcon: 4, scene: 1 }),
	);
	assert.equal(state.live.action, 6);
	assert.equal(state.live.eyeIcon, 4);
	assert.equal(state.live.scene, 1);
	assert.deepEqual(state.live.lights[0], LIGHT_OBJECT);
});

test("BBE1 without the scene byte", () => {
	const { state, parser } = setup();
	parser.parse(
		liveStatus({ action: 6, lights: LIGHT.repeat(6), eyeIcon: 4, scene: null }),
	);
	assert.equal(state.live.eyeIcon, 4);
	assert.equal(state.live.scene, null);
	assert.equal(state.live.lights.length, 6);
});

// BBE0: 6 channel bytes, PIN (4 ASCII), Wi-Fi password (8 ASCII), show
// mode, 7 unknown bytes, name length, name
const deviceParams = ({ showMode = 0, name = "Skelly" } = {}) =>
	frame(
		"BBE0",
		`010100000203${asciiHex("1234")}${asciiHex("abcdefgh")}` +
			`${showMode.toString(16).padStart(2, "0")}${"00".repeat(7)}` +
			`${name.length.toString(16).padStart(2, "0")}${asciiHex(name)}`,
	);

test("BBE0 keeps the PIN and the Wi-Fi password", () => {
	const { state, parser } = setup();
	parser.parse(deviceParams());
	assert.equal(state.device.pinCode, "1234");
	assert.equal(state.device.wifiPassword, "abcdefgh");
});

test("BBE0 channels and show mode", () => {
	const { state, parser } = setup();
	parser.parse(deviceParams({ showMode: 2 }));
	assert.deepEqual(state.device.channels, [1, 1, 0, 0, 2, 3]);
	assert.equal(state.device.showMode, 2);
});

test("BBE5 volume, BBE6 live (classic) name, BBEE version", () => {
	const { state, parser } = setup();
	parser.parse(frame("BBE5", "50"));
	assert.equal(state.device.volume, 80);
	const liveName = "Skelly(Live)";
	parser.parse(
		frame(
			"BBE6",
			liveName.length.toString(16).padStart(2, "0") + asciiHex(liveName),
		),
	);
	assert.equal(state.device.liveName, liveName);
	parser.parse(frame("BBEE", "44"));
	assert.equal(state.device.version, "v68");
});

test("BBC6 tells the playback callback serial, playing and duration", () => {
	const { state, fileManager } = setup();
	const calls = [];
	const parser = new ProtocolParser(state, fileManager, () => {}, {
		onPlayPause: (...args) => calls.push(args),
	});
	parser.parse(frame("BBC6", "0003010078")); // serial 3, playing, 120 s
	parser.parse(frame("BBC6", "0003000000"));
	assert.deepEqual(calls, [
		[3, true, 120],
		[3, false, 0],
	]);
});

test("keepalives (FEDC) are logged only when asked", () => {
	const { state, fileManager, parser, logs } = setup();
	parser.parse("FEDC00EF");
	assert.deepEqual(logs, []);

	const logged = [];
	const asked = new ProtocolParser(
		state,
		fileManager,
		(line) => logged.push(line),
		{ logKeepAlive: () => true },
	);
	asked.parse("FEDC00EF");
	assert.deepEqual(logged, ["Keepalive (FEDC)"]);
});

test("a notification with an unknown tag changes nothing", () => {
	const { state, parser, logs } = setup();
	const before = JSON.stringify(state.device);
	parser.parse("BBCC112233445566");
	parser.parse("");
	assert.equal(JSON.stringify(state.device), before);
	assert.deepEqual(logs, []);
});

test("BBD1 reads no more serials than it carries", () => {
	const { state, parser } = setup();
	parser.parse("BBD1030002000100"); // says 3, carries 2 (and a CRC byte)
	assert.deepEqual(state.device.order, [2, 1]);
	parser.parse("BBD100");
	assert.deepEqual(state.device.order, []);
});

test("BBD0 with another total during a refresh starts the count over", async () => {
	const { state, fileManager, parser } = setup();
	await fileManager.refreshFileList();
	parser.parse(fileInfo({ serial: 1, total: 2, name: "stale.mp3" }));
	assert.equal(state.files.expected, 2);

	// The files changed: now 1 file in all
	parser.parse(fileInfo({ serial: 1, total: 1, name: "new.mp3" }));
	assert.equal(state.files.expected, 1);
	assert.deepEqual(
		[...state.files.items.values()].map((file) => file.name),
		["new.mp3"],
	);
	assert.equal(state.isFileListComplete(), true);
	fileManager.endFetch();
});

test("BBD2: free KB u32, settings records, one mode byte", () => {
	const { state, parser } = setup();
	// 1000 KB free, 5 records, mode 1, then padding the old code read as part of the mode
	parser.parse("BBD2000003E80501FFFFFF00");
	assert.equal(state.device.capacityKb, 1000);
	assert.equal(state.device.settingsRecords, 5);
});

test("light blocks: 6 channels of mode, brightness, rgb, cycle, speed", () => {
	const lights = parseLights(`01FF102030000A${"02803040500105".repeat(5)}`);
	assert.equal(lights.length, 6);
	assert.deepEqual(lights[0], {
		effectMode: 1,
		brightness: 255,
		r: 0x10,
		g: 0x20,
		b: 0x30,
		colorCycle: 0,
		effectSpeed: 10,
	});
	assert.deepEqual(lights[5], {
		effectMode: 2,
		brightness: 128,
		r: 0x30,
		g: 0x40,
		b: 0x50,
		colorCycle: 1,
		effectSpeed: 5,
	});
});

test("light blocks: a cut-off channel is skipped", () => {
	assert.equal(parseLights("01FF102030000A01FF").length, 1);
});
