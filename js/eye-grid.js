/**
 * Eye Grid
 * The eye icon pickers of the live card and the edit dialog: one cell per
 * eye icon of the device type (data-eye = 1-based icon number).
 */

import { DEVICE_PROFILES, eyeIconLabel, getEyeIconPath } from "./constants.js";

/**
 * Fill an eye grid with the device type's eye icons
 * @param {Element} grid
 * @param {string} deviceType - DEVICE_TYPES value
 * @param {number|null} [selected] - The eye to show selected
 */
export function buildEyeGrid(grid, deviceType, selected = null) {
	if (!grid) return;
	grid.innerHTML = "";
	const eyeCount = DEVICE_PROFILES[deviceType]?.eyeIcons.length ?? 0;
	for (let eye = 1; eye <= eyeCount; eye++) {
		const cell = document.createElement("div");
		cell.className = `eye-opt${eye === selected ? " selected" : ""}`;
		cell.dataset.eye = String(eye);
		cell.title = eyeIconLabel(deviceType, eye);

		const img = document.createElement("img");
		img.className = "eye-thumb";
		img.src = getEyeIconPath(deviceType, eye);
		img.alt = cell.title;

		cell.appendChild(img);
		grid.appendChild(cell);
	}
}

/**
 * Show one eye of a grid as selected
 * @param {Element} grid
 * @param {number} eye - 1-based icon number
 */
export function selectEye(grid, eye) {
	for (const cell of grid?.querySelectorAll(".eye-opt") ?? []) {
		cell.classList.toggle("selected", cell.dataset.eye === String(eye));
	}
}
