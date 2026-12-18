// The files table re-renders when the device reports a new play order, so
// the Enabled checkboxes follow a BBD1 that arrives after the file list.
// Other device updates only refresh the order warning. Run with `npm test`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FileTable } from "../js/file-table.js";
import { StateManager } from "../js/state-manager.js";

function makeTable() {
	const state = new StateManager();
	const table = new FileTable({ state });
	const calls = { render: 0, warning: 0 };
	// No DOM in Node: count what the table would redraw
	table.initializeListControls = () => {};
	table.initializeTableHandlers = () => {};
	table.initializeDragAndDrop = () => {};
	table.render = () => {
		calls.render++;
		table.lastOrderKey = table.orderKey();
	};
	table.renderOrderWarning = () => {
		calls.warning++;
	};
	table.initialize();
	return { state, table, calls };
}

test("a new play order re-renders the table", () => {
	const { state, calls } = makeTable();
	state.updateDevice({ order: [9, 8, 5], orderLength: 3 });
	assert.equal(calls.render, 1);
	state.updateDevice({ order: [9, 8, 7], orderLength: 3 });
	assert.equal(calls.render, 2);
});

test("a new order length alone re-renders the table", () => {
	const { state, calls } = makeTable();
	state.updateDevice({ order: [1, 2], orderLength: 2 });
	state.updateDevice({ orderLength: 12 });
	assert.equal(calls.render, 2);
});

test("other device updates only refresh the warning", () => {
	const { state, calls } = makeTable();
	state.updateDevice({ order: [3, 2, 1], orderLength: 3 });
	assert.equal(calls.render, 1);
	state.updateDevice({ capacityKb: 1000, settingsRecords: 9 });
	state.updateDevice({ order: [3, 2, 1], orderLength: 3 });
	assert.equal(calls.render, 1);
	assert.equal(calls.warning, 2);
});
