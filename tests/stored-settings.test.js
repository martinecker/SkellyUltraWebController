// Settings kept in localStorage: flags, numbers and the controls that show
// and store them. Run with `npm test`.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
	bindStoredCheckbox,
	bindStoredSelect,
	bindStoredSlider,
	readStoredFlag,
	readStoredInt,
} from "../js/stored-settings.js";

let storage;
beforeEach(() => {
	storage = new Map();
	globalThis.localStorage = {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => storage.set(key, String(value)),
	};
});

/** A control stand-in: value, checked and the listeners of one event */
function fakeControl(event) {
	const listeners = [];
	return {
		value: "",
		checked: false,
		addEventListener(type, listener) {
			assert.equal(type, event);
			listeners.push(listener);
		},
		fire() {
			for (const listener of listeners) listener();
		},
	};
}

test("flags read as 1 / 0 and as the older true / false", () => {
	storage.set("a", "1");
	storage.set("b", "true");
	storage.set("c", "0");
	storage.set("d", "false");
	storage.set("e", "yes");
	assert.equal(readStoredFlag("a"), true);
	assert.equal(readStoredFlag("b"), true);
	assert.equal(readStoredFlag("c", true), false);
	assert.equal(readStoredFlag("d", true), false);
	// Nothing or something else stored: the fallback
	assert.equal(readStoredFlag("e"), false);
	assert.equal(readStoredFlag("e", true), true);
	assert.equal(readStoredFlag("missing", true), true);
});

test("a stored number counts only in range", () => {
	storage.set("n", "120");
	assert.equal(readStoredInt("n", 10, 1000), 120);
	assert.equal(readStoredInt("n", 10, 100), null);
	assert.equal(readStoredInt("n", 200, 1000), null);
	storage.set("n", "abc");
	assert.equal(readStoredInt("n", 0, 1000), null);
	assert.equal(readStoredInt("missing", 0, 1000), null);
});

test("a checkbox shows the stored flag and stores changes as 1 / 0", () => {
	storage.set("flag", "true"); // written by an older page
	const checkbox = fakeControl("change");
	const changes = [];
	bindStoredCheckbox(checkbox, "flag", { onChange: (on) => changes.push(on) });
	assert.equal(checkbox.checked, true);
	assert.deepEqual(changes, []); // Not called for the restored value

	checkbox.checked = false;
	checkbox.fire();
	assert.equal(storage.get("flag"), "0");
	checkbox.checked = true;
	checkbox.fire();
	assert.equal(storage.get("flag"), "1");
	assert.deepEqual(changes, [false, true]);

	// Nothing stored: the fallback
	const other = fakeControl("change");
	bindStoredCheckbox(other, "unset", { fallback: true });
	assert.equal(other.checked, true);
	assert.equal(storage.has("unset"), false);

	bindStoredCheckbox(null, "flag"); // A missing control is skipped
});

test("a select shows the stored value and stores changes", () => {
	const select = fakeControl("change");
	select.value = "local";
	bindStoredSelect(select, "source");
	assert.equal(select.value, "local"); // Nothing stored: left as it is

	storage.set("source", "elevenlabs");
	const restored = fakeControl("change");
	const changes = [];
	bindStoredSelect(restored, "source", (value) => changes.push(value));
	assert.equal(restored.value, "elevenlabs");
	restored.value = "local";
	restored.fire();
	assert.equal(storage.get("source"), "local");
	assert.deepEqual(changes, ["local"]);
});

test("a slider shows a value and stores it while dragged", () => {
	const slider = fakeControl("input");
	const label = { textContent: "" };
	const show = bindStoredSlider(slider, label, "size", 120);
	assert.equal(slider.value, 120);
	assert.equal(label.textContent, 120);
	assert.equal(storage.has("size"), false);

	slider.value = "200";
	slider.fire();
	assert.equal(label.textContent, "200");
	assert.equal(storage.get("size"), "200");

	// Showing another value doesn't store it
	show(80);
	assert.equal(label.textContent, 80);
	assert.equal(storage.get("size"), "200");
});
