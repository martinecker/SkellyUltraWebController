/**
 * Light Controls
 * One set of light controls (a group per light of the device profile:
 * brightness, color, color cycle, effect mode and speed) with the scene
 * picker that goes with them. The live controls send each change at once
 * (`onChange` callbacks); the edit dialog only collects them for Apply All.
 */

import { displayedLights } from "./constants.js";
import { isScenePreset, sceneLightColor } from "./device-settings.js";
import { $ } from "./dom.js";
import {
	clamp,
	deviceSpeedToUI,
	escapeHtml,
	MAX_UI_EFFECT_SPEED,
	parseNumberInput,
	rgbToHex,
	uiSpeedToDevice,
} from "./protocol.js";

/** A light's settings when nothing else is known: static, red */
const RED_LIGHT = {
	brightness: 200,
	effectMode: 1,
	effectSpeed: 0,
	r: 255,
	g: 0,
	b: 0,
	colorCycle: 0,
};

const CYCLE_TITLE = "Cycle all colors";
const SCENE_COLORS_TITLE = "The light scene plays its own colors";

export class LightControls {
	/**
	 * @param {Object} options
	 * @param {string} options.prefix - Id prefix of the controls, e.g. "light"
	 *   gives #light0Brightness
	 * @param {string} options.container - Selector of the element they go in
	 * @param {string} options.scenePrefix - Id prefix of the scene picker:
	 *   "live" for #liveScene, #liveSceneRow and #liveSceneHint
	 * @param {boolean} [options.compact] - The live card's compact layout
	 * @param {(channel: number) => Object} [options.defaultLight] - A light's
	 *   settings before anything is shown, and for an empty box without a
	 *   slider or a valid color picker to go by
	 * @param {Object} [options.onChange] - Called after the user changes a
	 *   light, with ({channel, label}, ...): brightness(light, value),
	 *   speed(light, uiSpeed), color(light) (a color typed or picked), mode(light,
	 *   mode) and cycle(light) (the cycle button; it sets the cycle itself).
	 *   Without it, the controls only keep their fields in step.
	 */
	constructor({
		prefix,
		container,
		scenePrefix,
		compact = false,
		defaultLight = () => RED_LIGHT,
		onChange = {},
	}) {
		this.prefix = prefix;
		this.container = container;
		this.scenePrefix = scenePrefix;
		this.compact = compact;
		this.defaultLight = defaultLight;
		this.onChange = onChange;
		this.channels = [];
		// Custom colors kept while a scene preset shows its own (showSceneColors)
		this.customColors = null;
	}

	/** One control of a light, e.g. el(0, "Brightness") */
	el(channel, field) {
		return $(`#${this.prefix}${channel}${field}`);
	}

	/**
	 * Build the controls, one group per light of the profile (in the order
	 * displayedLights gives), and bind them.
	 * @param {Object} profile - DEVICE_PROFILES entry
	 */
	build(profile) {
		this.channels = profile.lights.map((light) => light.channel);
		const container = $(this.container);
		if (!container) return;
		const modeOptions = profile.lightModes
			.map(
				(label, i) => `<option value="${i + 1}">${escapeHtml(label)}</option>`,
			)
			.join("");
		const lights = displayedLights(profile);
		const html = this.compact ? compactGroupHtml : dialogGroupHtml;
		container.innerHTML = lights
			.map(({ label, channel }) =>
				html({
					id: (field) => `${this.prefix}${channel}${field}`,
					label: escapeHtml(label),
					light: this.defaultLight(channel),
					modeOptions,
				}),
			)
			.join("");
		for (const light of lights) this.bind(light);
	}

	/**
	 * Keep one light group's sliders, number boxes and color fields in step,
	 * and report changes to onChange
	 * @param {{channel: number, label: string}} light
	 */
	bind(light) {
		const { channel } = light;
		const el = (field) => this.el(channel, field);
		const on = this.onChange;

		// A slider and its number box follow each other (the box clamped to
		// 0..max; nothing happens while it's empty, being retyped)
		const pair = (field, max, changed) => {
			const range = el(`${field}Range`);
			const number = el(field);
			if (!range || !number) return;
			range.addEventListener("input", (e) => {
				number.value = e.target.value;
				changed?.(light, parseNumberInput(e.target.value, 0, max));
			});
			number.addEventListener("input", (e) => {
				const value = parseNumberInput(e.target.value, 0, max);
				if (value === null) return;
				range.value = value;
				changed?.(light, value);
			});
		};
		pair("Brightness", 255, on.brightness);
		pair("EffectSpeed", MAX_UI_EFFECT_SPEED, on.speed);

		el("ColorPick")?.addEventListener("input", (e) => {
			const hex = e.target.value;
			el("R").value = parseInt(hex.substring(1, 3), 16);
			el("G").value = parseInt(hex.substring(3, 5), 16);
			el("B").value = parseInt(hex.substring(5, 7), 16);
			on.color?.(light);
		});
		for (const field of ["R", "G", "B"]) {
			el(field)?.addEventListener("input", (e) => {
				// Nothing while the box is empty (being retyped)
				if (parseNumberInput(e.target.value, 0, 255) === null) return;
				const { r, g, b } = this.readColor(channel);
				el("ColorPick").value = rgbToHex(r, g, b);
				on.color?.(light);
			});
		}

		el("EffectMode")?.addEventListener("change", (e) => {
			const mode = parseInt(e.target.value, 10);
			el("EffectSpeedBlock")?.classList.toggle("hidden", mode === 1); // Static
			on.mode?.(light, mode);
		});

		el("ColorCycle")?.addEventListener("click", () => {
			if (on.cycle) on.cycle(light);
			else this.setColorCycle(channel, !this.colorCycle(channel));
		});
	}

