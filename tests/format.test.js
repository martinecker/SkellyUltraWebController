// Formatting (C8): the Format button and a raw AAC8 both ask first, and a
// done format reads the file list again. Runs on a minimal stand-in DOM.
// Run with `npm test`.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { COMMANDS } from "../js/constants.js";
import { DevicePanel } from "../js/device-panel.js";
import { handleModalKey, resetModals } from "../js/modal-stack.js";
import { settle, setup } from "./helpers.js";

// --- A stand-in DOM: every selector finds an element, made on first use;
// listeners are kept so tests can click ---

function fakeElement() {
	const classes = new Set();
	const listeners = new Map();
	return {
		value: "",
		textContent: "",
		style: {},
		classList: {
			add: (c) => classes.add(c),
			remove: (c) => classes.delete(c),
			contains: (c) => classes.has(c),
		},
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		setAttribute() {},
		listenerCount: (type) => listeners.get(type)?.size ?? 0,
		click() {
			return Promise.all([...(listeners.get("click") ?? [])].map((fn) => fn()));
		},
	};
}

let elements;
beforeEach(() => {
	elements = new Map();
	globalThis.document = {
		querySelector(selector) {
			if (!elements.has(selector)) elements.set(selector, fakeElement());
			return elements.get(selector);
		},
		querySelectorAll: () => [],
		addEventListener() {},
	};
});
afterEach(resetModals);

const $ = (selector) => document.querySelector(selector);

function panelSetup() {
	const env = setup();
	const panel = new DevicePanel({
		connection: env.connection,
		state: env.state,
		log: (message) => env.logs.push(message),
	});
	panel.initialize();
	// Like the page: the dialog starts hidden
	$("#formatModal").classList.add("hidden");
	return { ...env, panel };
}

const formats = (connection) =>
	connection.frames.filter((hex) => hex.startsWith(COMMANDS.FORMAT_DEVICE));

const dialogOpen = () => !$("#formatModal").classList.contains("hidden");

test("Format asks first and sends nothing when cancelled", async () => {
	const { connection, logs } = panelSetup();
	const clicked = $("#btnFormat").click();
	await settle();
	assert.ok(dialogOpen());
	await $("#formatCancel").click();
	await clicked;
	assert.equal(dialogOpen(), false);
	assert.deepEqual(formats(connection), []);
	assert.ok(logs.includes("Format cancelled"));
	// The dialog's buttons don't keep old listeners
	assert.equal($("#formatConfirm").listenerCount("click"), 0);
});

test("Format sends C8 once confirmed", async () => {
	const { connection } = panelSetup();
	const clicked = $("#btnFormat").click();
	await settle();
	await $("#formatConfirm").click();
	await clicked;
	assert.equal(dialogOpen(), false);
	assert.equal(formats(connection).length, 1);
	assert.ok(formats(connection)[0].startsWith(`${COMMANDS.FORMAT_DEVICE}00`));
});

test("Escape cancels the format", async () => {
	const { connection } = panelSetup();
	const clicked = $("#btnFormat").click();
	await settle();
	handleModalKey({ key: "Escape", preventDefault() {} });
	await clicked;
	assert.equal(dialogOpen(), false);
	assert.deepEqual(formats(connection), []);
});

test("a raw AAC8 asks first too, and sends its payload", async () => {
	const { connection } = panelSetup();
	$("#tag").value = "AAC8";
	$("#payload").value = "00";
	const clicked = $("#btnSendRaw").click();
	await settle();
	assert.ok(dialogOpen());
	assert.deepEqual(formats(connection), []);
	await $("#formatConfirm").click();
	await clicked;
	assert.equal(formats(connection).length, 1);
});

test("other raw commands go out without asking", async () => {
	const { connection } = panelSetup();
	$("#tag").value = "AAE0";
	await $("#btnSendRaw").click();
	assert.equal(dialogOpen(), false);
	assert.ok(connection.sent.includes("AAE0"));
});

test("a second format click while asking doesn't send twice", async () => {
	const { connection, logs } = panelSetup();
	const first = $("#btnFormat").click();
	await settle();
	const second = $("#btnFormat").click();
	await settle();
	await $("#formatConfirm").click();
	await Promise.all([first, second]);
	assert.equal(formats(connection).length, 1);
	assert.ok(!logs.includes("Format cancelled"));
});

test("a done format reads the file list again and says how to leave show mode", async () => {
	const { connection, parser, logs } = panelSetup();
	parser.parse("BBC800");
	await settle();
	assert.ok(connection.sent.includes(COMMANDS.QUERY_FILE_LIST));
	assert.ok(logs.some((line) => line.includes("show mode")));
});

test("a failed format doesn't read the list", async () => {
	const { connection, parser } = panelSetup();
	parser.parse("BBC801");
	await settle();
	assert.ok(!connection.sent.includes(COMMANDS.QUERY_FILE_LIST));
});

test("Format is refused while a transfer runs", async () => {
	const { state, connection, logs } = panelSetup();
	state.startTransfer();
	await $("#btnFormat").click();
	assert.equal(dialogOpen(), false);
	assert.deepEqual(formats(connection), []);
	assert.ok(logs.some((line) => line.includes("transfer is running")));
});

test("a transfer started while asking stops the format", async () => {
	const { state, connection } = panelSetup();
	const clicked = $("#btnFormat").click();
	await settle();
	state.startTransfer();
	await $("#formatConfirm").click();
	await clicked;
	assert.deepEqual(formats(connection), []);
});

test("a disconnect while asking stops the format", async () => {
	const { connection } = panelSetup();
	const clicked = $("#btnFormat").click();
	await settle();
	connection.isConnected = () => false;
	await $("#formatConfirm").click();
	await clicked;
	assert.deepEqual(formats(connection), []);
});

test("a done format reads show mode and the name again", async () => {
	const { connection, parser } = panelSetup();
	parser.parse("BBC800");
	await settle();
	assert.ok(connection.sent.includes(COMMANDS.QUERY_DEVICE_PARAMS));
	assert.ok(connection.sent.includes(COMMANDS.QUERY_LIVE_NAME));
});

test("a done format during a transfer leaves the file list alone", async () => {
	const { state, connection, parser } = panelSetup();
	state.startTransfer();
	parser.parse("BBC800");
	await settle();
	assert.ok(!connection.sent.includes(COMMANDS.QUERY_FILE_LIST));
});
