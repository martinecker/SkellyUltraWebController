/**
 * Files table: rendering, play/stop, enable checkboxes, drag and drop
 * reordering (desktop and touch) and the play countdown
 */

import {
	COMMANDS,
	displayedLights,
	eyeIconLabel,
	getEyeIconPath,
	LOG_CLASSES,
	MAX_PLAY_ORDER_LENGTH,
	movementIconPath,
} from "./constants.js";
import { $, trySend } from "./dom.js";
import { partsFromBits } from "./movement.js";
import { buildCommand, escapeHtml, intToHex } from "./protocol.js";

/**
 * A file's light in the files table: its color as a dot, or the cycle icon
 * @param {Object} light - Parsed light (r, g, b, colorCycle)
 * @returns {string} HTML
 */
function lightSwatchHtml(light) {
	if (light.colorCycle) {
		return '<img class="cycle-icon" src="images/icon_light_cycle_no.png" alt="Cycle" title="Color cycle enabled" />';
	}
	const { r, g, b } = light;
	return `<div class="light-swatch" style="background-color:rgb(${r}, ${g}, ${b})" title="RGB(${r},${g},${b})"></div>`;
}

/**
 * Mark where a dragged row would go: a line above or below the target row
 * @param {Element[]} rows - The draggable rows, in table order
 * @param {Element|null} draggedRow
 * @param {Element|null} targetRow - null: no marker
 */
function showDropMarker(rows, draggedRow, targetRow) {
	const after = targetRow && rows.indexOf(draggedRow) < rows.indexOf(targetRow);
	for (const row of rows) {
		row.classList.toggle("drop-after", row === targetRow && after);
		row.classList.toggle("drop-before", row === targetRow && !after);
	}
}

/**
 * The play order with a file enabled (added at the end) or disabled
 * (removed), leaving the other files where they are
 * @param {number[]} order - Enabled file serials, first to last
 * @param {number} serial - The file to change
 * @param {boolean} enabled - Whether it is to play
 * @returns {number[]|null} The new order; null if no file would be left
 *   enabled (the device needs at least one)
 */
export function setFileEnabled(order, serial, enabled) {
	const others = order.filter((s) => s !== serial);
	const changed = enabled ? [...others, serial] : others;
	return changed.length > 0 ? changed : null;
}

/**
 * Whether a file can't be enabled because the play order is full: the
 * device holds MAX_PLAY_ORDER_LENGTH files, more overwrite its live settings
 * @param {number[]} order - Enabled file serials, first to last
 * @param {number} serial - The file to enable
 * @returns {boolean}
 */
export function playOrderFull(order, serial) {
	return !order.includes(serial) && order.length >= MAX_PLAY_ORDER_LENGTH;
}

/**
 * The play order with one file moved onto another's place: after it when
 * moved down, before it when moved up (as a row dropped on another row)
 * @param {number[]} order - Enabled file serials, first to last
 * @param {number} serial - The file moved
 * @param {number} targetSerial - The file it was dropped on
 * @returns {number[]} The new order (unchanged if either isn't in it)
 */
export function moveFile(order, serial, targetSerial) {
	const from = order.indexOf(serial);
	const to = order.indexOf(targetSerial);
	if (from < 0 || to < 0 || from === to) return order;
	const moved = order.filter((s) => s !== serial);
	const at = moved.indexOf(targetSerial) + (from < to ? 1 : 0);
	moved.splice(at, 0, serial);
	return moved;
}

/**
 * The Stop button's text with the time left, e.g. "⏹ Stop (1:05)"
 * @param {number} seconds - Seconds left
 */
function stopButtonLabel(seconds) {
	const mins = Math.floor(seconds / 60);
	const secs = seconds % 60;
	return `⏹ Stop (${mins}:${secs.toString().padStart(2, "0")})`;
}

