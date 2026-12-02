// Movement bits and the movement grids, for every device profile. Run with
// `npm test` (node:test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEVICE_PROFILES, DEVICE_TYPES } from "../js/constants.js";
import {
	bindMovementGrid,
	bitsFromParts,
	partsFromBits,
	selectedParts,
	showMovement,
} from "../js/movement.js";

const { SKELLY, SKELLY_12FT, LILY, SANTA } = DEVICE_TYPES;
const SKELLY_PROFILE = DEVICE_PROFILES[SKELLY];
const LILY_PROFILE = DEVICE_PROFILES[LILY];
const TALL_PROFILE = DEVICE_PROFILES[SKELLY_12FT];

test("bits to parts: 255 is all, other bits the parts in profile order", () => {
	assert.deepEqual(partsFromBits(SKELLY_PROFILE, 255), ["all"]);
	assert.deepEqual(partsFromBits(SKELLY_PROFILE, 0x05), ["head", "torso"]);
	assert.deepEqual(partsFromBits(SKELLY_PROFILE, 0), []);
	assert.deepEqual(partsFromBits(LILY_PROFILE, 0x30), ["head", "eyes"]);
	assert.deepEqual(partsFromBits(DEVICE_PROFILES[SANTA], 0x0a), [
		"head",
		"arm",
	]);
	// Bits the profile has no part for show nothing
	assert.deepEqual(partsFromBits(LILY_PROFILE, 0x04), []);
});

test("the 12ft Skelly has no All: 255 shows its head", () => {
	assert.deepEqual(partsFromBits(TALL_PROFILE, 255), ["head"]);
	assert.deepEqual(partsFromBits(TALL_PROFILE, 0x02), ["head"]);
	assert.deepEqual(partsFromBits(TALL_PROFILE, 0x01), []);
});

test("parts to bits: all is 255, other parts their bits together", () => {
	assert.equal(bitsFromParts(SKELLY_PROFILE, ["all"]), 255);
	assert.equal(bitsFromParts(SKELLY_PROFILE, ["all", "head"]), 255);
	assert.equal(bitsFromParts(SKELLY_PROFILE, ["head", "torso"]), 0x05);
	assert.equal(bitsFromParts(SKELLY_PROFILE, []), 0);
	assert.equal(bitsFromParts(LILY_PROFILE, ["wrist", "eyes"]), 0x21);
	assert.equal(bitsFromParts(TALL_PROFILE, ["head"]), 0x02);
	// Parts the profile doesn't have count for nothing
	assert.equal(bitsFromParts(TALL_PROFILE, ["torso"]), 0);
});

test("parts to bits and back give the same parts, for every profile", () => {
	for (const [type, profile] of Object.entries(DEVICE_PROFILES)) {
		for (const { part } of profile.movements) {
			assert.deepEqual(
				partsFromBits(profile, bitsFromParts(profile, [part])),
				[part],
				`${type} ${part}`,
			);
		}
	}
});

/** A movement grid stand-in: buttons with data-part, classList and clicks */
function fakeGrid(parts) {
	const buttons = parts.map((part) => {
		const classes = new Set();
		const listeners = [];
		return {
			dataset: { part },
			classList: {
				contains: (name) => classes.has(name),
				remove: (name) => classes.delete(name),
				toggle(name, on = !classes.has(name)) {
					if (on) classes.add(name);
					else classes.delete(name);
					return on;
				},
			},
			addEventListener: (_type, listener) => listeners.push(listener),
			click() {
				for (const listener of listeners) listener();
			},
		};
	});
	return {
		buttons,
		querySelectorAll(selector) {
			if (selector === "[data-part]") return buttons;
			if (selector === "[data-part].selected") {
				return buttons.filter((b) => b.classList.contains("selected"));
			}
			throw new Error(`Unexpected selector ${selector}`);
		},
		button: (part) => buttons.find((b) => b.dataset.part === part),
	};
}

test("a grid shows the bits as selected buttons", () => {
	const grid = fakeGrid(["all", "head", "arm", "torso"]);
	showMovement(grid, SKELLY_PROFILE, 0x03);
	assert.deepEqual(selectedParts(grid), ["head", "arm"]);
	showMovement(grid, SKELLY_PROFILE, 255);
	assert.deepEqual(selectedParts(grid), ["all"]);
	showMovement(grid, SKELLY_PROFILE, 0);
	assert.deepEqual(selectedParts(grid), []);

	// No All button: 255 selects the head
	const tall = fakeGrid(["head"]);
	showMovement(tall, TALL_PROFILE, 255);
	assert.deepEqual(selectedParts(tall), ["head"]);
});

test("All and the single parts exclude each other in a grid", () => {
	const grid = fakeGrid(["all", "head", "arm", "torso"]);
	const changes = [];
	bindMovementGrid(grid, (parts) => changes.push(parts));

	grid.button("head").click();
	grid.button("arm").click();
	grid.button("all").click(); // clears head and arm
	grid.button("torso").click(); // clears all
	grid.button("torso").click(); // off again
	grid.button("head").click();
	grid.button("all").click();
	grid.button("all").click(); // all off: nothing left

	assert.deepEqual(changes, [
		["head"],
		["head", "arm"],
		["all"],
		["torso"],
		[],
		["head"],
		["all"],
		[],
	]);
});
