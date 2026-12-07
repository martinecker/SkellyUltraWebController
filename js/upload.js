/**
 * Upload protocol: free space (D2), start (C0), chunks (C1), end (C2),
 * confirm (C3) and cancel (C4), with the phone app's handling of lost
 * chunks and retries with smaller chunks. See PROTOCOL.md in the Home
 * Assistant integration repo.
 */

import {
	COMMANDS,
	LOG_CLASSES,
	MAX_SETTINGS_RECORDS,
	RESPONSES,
	TIMEOUTS,
	TRANSFER_CONFIG,
} from "./constants.js";
import {
	buildCommand,
	buildFilenamePayload,
	chunkToHex,
	intToHex,
	sleep,
} from "./protocol.js";

/**
 * Send a command and wait for its reply. The wait starts before the send,
 * since the reply can arrive before send() returns (the REST proxy polls
 * for it separately).
 * @param {ConnectionManager} connection
 * @param {Uint8Array} commandBytes - Command to send
 * @param {string} prefix - Reply prefix to wait for
 * @param {number} timeoutMs - Timeout in milliseconds
 * @returns {Promise<string>} - Reply hex string
 */
export async function sendAndWait(connection, commandBytes, prefix, timeoutMs) {
	const reply = connection.waitForResponse(prefix, timeoutMs);
	try {
		await connection.send(commandBytes);
	} catch (error) {
		reply.catch(() => {}); // It times out unanswered
		throw error;
	}

	return reply;
}

/**
 * The device's replies to chunks (BBC1) and to C2 (BBC2) during one upload
 * attempt, in arrival order
 */
class TransferReports {
	constructor(connection) {
		this.chunkReports = []; // { lost, index }
		this.ends = []; // failed byte of each BBC2
		this.stop = connection.onNotification((hex) => {
			if (hex.startsWith(RESPONSES.CHUNK_DROPPED)) {
				this.chunkReports.push({
					lost: parseInt(hex.slice(4, 6), 16),
					index: parseInt(hex.slice(6, 10), 16),
				});
			} else if (hex.startsWith(RESPONSES.TRANSFER_END)) {
				this.ends.push(parseInt(hex.slice(4, 6), 16));
			}
		});
	}

	takeChunkReports() {
		return this.chunkReports.splice(0);
	}

	hasFailedEnd() {
		return this.ends.some((failed) => failed !== 0);
	}

	/** The first failed BBC2, removed; null if there is none */
	takeFailedEnd() {
		const at = this.ends.findIndex((failed) => failed !== 0);
		return at < 0 ? null : this.ends.splice(at, 1)[0];
	}

	/** The first BBC2, removed; null if there is none */
	takeEnd() {
		return this.ends.length > 0 ? this.ends.shift() : null;
	}

	/** Drop all buffered BBC2s */
	clearEnds() {
		this.ends.length = 0;
	}
}

/** The device's loss reports (BBC1 lost = 1) during one upload attempt */
export class LossTracker {
	constructor() {
		this.count = 0; // loss reports, repeats not counted
		this.pending = null; // resend from here, not yet done
		this.lastIndex = null; // index of the latest report
		this.lastTime = 0;
	}

	/**
	 * Take one BBC1. lost = 0 means no loss (the app ignores it too). A
	 * repeat of the latest report within REPEAT_WINDOW_MS counts once, like
	 * in the app.
	 * @returns {boolean} whether it is a new loss report
	 */
	note(lost, index, now) {
		if (lost === 0) {
			return false;
		}
		if (
			index === this.lastIndex &&
			now - this.lastTime < TRANSFER_CONFIG.REPEAT_WINDOW_MS
		) {
			return false;
		}
		this.count += 1;
		this.pending = index;
		this.lastIndex = index;
		this.lastTime = now;
		return true;
	}
}

/**
 * Uploads files to the device, one at a time
 */
export class Uploader {
	/**
	 * @param {ConnectionManager} connection
	 * @param {StateManager} stateManager - Its transfer state says whether
	 *   the upload was cancelled
	 * @param {Function} logger
	 * @param {Function|null} progressCallback - (chunksSent, chunkCount)
	 */
	constructor(connection, stateManager, logger, progressCallback = null) {
		this.connection = connection;
		this.state = stateManager;
		this.log = logger;
		this.onProgress = progressCallback;
	}

	/**
	 * The chunk size the MTU allows (a whole C1 frame fills one write, like
	 * the app's), capped at the tested maximum; the default if the MTU is
	 * unknown. Doesn't log, so the UI can show it.
	 * @returns {number} Chunk size in bytes
	 */
	autoChunkSize() {
		const mtu = this.connection.getMtuSize();
		if (typeof mtu === "number" && mtu > 0) {
			return Math.min(
				mtu - TRANSFER_CONFIG.CHUNK_OVERHEAD,
				TRANSFER_CONFIG.MAX_CHUNK_SIZE,
			);
		}
		return TRANSFER_CONFIG.DEFAULT_CHUNK_SIZE;
	}

