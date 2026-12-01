// The parser: file info (BBD0) in both firmware layouts, live status (BBE1)
// with and without the scene byte, device parameters (BBE0), capacity (BBD2)
// and the shared light block. Run with `npm test` (node:test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLights } from "../js/protocol-parser.js";
import { fileInfo, frame, liveStatus, setup } from "./helpers.js";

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

test("BBE0 keeps the PIN and the Wi-Fi password", () => {
	const { state, parser } = setup();
	const name = "536B656C6C79"; // "Skelly"
	parser.parse(
		frame(
			"BBE0",
			`010100000000${"31323334"}${"6162636465666768"}00${"00".repeat(7)}06${name}`,
		),
	);
	assert.equal(state.device.pinCode, "1234");
	assert.equal(state.device.wifiPassword, "abcdefgh");
});

test("BBD2: free KB u32, file count, one mode byte", () => {
	const { state, parser } = setup();
	// 1000 KB free, 5 files, mode 1, then padding the old code read as part of the mode
	parser.parse("BBD2000003E80501FFFFFF00");
	assert.equal(state.device.capacityKb, 1000);
	assert.equal(state.device.fileCount, 5);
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
