/**
 * Device Settings Commands
 * Builds and sends the per-file and live setting commands: the light,
 * movement and eye commands (AAF2/F3/F4/F6/F9/CA), which address a file by
 * cluster and name (cluster 0 and no name: live), and F1, which sets all
 * lights and the light scene at once by cluster alone. Callers (Apply All in
 * the edit dialog, the settings restore after an overwrite, live mode) don't
 * each build the payloads themselves. Also the light scene helpers (which
 * firmware has scenes, a scene's colors) and the classic Bluetooth PIN and
 * name command (AAFB) of the device panel, with its name checks.
 */

import {
	CAPABILITIES,
	COMMANDS,
	DEFAULT_WIFI_PASSWORD,
	hasCapability,
	LIGHT_SCENE_COLORS,
	LIGHT_SCENES,
	LIVE_NAME_SUFFIX,
	MAX_LIVE_NAME_LENGTH,
} from "./constants.js";
import {
	buildCommand,
	buildFilenamePayload,
	byteHex,
	bytesToHex,
	intToHex,
} from "./protocol.js";

/**
 * Send a per-file setting: the data bytes, then the file's cluster and name
 * (cluster 0 and no name: the live setting)
 * @param {Object} connection - Has send(bytes)
 * @param {string} tag - The command, e.g. COMMANDS.SET_LIGHT_RGB
 * @param {number} cluster - Device-assigned cluster for the file
 * @param {string} fileName - Filename to address
 * @param {string} dataHex - The setting's data bytes, as hex
 * @returns {Promise<void>}
 */
export function sendFileSetting(connection, tag, cluster, fileName, dataHex) {
	const namePart = buildFilenamePayload(fileName, {
		withLength: true,
	});
	return connection.send(
		buildCommand(tag, dataHex + intToHex(cluster, 4) + namePart),
	);
}

// The senders below build their data bytes with byteHex, so a value that
// isn't a byte throws a RangeError (like F1) instead of wrapping around. They
// throw right away, before anything is sent, not as a rejected promise.

/**
 * Send movement animation (CA).
 * @param {number} actionBits - Movement bitfield: one bit per moving part of
 *   the device type (DEVICE_PROFILES[...].movements), 255 for all
 */
export function sendSetMovementAction(
	connection,
	cluster,
	fileName,
	actionBits,
) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_MOVEMENT_ACTION,
		cluster,
		fileName,
		`${byteHex(actionBits, "Movement")}00`,
	);
}

/**
 * Send eye icon (F9). Only meaningful on devices with an eye image (e.g.
 * Skelly, not Lily) — callers should gate on DEVICE_PROFILES[...].hasEyeImage.
 */
export function sendSetEyeIcon(connection, cluster, fileName, eyeIcon) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_EYE_ICON,
		cluster,
		fileName,
		`${byteHex(eyeIcon, "Eye icon")}00`,
	);
}

/** Send light brightness (F3) for a channel (0-5, or 0xFF for all). */
export function sendSetLightBrightness(
	connection,
	cluster,
	fileName,
	channel,
	brightness,
) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_LIGHT_BRIGHTNESS,
		cluster,
		fileName,
		byteHex(channel, "Channel") + byteHex(brightness, "Brightness"),
	);
}

/** Send light effect mode (F2) for a channel (1=static, 2=strobe, 3=pulsing). */
export function sendSetLightMode(
	connection,
	cluster,
	fileName,
	channel,
	effectMode,
) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_LIGHT_MODE,
		cluster,
		fileName,
		byteHex(channel, "Channel") + byteHex(effectMode, "Light mode"),
	);
}

/**
 * Send light effect speed (F6) for a channel. Expects a device-scale value
 * (use uiSpeedToDevice() first if converting from the UI slider scale).
 */
export function sendSetLightSpeed(
	connection,
	cluster,
	fileName,
	channel,
	effectSpeed,
) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_LIGHT_SPEED,
		cluster,
		fileName,
		byteHex(channel, "Channel") + byteHex(effectSpeed, "Speed"),
	);
}