	/**
	 * Determine safe chunk size based on BLE MTU
	 * @param {number|null} override - Optional override chunk size from user
	 * @returns {number} Safe chunk size in bytes
	 */
	getChunkSize(override = null) {
		// If user has specified an override, use it
		if (
			override !== null &&
			typeof override === "number" &&
			override >= TRANSFER_CONFIG.MIN_CHUNK_SIZE &&
			override <= TRANSFER_CONFIG.MAX_CHUNK_SIZE
		) {
			this.log(`Using override chunk size: ${override} bytes`);
			return override;
		}

		const chunkSize = this.autoChunkSize();
		const mtu = this.connection.getMtuSize();
		this.log(
			mtu > 0
				? `Using MTU-based chunk size: ${chunkSize} bytes (MTU=${mtu})`
				: `Using default chunk size: ${chunkSize} bytes (MTU unknown)`,
		);
		return chunkSize;
	}

	/**
	 * Pause between chunks: the override if it's in range, else
	 * TRANSFER_CONFIG.CHUNK_DELAY_MS
	 * @param {number|null} override - Optional override from the user (ms)
	 * @returns {number} Pause in ms
	 */
	getChunkDelay(override = null) {
		if (
			typeof override === "number" &&
			override >= TRANSFER_CONFIG.MIN_CHUNK_DELAY_MS &&
			override <= TRANSFER_CONFIG.MAX_CHUNK_DELAY_MS
		) {
			this.log(`Using override chunk delay: ${override} ms`);
			return override;
		}
		return TRANSFER_CONFIG.CHUNK_DELAY_MS;
	}

	/**
	 * Throw if the device has no room for a file of this size, like the app
	 * (D2 before C0): it needs free space for the file and a free settings
	 * record (fewer than MAX_SETTINGS_RECORDS). If the device doesn't answer,
	 * the upload goes ahead.
	 * @param {number} size - File size in bytes
	 * @param {Object} [options]
	 * @param {boolean} [options.replacing=false] - A file the caller deletes
	 *   before the upload frees a record. Its space isn't counted, since the
	 *   device doesn't report a file's size.
	 * @returns {Promise<void>}
	 */
	async checkFreeSpace(size, { replacing = false } = {}) {
		let reply;
		try {
			reply = await sendAndWait(
				this.connection,
				buildCommand(COMMANDS.QUERY_CAPACITY),
				RESPONSES.CAPACITY,
				TIMEOUTS.ACK,
			);
		} catch (error) {
			this.log(
				`Couldn't read the free space, uploading anyway: ${error.message}`,
				LOG_CLASSES.WARNING,
			);
			return;
		}
		const freeKB = parseInt(reply.slice(4, 12), 16);
		const records = parseInt(reply.slice(12, 14), 16);
		if (records - (replacing ? 1 : 0) >= MAX_SETTINGS_RECORDS) {
			throw new Error(
				`The device holds ${records} file settings records and takes no new file at ${MAX_SETTINGS_RECORDS} or more. Delete files, or format the device, to make room.`,
			);
		}
		// The app divides by 1000. If the device's KB are 1024 bytes, that
		// overestimates a little, which is safe.
		const neededKB = Math.ceil(size / 1000);
		if (neededKB >= freeKB) {
			throw new Error(
				`Not enough space on the device: the file needs ${neededKB} KB, ${freeKB} KB are free. Delete files to make room.`,
			);
		}
	}

