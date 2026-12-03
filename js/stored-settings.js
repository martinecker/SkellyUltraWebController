/**
 * Stored Settings
 * Controls whose value is kept in localStorage across page loads: on/off
 * flags stored as "1" / "0" (older pages stored "true" / "false", which
 * still read), and selects and sliders stored as their value.
 */

/**
 * Read a stored on/off flag
 * @param {string} key - STORAGE_KEYS value
 * @param {boolean} [fallback] - When nothing (or something else) is stored
 * @returns {boolean}
 */
export function readStoredFlag(key, fallback = false) {
	const value = localStorage.getItem(key);
	if (value === "1" || value === "true") return true;
	if (value === "0" || value === "false") return false;
	return fallback;
}

/**
 * Read a stored whole number, if it is in range
 * @param {string} key - STORAGE_KEYS value
 * @param {number} min
 * @param {number} max
 * @returns {number|null} null when nothing in range is stored
 */
export function readStoredInt(key, min, max) {
	const value = parseInt(localStorage.getItem(key), 10);
	return value >= min && value <= max ? value : null;
}

/**
 * Show a stored flag in a checkbox and store each change of it
 * @param {HTMLInputElement|null} checkbox
 * @param {string} key - STORAGE_KEYS value
 * @param {Object} [options]
 * @param {boolean} [options.fallback] - When nothing is stored
 * @param {(checked: boolean) => void} [options.onChange] - Called after
 *   each change is stored (not for the restored value)
 */
export function bindStoredCheckbox(
	checkbox,
	key,
	{ fallback = false, onChange } = {},
) {
	if (!checkbox) return;
	checkbox.checked = readStoredFlag(key, fallback);
	checkbox.addEventListener("change", () => {
		localStorage.setItem(key, checkbox.checked ? "1" : "0");
		onChange?.(checkbox.checked);
	});
}

/**
 * Show a stored value in a select (if one is stored) and store each change
 * of it
 * @param {HTMLSelectElement|null} select
 * @param {string} key - STORAGE_KEYS value
 * @param {(value: string) => void} [onChange] - Called after each change is
 *   stored (not for the restored value)
 */
export function bindStoredSelect(select, key, onChange) {
	if (!select) return;
	const saved = localStorage.getItem(key);
	if (saved) select.value = saved;
	select.addEventListener("change", () => {
		localStorage.setItem(key, select.value);
		onChange?.(select.value);
	});
}

/**
 * Show a value on a slider and its label, and store the value while the
 * slider is dragged
 * @param {HTMLInputElement|null} slider
 * @param {Element|null} label - Shows the slider's value
 * @param {string} key - STORAGE_KEYS value
 * @param {number} value - To show first, e.g. from readStoredInt
 * @returns {(value: number) => void} Shows another value without storing it
 */
export function bindStoredSlider(slider, label, key, value) {
	const show = (shown) => {
		if (!slider) return;
		slider.value = shown;
		if (label) label.textContent = slider.value;
	};
	show(value);
	slider?.addEventListener("input", () => {
		if (label) label.textContent = slider.value;
		localStorage.setItem(key, slider.value);
	});
	return show;
}