export class FileTable {
	/**
	 * @param {Object} options
	 * @param {ConnectionManager} options.connection
	 * @param {StateManager} options.state
	 * @param {FileManager} options.fileManager
	 * @param {Function} options.log - log(message, className)
	 * @param {Function} options.openEdit - Open the edit dialog for a file
	 * @param {Function} options.openAdd - Open the add file dialog
	 */
	constructor({ connection, state, fileManager, log, openEdit, openAdd }) {
		this.connection = connection;
		this.state = state;
		this.fileManager = fileManager;
		this.log = log;
		this.openEdit = openEdit;
		this.openAdd = openAdd;
		// The file the device reports playing, for the Stop button countdown
		this.playState = {
			serial: null,
			playing: false,
			duration: 0,
			startTime: null,
			timerInterval: null,
		};
		// The play order the table last showed (see orderKey)
		this.lastOrderKey = null;
	}

	/**
	 * Wire the file list buttons, table and drag and drop (call once)
	 */
	initialize() {
		this.initializeListControls();
		this.initializeTableHandlers();
		this.initializeDragAndDrop();
		// The device reports its play order (and its length) as device state.
		// A new order changes the checkboxes and row order, so it re-renders the
		// table; other device updates (capacity, volume, ...) only the warning.
		this.state.subscribe("device", () => {
			const key = this.orderKey();
			if (key === this.lastOrderKey) {
				this.renderOrderWarning();
				return;
			}
			this.lastOrderKey = key;
			this.render();
		});
	}

	/**
	 * What the table shows of the device's play order, to spot a change
	 * @returns {string}
	 */
	orderKey() {
		const { order, orderLength } = this.state.device;
		return `${(order ?? []).join(",")}|${orderLength ?? ""}`;
	}

	/**
	 * Initialize file list refresh and filter controls
	 */
	initializeListControls() {
		$("#btnRefreshFiles")?.addEventListener("click", () => {
			this.fileManager.refreshFileList();
		});

		$("#filesFilter")?.addEventListener("input", () => {
			this.render();
		});

		$("#btnAddFile")?.addEventListener("click", () => {
			this.openAdd();
		});

		$("#btnFixOrder")?.addEventListener("click", async (e) => {
			const button = e.currentTarget;
			button.disabled = true;
			try {
				await trySend(this.log, "Fix play order", () =>
					this.fileManager.fixPlayOrder(),
				);
			} finally {
				button.disabled = false;
				this.render();
			}
		});
	}

	/**
	 * The device reports a longer play order than it holds: only "Fix play
	 * order" may change it, which also sends the live settings again
	 * @returns {boolean}
	 */
	orderTooLong() {
		return (this.state.device.orderLength ?? 0) > MAX_PLAY_ORDER_LENGTH;
	}

	/**
	 * Show the warning with the fix button while the play order is too long,
	 * or the live settings it overwrote weren't sent again yet
	 */
	renderOrderWarning() {
		const box = $("#orderTooLong");
		if (!box) return;
		const length = this.state.device.orderLength ?? 0;
		const tooLong = this.orderTooLong();
		box.classList.toggle(
			"hidden",
			!tooLong && !this.state.device.orderRepairNeeded,
		);
		const text = $("#orderTooLongText");
		if (text) {
			text.textContent = tooLong
				? `This Skelly has ${length} files in its play order, but it holds at most ${MAX_PLAY_ORDER_LENGTH}. The extra entries overwrite its live settings, so its lights, movement and MODE button can stop working after a restart.`
				: "This Skelly's play order was longer than it holds, which overwrote its live settings, and they haven't been sent again yet.";
		}
		const count = $("#enabledCount");
		if (count) {
			const enabled =
				this.state.device.orderLength ?? (this.state.device.order ?? []).length;
			count.textContent = `${enabled}/${MAX_PLAY_ORDER_LENGTH}`;
		}
	}