	/** Whether a light's color cycle is on */
	colorCycle(channel) {
		return this.el(channel, "ColorCycle")?.classList.contains("selected");
	}

	/** Set a light's color cycle (its button) */
	setColorCycle(channel, on) {
		this.el(channel, "ColorCycle")?.classList.toggle("selected", on);
	}

	/**
	 * A number box as a whole number within 0..max. While it is empty (being
	 * retyped) its slider counts, or `fallback` if it has none.
	 */
	readNumber(channel, field, max, fallback) {
		let raw = this.el(channel, field)?.value;
		if (raw === undefined || raw === "") {
			raw = this.el(channel, `${field}Range`)?.value;
		}
		if (raw === undefined || raw === "") return fallback;
		return Math.round(clamp(raw, 0, max));
	}

	/**
	 * A light's color and color cycle as its controls show them. A color box
	 * that is empty (being retyped) counts as the color picker shows it.
	 */
	readColor(channel) {
		const defaults = this.defaultLight(channel);
		const picked = this.el(channel, "ColorPick")?.value ?? "";
		const fromPicker = (offset, fallback) =>
			/^#[0-9a-f]{6}$/i.test(picked)
				? parseInt(picked.slice(offset, offset + 2), 16)
				: fallback;
		return {
			r: this.readNumber(channel, "R", 255, fromPicker(1, defaults.r)),
			g: this.readNumber(channel, "G", 255, fromPicker(3, defaults.g)),
			b: this.readNumber(channel, "B", 255, fromPicker(5, defaults.b)),
			colorCycle: this.colorCycle(channel) ? 1 : 0,
		};
	}

	/**
	 * A light as its controls show it, in device units (for F1 and the
	 * per-file setting commands)
	 */
	readLight(channel) {
		const defaults = this.defaultLight(channel);
		const uiSpeed = this.readNumber(
			channel,
			"EffectSpeed",
			MAX_UI_EFFECT_SPEED,
			0,
		);
		return {
			effectMode: parseInt(this.el(channel, "EffectMode")?.value || "1", 10),
			brightness: this.readNumber(
				channel,
				"Brightness",
				255,
				defaults.brightness,
			),
			...this.readColor(channel),
			effectSpeed: uiSpeedToDevice(uiSpeed),
		};
	}

	/** Every light in channel order from 0, as F1 takes them */
	readLights() {
		return this.channels.map((channel) => this.readLight(channel));
	}

	/** Color and color cycle of every light, indexed by channel */
	readColors() {
		const colors = [];
		for (const ch of this.channels) colors[ch] = this.readColor(ch);
		return colors;
	}

	/** Show colors (from readColors or sceneColors), indexed by channel */
	showColors(colors) {
		colors.forEach((color, ch) => {
			if (!color) return;
			const set = (field, value) => {
				const input = this.el(ch, field);
				if (input) input.value = value;
			};
			set("R", color.r);
			set("G", color.g);
			set("B", color.b);
			set(
				"ColorPick",
				rgbToHex(...[color.r, color.g, color.b].map(Math.round)),
			);
			this.setColorCycle(ch, color.colorCycle === 1);
		});
	}

	/**
	 * Show a light's settings (device units) in its controls; missing ones
	 * show as static, brightness 200, speed 0
	 */
	showLight(channel, light) {
		const set = (field, value) => {
			const input = this.el(channel, field);
			if (input) input.value = value;
		};
		const effectMode = light.effectMode || 1;
		set("Brightness", light.brightness ?? 200);
		set("BrightnessRange", light.brightness ?? 200);
		set("EffectMode", effectMode);
		const uiSpeed = deviceSpeedToUI(light.effectSpeed || 0);
		set("EffectSpeed", uiSpeed);
		set("EffectSpeedRange", uiSpeed);
		this.el(channel, "EffectSpeedBlock")?.classList.toggle(
			"hidden",
			effectMode === 1,
		);
		const colors = [];
		colors[channel] = light;
		this.showColors(colors);
	}

	/** A scene preset's colors for every light, indexed by channel */
	sceneColors(scene) {
		const colors = [];
		for (const ch of this.channels) colors[ch] = sceneLightColor(scene, ch);
		return colors;
	}

	/**
	 * Going from `from` to scene `to`: a preset shows (and is sent with) its
	 * own colors, as in the phone app; the custom colors are kept and come
	 * back with Custom.
	 */
	showSceneColors(from, to) {
		if (isScenePreset(to)) {
			if (!isScenePreset(from) || !this.customColors) {
				this.customColors = this.readColors();
			}
			this.showColors(this.sceneColors(to));
		} else if (this.customColors) {
			this.showColors(this.customColors);
			this.customColors = null;
		}
	}

