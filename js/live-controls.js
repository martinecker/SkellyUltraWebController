/**
 * Live controls: movements, eye, lights and light scene of live mode
 * (cluster 0), and showing what the device reports (BBE1)
 */

import { DEVICE_PROFILES, DEVICE_TYPES, LOG_CLASSES } from "./constants.js";
import {
	buildSetAllLights,
	isScenePreset,
	sendSetEyeIcon,
	sendSetLightBrightness,
	sendSetLightMode,
	sendSetLightRgb,
	sendSetLightSpeed,
	sendSetMovementAction,
	supportsLightScenes,
} from "./device-settings.js";
import { $, trySend } from "./dom.js";
import { buildEyeGrid, selectEye } from "./eye-grid.js";
import { LightControls } from "./light-controls.js";
import { bindMovementGrid, bitsFromParts, showMovement } from "./movement.js";
import { uiSpeedToDevice } from "./protocol.js";

export class LiveControls {
	/**
	 * @param {Object} options
	 * @param {ConnectionManager} options.connection
	 * @param {StateManager} options.state
	 * @param {Function} options.log - log(message, className)
	 */
	constructor({ connection, state, log }) {
		this.connection = connection;
		this.state = state;
		this.log = log;
		this.selectedEye = 1;
		// The light groups: each change goes to the device at once
		this.lights = new LightControls({
			prefix: "light",
			container: "#liveLights",
			scenePrefix: "live",
			compact: true,
			onChange: this.lightSenders(),
		});
	}

	/**
	 * Wire the scene picker and eye grid (call once; lights and movements
	 * are built per profile)
	 */
	initialize() {
		this.buildEyeGrid();

		// Light scene picker (scene firmware only, see updateScenePicker)
		$("#liveScene")?.addEventListener("change", async (e) => {
			const scene = parseInt(e.target.value, 10);
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				this.updateScenePicker();
				return;
			}
			const shownColors = this.lights.readColors();
			const customColors = this.lights.customColors;
			const previousScene = this.state.live.scene;
			this.lights.showSceneColors(previousScene, scene);
			// Set before sending so a device update meanwhile sees the new scene.
			// No notify: that would reset the light controls to the last report.
			this.state.live.scene = scene;
			this.updateScenePicker();
			try {
				await this.sendLights(scene);
			} catch (error) {
				this.log(
					`Set light scene failed: ${error.message}`,
					LOG_CLASSES.WARNING,
				);
				this.state.live.scene = previousScene;
				this.lights.showColors(shownColors);
				this.lights.customColors = customColors;
				this.updateScenePicker();
			}
		});