	/**
	 * Initialize file table button and checkbox handlers
	 */
	initializeTableHandlers() {
		// Files table button handler (Play and Edit)
		$("#filesTable")?.addEventListener("click", (e) => {
			const btn = e.target.closest("button[data-action]");
			if (!btn) return;

			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			const serial = parseInt(btn.dataset.serial, 10);
			const item = this.state.files.items.get(serial);
			if (!item) return;

			if (btn.dataset.action === "play" || btn.dataset.action === "stop") {
				this.playFile(serial);
			} else if (btn.dataset.action === "edit") {
				this.openEdit(item);
			}
		});

		// Files table checkbox handler (Enable/Disable)
		$("#filesTable")?.addEventListener("change", async (e) => {
			const checkbox = e.target.closest(".file-enabled-checkbox");
			if (!checkbox) return;

			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				// Revert checkbox state
				checkbox.checked = !checkbox.checked;
				return;
			}

			await this.saveEnabledFile(
				parseInt(checkbox.dataset.serial, 10),
				checkbox,
			);
		});
	}

	/**
	 * Initialize drag and drop handlers for file reordering
	 */
	initializeDragAndDrop() {
		let draggedRow = null;

		const tbody = $("#filesTable tbody");
		if (!tbody) return;
		const draggableRows = () =>
			Array.from(tbody.querySelectorAll("tr.draggable-row"));

		// Desktop drag and drop
		tbody.addEventListener("dragstart", (e) => {
			const row = e.target.closest("tr.draggable-row");
			if (!row) return;

			draggedRow = row;
			row.classList.add("dragging");
			e.dataTransfer.effectAllowed = "move";
		});

		tbody.addEventListener("dragend", (e) => {
			const row = e.target.closest("tr.draggable-row");
			row?.classList.remove("dragging");
			showDropMarker(draggableRows(), null, null);
			draggedRow = null;
		});

		tbody.addEventListener("dragover", (e) => {
			e.preventDefault();
			const row = e.target.closest("tr.draggable-row");
			if (!row || !draggedRow || row === draggedRow) return;

			e.dataTransfer.dropEffect = "move";

			// Visual feedback - a line where the row would go
			showDropMarker(draggableRows(), draggedRow, row);
		});

		tbody.addEventListener("dragleave", (e) => {
			const row = e.target.closest("tr.draggable-row");
			row?.classList.remove("drop-before", "drop-after");
		});

		tbody.addEventListener("drop", async (e) => {
			e.preventDefault();
			const targetRow = e.target.closest("tr.draggable-row");
			if (!targetRow || !draggedRow || targetRow === draggedRow) return;

			// Clear visual feedback
			showDropMarker(draggableRows(), draggedRow, null);

			await this.moveRow(draggedRow, targetRow);
		});

		// Mobile touch events
		tbody.addEventListener(
			"touchstart",
			(e) => {
				const dragHandle = e.target.closest(".drag-handle");
				if (!dragHandle) return;

				const row = e.target.closest("tr.draggable-row");
				if (!row) return;

				draggedRow = row;

				// Create visual feedback
				row.classList.add("touch-dragging");

				// Prevent scrolling while dragging
				e.preventDefault();
			},
			{ passive: false },
		);

		tbody.addEventListener(
			"touchmove",
			(e) => {
				if (!draggedRow) return;

				e.preventDefault();

				// Find the row under the touch point
				const elementAtPoint = document.elementFromPoint(
					e.touches[0].clientX,
					e.touches[0].clientY,
				);
				const targetRow = elementAtPoint?.closest("tr.draggable-row");

				// A line where the row would go (none over the dragged row)
				showDropMarker(
					draggableRows(),
					draggedRow,
					targetRow && targetRow !== draggedRow ? targetRow : null,
				);
			},
			{ passive: false },
		);

		tbody.addEventListener("touchend", async (e) => {
			if (!draggedRow) return;

			// Clear visual feedback
			draggedRow.classList.remove("touch-dragging");
			showDropMarker(draggableRows(), draggedRow, null);

			// Find the row at the drop position
			const elementAtPoint = document.elementFromPoint(
				e.changedTouches[0].clientX,
				e.changedTouches[0].clientY,
			);
			const targetRow = elementAtPoint?.closest("tr.draggable-row");

			if (targetRow && targetRow !== draggedRow) {
				await this.moveRow(draggedRow, targetRow);
			}

			draggedRow = null;
		});

		tbody.addEventListener("touchcancel", (_e) => {
			if (!draggedRow) return;

			// Clear visual feedback
			draggedRow.classList.remove("touch-dragging");
			showDropMarker(draggableRows(), draggedRow, null);

			draggedRow = null;
		});
	}

	/**
	 * Play a file, or stop it if it is playing
	 */
	async playFile(serial) {
		const serialHex = intToHex(serial, 2);

		// Check if this file is currently playing
		const isPlaying =
			this.playState.playing && this.playState.serial === serial;

		// Send '01' to play, '00' to stop
		const playPauseByte = isPlaying ? "00" : "01";
		await trySend(this.log, isPlaying ? "Stop" : "Play", async () => {
			await this.connection.send(
				buildCommand(COMMANDS.PLAY_STOP_FILE, serialHex + playPauseByte),
			);
			this.log(`${isPlaying ? "Stopping" : "Playing"} file #${serial}`);
		});
	}

	/**
	 * Handle file drop for reordering
	 * @param {HTMLElement} draggedRow - The row being dragged
	 * @param {HTMLElement} targetRow - The row being dropped onto
	 */
	async moveRow(draggedRow, targetRow) {
		if (!this.connection.isConnected()) {
			this.log("Not connected", LOG_CLASSES.WARNING);
			return;
		}

		if (this.orderTooLong()) {
			this.log(
				'Too many files are enabled: use "Trim to 10 and restore settings" first',
				LOG_CLASSES.WARNING,
			);
			return;
		}

		// From the whole play order, not the rows shown: the filter may hide
		// enabled files, and they keep their places
		const order = this.state.device.order ?? [];
		const enabledSerials = moveFile(
			order,
			parseInt(draggedRow.dataset.serial, 10),
			parseInt(targetRow.dataset.serial, 10),
		);
		if (enabledSerials === order) return;

		// Update state and device
		this.state.setPlayOrder(enabledSerials);
		this.state.notify("files"); // This will re-render the table with new numbers

		this.log(`Reordered files: ${enabledSerials.length} files`);
		await trySend(this.log, "Set play order", () =>
			this.fileManager.setFileOrder(enabledSerials),
		);
	}

	/**
	 * Enable or disable one file: an enabled file goes to the end of the
	 * play order, a disabled one leaves it; the others stay as they are
	 * (also the ones the filter hides)
	 * @param {number} serial - The file
	 * @param {HTMLInputElement} checkbox - Its checkbox (checked = enable)
	 */
	async saveEnabledFile(serial, checkbox) {
		const order = this.state.device.order ?? [];
		if (this.orderTooLong()) {
			this.log(
				'Too many files are enabled: use "Trim to 10 and restore settings" first',
				LOG_CLASSES.WARNING,
			);
			checkbox.checked = !checkbox.checked;
			return;
		}
		if (checkbox.checked && playOrderFull(order, serial)) {
			this.log(
				`At most ${MAX_PLAY_ORDER_LENGTH} files can be enabled. Disable one first.`,
				LOG_CLASSES.WARNING,
			);
			checkbox.checked = false;
			return;
		}
		const enabledSerials = setFileEnabled(
			this.state.device.order ?? [],
			serial,
			checkbox.checked,
		);

		if (!enabledSerials) {
			this.log("At least one file must be enabled", LOG_CLASSES.WARNING);
			checkbox.checked = true;
			return;
		}

		// Immediately update order in state to trigger UI resort
		this.state.setPlayOrder(enabledSerials);
		this.state.notify("files");

		this.log(`Updating file order: ${enabledSerials.length} files enabled`);
		await trySend(this.log, "Set play order", () =>
			this.fileManager.setFileOrder(enabledSerials),
		);
	}

	/**
	 * The device started or stopped playing a file (parser callback)
	 */
	playStateChanged(serial, playing, duration) {
		if (playing) {
			// Start playing
			this.playState.serial = serial;
			this.playState.playing = true;
			this.playState.duration = duration;
			this.playState.startTime = Date.now();

			// Start countdown timer
			this.startPlayTimer(serial);
		} else {
			// Stop playing
			this.stopPlayTimer();
			this.playState.serial = null;
			this.playState.playing = false;
			this.playState.duration = 0;
			this.playState.startTime = null;
		}

		// Update the file table to reflect play state
		this.render();
	}

	/**
	 * Start countdown timer for playing file
	 */
	startPlayTimer(serial) {
		// Clear any existing timer
		this.stopPlayTimer();

		// Update timer every second
		this.playState.timerInterval = setInterval(() => {
			const remaining = this.remainingSeconds();

			// Update the timer display
			this.updatePlayTimer(serial, remaining);

			// Stop timer when done
			if (remaining <= 0) {
				this.stopPlayTimer();
			}
		}, 1000);

		// Initial update
		this.updatePlayTimer(serial, this.playState.duration);
	}

	/** Seconds left of the playing file, from its reported duration */
	remainingSeconds() {
		const elapsed = Math.floor((Date.now() - this.playState.startTime) / 1000);
		return Math.max(0, this.playState.duration - elapsed);
	}

	/**
	 * Stop countdown timer
	 */
	stopPlayTimer() {
		if (this.playState.timerInterval) {
			clearInterval(this.playState.timerInterval);
			this.playState.timerInterval = null;
		}
	}

	/**
	 * Update play timer display for a specific file
	 */
	updatePlayTimer(serial, seconds) {
		const btn = document.querySelector(
			`button[data-action="stop"][data-serial="${serial}"]`,
		);
		if (btn) btn.textContent = stopButtonLabel(seconds);
	}

	/**
	 * Render the files table from state (filter, play order, play state)
	 */
	render() {
		const tbody = $("#filesTable tbody");
		if (!tbody) return;

		// Disable table during active fetch
		const table = $("#filesTable");
		const tableWrap = $("#filesTableWrap");
		const spinnerWrap = $("#filesSpinnerWrap");
		const isRefreshing = this.state.files.activeFetch;
		const hasItems = this.state.files.items.size > 0;

		// Show centered spinner only when fetching with no items yet
		if (spinnerWrap)
			spinnerWrap.classList.toggle("hidden", !(isRefreshing && !hasItems));
		if (tableWrap)
			tableWrap.classList.toggle("hidden", isRefreshing && !hasItems);

		// Fade table while re-fetching over existing items
		if (table) {
			table.style.opacity = isRefreshing && hasItems ? "0.5" : "1";
			table.style.pointerEvents = isRefreshing ? "none" : "auto";
		}

		tbody.innerHTML = "";

		// Nothing to render while initial fetch is in progress
		if (isRefreshing && !hasItems) return;

		const query = ($("#filesFilter")?.value || "").toLowerCase().trim();

		// Play order from device state (serials, first to last)
		const fileOrder = this.state.device.order ?? [];
		this.lastOrderKey = this.orderKey();

		// Sort files: enabled (in order) first by order position, disabled (not in order) last by serial
		const files = Array.from(this.state.files.items.values())
			.filter(
				(file) => !query || (file.name || "").toLowerCase().includes(query),
			)
			.sort((a, b) => {
				const indexA = fileOrder.indexOf(a.serial);
				const indexB = fileOrder.indexOf(b.serial);
				const inOrderA = indexA !== -1;
				const inOrderB = indexB !== -1;

				// Both enabled: sort by order position
				if (inOrderA && inOrderB) return indexA - indexB;
				// Only A enabled: A comes first
				if (inOrderA) return -1;
				// Only B enabled: B comes first
				if (inOrderB) return 1;
				// Both disabled: sort by serial
				return a.serial - b.serial;
			});

		let rowIndex = 1;
		for (const file of files) {
			const tr = document.createElement("tr");
			const eyeImgIdx = file.eyeIcon || 0;
			const eyeImgPath = getEyeIconPath(this.state.deviceType, eyeImgIdx);
			const eyeLabel = escapeHtml(
				eyeIconLabel(this.state.deviceType, eyeImgIdx),
			);

			// One color dot (or the cycle icon) per light, as in the header
			const lightCellsHtml = displayedLights(this.state.profile)
				.map(({ channel }) => {
					const light = file.lights?.[channel];
					return `<td>${light ? lightSwatchHtml(light) : ""}</td>`;
				})
				.join("");

			// Movement icons from the action bitfield
			const profile = this.state.profile;
			const movementIcons = partsFromBits(profile, file.action || 0)
				.map((part) => {
					const { label } = profile.movements.find((m) => m.part === part);
					const title = part === "all" ? "All movements" : label;
					return `<img class="eye-thumb" src="${movementIconPath(profile, part)}" alt="${label}" title="${title}" />`;
				})
				.join("");

			// Determine if this file is currently playing; its Stop button shows
			// the time left (a re-render between countdown ticks keeps it)
			const isPlaying =
				this.playState.playing && this.playState.serial === file.serial;
			const playButtonHtml = isPlaying
				? `<button class="btn sm" data-action="stop" data-serial="${file.serial}">${stopButtonLabel(this.remainingSeconds())}</button>`
				: `<button class="btn sm" data-action="play" data-serial="${file.serial}">▶ Play</button>`;

			// Check if file is in the order array (enabled)
			const isEnabled = fileOrder.indexOf(file.serial) !== -1;
			// The play order is full, or too long to change but by the fix
			const orderLocked = this.orderTooLong();
			const orderFull = playOrderFull(fileOrder, file.serial);
			const checkboxTitle = orderLocked
				? 'Too many files are enabled: use "Trim to 10 and restore settings" first'
				: orderFull
					? `At most ${MAX_PLAY_ORDER_LENGTH} files can be enabled. Disable one first.`
					: "";

			// Make row draggable if enabled
			if (isEnabled) {
				tr.draggable = true;
				tr.dataset.serial = file.serial;
				tr.classList.add("draggable-row");
			}

			const dragHandle = isEnabled ? '<span class="drag-handle">≡</span>' : "";

			tr.innerHTML = `
        <td class="handle-cell">${dragHandle}</td>
        <td>${rowIndex}</td>
        <td class="center"><input type="checkbox" class="file-enabled-checkbox" data-serial="${file.serial}" ${isEnabled ? "checked" : ""} ${orderLocked || orderFull ? "disabled" : ""} title="${checkboxTitle}" /></td>
        <td>${escapeHtml(file.name || "")}</td>
        ${lightCellsHtml}
        <td>${movementIcons}</td>
        <td class="col-eye">${eyeImgIdx ? `${eyeImgPath ? `<img class="eye-thumb" src="${eyeImgPath}" alt="${eyeLabel}" title="${eyeLabel}" />` : ""}${eyeImgIdx}` : "—"}</td>
        <td class="detail-column">${file.serial}</td>
        <td class="detail-column">${file.dbPos}</td>
        <td class="detail-column">${file.cluster}</td>
        <td>
          ${playButtonHtml}
          <button class="btn sm" data-action="edit" data-serial="${file.serial}">✏️ Edit</button>
        </td>
      `;
			tbody.appendChild(tr);
			rowIndex++;
		}

		this.renderOrderWarning();

		const summary = $("#filesSummary");
		const lastRefreshEl = $("#filesLastRefresh");

		if (summary) {
			// All files received; the filter only changes what is shown
			const got = this.state.files.items.size;
			const expected = this.state.files.expected;
			const shown = query ? ` (showing ${files.length})` : "";
			summary.textContent = `Received ${got}${expected ? ` / ${expected}` : ""}${shown}`;
		}

		if (lastRefreshEl) {
			const lastRefresh = this.state.files.lastRefresh;
			if (lastRefresh) {
				const timeStr = lastRefresh.toLocaleTimeString();
				lastRefreshEl.textContent = `Last refresh: ${timeStr}`;
			} else {
				lastRefreshEl.textContent = "";
			}
		}
	}
}
