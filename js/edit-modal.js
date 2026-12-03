/**
 * Edit Modal Manager
 * Handles the per-file edit modal functionality
 */

import {
	APPLY_ALL_COMMAND_DELAY_MS,
	DEVICE_PROFILES,
	DEVICE_TYPES,
	LOG_CLASSES,
} from "./constants.js";
import {
	applyFileSettings,
	currentLightScene,
	supportsLightScenes,
} from "./device-settings.js";
import { $, trySend } from "./dom.js";
import { buildEyeGrid, selectEye } from "./eye-grid.js";
import { LightControls } from "./light-controls.js";
import { hideModal, showModal } from "./modal-stack.js";
import {
	bindMovementGrid,
	bitsFromParts,
	selectedParts,
	showMovement,
} from "./movement.js";

// A light's settings when the file list gave none: torso (channel 0) blue,
// the others red, as the dialog always started
const DEFAULT_LIGHT = {
	brightness: 200,
	effectMode: 1,
	effectSpeed: 0,
	r: 255,
	g: 0,
	b: 0,
	colorCycle: 0,
};
function defaultLight(channel) {
	return channel === 0
		? { ...DEFAULT_LIGHT, r: 0, b: 255 }
		: { ...DEFAULT_LIGHT };
}

/**
 * Edit Modal Manager Class
 */
export class EditModalManager {
	constructor(bleManager, stateManager, fileManager, logger) {
		this.connection = bleManager;
		this.state = stateManager;
		this.fileManager = fileManager;
		this.mainLogger = logger;

		// Current edit state
		this.currentFile = {
			serial: null,
			cluster: 0,
			name: "",
			eyeIcon: 1,
			scene: null, // LIGHT_SCENES value from the file list; null: unknown
		};
		// The light groups, read by Apply All
		this.lights = new LightControls({
			prefix: "edLight",
			container: "#edLights",
			scenePrefix: "ed",
			defaultLight,
		});

		this.initializeModal();
	}

	/**
	 * Initialize the edit modal and all its handlers
	 */
	initializeModal() {
		// Get modal elements
		this.modal = $("#editModal");
		this.eyeGrid = $("#eyeGrid");
		this.logElement = $("#edLog");

		if (!this.modal) {
			console.warn("Edit modal not found in DOM");
			return;
		}

		// Initialize all handlers (the light controls are built per device
		// profile, see buildLights)
		this.initializeMovementControls();
		this.initializeColorControls();
		this.initializeEyeGrid();
		this.initializeFileControls();
		this.initializeActionButtons();
	}

	/**
	 * Log to both main log and edit modal log
	 */
	log(message, className = "normal") {
		// Log to main page
		this.mainLogger(message, className);

		// Also log to edit modal if open
		if (this.logElement) {
			const div = document.createElement("div");
			div.className = `line ${className}`;
			const time = new Date().toLocaleTimeString();
			div.textContent = `[${time}] ${message}`;
			this.logElement.appendChild(div);

			// Auto-scroll to bottom
			this.logElement.scrollTop = this.logElement.scrollHeight;
		}
	}

	/** The active device profile */
	get profile() {
		return (
			DEVICE_PROFILES[this.state.deviceType] ||
			DEVICE_PROFILES[DEVICE_TYPES.SKELLY]
		);
	}

	/** Light channel numbers of the active profile */
	get channels() {
		return this.profile.lights.map((light) => light.channel);
	}

	/**
	 * Build the light controls, one group per light of the profile, and
	 * bind them. Nothing is sent until Apply All.
	 * @param {Object} profile - DEVICE_PROFILES entry
	 */
	buildLights(profile) {
		this.lights.build(profile);
	}

	/**
	 * Bind the movement grid (#edMove); Apply All reads it. Call again after
	 * the grid's buttons are rebuilt.
	 */
	initializeMovementControls() {
		bindMovementGrid($("#edMove"));
	}

	/**
	 * Initialize color/RGB controls
	 */
	initializeColorControls() {
		// Light scene picker: Apply All sends it with the lights (F1)
		$("#edScene")?.addEventListener("change", (e) => {
			const from = this.currentFile.scene;
			this.currentFile.scene = parseInt(e.target.value, 10);
			this.lights.showSceneColors(from, this.currentFile.scene);
			this.updateSceneControls();
		});

		// Note: Individual apply buttons removed - use "Apply All Settings" button instead
	}

	/**
	 * Show the scene picker on scene firmware when the file list gave the
	 * file's scene, and gray out color and color cycle while a scene preset
	 * plays its own colors (the colors are still sent and kept).
	 */
	updateSceneControls() {
		this.lights.showScene(
			this.currentFile.scene,
			supportsLightScenes(this.state.deviceType, this.state.device?.version),
		);
	}

	/**
	 * Initialize eye icon grid
	 */
	initializeEyeGrid() {
		if (!this.eyeGrid) return;

		// Build eye grid on initialization
		this.buildEyeGrid();

		// Eye selection handler
		this.eyeGrid.addEventListener("click", (e) => {
			const cell = e.target.closest(".eye-opt");
			if (!cell) return;

			this.currentFile.eyeIcon = parseInt(cell.dataset.eye, 10);
			selectEye(this.eyeGrid, this.currentFile.eyeIcon);
		});
	}