	/**
	 * Upload a file: D2 (free space), then C0, the chunks (C1) and C2,
	 * starting over with smaller chunks if the device keeps losing them, then
	 * C3. Doesn't check whether another transfer runs (FileManager.sendFile
	 * does).
	 * @param {Uint8Array} fileBytes - File data
	 * @param {string} fileName - Name on the device
	 * @param {number|null} chunkSizeOverride - Chunk size the user asked for
	 * @param {number|null} chunkDelayOverride - Pause between chunks (ms)
	 * @returns {Promise<void>} Rejects on failure; if the device had accepted
	 *   the upload, C4 closes it first (unless Cancel already did)
	 */
	async upload(fileBytes, fileName, chunkSizeOverride, chunkDelayOverride) {
		// Whether the device has an upload open (C0 accepted, not yet confirmed
		// or cancelled), so a failure can close it with C4
		const upload = { open: false };

		try {
			const size = fileBytes.length;
			let chunkSize = this.getChunkSize(chunkSizeOverride);
			const chunkDelay = this.getChunkDelay(chunkDelayOverride);

			// Like the phone app: refuse a file the device has no room for.
			// Overwrites are checked too.
			await this.checkFreeSpace(size);

			// === Phases 1-3: Start (C0), Data Chunks (C1), End (C2) ===
			// If the device keeps losing chunks, start over with smaller ones
			for (let attempt = 1; ; attempt++) {
				if (
					await this.sendOnce(
						fileBytes,
						fileName,
						chunkSize,
						chunkDelay,
						upload,
					)
				) {
					break;
				}
				if (attempt >= TRANSFER_CONFIG.MAX_ATTEMPTS) {
					// Leave nothing open on the device
					upload.open = false;
					await this.connection.send(buildCommand(COMMANDS.CANCEL_SEND));
					throw new Error(
						`Transfer failed after ${attempt} attempts with smaller chunks`,
					);
				}
				chunkSize = Math.max(
					TRANSFER_CONFIG.MIN_CHUNK_SIZE,
					Math.floor(chunkSize / 2),
				);
				this.log(
					`Transfer failed, starting over with ${chunkSize}-byte chunks (retry ${attempt}/${TRANSFER_CONFIG.MAX_ATTEMPTS - 1})`,
					LOG_CLASSES.WARNING,
				);
				upload.open = false;
				await this.connection.send(buildCommand(COMMANDS.CANCEL_SEND));
				await sleep(1000); // Give the device time to reset
				this.checkTransferGoing();
			}

			// === Phase 4: Confirm Transfer (C3) ===
			const c3Payload = buildFilenamePayload(fileName);
			const c3Response = await sendAndWait(
				this.connection,
				buildCommand(COMMANDS.CONFIRM_FILE, c3Payload),
				RESPONSES.TRANSFER_CONFIRM,
				TIMEOUTS.ACK,
			);
			const c3Failed = parseInt(c3Response.slice(4, 6), 16);
			if (c3Failed !== 0) {
				throw new Error("Device failed to confirm transfer");
			}
			upload.open = false;

			this.log("File transfer complete ✔", LOG_CLASSES.WARNING);
		} catch (error) {
			// Close the upload on the device, unless Cancel already did
			if (upload.open && !this.state.transfer.cancel) {
				await this.connection
					.send(buildCommand(COMMANDS.CANCEL_SEND))
					.catch(() => {});
			}
			throw error;
		}
	}

	/**
	 * One upload attempt: C0, the chunks (C1) and C2, resending lost chunks
	 * like the phone app (see TRANSFER_CONFIG.LOSS_WAIT_MS).
	 * @param {{open: boolean}} upload - Set to open once the device accepts C0
	 * @returns {Promise<boolean>} true once BBC2 says ok; false if the device
	 *   kept losing chunks, so the caller starts over with smaller ones
	 */
	async sendOnce(fileBytes, fileName, chunkSize, chunkDelay, upload) {
		const size = fileBytes.length;
		const maxPackets = Math.ceil(size / chunkSize);
		const filenamePart = buildFilenamePayload(fileName);
		const c0Payload =
			intToHex(size, 4) + intToHex(maxPackets, 2) + filenamePart;
		const c0Response = await sendAndWait(
			this.connection,
			buildCommand(COMMANDS.START_SEND_DATA, c0Payload),
			RESPONSES.START_TRANSFER,
			TIMEOUTS.ACK,
		);
		if (parseInt(c0Response.slice(4, 6), 16) !== 0) {
			throw new Error("Device rejected transfer start");
		}
		upload.open = true;

		// Only replies from this attempt count
		const reports = new TransferReports(this.connection);
		try {
			// Resume from last written position if applicable
			const c0Written = parseInt(c0Response.slice(6, 14), 16) || 0;
			let index = Math.floor(c0Written / chunkSize);
			if (index > 0) {
				this.log(
					`Resuming at chunk ${index} (written=${c0Written})`,
					LOG_CLASSES.WARNING,
				);
			}

			const losses = new LossTracker();
			let failedEnds = 0;
			for (;;) {
				const sent = await this.sendChunks(
					reports,
					losses,
					fileBytes,
					index,
					chunkSize,
					chunkDelay,
				);
				if (!sent) {
					return false;
				}

				// Unless the device already ended it while chunks were being sent
				let failed = reports.takeFailedEnd();
				if (failed === null) {
					await this.connection.send(buildCommand(COMMANDS.END_SEND_DATA));
					failed = await this.waitForEnd(reports);
				}
				if (failed === 0) {
					return true;
				}

				// Like the app: resend from the last lost chunk. Without a loss
				// report nobody knows what is missing, so all of it.
				failedEnds += 1;
				this.noteChunkReports(reports, losses);
				index = losses.lastIndex ?? 0;
				this.log(
					`Device reported the transfer failed (${failedEnds}/${TRANSFER_CONFIG.MAX_FAILED_ENDS}); resending from chunk ${index}`,
					LOG_CLASSES.WARNING,
				);
				if (failedEnds >= TRANSFER_CONFIG.MAX_FAILED_ENDS) {
					return false;
				}
				losses.pending = index;
				index = await this.waitOutLosses(reports, losses);
				if (index === null) {
					return false;
				}
				// A BBC2 still buffered now answers an earlier C2 (e.g. one that
				// crossed an early failed BBC2); don't take it for this round's
				reports.clearEnds();
			}
		} finally {
			reports.stop();
		}
	}