/** Send light RGB color + color-cycle flag (F4) for a channel. */
export function sendSetLightRgb(
	connection,
	cluster,
	fileName,
	channel,
	r,
	g,
	b,
	colorCycle,
) {
	return sendFileSetting(
		connection,
		COMMANDS.SET_LIGHT_RGB,
		cluster,
		fileName,
		byteHex(channel, "Channel") +
			byteHex(r, "Red") +
			byteHex(g, "Green") +
			byteHex(b, "Blue") +
			(colorCycle ? "01" : "00"),
	);
}

// F1 always carries this many light channels
const ALL_LIGHT_CHANNELS = 6;

/**
 * Build F1: every light channel and the light scene in one command.
 *
 * Only for firmware with the setAllLights capability (see
 * hasCapability): older firmware (the v66 Ultra) doesn't know F1.
 * applyFileSettings uses it when given a scene (see currentLightScene).
 *
 * @param {Array<Object>} lights - Channels from 0 on (1-6), each
 *   {effectMode, brightness, r, g, b, colorCycle, effectSpeed} in device
 *   units. F1 always carries 6; the missing ones repeat the given channels
 *   in turn, as the phone app fills them.
 * @param {number} [cluster] - 0 for the live lights, else that file's.
 *   Unlike F2-F6 there is no file name; the app sends audio mode 0 with
 *   cluster 0 and 1 with a file's cluster, and so does this.
 * @param {number} [scene] - LIGHT_SCENES value
 * @returns {Uint8Array} The command frame
 */
export function buildSetAllLights(
	lights,
	cluster = 0,
	scene = LIGHT_SCENES.CUSTOM,
) {
	if (!Array.isArray(lights) || lights.length < 1) {
		throw new RangeError("F1 needs at least one light channel");
	}
	if (lights.length > ALL_LIGHT_CHANNELS) {
		throw new RangeError(
			`F1 takes at most ${ALL_LIGHT_CHANNELS} light channels, got ${lights.length}`,
		);
	}
	if (!Number.isInteger(cluster) || cluster < 0 || cluster > 0xffffffff) {
		throw new RangeError(`Cluster must be 0-${0xffffffff}, got ${cluster}`);
	}
	let channelsHex = "";
	for (let channel = 0; channel < ALL_LIGHT_CHANNELS; channel++) {
		const light = lights[channel % lights.length];
		if (![1, 2, 3].includes(light.effectMode)) {
			throw new RangeError(`Light mode must be 1-3, got ${light.effectMode}`);
		}
		channelsHex +=
			byteHex(light.effectMode, "Light mode") +
			byteHex(light.brightness, "Brightness") +
			byteHex(light.r, "Red") +
			byteHex(light.g, "Green") +
			byteHex(light.b, "Blue") +
			byteHex(light.colorCycle ? 1 : 0, "Color cycle") +
			byteHex(light.effectSpeed, "Speed");
	}
	return buildCommand(
		COMMANDS.SET_ALL_LIGHTS,
		intToHex(cluster, 4) +
			(cluster === 0 ? "00" : "01") + // audio mode: live / file
			byteHex(scene, "Scene") +
			channelsHex,
	);
}

/**
 * The current light scene, to send when setting all lights at once (F1), or
 * null when the lights must go out channel by channel instead: firmware
 * without F1 (or not read yet), or no scene reported (none in the file list).
 * F1 always sets the scene too, so sending the one the file (or the device)
 * already has keeps a Halloween or Christmas scene on. A scene number this
 * page doesn't know goes back as it is, so a newer scene stays on as well.
 *
 * @param {string} deviceType - DEVICE_PROFILES key
 * @param {string|number|null} version - Firmware ("v68") or null
 * @param {number|null|undefined} scene - Current LIGHT_SCENES value
 * @returns {number|null}
 */
export function currentLightScene(deviceType, version, scene) {
	if (!Number.isInteger(scene)) return null;
	return hasCapability(deviceType, version, CAPABILITIES.SET_ALL_LIGHTS)
		? scene
		: null;
}

/**
 * Whether the light scene picker (Custom / Halloween / Christmas) applies:
 * the firmware knows scenes and F1, which is the only command that sets one.
 *
 * @param {string} deviceType - DEVICE_PROFILES key
 * @param {string|number|null} version - Firmware ("v68") or null
 * @returns {boolean}
 */