	/**
	 * Show the scene picker with `scene` when the firmware has scenes and the
	 * scene is known, and gray out color and color cycle while a scene preset
	 * plays its own colors.
	 * @param {number|null} scene - LIGHT_SCENES value; null: unknown
	 * @param {boolean} supported - Whether the firmware has scenes
	 */
	showScene(scene, supported) {
		const shown = Number.isInteger(scene) && supported;
		const preset = shown && isScenePreset(scene);
		const id = (part) => `#${this.scenePrefix}Scene${part}`;
		$(id("Row"))?.classList.toggle("hidden", !shown);
		$(id("Hint"))?.classList.toggle("hidden", !preset);
		const picker = $(id(""));
		if (picker && shown) {
			// A scene this page doesn't know (newer firmware) still shows as a number
			if (![...picker.options].some((o) => o.value === String(scene))) {
				picker.add(new Option(`Scene ${scene}`, String(scene)));
			}
			picker.value = String(scene);
		}
		for (const ch of this.channels) {
			for (const field of ["ColorPick", "R", "G", "B", "ColorCycle"]) {
				const el = this.el(ch, field);
				if (!el) continue;
				el.disabled = preset;
				el.title = preset
					? SCENE_COLORS_TITLE
					: field === "ColorCycle"
						? CYCLE_TITLE
						: "";
			}
		}
	}
}

/** One light group in the live card */
function compactGroupHtml({ id, label, light, modeOptions }) {
	const { r, g, b, brightness } = light;
	return `
        <div class="light-group">
          <h3>${label}</h3>
          <div class="compact-row">
            <label>Brightness</label>
            <input id="${id("BrightnessRange")}" type="range" min="0" max="255" value="${brightness}" />
            <input id="${id("Brightness")}" type="number" min="0" max="255" value="${brightness}" />
          </div>
          <div class="compact-row">
            <label>Color</label>
            <input id="${id("ColorPick")}" type="color" value="${rgbToHex(r, g, b)}" />
            <input id="${id("R")}" type="number" min="0" max="255" value="${r}" />
            <input id="${id("G")}" type="number" min="0" max="255" value="${g}" />
            <input id="${id("B")}" type="number" min="0" max="255" value="${b}" />
          </div>
          <div style="display:flex; align-items:center; gap:6px; margin-top:8px;">
            <button type="button" class="iconToggle" id="${id("ColorCycle")}" title="${CYCLE_TITLE}" style="padding:4px;">
              <img src="images/icon_light_cycle_no.png" alt="Cycle colors" style="width:28px;height:28px" />
            </button>
            <span class="small muted">Cycle</span>
          </div>
          <div class="compact-row">
            <label>Effect</label>
            <select id="${id("EffectMode")}" aria-label="${label} effect mode">${modeOptions}</select>
          </div>
          <div id="${id("EffectSpeedBlock")}" class="compact-row hidden">
            <label>Speed</label>
            <input id="${id("EffectSpeedRange")}" type="range" min="0" max="10" value="0" />
            <input id="${id("EffectSpeed")}" type="number" min="0" max="10" value="0" />
          </div>
        </div>`;
}

/** One light group in the edit dialog */
function dialogGroupHtml({ id, label, light, modeOptions }) {
	const { r, g, b, brightness } = light;
	return `
      <div class="light-group" style="flex:1; margin-top:0">
        <h3>${label}</h3>
        <label>Brightness (0–255)</label>
        <div class="row">
          <input id="${id("BrightnessRange")}" type="range" min="0" max="255" value="${brightness}" />
          <input id="${id("Brightness")}" type="number" min="0" max="255" value="${brightness}" />
        </div>
        <div class="spacer"></div>
        <label>Color</label>
        <div class="row">
          <input id="${id("ColorPick")}" type="color" value="${rgbToHex(r, g, b)}" />
          <input id="${id("R")}" type="number" min="0" max="255" value="${r}" />
          <input id="${id("G")}" type="number" min="0" max="255" value="${g}" />
          <input id="${id("B")}" type="number" min="0" max="255" value="${b}" />
          <button type="button" class="iconToggle" id="${id("ColorCycle")}" title="${CYCLE_TITLE}">
            <img src="images/icon_light_cycle_no.png" alt="Cycle colors" style="width:24px;height:24px" />
          </button>
        </div>
        <div class="spacer"></div>
        <label>Effect Mode</label>
        <select id="${id("EffectMode")}" aria-label="${label} effect mode">${modeOptions}</select>
        <div class="spacer"></div>
        <div id="${id("EffectSpeedBlock")}" class="hidden">
          <label>Effect Speed (0–10)</label>
          <div class="row">
            <input id="${id("EffectSpeedRange")}" type="range" min="0" max="10" value="0" />
            <input id="${id("EffectSpeed")}" type="number" min="0" max="10" value="0" />
          </div>
        </div>
      </div>`;
}
