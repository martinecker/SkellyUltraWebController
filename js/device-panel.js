/**
 * Device panel: connection status, device info, queries, raw commands, PIN
 * and name, volume, classic Bluetooth, and the untested firmware warning
 */

import { ConnectionType } from "./connection-manager.js";
import {
	COMMANDS,
	isTestedFirmware,
	LOG_CLASSES,
	MAX_LIVE_NAME_LENGTH,
	MAX_SETTINGS_RECORDS,
} from "./constants.js";
import {
	buildSetPinAndName,
	liveNameBase,
	liveNameError,
} from "./device-settings.js";
import { $, setText, trySend } from "./dom.js";
import { hideModal, showModal } from "./modal-stack.js";
import { buildCommand, intToHex, parseNumberInput } from "./protocol.js";

export class DevicePanel {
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
		// PIN and name last put into the inputs (see update)
		this.shownPin = null;
		this.shownLiveName = null;
		// Firmware version the untested-firmware warning was shown for
		this._warnedFwVersion = null;
		// The open format dialog's answer, while it is open
		this._formatQuestion = null;
	}

	/**
	 * Wire the query, raw command, PIN/name, volume and classic Bluetooth
	 * controls (call once)
	 */
	initialize() {
		this.initializeFirmwareWarningModal();
		this.initializeQueryButtons();
		this.initializeMediaControls();
	}

	/** The untested firmware warning's OK button */
	initializeFirmwareWarningModal() {
		$("#fwWarningOk")?.addEventListener("click", () => {
			hideModal($("#fwWarningModal"));
		});
	}

	/**
	 * Initialize query buttons
	 */
	initializeQueryButtons() {
		document.querySelectorAll("[data-q]").forEach((btn) => {
			btn.addEventListener("click", async () => {
				if (!this.connection.isConnected()) {
					this.log("Not connected", LOG_CLASSES.WARNING);
					return;
				}
				const tag = btn.getAttribute("data-q");
				await trySend(this.log, `Query ${tag}`, () =>
					this.connection.send(buildCommand(tag)),
				);
			});
		});

		// Get All button - executes all query commands in sequence
		$("#btnGetAll")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			this.log("Executing all queries...");
			const queries = [
				COMMANDS.QUERY_DEVICE_PARAMS,
				COMMANDS.QUERY_LIVE_MODE,
				COMMANDS.QUERY_VOLUME,
				COMMANDS.QUERY_LIVE_NAME,
				COMMANDS.QUERY_VERSION,
				COMMANDS.QUERY_CAPACITY,
				COMMANDS.QUERY_FILE_ORDER,
			];

			const sent = await trySend(this.log, "Get All", async () => {
				for (const tag of queries) {
					await this.connection.send(buildCommand(tag));
					// Give the device a moment between queries
					this.connection.pause(100);
				}
			});
			if (sent) this.log("All queries completed");
		});

		// Raw command send button
		$("#btnSendRaw")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}
			const tag = $("#tag")?.value || COMMANDS.QUERY_DEVICE_PARAMS;
			const payload = $("#payload")?.value || "";
			if (tag.toUpperCase() === COMMANDS.FORMAT_DEVICE) {
				// Erases the device: ask first, as the Format button does
				await this.formatDevice(payload);
				return;
			}
			await trySend(this.log, "Raw command", async () => {
				await this.connection.send(buildCommand(tag, payload));
				this.log(
					`Sent raw command: ${tag} with payload: ${payload || "(empty)"}`,
				);
			});
		});

		// Set Device Name button
		$("#btnSetDeviceName")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			const deviceName = $("#deviceNameInput")?.value || "";
			const nameError = liveNameError(deviceName);
			if (nameError) {
				this.log(nameError, LOG_CLASSES.WARNING);
				return;
			}

			const pin = this.state.device.pinCode || "0000";
			await trySend(this.log, "Set name", () =>
				this.setPinAndName(pin, deviceName),
			);
		});

		// Set PIN button
		$("#btnSetPin")?.addEventListener("click", async () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return;
			}

			const pinInput = $("#pinInput");
			const pin = pinInput?.value || "";

			// Validate PIN: must be exactly 4 digits
			if (!/^\d{4}$/.test(pin)) {
				this.log("PIN must be exactly 4 digits", LOG_CLASSES.WARNING);
				return;
			}

			const deviceNameInput = $("#deviceNameInput");
			const deviceName = deviceNameInput?.value || "";

			// The entered name, else the device's current one
			const btName = deviceName || this.state.device.liveName || "";
			if (!btName) {
				this.log(
					"Device name not available. Enter a device name first.",
					LOG_CLASSES.WARNING,
				);
				return;
			}
			const nameError = liveNameError(btName);
			if (nameError) {
				this.log(nameError, LOG_CLASSES.WARNING);
				return;
			}

			await trySend(this.log, "Set PIN", () => this.setPinAndName(pin, btName));
		});

		// PIN input validation - only allow digits
		const pinInput = $("#pinInput");
		if (pinInput) {
			pinInput.addEventListener("input", (e) => {
				// Remove non-digit characters
				e.target.value = e.target.value.replace(/[^0-9]/g, "");
			});
		}

		$("#btnFormat")?.addEventListener("click", () => this.formatDevice());

		// Device name input: at most MAX_LIVE_NAME_LENGTH (without "(Live)")
		$("#deviceNameInput")?.setAttribute(
			"maxlength",
			String(MAX_LIVE_NAME_LENGTH),
		);
	}

	/**
	 * Ask in the format dialog whether to format the device
	 * @returns {Promise<boolean>} true once Format is pressed; false on
	 *   Cancel or Escape
	 */
	confirmFormat() {
		const modal = $("#formatModal");
		if (!modal) return Promise.resolve(false);
		// Already asking: the open dialog's answer
		if (this._formatQuestion) return this._formatQuestion;
		this._formatQuestion = new Promise((resolve) => {
			const confirm = $("#formatConfirm");
			const cancel = $("#formatCancel");
			const close = (answer) => {
				confirm?.removeEventListener("click", onConfirm);
				cancel?.removeEventListener("click", onCancel);
				hideModal(modal);
				this._formatQuestion = null;
				resolve(answer);
			};
			const onConfirm = () => close(true);
			const onCancel = () => close(false);
			confirm?.addEventListener("click", onConfirm);
			cancel?.addEventListener("click", onCancel);
			showModal(modal, onCancel);
		});
		return this._formatQuestion;
	}

	/**
	 * Format the device (C8) once the user confirms it in the format dialog.
	 * The reply (BBC8) is handled by the parser.
	 * @param {string} [payload="00"] - C8's payload (the raw command's)
	 * @returns {Promise<void>}
	 */
	async formatDevice(payload = "00") {
		// Checked again after the dialog: it may have stayed open meanwhile
		const blocked = () => {
			if (!this.connection.isConnected()) {
				this.log("Not connected", LOG_CLASSES.WARNING);
				return true;
			}
			if (this.state.transfer.inProgress) {
				this.log(
					"A file transfer is running; format once it has finished.",
					LOG_CLASSES.WARNING,
				);
				return true;
			}
			return false;
		};
		if (blocked()) return;
		// The dialog is open already: its answer counts
		if (this._formatQuestion) return;
		if (!(await this.confirmFormat())) {
			this.log("Format cancelled");
			return;
		}
		if (blocked()) return;
		await trySend(this.log, "Format", async () => {
			await this.connection.send(
				buildCommand(COMMANDS.FORMAT_DEVICE, payload || "00"),
			);
			this.log(
				"Format sent (C8); waiting for the device...",
				LOG_CLASSES.WARNING,
			);
		});
	}

	/**
	 * Set the classic Bluetooth PIN and name (AAFB), then read them back.
	 * The device's Wi-Fi password goes back unchanged.
	 * @param {string} pin - 4-digit PIN
	 * @param {string} btName - Name, with or without the "(Live)" suffix
	 */
	async setPinAndName(pin, btName) {
		const { bytes, name } = buildSetPinAndName(
			pin,
			btName,
			this.state.device.wifiPassword,
		);
		await this.connection.send(bytes);
		this.log(`Set PIN to ${pin} with BT name "${name}"`);

		// Query device params to get the updated name and PIN back from the device
		await this.connection.send(buildCommand(COMMANDS.QUERY_LIVE_NAME));
		await this.connection.send(buildCommand(COMMANDS.QUERY_DEVICE_PARAMS));
	}

	/**
	 * Initialize media controls
	 */
	initializeMediaControls() {
		// Volume control - send command immediately on change
		const volRange = $("#volRange");
		const volNum = $("#vol");

		// A drag sends many values; only the latest one still waiting goes out
		const sendVolumeCommand = async (volume) => {
			if (volume === null || !this.connection.isConnected()) {
				return;
			}
			await trySend(this.log, "Set volume", async () => {
				await this.connection.sendLatest(
					"volume",
					buildCommand(COMMANDS.SET_VOLUME, intToHex(volume, 1)),
				);
				this.log(`Set volume to ${volume}`);
			});
		};

		if (volRange && volNum) {
			volRange.addEventListener("input", (e) => {
				volNum.value = e.target.value;
				sendVolumeCommand(parseNumberInput(e.target.value, 0, 100));
			});
			volNum.addEventListener("input", (e) => {
				const volume = parseNumberInput(e.target.value, 0, 100);
				if (volume !== null) volRange.value = volume;
				sendVolumeCommand(volume);
			});
		}

		// Live Mode button
		$("#btnBT")?.addEventListener("click", () =>
			this.sendMediaCommand(COMMANDS.ENABLE_CLASSIC_BT, "01"),
		);
	}

	/**
	 * Send media command
	 */
	async sendMediaCommand(tag, payload) {
		if (!this.connection.isConnected()) {
			this.log("Not connected", LOG_CLASSES.WARNING);
			return;
		}
		await trySend(this.log, `Command ${tag}`, () =>
			this.connection.send(buildCommand(tag, payload)),
		);
	}

	/**
	 * Show the device state: connection status, info, volume, PIN and name,
	 * and the untested firmware warning
	 */
	update(device) {
		if (!device.connected) {
			this.shownPin = null;
			this.shownLiveName = null;
		}

		// Update status
		const statusSpan = $("#status span");
		if (statusSpan) {
			if (device.connected) {
				// Get connection info directly from connection manager
				const deviceInfo = this.connection.getDeviceInfo();

				// Show REST URL if connected via REST proxy
				if (
					deviceInfo &&
					deviceInfo.connectionType === ConnectionType.REST_PROXY &&
					deviceInfo.restUrl
				) {
					statusSpan.textContent = `Connected (via ${deviceInfo.restUrl})`;
				} else {
					statusSpan.textContent = "Connected";
				}
			} else {
				statusSpan.textContent = "Disconnected";
			}
		}

		document.body.classList.toggle("disconnected", !device.connected);

		const btnDisconnect = $("#btnDisconnect");
		if (btnDisconnect) {
			btnDisconnect.disabled = !device.connected;
		}

		const btnConnect = $("#btnConnect");
		if (btnConnect) {
			btnConnect.disabled = device.connected;
		}

		// Update device info
		setText("#statName", device.name || "—");
		setText("#statVersion", device.version ?? "—");
		setText("#statShowMode", device.showMode ?? "—");
		setText(
			"#statChannels",
			device.channels.length ? device.channels.join(", ") : "—",
		);
		setText("#statBtName", device.liveName || "—");

		// Show warning if the detected firmware version hasn't been tested with this app
		if (device.version && device.version !== this._warnedFwVersion) {
			this._warnedFwVersion = device.version;
			if (!isTestedFirmware(this.state.deviceType, device.version)) {
				const el = $("#fwWarningVersion");
				if (el) el.textContent = `${device.version} (${this.state.deviceType})`;
				const modal = $("#fwWarningModal");
				showModal(modal, () => hideModal(modal));
			}
		}
		if (device.volume != null) {
			const volRange = $("#volRange");
			const volNum = $("#vol");
			if (volRange) volRange.value = device.volume;
			if (volNum) volNum.value = device.volume;
		}

		setText(
			"#statCapacity",
			device.capacityKb != null ? `${device.capacityKb} KB remaining` : "—",
		);

		setText("#statFileCount", device.filesReceived ?? "—");

		// Not the file count: each upload over an existing file leaks one
		const records = $("#statSettingsRecords");
		if (records) {
			const count = device.settingsRecords;
			const full = count != null && count >= MAX_SETTINGS_RECORDS;
			records.textContent =
				count != null ? `${count} / ${MAX_SETTINGS_RECORDS}` : "—";
			records.style.color = full ? "var(--warn)" : "";
			records.title = full
				? "The device takes no new file now. Delete files to free records, or format the device with the phone app."
				: `Movement, eye and light records the device holds: one per file, plus one for each upload over an existing file (until the next format). The device takes no new file at ${MAX_SETTINGS_RECORDS} or more.`;
		}

		setText("#statOrder", device.order ? JSON.stringify(device.order) : "—");
		setText("#statPin", device.pinCode || "—");

		// Fill the PIN and name inputs only when the device reports a new
		// value, so other device updates don't overwrite what is being typed
		const pinInput = $("#pinInput");
		if (pinInput && device.pinCode && device.pinCode !== this.shownPin) {
			pinInput.value = device.pinCode;
			this.shownPin = device.pinCode;
		}

		// Device name without the "(Live)" suffix
		const nameInput = $("#deviceNameInput");
		if (
			nameInput &&
			device.liveName &&
			device.liveName !== this.shownLiveName
		) {
			nameInput.value = liveNameBase(device.liveName);
			this.shownLiveName = device.liveName;
		}
	}
}