export function supportsLightScenes(deviceType, version) {
	return (
		hasCapability(deviceType, version, CAPABILITIES.LIGHT_SCENES) &&
		hasCapability(deviceType, version, CAPABILITIES.SET_ALL_LIGHTS)
	);
}

/**
 * Whether a scene preset is on (Halloween or Christmas). The device then
 * ignores the channel colors and color cycle and plays the scene's own
 * colors; mode, brightness and speed still apply.
 *
 * @param {number|null|undefined} scene - LIGHT_SCENES value or null
 * @returns {boolean}
 */
export function isScenePreset(scene) {
	return Number.isInteger(scene) && scene !== LIGHT_SCENES.CUSTOM;
}

/**
 * The color a light channel shows (and F1 carries) in a scene preset, as
 * the phone app sends it: channel 0 the scene's first color, the others
 * the second, no color cycle.
 *
 * @param {number} scene - LIGHT_SCENES value
 * @param {number} channel - Light channel from 0
 * @returns {{r: number, g: number, b: number, colorCycle: number}|null}
 *   null for Custom or a scene without known colors
 */
export function sceneLightColor(scene, channel) {
	const colors = LIGHT_SCENE_COLORS[scene];
	if (!colors) return null;
	const hex = colors[channel === 0 ? 0 : 1];
	return {
		r: parseInt(hex.slice(0, 2), 16),
		g: parseInt(hex.slice(2, 4), 16),
		b: parseInt(hex.slice(4, 6), 16),
		colorCycle: 0,
	};
}

// All channels 0..n-1 present with a mode F1 takes; otherwise per channel.
function allChannelsComplete(lights) {
	return (
		lights.length > 0 &&
		lights.length <= ALL_LIGHT_CHANNELS &&
		lights.every((light) => light && [1, 2, 3].includes(light.effectMode))
	);
}

/**
 * Send the full set of per-file settings (movement, eye, every light
 * channel) in the order the device expects, pacing writes with `delayMs`
 * between each (write-without-response commands can be dropped if sent
 * back-to-back).
 *
 * @param {Object} connection - ConnectionManager (.send, and .pause for delayMs)
 * @param {number} cluster - Device-assigned cluster for the file
 * @param {string} fileName - Filename to address
 * @param {Object} settings
 * @param {number} settings.action - Movement bitfield
 * @param {number} [settings.eyeIcon] - Eye icon (ignored unless hasEyeImage)
 * @param {Array<Object>} settings.lights - One entry per light channel, index
 *   = channel number (device supports up to 6, but most device types only
 *   use 1 or 2). Each entry: {brightness, effectMode, effectSpeed, r, g, b, colorCycle}
 * @param {Object} [options]
 * @param {boolean} [options.withMovement] - Whether to send the movement
 *   (default true)
 * @param {boolean} [options.hasEyeImage] - Whether to send the eye command
 * @param {number} [options.delayMs] - Pause after each command (connection.pause)
 * @param {(label: string) => void} [options.onStep] - Called after each command sends
 * @param {number|null} [options.scene] - From currentLightScene: when set, all
 *   lights go in one F1 with this scene instead of F2/F3/F4/F6 per channel
 * @returns {Promise<void>}
 */