	/**
	 * Send chunks from index on, going back after a loss report. Stops early
	 * when the device ends the transfer as failed (left for the caller).
	 * @returns {Promise<boolean>} false after more than MAX_LOSSES losses
	 */
	async sendChunks(reports, losses, fileBytes, index, chunkSize, chunkDelay) {
		const maxPackets = Math.ceil(fileBytes.length / chunkSize);
		for (;;) {
			this.checkTransferGoing();

			if (reports.hasFailedEnd()) {
				this.log(
					`Device ended the transfer at chunk ${index} of ${maxPackets}`,
					LOG_CLASSES.WARNING,
				);
				return true;
			}

			this.noteChunkReports(reports, losses);
			if (losses.pending !== null) {
				const resume = await this.waitOutLosses(reports, losses);
				if (resume === null) {
					return false;
				}
				index = resume;
				continue;
			}

			if (index >= maxPackets) {
				return true;
			}

			const dataHex = chunkToHex(fileBytes, index * chunkSize, chunkSize);
			await this.connection.send(
				buildCommand(COMMANDS.SEND_DATA_CHUNK, intToHex(index, 2) + dataHex, 0),
			);
			index += 1;

			if (this.onProgress) {
				this.onProgress(index, maxPackets);
			}

			await sleep(chunkDelay);
		}
	}

	/**
	 * Note the BBC1s received so far
	 * @returns {boolean} whether one was a new loss report
	 */
	noteChunkReports(reports, losses) {
		let found = false;
		for (const { lost, index } of reports.takeChunkReports()) {
			if (losses.note(lost, index, Date.now())) {
				found = true;
				this.log(
					`Device lost chunk ${index} (loss ${losses.count}/${TRANSFER_CONFIG.MAX_LOSSES})`,
					LOG_CLASSES.WARNING,
				);
			}
		}
		return found;
	}

	/**
	 * Pause after a loss like the app: LOSS_WAIT_MS + RESUME_WAIT_MS after
	 * the latest new loss report
	 * @returns {Promise<number|null>} the chunk to resend from; null after
	 *   more than MAX_LOSSES loss reports
	 */
	async waitOutLosses(reports, losses) {
		const pause = TRANSFER_CONFIG.LOSS_WAIT_MS + TRANSFER_CONFIG.RESUME_WAIT_MS;
		let resumeAt = Date.now() + pause;
		for (;;) {
			if (losses.count > TRANSFER_CONFIG.MAX_LOSSES) {
				this.log(
					`Device lost ${losses.count} chunks; giving up`,
					LOG_CLASSES.WARNING,
				);
				return null;
			}
			this.checkTransferGoing();
			const remaining = resumeAt - Date.now();
			if (remaining <= 0) {
				break;
			}
			await sleep(Math.min(100, remaining));
			if (this.noteChunkReports(reports, losses)) {
				resumeAt = Date.now() + pause;
			}
		}
		const index = losses.pending ?? 0;
		losses.pending = null;
		this.log(`Resending from chunk ${index}`, LOG_CLASSES.WARNING);
		return index;
	}

	/**
	 * Wait for the BBC2 that answers C2
	 * @returns {Promise<number>} its failed byte
	 */
	async waitForEnd(reports) {
		const deadline = Date.now() + TIMEOUTS.FILE_TRANSFER;
		for (;;) {
			const failed = reports.takeEnd();
			if (failed !== null) {
				return failed;
			}
			this.checkTransferGoing();
			if (Date.now() >= deadline) {
				throw new Error("Timeout waiting for transfer end acknowledgment");
			}
			await sleep(50);
		}
	}

	/** Throw if the upload was cancelled or the connection is gone */
	checkTransferGoing() {
		if (!this.connection.isConnected()) {
			throw new Error("Disconnected during transfer");
		}
		if (this.state.transfer.cancel) {
			throw new Error("Transfer cancelled");
		}
	}

	/**
	 * Cancel the upload that is running, if any: the attempt stops at its
	 * next step, and C4 tells the device
	 * @returns {Promise<void>}
	 */
	async cancel() {
		if (!this.state.transfer.inProgress) {
			return;
		}

		this.state.cancelTransfer();

		if (this.connection.isConnected()) {
			try {
				await this.connection.send(buildCommand(COMMANDS.CANCEL_SEND));
			} catch (error) {
				this.log(`Cancel command error: ${error.message}`, LOG_CLASSES.WARNING);
			}
		}
	}
}
