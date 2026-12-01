// Shared test helpers: a fake device connection with scripted replies, frame
// builders with CRC, and a state + parser + file manager setup. Not a test
// file itself (node --test only runs *.test.js here).

import { FileManager } from "../js/file-manager.js";
import {
	bytesToHex,
	crc8,
	hexToBytes,
	intToHex,
	utf16leHex,
} from "../js/protocol.js";
import { ProtocolParser } from "../js/protocol-parser.js";
import { StateManager } from "../js/state-manager.js";

/** Lets queued promise callbacks (awaited sends, replies) run */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A device notification: tag, payload and the CRC over both.
 * @param {string} tag - e.g. "BBE1"
 * @param {string} payload - Hex
 */
export function frame(tag, payload = "") {
	const body = tag + payload;
	return body + crc8(hexToBytes(body));
}

/** Hex of an ASCII string */
export const asciiHex = (text) =>
	Buffer.from(text, "ascii").toString("hex").toUpperCase();

/** One light channel: static, full brightness, blue, no cycle, speed 0 */
export const STATIC_BLUE = "01FF0000FF0000";

/**
 * A file info notification (BBD0).
 * @param {object} file
 * @param {number|null} file.scene - null: v66 layout without the scene byte
 *   (marker at byte 57 instead of 58)
 */
export function fileInfo({
	serial,
	total,
	name,
	cluster = 1000 + serial,
	action = 0xff,
	lights = STATIC_BLUE.repeat(6),
	eyeIcon = 1,
	scene = 0,
	position = serial,
}) {
	return frame(
		"BBD0",
		intToHex(serial, 2) +
			intToHex(cluster, 4) +
			intToHex(total, 2) +
			"0000" +
			intToHex(action, 1) +
			lights +
			intToHex(eyeIcon, 1) +
			(scene === null ? "" : intToHex(scene, 1)) +
			intToHex(position, 1) +
			"5C55" +
			utf16leHex(name),
	);
}

/**
 * A live status notification (BBE1).
 * @param {object} live
 * @param {number|null} live.scene - null: firmware without the scene byte
 */
export function liveStatus({
	action = 0,
	lights = STATIC_BLUE.repeat(6),
	eyeIcon = 1,
	scene = 0,
}) {
	return frame(
		"BBE1",
		intToHex(action, 1) +
			lights +
			intToHex(eyeIcon, 1) +
			(scene === null ? "" : intToHex(scene, 1)),
	);
}

/**
 * A fake device connection. It records each frame sent (`frames`, full hex)
 * and its command tag (`sent`), answers a command from `replies`, and throws
 * on sends of a tag in `failTags`. A reply is the reply hex, a list of them,
 * or a function of the frame sent that returns either (or null: no reply);
 * replies arrive on the next turn. Commands without a reply get none:
 * waitForResponse times out after its timeout (use mock.timers to skip it).
 * @param {object} [options]
 * @param {Object<string, string|string[]|Function>} [options.replies]
 * @param {string[]} [options.failTags]
 */
export function fakeConnection({ replies = {}, failTags = [] } = {}) {
	const handlers = new Set();
	const notify = (hex) => {
		for (const handler of [...handlers]) handler(hex);
	};
	return {
		sent: [],
		frames: [],
		isConnected: () => true,
		getMtuSize: () => null,
		pause() {},
		/** Deliver a notification as if the device sent it */
		notify,
		onNotification(handler) {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
		async send(bytes) {
			const hex = bytesToHex(bytes);
			const tag = hex.slice(0, 4);
			if (failTags.includes(tag)) {
				throw new Error("GATT operation failed");
			}
			this.sent.push(tag);
			this.frames.push(hex);
			let reply = replies[tag] ?? null;
			if (typeof reply === "function") reply = reply(hex);
			if (reply === null) return;
			const answers = Array.isArray(reply) ? reply : [reply];
			setImmediate(() => {
				for (const answer of answers) notify(answer);
			});
		},
		waitForResponse(prefix, timeoutMs) {
			return new Promise((resolve, reject) => {
				const stop = () => {
					handlers.delete(handler);
					clearTimeout(timer);
				};
				const handler = (hex) => {
					if (!hex.startsWith(prefix)) return;
					stop();
					resolve(hex);
				};
				const timer = setTimeout(() => {
					stop();
					reject(new Error(`Timeout waiting for ${prefix}`));
				}, timeoutMs);
				handlers.add(handler);
			});
		},
	};
}

/**
 * State (connected), a fake connection, a file manager and a parser wired
 * together (the parser sees what the device sends); everything logged goes
 * to `logs`.
 * @param {object} [options] - fakeConnection options
 */
export function setup(options) {
	const state = new StateManager();
	state.setConnected(true);
	const connection = fakeConnection(options);
	const logs = [];
	const log = (message) => logs.push(message);
	const fileManager = new FileManager(connection, state, log);
	const parser = new ProtocolParser(state, fileManager, log);
	connection.onNotification((hex) => parser.parse(hex));
	return { state, connection, fileManager, parser, logs };
}
