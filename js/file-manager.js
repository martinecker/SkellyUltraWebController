/**
 * File Manager
 * The device's file list and play order, uploads (with the protocol in
 * upload.js), deleting, and restoring a file's settings after an overwrite
 */

import {
	APPLY_ALL_COMMAND_DELAY_MS,
	COMMANDS,
	DEVICE_PROFILES,
	LOG_CLASSES,
	RESPONSES,
	TIMEOUTS,
} from "./constants.js";
import { applyFileSettings, currentLightScene } from "./device-settings.js";
import {
	buildCommand,
	buildFilenamePayload,
	intToHex,
	parsePlayOrder,
} from "./protocol.js";
import { sendAndWait, Uploader } from "./upload.js";

/**
 * The device's files
 */
export class FileManager {
	/**
	 * @param {ConnectionManager} connection - Sends to the device
	 * @param {StateManager} stateManager
	 * @param {Function} logger
	 * @param {Function} [progressCallback] - Upload progress (see Uploader)
	 */
	constructor(connection, stateManager, logger, progressCallback = null) {
		this.connection = connection;
		this.state = stateManager;
		this.log = logger;
		this.uploader = new Uploader(
			connection,
			stateManager,
			logger,
			progressCallback,
		);
	}

	/**
	 * Start fetching file list from device
	 * @returns {Promise<void>}
	 */
	async refreshFileList() {
		if (!this.connection.isConnected()) {
			this.log("Not connected — cannot refresh files.", LOG_CLASSES.WARNING);
			return;
		}

		// Clear old list and start fresh
		this.state.resetFiles();
		this.state.updateFilesMetadata({ activeFetch: true });

		// Set timeout for no response, or an incomplete list (e.g. device-reported
		// count doesn't match the entries it actually sends) — either way, stop
		// waiting so the UI doesn't spin forever. Set before sending, since the
		// whole list can arrive before send() returns.
		const timer = setTimeout(() => {
			if (this.state.files.activeFetch && !this.state.isFileListComplete()) {
				const received = this.state.files.items.size;
				const expected = this.state.files.expected;
				this.state.updateFilesMetadata({ activeFetch: false });
				if (received > 0) {
					this.log(
						`File list incomplete: received ${received} of ${expected} (timeout). Showing partial list.`,
						LOG_CLASSES.WARNING,
					);
				} else {
					this.log("No file info received (timeout).", LOG_CLASSES.WARNING);
				}
			}
		}, TIMEOUTS.FILE_LIST);
		this.state.updateFilesMetadata({ fetchTimer: timer });

		try {
			await this.connection.send(buildCommand(COMMANDS.QUERY_FILE_LIST, "", 8));
		} catch (error) {
			this.log(
				`Couldn't ask for the file list: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
			this.endFetch();
		}
	}

	/**
	 * The device sent its play order (BBD1): that completes a file list
	 * refresh, if one is running
	 */
	orderArrived() {
		if (this.state.files.activeFetch) {
			this.endFetch();
		}
	}

	/**
	 * End the refresh: stop its timeout and enable the file list again
	 */
	endFetch() {
		clearTimeout(this.state.files.fetchTimer);
		this.state.updateFilesMetadata({ activeFetch: false, fetchTimer: null });
	}

	/**
	 * Check if file list is complete and trigger follow-up queries. Called
	 * for every file info (BBD0); asks for capacity and play order once.
	 * Never throws: the parser calls it without waiting.
	 */
	async finalizeFilesIfDone() {
		const files = this.state.files;
		if (!files.activeFetch || !files.expected || files.orderRequested) {
			return;
		}
		if (!this.state.isFileListComplete()) {
			return;
		}

		// Keep activeFetch true - the play order (BBD1) ends the refresh. If
		// it doesn't come, end it after FILE_ORDER so the list isn't stuck.
		clearTimeout(files.fetchTimer);
		const timer = setTimeout(() => {
			if (this.state.files.activeFetch) {
				this.log(
					"No play order received (timeout). Showing the list without it.",
					LOG_CLASSES.WARNING,
				);
				this.endFetch();
			}
		}, TIMEOUTS.FILE_ORDER);
		this.state.updateFilesMetadata({
			lastRefresh: new Date(),
			fetchTimer: timer,
			orderRequested: true,
		});

		// Update the received file count
		const filesReceived = files.items.size;
		this.state.updateDevice({ filesReceived });

		this.log("File list complete ✔", LOG_CLASSES.WARNING);

		// Send follow-up queries - order response will trigger UI update
		try {
			await this.connection.send(buildCommand(COMMANDS.QUERY_CAPACITY, "", 8));
			await this.connection.send(
				buildCommand(COMMANDS.QUERY_FILE_ORDER, "", 8),
			);
		} catch (error) {
			this.log(
				`Couldn't ask for the play order: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
			this.endFetch();
		}
	}

	/**
	 * Chunk size for an upload without an override, from the MTU (for the
	 * transfer dialog's slider)
	 * @returns {number}
	 */
	autoChunkSize() {
		return this.uploader.autoChunkSize();
	}

	/**
	 * Upload file to device
	 * @param {Uint8Array} fileBytes - File data
	 * @param {string} fileName - Target filename
	 * @param {number|null} chunkSizeOverride - Optional chunk size override
	 * @param {number|null} chunkDelayOverride - Optional pause between chunks (ms)
	 * @returns {Promise<void>} Rejects without sending anything if another
	 *   transfer is running (the device takes one at a time). A failure after
	 *   the device accepted the upload sends C4 first (Uploader.upload).
	 *   Failing to restore an overwritten file's settings doesn't fail the
	 *   upload.
	 */
	async sendFile(
		fileBytes,
		fileName,
		chunkSizeOverride = null,
		chunkDelayOverride = null,
	) {
		if (!this.connection.isConnected()) {
			this.log("Not connected — cannot send file.", LOG_CLASSES.WARNING);
			throw new Error("Device not connected");
		}
		if (this.state.transfer.inProgress) {
			this.log("A transfer is already running.", LOG_CLASSES.WARNING);
			throw new Error("A transfer is already running");
		}

		// If this upload overwrites an existing file, the device resets that
		// file's light/movement/eye settings to default. Capture them now so
		// they can be restored once the new upload lands.
		const existingFile = this.state.hasFileName(fileName);

		this.state.startTransfer();

		try {
			// A new file makes the device rewrite the play order, and it gets
			// that wrong (it drops the first entry and lists the last one twice).
			// Remember the order by name, so it can be put right afterwards.
			const previousOrderNames = existingFile
				? null
				: await this.readOrderedFileNames();

			await this.uploader.upload(
				fileBytes,
				fileName,
				chunkSizeOverride,
				chunkDelayOverride,
			);

			// If this was an overwrite, restore the previous light/movement/eye
			// settings right away — the device resets them to default on upload.
			// The upload itself is done, so a failure here only gets logged.
			if (existingFile) {
				try {
					await this.restoreFileSettings(
						existingFile.cluster,
						fileName,
						existingFile,
					);
				} catch (error) {
					this.log(
						`Failed to restore the file's settings: ${error.message}`,
						LOG_CLASSES.WARNING,
					);
				}
			}

			// Refresh file list
			this.refreshFileList();

			if (previousOrderNames) {
				await this.putNewFileFirst(fileName, previousOrderNames);
			}

			// Verify the restored settings actually stuck, since these are
			// unacknowledged writes the device can silently drop.
			if (existingFile) {
				const updatedFile = await this.waitForFileByName(fileName);
				if (updatedFile) {
					this.verifyRestoredSettings(existingFile, updatedFile);
				} else {
					this.log(
						"Could not verify restored settings — file not found after refresh.",
						LOG_CLASSES.WARNING,
					);
				}
			}
		} catch (error) {
			this.log(`File send error: ${error.message}`, LOG_CLASSES.WARNING);
			throw error;
		} finally {
			this.state.endTransfer();
		}
	}

	/**
	 * Cancel the upload that is running, if any
	 * @returns {Promise<void>}
	 */
	cancelTransfer() {
		return this.uploader.cancel();
	}

	/**
	 * Ask the device for its play order (D1) and return the enabled file names
	 * in that order. The cached order can be stale (another app or Skelly
	 * session may have changed it), so it is only used if the device doesn't
	 * answer.
	 * @returns {Promise<string[]|null>} null if no play order is known
	 */
	async readOrderedFileNames() {
		try {
			const reply = await sendAndWait(
				this.connection,
				buildCommand(COMMANDS.QUERY_FILE_ORDER, "", 8),
				RESPONSES.FILE_ORDER,
				TIMEOUTS.ORDER_QUERY,
			);
			this.state.updateDevice({ order: parsePlayOrder(reply) });
		} catch (error) {
			this.log(
				`No play order from the device (${error.message}); using the last one read.`,
				LOG_CLASSES.WARNING,
			);
		}
		return this.orderedFileNames();
	}

	/**
	 * Wait until ALL named files appear in the file list state, or timeout.
	 * Used after a delete to confirm the refreshed list has arrived before
	 * mapping names to their new (renumbered) serials.
	 * @param {string[]} names
	 * @param {number} timeoutMs
	 * @returns {Promise<boolean>} true if all found before timeout
	 */
	async waitForFilesByName(names, timeoutMs = TIMEOUTS.FILE_LIST) {
		const found = await this.state.waitForFiles(
			() => names.every((name) => this.state.hasFileName(name)),
			timeoutMs,
		);
		return found !== null;
	}

	/**
	 * The serials the files with these names have now (the device renumbers
	 * files on upload and delete); names not in the list are left out
	 * @param {string[]} names
	 * @returns {number[]}
	 */
	serialsForNames(names) {
		return names
			.map((name) => this.state.hasFileName(name)?.serial)
			.filter((serial) => serial != null);
	}

	/**
	 * Return the names of the enabled files, in play order
	 * @returns {string[]|null} null if the play order hasn't been read yet
	 */
	orderedFileNames() {
		const order = this.state.device?.order;
		if (!order) return null;
		return order
			.map((serial) => this.state.getFile(serial)?.name)
			.filter(Boolean);
	}

	/**
	 * Wait until a file list refresh has finished, including the play order
	 * that follows the list. Call right after refreshFileList().
	 * @param {number} timeoutMs
	 * @returns {Promise<boolean>} true if the full list and order arrived
	 */
	async waitForFileListRefresh(timeoutMs = TIMEOUTS.FILE_LIST + 2000) {
		// refreshFileList() sets activeFetch before its first await, so a false
		// here means it never started (not connected)
		const ended = await this.state.waitForFiles(
			() => !this.state.files.activeFetch,
			timeoutMs,
		);
		return ended !== null && this.state.isFileListComplete();
	}

	/**
	 * After a new upload, make the new file first in the play order and keep
	 * the other files in the order and enabled state they had before.
	 * Problems are logged, not thrown, since the upload itself succeeded.
	 * @param {string} fileName - The uploaded file
	 * @param {string[]} previousOrderNames - Enabled file names before the upload
	 * @returns {Promise<void>}
	 */
	async putNewFileFirst(fileName, previousOrderNames) {
		if (!(await this.waitForFileListRefresh())) {
			this.log(
				"File list refresh didn't finish; play order left as the device set it.",
				LOG_CLASSES.WARNING,
			);
			return;
		}

		const newFile = this.state.hasFileName(fileName);
		if (!newFile) {
			this.log(
				`${fileName} isn't in the file list; play order left as the device set it.`,
				LOG_CLASSES.WARNING,
			);
			return;
		}

		// Map the names to the serials the device uses now
		const previous = this.serialsForNames(previousOrderNames);
		const wanted = [...new Set([newFile.serial, ...previous])];
		const current = this.state.device?.order ?? [];
		const same = (a, b) =>
			a.length === b.length && a.every((value, i) => value === b[i]);

		// Nothing to do if the order is right, or if the device didn't touch it
		// (the file was there already, under a name the list didn't show)
		if (same(current, wanted) || same(current, previous)) return;

		this.log(
			`Device changed the play order from ${JSON.stringify(previous)} to ${JSON.stringify(current)} on upload; setting ${JSON.stringify(wanted)}`,
		);
		try {
			await this.setFileOrder(wanted);
		} catch (error) {
			this.log(
				`Failed to put the play order right: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
		}
	}

	/**
	 * Wait until the named file appears in the file list state, or timeout.
	 * Used after an overwrite to check the restored settings in the
	 * refreshed list (the restore itself uses the file's old cluster).
	 * @param {string} fileName
	 * @param {number} timeoutMs
	 * @returns {Promise<Object|null>} File object or null on timeout
	 */
	async waitForFileByName(fileName, timeoutMs = TIMEOUTS.FILE_LIST) {
		return this.state.waitForFiles(
			() => this.state.hasFileName(fileName),
			timeoutMs,
		);
	}

	/**
	 * Re-send a file's light/movement/eye settings after an overwrite, since
	 * the device resets them to default whenever a file is re-uploaded.
	 * @param {number} cluster - Device-assigned cluster for the file
	 * @param {string} fileName - Filename (for the name payload)
	 * @param {Object} savedFile - Previously captured file record (lights/action/eye)
	 * @returns {Promise<void>}
	 */
	async restoreFileSettings(cluster, fileName, savedFile) {
		this.log("Restoring saved settings after overwrite...");

		// The raw file record can carry up to 6 light channel slots regardless
		// of device type; only restore as many as this device actually has.
		const profile = DEVICE_PROFILES[this.state.deviceType];
		const lightCount = profile?.lights?.length || 1;

		await applyFileSettings(
			this.connection,
			cluster,
			fileName,
			{
				action: savedFile.action,
				eyeIcon: savedFile.eyeIcon ?? 1,
				lights: (savedFile.lights || []).slice(0, lightCount),
			},
			{
				hasEyeImage: profile?.hasEyeImage,
				delayMs: APPLY_ALL_COMMAND_DELAY_MS,
				scene: currentLightScene(
					this.state.deviceType,
					this.state.device?.version,
					savedFile.scene,
				),
			},
		);

		this.log("Settings restored ✔");
	}

	/**
	 * Compare a refreshed file record against the settings that were saved
	 * before an overwrite and warn if any didn't stick — restoreFileSettings
	 * uses unacknowledged writes the device can silently drop.
	 * @param {Object} expected - Previously captured file record
	 * @param {Object} actual - Freshly refreshed file record
	 */
	verifyRestoredSettings(expected, actual) {
		const profile = DEVICE_PROFILES[this.state.deviceType];
		const lightCount = profile?.lights?.length || 1;
		const mismatches = [];

		const expectedAction = expected.action || 0;
		const actualAction = actual.action || 0;
		if (expectedAction !== actualAction) {
			mismatches.push(
				`movement (expected ${expectedAction}, got ${actualAction})`,
			);
		}

		if (profile?.hasEyeImage) {
			const expectedEye = expected.eyeIcon ?? 1;
			const actualEye = actual.eyeIcon ?? 1;
			if (expectedEye !== actualEye) {
				mismatches.push(`eye icon (expected ${expectedEye}, got ${actualEye})`);
			}
		}

		for (let ch = 0; ch < lightCount; ch++) {
			const exp = expected.lights?.[ch];
			const act = actual.lights?.[ch];
			if (!exp) continue;
			if (!act) {
				mismatches.push(`light ${ch} (missing after refresh)`);
				continue;
			}
			const fields = ["brightness", "effectMode", "r", "g", "b", "colorCycle"];
			if ((exp.effectMode || 1) !== 1) fields.push("effectSpeed");
			for (const field of fields) {
				if ((exp[field] || 0) !== (act[field] || 0)) {
					mismatches.push(
						`light ${ch} ${field} (expected ${exp[field]}, got ${act[field]})`,
					);
				}
			}
		}

		if (mismatches.length > 0) {
			this.log(
				`Settings did not fully stick after overwrite: ${mismatches.join("; ")}. Use Apply All in the Edit view to retry.`,
				LOG_CLASSES.WARNING,
			);
		} else {
			this.log("Restored settings verified ✔");
		}
	}

	/**
	 * Delete a file
	 * @param {number} serial - File serial number
	 * @param {number} cluster - File cluster
	 * @returns {Promise<boolean>} Whether the device deleted it (BBC7 failed
	 *   byte 0). Throws if the command can't be sent or isn't answered.
	 */
	async deleteFile(serial, cluster) {
		const payload = intToHex(serial, 2) + intToHex(cluster, 4);
		this.log(
			`Delete request (C7) serial=${serial} cluster=${cluster}`,
			LOG_CLASSES.WARNING,
		);
		const reply = await sendAndWait(
			this.connection,
			buildCommand(COMMANDS.DELETE_FILE, payload, 8),
			RESPONSES.DELETE_FILE,
			TIMEOUTS.ACK,
		);
		return parseInt(reply.slice(4, 6), 16) === 0;
	}

	/**
	 * Delete a file and keep the play order of the others. The device
	 * renumbers the files after a delete (the serials above the deleted one
	 * move down by 1), so the order is remembered by name, the list is
	 * refreshed and the order set again with the new serials. Problems with
	 * the order are logged, not thrown, since the delete itself succeeded.
	 * @param {number} serial - File serial number
	 * @param {number} cluster - File cluster
	 * @returns {Promise<boolean>} Whether the device deleted it. Throws if the
	 *   delete can't be sent or isn't answered.
	 */
	async deleteFileKeepingOrder(serial, cluster) {
		// Before the refresh clears the list
		const orderedNames = (this.state.device?.order ?? [])
			.filter((s) => s !== serial)
			.map((s) => this.state.getFile(s)?.name)
			.filter(Boolean);

		if (!(await this.deleteFile(serial, cluster))) return false;

		this.log("Delete confirmed, refreshing file list...", LOG_CLASSES.WARNING);
		this.refreshFileList();
		if (orderedNames.length === 0) return true;

		if (!(await this.waitForFilesByName(orderedNames))) {
			this.log(
				"File list refresh timed out; play order update skipped.",
				LOG_CLASSES.WARNING,
			);
			return true;
		}
		const newOrder = this.serialsForNames(orderedNames);
		if (newOrder.length === 0) return true;
		this.log(
			`Updating play order with renumbered serials: ${JSON.stringify(newOrder)}`,
		);
		try {
			await this.setFileOrder(newOrder);
		} catch (error) {
			this.log(
				`Failed to set the play order after the delete: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
		}
		return true;
	}

	/**
	 * Update file order on device by sending C9 commands for each enabled file
	 * @param {Array<number>} enabledSerials - Array of serial numbers in desired order
	 */
	async setFileOrder(enabledSerials) {
		if (!this.connection.isConnected()) {
			this.log("Not connected", LOG_CLASSES.WARNING);
			return;
		}

		const enabledCount = enabledSerials.length;
		this.log(`Updating file order with ${enabledCount} enabled files...`);

		// Validate all files first before sending any commands
		for (const serial of enabledSerials) {
			const file = this.state.getFile(serial);

			if (!file) {
				this.log(
					`Error: File ${serial} not found in state`,
					LOG_CLASSES.WARNING,
				);
				return;
			}

			if (!file.name?.trim()) {
				this.log(
					`Error: File ${serial} has no name, cannot update order`,
					LOG_CLASSES.WARNING,
				);
				return;
			}
		}

		// All files validated, now send C9 commands
		for (let i = 0; i < enabledSerials.length; i++) {
			const serial = enabledSerials[i];
			const file = this.state.getFile(serial);
			const fileOrder = i + 1; // 1-indexed position
			const { fullPayload: filenamePart } = buildFilenamePayload(file.name, {
				withLength: true,
			});

			// AA C9 <enabled file count> <file order> 00 <file serial> <filename payload>
			const payload =
				intToHex(enabledCount, 1) +
				intToHex(fileOrder, 1) +
				intToHex(serial, 2) +
				filenamePart;

			await this.connection.send(
				buildCommand(COMMANDS.SET_FILE_ORDER, payload, 8),
			);
			this.log(
				`Set order: serial=${serial} position=${fileOrder}/${enabledCount}`,
			);

			// Give the device a moment between commands
			this.connection.pause(50);
		}

		// Query the new order from device
		this.log("Querying updated file order...");
		await this.connection.send(buildCommand(COMMANDS.QUERY_FILE_ORDER, "", 8));
	}
}
