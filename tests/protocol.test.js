// protocol.js: hex helpers, speed scale, colors, escapeHtml, number boxes.
// Run with `npm test` (node:test).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildCommand,
	buildFilenamePayload,
	byteHex,
	bytesToHex,
	chunkToHex,
	deviceSpeedToUI,
	escapeHtml,
	intToHex,
	MAX_UI_EFFECT_SPEED,
	parseNumberInput,
	rgbToHex,
	uiSpeedToDevice,
	utf16leHex,
} from "../js/protocol.js";

test("intToHex pads and keeps the low bytes", () => {
	assert.equal(intToHex(5, 1), "05");
	assert.equal(intToHex(0x1234, 2), "1234");
	assert.equal(intToHex(1234, 4), "000004D2");
});

test("byteHex refuses what isn't a byte", () => {
	assert.equal(byteHex(255, "x"), "FF");
	assert.throws(() => byteHex(256, "Red"), /Red must be 0-255, got 256/);
	assert.throws(() => byteHex(-1, "Red"), RangeError);
	assert.throws(() => byteHex(1.5, "Red"), RangeError);
});

test("utf16leHex: little-endian code units, surrogate pairs included", () => {
	assert.equal(utf16leHex("Ab"), "41006200");
	assert.equal(utf16leHex("Ü"), "DC00");
	assert.equal(utf16leHex("😀"), "3DD800DE");
	assert.equal(utf16leHex(""), "");
});

test("chunkToHex stops at the end of the data", () => {
	const bytes = Uint8Array.of(1, 2, 0xab, 0xcd);
	assert.equal(chunkToHex(bytes, 1, 2), "02AB");
	assert.equal(chunkToHex(bytes, 2, 10), "ABCD");
});

test("the UI speed runs 0-10 like the official app", () => {
	assert.equal(uiSpeedToDevice(0), 10); // slowest
	assert.equal(uiSpeedToDevice(10), 0); // fastest
	assert.equal(uiSpeedToDevice(7), 3);
	assert.equal(uiSpeedToDevice(254), 0); // clamped
	assert.equal(uiSpeedToDevice(-1), 10);
});

test("device speeds map back to the UI scale", () => {
	assert.equal(deviceSpeedToUI(0), 10);
	assert.equal(deviceSpeedToUI(255), 10); // also fastest
	assert.equal(deviceSpeedToUI(10), 0);
	assert.equal(deviceSpeedToUI(3), 7);
	// Slower than the app's slowest (older files): shown as the slowest
	assert.equal(deviceSpeedToUI(11), 0);
	assert.equal(deviceSpeedToUI(200), 0);
	for (let ui = 0; ui <= MAX_UI_EFFECT_SPEED; ui++) {
		assert.equal(deviceSpeedToUI(uiSpeedToDevice(ui)), ui);
	}
});

test("rgbToHex gives a color input value", () => {
	assert.equal(rgbToHex(255, 16, 1), "#ff1001");
	assert.equal(rgbToHex(0, 0, 0), "#000000");
});

test("escapeHtml escapes both quote kinds", () => {
	assert.equal(
		escapeHtml(`<a href="x" title='y'>&</a>`),
		"&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
	);
});

test("an empty or non-numeric number box gives no value", () => {
	for (const text of ["", "  ", "abc", "-", undefined, null]) {
		assert.equal(parseNumberInput(text, 0, 100), null, String(text));
	}
});

test("number box values are whole numbers within range", () => {
	assert.equal(parseNumberInput("0", 0, 100), 0);
	assert.equal(parseNumberInput("42", 0, 100), 42);
	assert.equal(parseNumberInput("42.6", 0, 100), 43);
	assert.equal(parseNumberInput("250", 0, 100), 100);
	assert.equal(parseNumberInput("-5", 0, 100), 0);
});

test("commands pad their payload to 8 bytes unless told otherwise", () => {
	assert.equal(bytesToHex(buildCommand("AAE0")), "AAE0000000000000000073");
	assert.equal(
		bytesToHex(buildCommand("AAC1", "0001FF")),
		"AAC10001FF0000000000D1",
	);
	assert.equal(bytesToHex(buildCommand("AAC1", "0001FF", 0)), "AAC10001FFC9");
});

test("file name payload: marker and UTF-16LE name, with or without length", () => {
	assert.equal(buildFilenamePayload("ab.mp3"), "5C55610062002E006D0070003300");
	assert.equal(
		buildFilenamePayload("ab.mp3", { withLength: true }),
		"0E5C55610062002E006D0070003300",
	);
	assert.equal(buildFilenamePayload("  "), "00");
});
