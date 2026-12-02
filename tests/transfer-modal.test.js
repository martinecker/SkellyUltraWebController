// Transfer dialog: what happens around an upload (conversion, replace,
// ElevenLabs voices, chunk size). Runs on a minimal stand-in DOM. Run with
// `npm test`.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { STORAGE_KEYS } from "../js/constants.js";
import { StateManager } from "../js/state-manager.js";
import { TransferModalManager } from "../js/transfer-modal.js";

// --- A stand-in DOM: every selector finds an element, made on first use ---

function fakeElement() {
	const classes = new Set();
	const element = {
		value: "",
		checked: false,
		disabled: false,
		textContent: "",
		style: {},
		children: [],
		classList: {
			add: (c) => classes.add(c),
			remove: (c) => classes.delete(c),
			contains: (c) => classes.has(c),
			toggle: (c, on = !classes.has(c)) => {
				if (on) classes.add(c);
				else classes.delete(c);
				return on;
			},
		},
		addEventListener() {},
		removeEventListener() {},
		setAttribute() {},
		appendChild(child) {
			element.children.push(child);
		},
		querySelector(selector) {
			const value = /value="(.*)"/.exec(selector)?.[1];
			return element.children.find((c) => c.value === value) ?? null;
		},
		querySelectorAll: () => [],
	};
	// Setting innerHTML (to a placeholder) replaces the options
	Object.defineProperty(element, "innerHTML", {
		set() {
			element.children = [];
		},
		get: () => "",
	});
	return element;
}

let elements;
beforeEach(() => {
	elements = new Map();
	const storage = new Map();
	globalThis.document = {
		querySelector(selector) {
			if (!elements.has(selector)) elements.set(selector, fakeElement());
			return elements.get(selector);
		},
		querySelectorAll: () => [],
		createElement: () => fakeElement(),
		addEventListener() {},
	};
	globalThis.localStorage = {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: (key) => storage.delete(key),
	};
	globalThis.CSS = { escape: (s) => s };
});

const $ = (selector) => document.querySelector(selector);

function setup({
	convert = async () => ({ u8: Uint8Array.of(9), name: "x.mp3" }),
} = {}) {
	const state = new StateManager();
	const logs = [];
	const uploads = [];
	const fileManager = {
		autoChunkSize: () => 250,
		async sendFile(bytes, name) {
			uploads.push({ bytes, name });
		},
	};
	const connection = { isConnected: () => true };
	const modal = new TransferModalManager(
		connection,
		state,
		fileManager,
		{ convertToDeviceMp3: convert },
		(message) => logs.push(message),
	);
	// A picked local file
	modal.picked = { file: { name: "scream.wav" }, bytes: Uint8Array.of(1, 2) };
	return { modal, fileManager, logs, uploads };
}

test("a failed conversion uploads nothing", async () => {
	const { modal, logs, uploads } = setup({
		convert: async () => {
			throw new Error("decode failed");
		},
	});
	$("#sourceSelect").value = "local";
	$("#chkConvert").checked = true;
	assert.equal(await modal.handleFileSend(), false);
	assert.deepEqual(uploads, []);
	assert.ok(logs.some((m) => m.includes("Convert error: decode failed")));
});

test("with Convert off the file goes as it is", async () => {
	const { modal, uploads } = setup();
	$("#sourceSelect").value = "local";
	$("#fileName").value = "scream.wav";
	assert.equal(await modal.handleFileSend(), true);
	assert.equal(uploads[0].name, "scream.wav");
	assert.deepEqual([...uploads[0].bytes], [1, 2]);
});

test("a reopened dialog forgets the last pick: Send uploads nothing", async () => {
	const { modal, logs, uploads } = setup();
	modal.open("add");
	$("#sourceSelect").value = "local";
	assert.equal(await modal.handleFileSend(), false);
	assert.deepEqual(uploads, []);
	assert.ok(logs.some((line) => line.includes("Pick a file first")));
});

test("replacing a non-.mp3 file with Convert on is refused", async () => {
	const { modal, logs, uploads } = setup();
	modal._mode = "replace";
	modal._lockedFilename = "scream.wav";
	$("#sourceSelect").value = "local";
	$("#chkConvert").checked = true;
	assert.equal(await modal.handleFileSend(), false);
	assert.deepEqual(uploads, []);
	assert.ok(logs.some((m) => m.includes("Can't convert when replacing")));
});

test("replacing an .mp3 file with Convert on converts", async () => {
	const { modal, uploads } = setup();
	modal._mode = "replace";
	modal._lockedFilename = "scream.mp3";
	$("#sourceSelect").value = "local";
	$("#chkConvert").checked = true;
	assert.equal(await modal.handleFileSend(), true);
	assert.equal(uploads[0].name, "scream.mp3");
	assert.deepEqual([...uploads[0].bytes], [9]);
});

test("the chunk size slider is filled with the automatic chunk size", () => {
	setup();
	assert.equal($("#chunkSizeSlider").value, 250);
});

test("only the latest voice list fills the voice picker", async () => {
	const { modal } = setup();
	const replies = [];
	modal.elevenLabs.fetchVoices = () =>
		new Promise((resolve) => replies.push(resolve));
	localStorage.setItem(STORAGE_KEYS.ELEVENLABS_VOICE, "v2");

	$("#elApiKey").value = "old-key";
	const first = modal.fetchElevenLabsVoices();
	$("#elApiKey").value = "new-key";
	const second = modal.fetchElevenLabsVoices();

	// The new key's list arrives first, the old key's after it
	replies[1]([{ id: "v2", name: "New voice" }]);
	await second;
	replies[0]([{ id: "v1", name: "Old voice" }]);
	await first;

	const voices = $("#elVoice").children.map((o) => o.value);
	assert.deepEqual(voices, ["v2"]);
	assert.equal($("#elVoice").value, "v2");
});