	/**
	 * Build the eye icon grid
	 */
	buildEyeGrid() {
		buildEyeGrid(this.eyeGrid, this.state.deviceType);
	}

	/**
	 * Initialize file-related controls
	 */
	initializeFileControls() {
		// Replace File button
		$("#btnReplaceFile")?.addEventListener("click", () => {
			if (this._onReplaceFile) {
				this._onReplaceFile(this.currentFile.name);
			}
		});
	}

	/**
	 * Set the callback invoked when user clicks Replace File.
	 * @param {function(string):void} fn - receives the current filename
	 */
	setReplaceFileHandler(fn) {
		this._onReplaceFile = fn;
	}

	/**
	 * Initialize action buttons
	 */
	initializeActionButtons() {
		// Close button
		$("#edClose")?.addEventListener("click", () => this.close());
		$("#edCloseTop")?.addEventListener("click", () => this.close());

		// Delete button (C7)
		$("#edDelete")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			const delName = $("#edName")?.value || `serial #${$("#edSerial")?.value}`;
			if (!confirm(`Delete "${delName}" from device? This cannot be undone.`))
				return;

			const serial = Math.max(0, parseInt($("#edSerial")?.value || "0", 10));
			const cluster = Math.max(0, parseInt($("#edCluster")?.value || "0", 10));

			// Disable delete button and show waiting state
			const deleteBtn = $("#edDelete");
			if (deleteBtn) {
				deleteBtn.disabled = true;
				deleteBtn.textContent = "Deleting...";
			}

			// Send C7, then put the play order back with the new serials
			let success = false;
			try {
				success = await this.fileManager.deleteFileKeepingOrder(
					serial,
					cluster,
				);
				if (!success) {
					this.log("Device reported the delete failed", LOG_CLASSES.WARNING);
				}
			} catch (error) {
				this.log(`Delete failed: ${error.message}`, LOG_CLASSES.WARNING);
			} finally {
				if (deleteBtn) {
					deleteBtn.disabled = false;
					deleteBtn.textContent = "Delete";
				}
			}

			if (success) this.close();
		});

		// Apply All button - sends all settings to device
		$("#edApplyAll")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			const cluster = Math.max(0, parseInt($("#edCluster")?.value || "0", 10));
			const name = ($("#edName")?.value || "").trim();

			this.log("Applying all settings to device...", LOG_CLASSES.INFO);

			// Movement bitfield from the selected toggle icons
			const actionBits = bitsFromParts(
				this.profile,
				selectedParts($("#edMove")),
			);

			// The profile's lights, in channel order from 0 (e.g. Lily has 1,
			// Skelly has 2)
			const profile = this.profile;
			const lights = this.lights.readLights();

			// On a failure the dialog stays open with its log, to try again
			const applied = await trySend(
				(message, className) => this.log(message, className),
				"Apply All",
				() =>
					applyFileSettings(
						this.connection,
						cluster,
						name,
						{
							action: actionBits,
							eyeIcon: this.currentFile.eyeIcon,
							lights,
						},
						{
							hasEyeImage: profile?.hasEyeImage,
							delayMs: APPLY_ALL_COMMAND_DELAY_MS,
							onStep: (label) => this.log(`✓ ${label}`),
							scene: currentLightScene(
								this.state.deviceType,
								this.state.device?.version,
								this.currentFile.scene,
							),
						},
					),
			);
			if (!applied) return;

			this.log(
				`All settings applied successfully for file "${name || "(no name)"}"`,
				LOG_CLASSES.SUCCESS,
			);

			// Refresh the file list to show updated data
			this.log("Refreshing file list from device...");
			await this.fileManager.refreshFileList();

			this.close();
		});
	}

	/**
	 * Open the edit modal for a specific file
	 */
	open(file) {
		if (!file) return;

		// Store current file data
		this.currentFile.serial = file.serial;
		this.currentFile.cluster = file.cluster;
		this.currentFile.name = file.name || "";
		this.currentFile.eyeIcon = file.eyeIcon || 1;
		this.currentFile.scene = file.scene ?? null;

		// Populate form fields
		if ($("#edSerial")) $("#edSerial").value = file.serial;
		if ($("#edCluster")) $("#edCluster").value = file.cluster;
		if ($("#edName")) $("#edName").value = file.name || "";

		// Lights from the file list, or the defaults
		for (const ch of this.channels) {
			this.lights.showLight(ch, file.lights?.[ch] ?? defaultLight(ch));
		}

		// Movement from the action bitfield
		showMovement($("#edMove"), this.profile, file.action || 0);

		// Update eye grid selection
		selectEye(this.eyeGrid, this.currentFile.eyeIcon);

		// A file in a preset: its colors are kept as the custom ones
		this.lights.customColors = null;
		if (
			supportsLightScenes(this.state.deviceType, this.state.device?.version)
		) {
			this.lights.showSceneColors(null, this.currentFile.scene);
		}
		this.updateSceneControls();

		// Clear the log when opening
		if (this.logElement) {
			this.logElement.innerHTML = "";
		}

		// Show modal
		// Escape closes it while it is the top dialog
		showModal(this.modal, () => this.close());
	}

	/**
	 * Close the edit modal
	 */
	close() {
		hideModal(this.modal);
	}
}
