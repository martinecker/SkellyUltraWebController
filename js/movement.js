/**
 * Movement
 * A file's or the live movement setting is a bitfield, one bit per moving
 * part of the device type (DEVICE_PROFILES[...].movements), 255 for all.
 * The live controls, the edit dialog and the file table show it as part
 * icons; the movement grids are toggle buttons with data-part, where "All"
 * and the single parts exclude each other.
 */

/** The movement bits for "everything moves" */
const ALL_MOVEMENTS = 255;

/**
 * The parts a movement bitfield sets, in the profile's order. 255 is "all"
 * when the profile has an "All" button, else every part.
 * @param {Object} profile - DEVICE_PROFILES entry
 * @param {number} bits - Movement bitfield
 * @returns {string[]} Parts, e.g. ["head", "arm"] or ["all"]
 */
export function partsFromBits(profile, bits) {
	const movements = profile?.movements ?? [];
	if (
		bits === ALL_MOVEMENTS &&
		movements.some((movement) => movement.part === "all")
	) {
		return ["all"];
	}
	return movements
		.filter((movement) => movement.part !== "all" && bits & movement.bit)
		.map((movement) => movement.part);
}

/**
 * The movement bitfield for some parts: 255 if "all" is among them, else
 * the parts' bits together. Parts the profile doesn't have are left out.
 * @param {Object} profile - DEVICE_PROFILES entry
 * @param {string[]} parts
 * @returns {number}
 */
export function bitsFromParts(profile, parts) {
	if (parts.includes("all")) return ALL_MOVEMENTS;
	return (profile?.movements ?? [])
		.filter((movement) => parts.includes(movement.part))
		.reduce((bits, movement) => bits | movement.bit, 0);
}

/**
 * The parts selected in a movement grid
 * @param {Element} grid
 * @returns {string[]}
 */
export function selectedParts(grid) {
	return Array.from(grid?.querySelectorAll("[data-part].selected") ?? []).map(
		(button) => button.dataset.part,
	);
}

/**
 * Select the buttons of a movement grid for a bitfield
 * @param {Element} grid
 * @param {Object} profile - DEVICE_PROFILES entry
 * @param {number} bits - Movement bitfield
 */
export function showMovement(grid, profile, bits) {
	const parts = partsFromBits(profile, bits);
	for (const button of grid?.querySelectorAll("[data-part]") ?? []) {
		button.classList.toggle("selected", parts.includes(button.dataset.part));
	}
}

/**
 * Make a movement grid's buttons toggle: "All" clears the single parts and
 * a single part clears "All". Call again after the buttons are rebuilt.
 * @param {Element} grid
 * @param {(parts: string[]) => void} [onChange] - Called with the selected
 *   parts after each click
 */
export function bindMovementGrid(grid, onChange) {
	if (!grid) return;
	const buttons = Array.from(grid.querySelectorAll("[data-part]"));
	for (const button of buttons) {
		button.addEventListener("click", () => {
			button.classList.toggle("selected");
			// "All" clears the single parts, a single part clears "All"
			const isAll = button.dataset.part === "all";
			for (const other of buttons) {
				if (other !== button && (isAll || other.dataset.part === "all")) {
					other.classList.remove("selected");
				}
			}
			onChange?.(selectedParts(grid));
		});
	}
}