export async function applyFileSettings(
	connection,
	cluster,
	fileName,
	settings,
	{
		withMovement = true,
		hasEyeImage = false,
		delayMs = 0,
		onStep,
		scene = null,
	} = {},
) {
	const step = async (label, send) => {
		await send();
		onStep?.(label);
		if (delayMs) connection.pause(delayMs);
	};

	if (withMovement) {
		await step(`Movement (CA) action=${settings.action}`, () =>
			sendSetMovementAction(connection, cluster, fileName, settings.action),
		);
	}

	if (hasEyeImage) {
		await step(`Eye (F9) icon=${settings.eyeIcon}`, () =>
			sendSetEyeIcon(connection, cluster, fileName, settings.eyeIcon),
		);
	}

	// Devices can report up to 6 light channels; how many are actually used
	// depends on the device type (DEVICE_PROFILES[...].lights: 2 for the
	// Ultra Skelly, 1 for the others), so iterate whatever the caller
	// provides rather than assuming a fixed count.
	const lights = settings.lights || [];
	if (scene != null && allChannelsComplete(lights)) {
		// F1 has no file name: it addresses the file by cluster alone
		await step(`All lights (F1) channels=${lights.length} scene=${scene}`, () =>
			connection.send(buildSetAllLights(lights, cluster, scene)),
		);
		return;
	}
	for (let channel = 0; channel < lights.length; channel++) {
		const light = lights[channel];
		if (!light) continue;

		await step(
			`Light ${channel} Brightness (F3) brightness=${light.brightness}`,
			() =>
				sendSetLightBrightness(
					connection,
					cluster,
					fileName,
					channel,
					light.brightness,
				),
		);

		await step(
			`Light ${channel} Effect Mode (F2) mode=${light.effectMode}`,
			() =>
				sendSetLightMode(
					connection,
					cluster,
					fileName,
					channel,
					light.effectMode,
				),
		);

		if ((light.effectMode || 1) !== 1) {
			await step(
				`Light ${channel} Effect Speed (F6) speed=${light.effectSpeed}`,
				() =>
					sendSetLightSpeed(
						connection,
						cluster,
						fileName,
						channel,
						light.effectSpeed,
					),
			);
		}

		await step(
			`Light ${channel} Color (F4) rgb=${light.r},${light.g},${light.b} cycle=${light.colorCycle}`,
			() =>
				sendSetLightRgb(
					connection,
					cluster,
					fileName,
					channel,
					light.r,
					light.g,
					light.b,
					light.colorCycle,
				),
		);
	}
}

// Printable ASCII: the device takes the PIN, password and name as ASCII
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

/**
 * A live name without the suffix the device shows it with
 * @param {string} name - e.g. "Skelly(Live)" or "Skelly"
 * @returns {string} e.g. "Skelly"
 */
export function liveNameBase(name) {
	const trimmed = (name ?? "").trim();
	return trimmed.endsWith(LIVE_NAME_SUFFIX)
		? trimmed.slice(0, -LIVE_NAME_SUFFIX.length).trimEnd()
		: trimmed;
}

/**
 * Why a classic Bluetooth name can't be sent, or null if it can
 * @param {string} name - With or without the "(Live)" suffix
 * @returns {string|null}
 */
export function liveNameError(name) {
	const base = liveNameBase(name);
	if (!base) return "Device name cannot be empty";
	if (!PRINTABLE_ASCII.test(base)) {
		return "Device name can only use plain ASCII characters";
	}
	if (base.length > MAX_LIVE_NAME_LENGTH) {
		return `Device name cannot exceed ${MAX_LIVE_NAME_LENGTH} characters`;
	}
	return null;
}

/**
 * Build the command that sets the classic Bluetooth PIN and name (AAFB):
 * PIN (4 ASCII), Wi-Fi password (8 ASCII), name length, name (ASCII) with
 * the "(Live)" suffix.
 * @param {string} pin - 4 digits
 * @param {string} name - With or without the "(Live)" suffix
 * @param {string|null} [wifiPassword] - The device's (from BBE0), so it is
 *   sent back unchanged; DEFAULT_WIFI_PASSWORD if unknown
 * @returns {{bytes: Uint8Array, name: string}} The command, and the name as sent
 * @throws {Error} For a PIN that isn't 4 digits or a name liveNameError refuses
 */
export function buildSetPinAndName(pin, name, wifiPassword = null) {
	if (!/^\d{4}$/.test(pin ?? "")) {
		throw new Error("PIN must be exactly 4 digits");
	}
	const error = liveNameError(name);
	if (error) throw new Error(error);
	const fullName = liveNameBase(name) + LIVE_NAME_SUFFIX;
	const password =
		typeof wifiPassword === "string" &&
		wifiPassword.length === 8 &&
		PRINTABLE_ASCII.test(wifiPassword)
			? wifiPassword
			: DEFAULT_WIFI_PASSWORD;

	const ascii = (text) => bytesToHex(new TextEncoder().encode(text));
	const payload =
		ascii(pin) +
		ascii(password) +
		intToHex(fullName.length, 1) +
		ascii(fullName);
	return {
		bytes: buildCommand(COMMANDS.SET_PIN_AND_NAME, payload),
		name: fullName,
	};
}
