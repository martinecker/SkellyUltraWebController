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
	 * After a format: read the file list, the device parameters (show mode)
	 * and the Bluetooth name again, all of which the format changed. While a
	 * transfer runs, the list is left alone (the upload relies on it).
	 * @returns {Promise<void>}
	 */
	async readAfterFormat() {
		if (!this.state.transfer.inProgress) this.refreshFileList();
		try {
			// Give the device a moment between queries
			for (const tag of [
				COMMANDS.QUERY_DEVICE_PARAMS,
				COMMANDS.QUERY_LIVE_NAME,
			]) {
				this.connection.pause(50);
				await this.connection.send(buildCommand(tag));
			}
		} catch (error) {
			this.log(
				`Couldn't read the device after the format: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
		}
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
	 *   A file with the same name on the device is replaced: deleted first,
	 *   since an overwrite leaks its settings record, then its settings and
	 *   play order place are restored (restoreReplacedFile). Failing to
	 *   restore them doesn't fail the upload.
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

		// The list shown says whether this upload replaces a file; the
		// device's list, read below, decides
		const cachedFile = this.newestFileNamed(fileName);

		this.state.startTransfer();

		// The file this upload replaces, once its delete was sent, and the
		// enabled file names before it
		let replacing = null;
		try {
			// A new file makes the device rewrite the play order, and it gets
			// that wrong (it drops the first entry and lists the last one twice);
			// with the order full it leaves it alone, the new file disabled.
			// Remember the order by name, so it can be put right afterwards.
			// The list shown may not know the file, so the device's list
			// decides whether it's new (without it, the order is left alone).
			let previousOrderNames = null;
			let existingFile = null;
			this.refreshFileList();
			if (await this.waitForFileListRefresh()) {
				existingFile = this.newestFileNamed(fileName);
				// Only the device's order: the cached one may name other files
				previousOrderNames = existingFile
					? this.orderedFileNames()
					: await this.readOrderedFileNames({ useCached: false });
			} else if (cachedFile) {
				// The old file is deleted first, which needs the device's list
				throw new Error(
					`Couldn't read the device's file list to replace ${fileName}`,
				);
			} else {
				this.log(
					"File list refresh didn't finish (a device without files sends none); the play order won't be put right after the upload.",
					LOG_CLASSES.WARNING,
				);
			}

			if (existingFile) {
				// The device takes an upload under an existing name, but keeps
				// the old file's settings record as well as the new one's until
				// the next format, and misbehaves past about 30 records. So the
				// old file is deleted first, which frees its record; refuse
				// before it's gone.
				await this.uploader.checkFreeSpace(fileBytes.length, {
					replacing: true,
				});
				this.log(`Deleting the old ${fileName} to replace it...`);
				replacing = {
					file: existingFile,
					previousOrderNames,
					// Files of this name the device had (names needn't be unique)
					oldClusters: [...this.state.files.items.values()]
						.filter((file) => file.name === fileName)
						.map((file) => file.cluster),
					deleted: false,
				};
				if (
					!(await this.deleteFile(existingFile.serial, existingFile.cluster))
				) {
					// The device says it's still there: nothing to tidy
					replacing = null;
					throw new Error(
						`The device didn't delete the old ${fileName}, so it wasn't replaced`,
					);
				}
				replacing.deleted = true;
			}

			await this.uploader.upload(
				fileBytes,
				fileName,
				chunkSizeOverride,
				chunkDelayOverride,
			);

			// Refresh file list
			this.refreshFileList();

			if (existingFile) {
				await this.restoreReplacedFile(existingFile, previousOrderNames);
			} else if (previousOrderNames) {
				await this.putNewFileFirst(fileName, previousOrderNames);
			}
		} catch (error) {
			// A failed upload, or a delete that timed out but went through,
			// leaves the old file deleted
			if (replacing) {
				const outcome = await this.tidyAfterFailedReplace(replacing);
				const note = {
					landed:
						"The old file was deleted before the upload, but the new one is on the device, with the old one's settings.",
					deleted: "The old file was deleted before the upload.",
					unknown: replacing.deleted
						? "The old file was deleted before the upload."
						: "The old file may have been deleted.",
				}[outcome];
				if (note) {
					error.message = `${error.message.replace(/\.$/, "")}. ${note}`;
				}
			}
			this.log(`File send error: ${error.message}`, LOG_CLASSES.WARNING);
			throw error;
		} finally {
			this.state.endTransfer();
		}
	}

	/**
	 * The file with exactly this name that the device listed last (the
	 * highest serial: an upload adds a file at the top), or null. Exact,
	 * unlike state.hasFileName: a replace mustn't delete a file whose name
	 * differs in case.
	 * @param {string} name
	 * @returns {Object|null}
	 */
	newestFileNamed(name) {
		let newest = null;
		for (const file of this.state.files.items.values()) {
			if (file.name === name && (!newest || file.serial > newest.serial)) {
				newest = file;
			}
		}
		return newest;
	}

	/**
	 * The serials the enabled files with these names have now, each once, at
	 * most MAX_PLAY_ORDER_LENGTH (a play order read from the device can list
	 * a file twice)
	 * @param {string[]} names
	 * @returns {number[]}
	 */
	orderForNames(names) {
		const serials = names
			.map((name) => this.newestFileNamed(name)?.serial)
			.filter((serial) => serial != null);
		return [...new Set(serials)].slice(0, MAX_PLAY_ORDER_LENGTH);
	}

	/**
	 * Read the file list after a replace failed. If the old file is gone (the
	 * upload failed after the delete, or the delete timed out but went
	 * through), the device has renumbered the files above it and kept its
	 * play order entry, which then points at another file: write the order
	 * the other files had. If the new file landed anyway (the upload failed
	 * at its end), give it the old file's settings and place. Problems are
	 * logged, not thrown.
	 * @param {Object} replacing
	 * @param {Object} replacing.file - The old file's record
	 * @param {string[]|null} replacing.previousOrderNames - Enabled file names
	 *   before the delete
	 * @param {number[]} replacing.oldClusters - Clusters of the files with
	 *   this name before the delete
	 * @returns {Promise<string>} "kept" (the old file is still there),
	 *   "deleted", "landed" (the new file is there) or "unknown" (the list
	 *   couldn't be read)
	 */
	async tidyAfterFailedReplace({ file, previousOrderNames, oldClusters }) {
		this.refreshFileList();
		if (!(await this.waitForFileListRefresh())) {
			this.log(
				"File list refresh didn't finish after the failed replace; play order left as the device set it.",
				LOG_CLASSES.WARNING,
			);
			return "unknown";
		}
		const files = [...this.state.files.items.values()];
		if (
			files.some(
				(other) => other.name === file.name && other.cluster === file.cluster,
			)
		) {
			return "kept";
		}
		if (
			files.some(
				(other) =>
					other.name === file.name && !oldClusters.includes(other.cluster),
			)
		) {
			this.refreshFileList();
			await this.restoreReplacedFile(file, previousOrderNames);
			return "landed";
		}
		const wanted = this.orderForNames(
			(previousOrderNames ?? []).filter((name) => name !== file.name),
		);
		const current = this.state.device?.order ?? [];
		const same =
			current.length === wanted.length &&
			current.every((serial, i) => serial === wanted[i]);
		if (wanted.length > 0 && !same) {
			try {
				await this.setFileOrder(wanted);
			} catch (error) {
				this.log(
					`Failed to put the play order right: ${error.message}`,
					LOG_CLASSES.WARNING,
				);
			}
		}
		return "deleted";
	}

	/**
	 * After an upload that replaced a deleted file, give the new file the old
	 * one's settings and place in the play order, and check that the
	 * settings stuck. Problems are logged, not thrown, since the upload
	 * itself succeeded. Call right after refreshFileList().
	 * @param {Object} oldFile - The deleted file's record, with its settings
	 * @param {string[]|null} previousOrderNames - Enabled file names before
	 *   the delete
	 * @returns {Promise<void>}
	 */
	async restoreReplacedFile(oldFile, previousOrderNames) {
		const fileName = oldFile.name;
		if (!(await this.waitForFileListRefresh())) {
			this.log(
				`File list refresh didn't finish; ${fileName}'s settings and play order place weren't restored.`,
				LOG_CLASSES.WARNING,
			);
			return;
		}
		const newFile = this.newestFileNamed(fileName);
		if (!newFile) {
			this.log(
				`${fileName} isn't in the file list; its settings and play order place weren't restored.`,
				LOG_CLASSES.WARNING,
			);
			return;
		}

		try {
			await this.restoreFileSettings(newFile.cluster, fileName, oldFile);
		} catch (error) {
			this.log(
				`Failed to restore the file's settings: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
		}

		// Verify the restored settings actually stuck, since these are
		// unacknowledged writes the device can silently drop. Before the play
		// order is written: the device's answer to the order query that
		// follows would end this refresh early.
		this.refreshFileList();
		const updatedFile = (await this.waitForFileListRefresh())
			? this.newestFileNamed(fileName)
			: null;
		if (updatedFile) {
			this.verifyRestoredSettings(oldFile, updatedFile);
		} else {
			this.log(
				"Could not verify restored settings — file not found after refresh. Play order left as the device set it.",
				LOG_CLASSES.WARNING,
			);
			return;
		}

		// The names map to the serials the device uses now, the old file's
		// name to the new file
		const wanted = this.orderForNames(previousOrderNames ?? []);
		const current = this.state.device?.order ?? [];
		const same =
			current.length === wanted.length &&
			current.every((serial, i) => serial === wanted[i]);
		if (wanted.length > 0 && !same) {
			this.log(
				`Play order after replacing ${fileName} is ${JSON.stringify(current)}; setting ${JSON.stringify(wanted)}`,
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
	 * answer, unless `useCached` is false.
	 * @param {Object} [options]
	 * @param {boolean} [options.useCached=true] - Fall back to the last order
	 *   read if the device doesn't answer
	 * @returns {Promise<string[]|null>} null if no play order is known
	 */
	async readOrderedFileNames({ useCached = true } = {}) {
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
				`No play order from the device (${error.message})${useCached ? "; using the last one read" : ""}.`,
				LOG_CLASSES.WARNING,
			);
			if (!useCached) return null;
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
	 * the other files in the order and enabled state they had before. With
	 * MAX_PLAY_ORDER_LENGTH files enabled already, the last one is disabled to
	 * make room. Problems are logged, not thrown, since the upload itself
	 * succeeded.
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

		const newFile = this.newestFileNamed(fileName);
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
		if (dropped.length > 0) {
			const names = dropped.map((s) => this.state.getFile(s)?.name ?? s);
			this.log(
				`At most ${MAX_PLAY_ORDER_LENGTH} files can be enabled, so ${names.join(", ")} was disabled to put ${fileName} first.`,
				LOG_CLASSES.WARNING,
			);
		}

		this.log(
			same(current, previous)
				? `Device left the play order as ${JSON.stringify(current)} on upload; setting ${JSON.stringify(wanted)}`
				: `Device changed the play order from ${JSON.stringify(previous)} to ${JSON.stringify(current)} on upload; setting ${JSON.stringify(wanted)}`,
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
