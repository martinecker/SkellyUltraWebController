/**
 * File Manager
 * The device's file list and play order, uploads (with the protocol in
 * upload.js), deleting, and restoring a file's settings after an overwrite
 */

import {
	APPLY_ALL_COMMAND_DELAY_MS,
	COMMANDS,
	DEVICE_PROFILES,
	LIGHT_SCENES,
	LOG_CLASSES,
	MAX_PLAY_ORDER_LENGTH,
	RESPONSES,
	TIMEOUTS,
} from "./constants.js";
import { applyFileSettings, currentLightScene } from "./device-settings.js";
import {
	buildCommand,
	buildFilenamePayload,
	intToHex,
	parsePlayOrder,
	parsePlayOrderLength,
} from "./protocol.js";
import { sendAndWait, Uploader } from "./upload.js";

/**
 * The live lights and eye icon with the values a too-long play order broke
 * reset: a light with an unknown mode or a color cycle other than 0/1
 * becomes static white at full brightness, an unknown eye icon the first.
 * @param {Object} profile - DEVICE_PROFILES entry
 * @param {Object} live - state.live (lights, eyeIcon)
 * @returns {{lights: Object[], eyeIcon: number|undefined}} Only the profile's
 *   light channels
 */
export function saneLiveSettings(profile, live) {
	const modeCount = profile?.lightModes?.length || 1;
	const lightCount = profile?.lights?.length || 1;
	const lights = (live.lights || []).slice(0, lightCount).map((light) => {
		const mode = light?.effectMode;
		const broken =
			!Number.isInteger(mode) ||
			mode < 1 ||
			mode > modeCount ||
			![0, 1].includes(light.colorCycle);
		return broken
			? {
					...light,
					effectMode: 1,
					brightness: 255,
					r: 255,
					g: 255,
					b: 255,
					colorCycle: 0,
					effectSpeed: light?.effectSpeed ?? 0,
				}
			: light;
	});
	const eyeCount = profile?.eyeIcons?.length ?? 0;
	const eye = live.eyeIcon;
	const eyeIcon =
		eyeCount && !(Number.isInteger(eye) && eye >= 1 && eye <= eyeCount)
			? 1
			: eye;
	return { lights, eyeIcon };
}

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
			await this.connection.send(buildCommand(COMMANDS.QUERY_FILE_LIST));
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
			await this.connection.send(buildCommand(COMMANDS.QUERY_CAPACITY));
			await this.connection.send(buildCommand(COMMANDS.QUERY_FILE_ORDER));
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
			// With the play order full the device leaves it alone for a new
			// file too; its file count tells that from an overwrite
			const previousFileCount = existingFile
				? null
				: await this.readFileCount();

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
				await this.putNewFileFirst(
					fileName,
					previousOrderNames,
					previousFileCount,
				);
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
				buildCommand(COMMANDS.QUERY_FILE_ORDER),
				RESPONSES.FILE_ORDER,
				TIMEOUTS.ORDER_QUERY,
			);
			this.state.setPlayOrder(
				parsePlayOrder(reply),
				parsePlayOrderLength(reply),
			);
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
	 * Ask the device how many files it has (D2)
	 * @returns {Promise<number|null>} null if it doesn't answer
	 */
	async readFileCount() {
		try {
			const reply = await sendAndWait(
				this.connection,
				buildCommand(COMMANDS.QUERY_CAPACITY),
				RESPONSES.CAPACITY,
				TIMEOUTS.ACK,
			);
			const count = parseInt(reply.slice(12, 14), 16);
			return Number.isInteger(count) ? count : null;
		} catch (error) {
			this.log(
				`No file count from the device (${error.message}).`,
				LOG_CLASSES.WARNING,
			);
			return null;
		}
	}

	/**
	 * After a new upload, make the new file first in the play order and keep
	 * the other files in the order and enabled state they had before. With
	 * MAX_PLAY_ORDER_LENGTH files enabled already, the last one is disabled to
	 * make room. Problems are logged, not thrown, since the upload itself
	 * succeeded.
	 * @param {string} fileName - The uploaded file
	 * @param {string[]} previousOrderNames - Enabled file names before the upload
	 * @param {number|null} [previousFileCount] - The device's file count before
	 *   the upload (D2), null if unknown
	 * @returns {Promise<void>}
	 */
	async putNewFileFirst(
		fileName,
		previousOrderNames,
		previousFileCount = null,
	) {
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
		const all = [...new Set([newFile.serial, ...previous])];
		const wanted = all.slice(0, MAX_PLAY_ORDER_LENGTH);
		const dropped = all.slice(MAX_PLAY_ORDER_LENGTH);
		const current = this.state.device?.order ?? [];
		const same = (a, b) =>
			a.length === b.length && a.every((value, i) => value === b[i]);

		if (same(current, wanted)) return;
		// The device didn't touch the order. It does that for a new file when
		// the order is full, and for an overwrite of a file the list didn't
		// show; the file count (D2, refreshed with the list) tells them apart.
		// Without it the file counts as new: at worst an overwrite moves first.
		if (same(current, previous)) {
			const fileCount = this.state.device?.fileCount;
			const isNew =
				!Number.isInteger(previousFileCount) ||
				!Number.isInteger(fileCount) ||
				fileCount > previousFileCount;
			if (!isNew) return;
		}
		if (dropped.length > 0) {
			const names = dropped.map((s) => this.state.getFile(s)?.name ?? s);
			this.log(
				`At most ${MAX_PLAY_ORDER_LENGTH} files can be enabled, so ${names.join(", ")} was disabled to put ${fileName} first.`,
				LOG_CLASSES.WARNING,
			);
		}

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
			buildCommand(COMMANDS.DELETE_FILE, payload),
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
		let newOrder = this.serialsForNames(orderedNames);
		if (newOrder.length === 0) return true;
		if (newOrder.length > MAX_PLAY_ORDER_LENGTH) {
			// Only from an order that was written too long before
			this.log(
				`The play order had more than ${MAX_PLAY_ORDER_LENGTH} files; keeping the first ${MAX_PLAY_ORDER_LENGTH}.`,
				LOG_CLASSES.WARNING,
			);
			newOrder = newOrder.slice(0, MAX_PLAY_ORDER_LENGTH);
		}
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
	 * @param {Array<number>} enabledSerials - Array of serial numbers in desired
	 *   order: 1 to MAX_PLAY_ORDER_LENGTH. A longer order would be written
	 *   over the device's live settings, so it throws before sending anything.
	 */
	async setFileOrder(enabledSerials) {
		if (!this.connection.isConnected()) {
			this.log("Not connected", LOG_CLASSES.WARNING);
			return;
		}

		const enabledCount = enabledSerials.length;
		if (enabledCount < 1 || enabledCount > MAX_PLAY_ORDER_LENGTH) {
			throw new Error(
				`A play order holds 1 to ${MAX_PLAY_ORDER_LENGTH} files, got ${enabledCount}`,
			);
		}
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
			const filenamePart = buildFilenamePayload(file.name, {
				withLength: true,
			});

			// AA C9 <enabled file count> <file order> 00 <file serial> <filename payload>
			const payload =
				intToHex(enabledCount, 1) +
				intToHex(fileOrder, 1) +
				intToHex(serial, 2) +
				filenamePart;

			await this.connection.send(
				buildCommand(COMMANDS.SET_FILE_ORDER, payload),
			);
			this.log(
				`Set order: serial=${serial} position=${fileOrder}/${enabledCount}`,
			);

			// Give the device a moment between commands
			this.connection.pause(50);
		}

		// Query the new order from device
		this.log("Querying updated file order...");
		await this.connection.send(buildCommand(COMMANDS.QUERY_FILE_ORDER));

		// The order fits now: send the live settings a too-long order
		// overwrote, if that's still to do
		if (this.state.device.orderRepairNeeded) {
			this.state.setPlayOrder(enabledSerials);
			await this.restoreLiveSettingsIfNeeded();
		}
	}

	/**
	 * After a too-long play order, once the order fits, send the live lights
	 * and eye icon again and clear the repair flag
	 * @returns {Promise<void>} Throws if they can't be sent (the flag stays)
	 */
	async restoreLiveSettingsIfNeeded() {
		const { orderRepairNeeded, orderLength } = this.state.device;
		if (!orderRepairNeeded || (orderLength ?? 0) > MAX_PLAY_ORDER_LENGTH) {
			return;
		}
		try {
			await this.restoreLiveSettings();
		} catch (error) {
			throw new Error(
				`The play order fits now, but sending the live settings failed: ${error.message}`,
			);
		}
		// The device may have reported a too-long order again meanwhile
		if ((this.state.device.orderLength ?? 0) > MAX_PLAY_ORDER_LENGTH) return;
		this.state.updateDevice({ orderRepairNeeded: false });
		this.log("Live settings sent again after a too-long play order.");
	}

	/**
	 * Put a too-long play order right: keep its first MAX_PLAY_ORDER_LENGTH
	 * files, then send the live lights and eye icon again, since the long
	 * order was written over them (broken values become static white and
	 * the first eye icon). Movement isn't sent, since that starts a move.
	 * Also only sends the live settings when the order already fits.
	 * @returns {Promise<void>} Throws if the order or settings can't be sent
	 */
	async fixPlayOrder() {
		if (!this.connection.isConnected()) {
			throw new Error("Device not connected");
		}
		// The device's order as it is now
		await this.readOrderedFileNames();
		const order = [...new Set(this.state.device.order ?? [])]
			.filter((serial) => this.state.getFile(serial)?.name?.trim())
			.slice(0, MAX_PLAY_ORDER_LENGTH);
		if ((this.state.device.orderLength ?? 0) > MAX_PLAY_ORDER_LENGTH) {
			if (order.length === 0) {
				throw new Error(
					"None of the files in the play order is in the file list",
				);
			}
			this.log(
				`Shortening the play order from ${this.state.device.orderLength} files to ${JSON.stringify(order)}`,
				LOG_CLASSES.WARNING,
			);
			// Sends the live settings again too
			await this.setFileOrder(order);
			await this.readOrderedFileNames();
			const length = this.state.device.orderLength ?? 0;
			if (length > MAX_PLAY_ORDER_LENGTH) {
				this.state.updateDevice({ orderRepairNeeded: true });
				throw new Error(
					`The device still reports ${length} files in its play order`,
				);
			}
		}
		await this.restoreLiveSettingsIfNeeded();
	}

	/**
	 * Send the live lights and eye icon again with broken values reset, after
	 * a too-long play order overwrote them
	 * @returns {Promise<void>}
	 */
	async restoreLiveSettings() {
		const profile = DEVICE_PROFILES[this.state.deviceType];
		const live = this.state.live;
		if (!live.lights?.length) {
			throw new Error(
				"The live settings haven't been read from the device yet",
			);
		}
		const settings = saneLiveSettings(profile, live);
		await applyFileSettings(this.connection, 0, "", settings, {
			withMovement: false,
			hasEyeImage: profile?.hasEyeImage,
			delayMs: APPLY_ALL_COMMAND_DELAY_MS,
			scene: currentLightScene(
				this.state.deviceType,
				this.state.device?.version,
				Object.values(LIGHT_SCENES).includes(live.scene)
					? live.scene
					: LIGHT_SCENES.CUSTOM,
			),
		});
		this.state.updateLive({
			lights: settings.lights,
			eyeIcon: settings.eyeIcon,
		});
	}
}