		// Live eye grid selection - send command immediately
		const apEyeGrid = $("#apEyeGrid");
		if (apEyeGrid) {
			apEyeGrid.addEventListener("click", async (e) => {
				const cell = e.target.closest(".eye-opt");
				if (!cell) return;

				this.selectedEye = parseInt(cell.dataset.eye, 10);
				selectEye(apEyeGrid, this.selectedEye);

				// Send command immediately if connected
				if (!this.connection.isConnected()) {
					this.log("Not connected", LOG_CLASSES.WARNING);
					return;
				}

				const eye = this.selectedEye;
				await trySend(this.log, "Set eye", async () => {
					await sendSetEyeIcon(this.connection, 0, "", eye);
					this.log(`Set eye to ${eye} (live mode)`);
				});
			});
		}
	}

	/** The active device profile */
	get profile() {
		return (
			DEVICE_PROFILES[this.state.deviceType] ||
			DEVICE_PROFILES[DEVICE_TYPES.SKELLY]
		);
	}

	/**
	 * Build the live light controls, one group per light of the profile,
	 * showing what the device last reported, if anything
	 * @param {Object} profile - DEVICE_PROFILES entry
	 */
	buildLights(profile) {
		this.lights.build(profile);
		for (const ch of this.lights.channels) {
			const reported = this.state.live.lights?.[ch];
			if (reported) this.lights.showLight(ch, reported);
		}
	}

	/**
	 * What a live light change sends (cluster 0, no file name = live). While
	 * a scene preset is on, brightness, effect and speed go as F1 instead.
	 */
	lightSenders() {
		const canSend = () =>
			this.connection.isConnected() && !this.sendLightsInScene();
		// A color the user sets turns color cycle off; the cycle button doesn't
		const sendColor = ({ channel, label }, stopCycle) =>
			trySend(this.log, `Set ${label} color`, async () => {
				if (!this.connection.isConnected()) return;
				if (stopCycle) this.lights.setColorCycle(channel, false);
				const { r, g, b, colorCycle } = this.lights.readColor(channel);
				await sendSetLightRgb(
					this.latest(`color:${channel}`),
					0,
					"",
					channel,
					r,
					g,
					b,
					colorCycle,
				);
				this.log(
					`Set ${label} color to RGB(${r}, ${g}, ${b}) with cycle ${colorCycle ? "ON" : "OFF"}`,
				);
			});
		return {
			brightness: ({ channel, label }, brightness) =>
				trySend(this.log, `Set ${label} brightness`, async () => {
					if (!canSend()) return;
					await sendSetLightBrightness(
						this.latest(`brightness:${channel}`),
						0,
						"",
						channel,
						brightness,
					);
					this.log(`Set ${label} brightness to ${brightness}`);
				}),
			speed: ({ channel, label }, uiSpeed) =>
				trySend(this.log, `Set ${label} speed`, async () => {
					if (!canSend()) return;
					const deviceSpeed = uiSpeedToDevice(uiSpeed);
					await sendSetLightSpeed(
						this.latest(`speed:${channel}`),
						0,
						"",
						channel,
						deviceSpeed,
					);
					this.log(`Set ${label} speed to ${uiSpeed} (device: ${deviceSpeed})`);
				}),
			color: (light) => sendColor(light, true),
			mode: async ({ channel, label }, mode) => {
				if (!canSend()) return;
				await trySend(this.log, `Set ${label} mode`, async () => {
					await sendSetLightMode(this.connection, 0, "", channel, mode);
					const modeLabel = this.profile.lightModes[mode - 1];
					this.log(`Set ${label} mode to ${mode} (${modeLabel ?? "?"})`);
				});
			},
			cycle: async (light) => {
				if (!this.connection.isConnected()) {
					this.log("Not connected", LOG_CLASSES.WARNING);
					return;
				}
				const { channel } = light;
				this.lights.setColorCycle(channel, !this.lights.colorCycle(channel));
				await sendColor(light, false);
			},
		};
	}

	/**
	 * A stand-in for the connection whose sends replace a still-queued send
	 * with the same key (ConnectionManager.sendLatest), for controls that
	 * send a value many times per second while dragged
	 * @param {string} key - What the sends set, e.g. "brightness:0"
	 * @returns {{send: (bytes: Uint8Array) => Promise<void>}}
	 */
	latest(key) {
		return { send: (bytes) => this.connection.sendLatest(key, bytes) };
	}

	/**
	 * A preset the device reported (BBE1): keep what the controls show as
	 * the custom colors (unless already kept) and show the scene's colors.
	 * Runs again once the firmware version is known, since BBE1 comes first.
	 */
	showReportedSceneColors() {
		const scene = this.state.live.scene;
		if (
			isScenePreset(scene) &&
			supportsLightScenes(this.state.deviceType, this.state.device?.version)
		) {
			if (!this.lights.customColors) {
				this.lights.customColors = this.lights.readColors();
			}
			this.lights.showColors(this.lights.sceneColors(scene));
		} else if (Number.isInteger(scene)) {
			this.lights.customColors = null; // Custom: the controls show its colors
		}
	}

	/**
	 * Send every live light channel and the scene in one F1 (cluster 0).
	 * @param {number} scene - LIGHT_SCENES value
	 */
	async sendLights(scene) {
		const lights = this.lights.readLights();
		await this.connection.sendLatest(
			"lights",
			buildSetAllLights(lights, 0, scene),
		);
		this.log(
			`Set all lights (F1) scene=${scene}: ${lights
				.map(
					(l, ch) =>
						`ch${ch} mode=${l.effectMode} brightness=${l.brightness} speed=${l.effectSpeed}`,
				)
				.join(", ")}`,
		);
	}

	/**
	 * While a scene preset is on, a live brightness, effect or speed change
	 * goes out as F1 with that scene, so the scene stays on. (Whether the
	 * per-channel commands would end the scene is untested.)
	 * @returns {boolean} true when it sent F1 (the caller sends nothing else)
	 */
	sendLightsInScene() {
		const scene = this.state.live.scene;
		if (
			!isScenePreset(scene) ||
			!supportsLightScenes(this.state.deviceType, this.state.device?.version)
		) {
			return false;
		}
		this.sendLights(scene).catch((error) =>
			this.log(`Set all lights failed: ${error.message}`, LOG_CLASSES.WARNING),
		);
		return true;
	}

	/**
	 * Show the live scene picker on scene firmware once the device reported
	 * its scene (BBE1), and gray out color and color cycle while a scene
	 * preset plays its own colors.
	 */
	updateScenePicker() {
		this.lights.showScene(
			this.state.live.scene,
			supportsLightScenes(this.state.deviceType, this.state.device?.version),
		);
	}

	/**
	 * Bind the live movement grid (#liveMove): each change goes to the
	 * device at once. Call again after the grid's buttons are rebuilt.
	 */
	bindMovement() {
		bindMovementGrid($("#liveMove"), (parts) =>
			trySend(this.log, "Set movement", async () => {
				if (!this.connection.isConnected()) return;
				const bits = bitsFromParts(this.profile, parts);
				await sendSetMovementAction(this.connection, 0, "", bits);
				this.log(
					parts.length > 0
						? `Applied movement: ${parts.join(", ")}`
						: "Disabled movement",
				);
			}),
		);
	}

	/**
	 * Build the live eye grid for the active profile
	 */
	buildEyeGrid() {
		buildEyeGrid($("#apEyeGrid"), this.state.deviceType, this.selectedEye);
	}

	/**
	 * Show the live state the device reported
	 * @param {Object} live - state.live
	 */
	update(live) {
		// Movement icons from the action bitfield
		if (live.action != null) {
			const bits = parseInt(live.action, 10);
			if (!Number.isNaN(bits)) showMovement($("#liveMove"), this.profile, bits);
		}

		// Eye icon selection
		if (live.eyeIcon != null) {
			this.selectedEye = live.eyeIcon;
			selectEye($("#apEyeGrid"), live.eyeIcon);
		}

		// Light settings, for the profile's lights
		if (Array.isArray(live.lights)) {
			for (const ch of this.lights.channels) {
				if (live.lights[ch]) this.lights.showLight(ch, live.lights[ch]);
			}
		}

		this.showReportedSceneColors();
		this.updateScenePicker();
	}

	/**
	 * Scene colors and picker after a device update: the firmware version
	 * decides whether scenes exist
	 */
	updateForDevice(device) {
		if (!device.connected) this.lights.customColors = null;
		else this.showReportedSceneColors();
		this.updateScenePicker();
	}
}
