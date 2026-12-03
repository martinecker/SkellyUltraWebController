/**
 * Connection Manager
 * Abstraction layer that wraps both direct BLE and REST proxy connections
 */

import { BLEManager } from "./ble-manager.js";
import { TIMEOUTS } from "./constants.js";
import { sleep } from "./protocol.js";
import { RestProxy } from "./rest-proxy.js";

/**
 * Connection types
 */
export const ConnectionType = {
	DIRECT_BLE: "direct",
	REST_PROXY: "rest",
};

/**
 * Connection Manager - Unified interface for BLE and REST connections
 */
export class ConnectionManager {
	constructor(stateManager, logger) {
		this.state = stateManager;
		this.log = logger;

		// Notification handlers, then the replies waited for
		// (waitForResponse): each notification goes to every handler first,
		// then to every waiter it matches
		this.notificationHandlers = [];
		this.waiters = [];

		// Both connection implementations; they only connect, write and
		// report notifications and their disconnect here
		const events = {
			onNotification: (hex) => this.receive(hex),
			onDisconnect: () => this.clearWaiters(),
		};
		this.bleManager = new BLEManager(stateManager, logger, events);
		this.restProxy = new RestProxy(stateManager, logger, events);

		// Active connection
		this.activeConnection = null;
		this.connectionType = null;

		// Writes go out one at a time: Web Bluetooth rejects a write while
		// another GATT operation is in progress, and overlapping REST posts
		// can reach the device out of order. Each send waits for the one
		// before it; a failed send doesn't hold up the ones after it.
		this.writeQueue = Promise.resolve();

		// sendLatest: per key, the write still waiting in the queue
		this.latestWrites = new Map();
	}

	/**
	 * Check if device is connected
	 * @returns {boolean}
	 */
	isConnected() {
		if (!this.activeConnection) return false;
		return this.activeConnection.isConnected();
	}

	/**
	 * Get the MTU size
	 * @returns {number|null} MTU size in bytes, or null if not available
	 */
	getMtuSize() {
		if (!this.activeConnection) return null;
		return this.activeConnection.getMtuSize();
	}

	/**
	 * Connect to a device
	 * @param {Object} options - Connection options
	 * @param {string} options.type - Connection type ('direct' or 'rest')
	 * @param {string} [options.nameOrAddress] - Which device: a name prefix
	 *   for the browser's device picker (direct), or a MAC address or name
	 *   filter for the REST server; empty for any device
	 * @param {string} options.restUrl - REST server URL (required if type is 'rest')
	 * @returns {Promise<void>}
	 */
	async connect(options) {
		const { type, nameOrAddress = "", restUrl = "" } = options;

		// Disconnect any existing connection
		if (this.activeConnection) {
			await this.disconnect();
		}

		// Writes still queued for the old connection fail on their own; the
		// new one doesn't wait for them
		this.writeQueue = Promise.resolve();
		this.latestWrites.clear();

		// Nothing the last device reported counts for this one
		this.state.resetDevice();

		if (type === ConnectionType.REST_PROXY) {
			if (!restUrl) {
				throw new Error("REST server URL is required");
			}
		} else if (type !== ConnectionType.DIRECT_BLE) {
			throw new Error(`Unknown connection type: ${type}`);
		}

		// Set before connecting, so state observers that run during the
		// connect already find the backend; cleared again if it fails
		this.activeConnection =
			type === ConnectionType.REST_PROXY ? this.restProxy : this.bleManager;
		this.connectionType = type;
		try {
			if (type === ConnectionType.REST_PROXY) {
				await this.restProxy.connect(restUrl, nameOrAddress);
			} else {
				await this.bleManager.connect(nameOrAddress);
			}
		} catch (error) {
			this.activeConnection = null;
			this.connectionType = null;
			throw error;
		}
	}

	/**
	 * Disconnect from device
	 * @returns {Promise<void>}
	 */
	async disconnect() {
		if (this.activeConnection) {
			await this.activeConnection.disconnect();
			this.activeConnection = null;
			this.connectionType = null;
		}
	}

	/**
	 * Send command bytes to device, after any sends still in progress
	 * (see writeQueue)
	 * @param {Uint8Array} commandBytes - Command bytes to send
	 * @returns {Promise<void>} Settles when this write has gone out or failed
	 */
	send(commandBytes) {
		const connection = this.activeConnection;
		if (!connection) {
			return Promise.reject(new Error("No active connection"));
		}

		const write = this.writeQueue.then(() => connection.send(commandBytes));
		this.writeQueue = write.catch(() => {});
		return write;
	}

	/**
	 * Like send(), for a value that only matters at its latest (a slider,
	 * say): if a write with the same key is still waiting in the queue, it
	 * sends these bytes instead and no new write is queued. A write already
	 * going out is left alone.
	 * @param {string} key - What the write sets, e.g. "volume"
	 * @param {Uint8Array} commandBytes - Command bytes to send
	 * @returns {Promise<void>} Settles when the write carrying these bytes
	 *   (or later ones for the same key) has gone out or failed
	 */
	sendLatest(key, commandBytes) {
		const waiting = this.latestWrites.get(key);
		if (waiting) {
			waiting.bytes = commandBytes;
			return waiting.write;
		}

		const connection = this.activeConnection;
		if (!connection) {
			return Promise.reject(new Error("No active connection"));
		}

		const entry = { bytes: commandBytes };
		const write = this.writeQueue.then(() => {
			// From here on, a new value for the key queues a new write
			this.latestWrites.delete(key);
			return connection.send(entry.bytes);
		});
		entry.write = write;
		this.latestWrites.set(key, entry);
		this.writeQueue = write.catch(() => {});
		return write;
	}

	/**
	 * Hold back the next write until ms after the writes queued so far have
	 * gone out, to give the device time between commands. Doesn't wait
	 * itself; every later send (whoever makes it) waits.
	 * @param {number} ms
	 */
	pause(ms) {
		this.writeQueue = this.writeQueue.then(() => sleep(ms));
	}

	/**
	 * Register a notification handler; it stays registered across
	 * connections
	 * @param {Function} handler - Called with each notification (hex)
	 * @returns {Function} - Unsubscribe function
	 */
	onNotification(handler) {
		this.notificationHandlers.push(handler);
		return () => {
			const index = this.notificationHandlers.indexOf(handler);
			if (index >= 0) {
				this.notificationHandlers.splice(index, 1);
			}
		};
	}

	/**
	 * Wait for a notification starting with prefix
	 * @param {string} prefix - Response prefix to wait for
	 * @param {number} timeoutMs - Timeout in milliseconds
	 * @returns {Promise<string>} - Response hex string; rejects at the
	 *   timeout or when the connection goes
	 */
	waitForResponse(prefix, timeoutMs = TIMEOUTS.ACK) {
		if (!this.activeConnection) {
			return Promise.reject(new Error("No active connection"));
		}
		return new Promise((resolve, reject) => {
			const waiter = { prefix, resolve, reject };
			waiter.timer = setTimeout(() => {
				this.removeWaiter(waiter);
				reject(new Error(`Timeout waiting for ${prefix}`));
			}, timeoutMs);
			this.waiters.push(waiter);
		});
	}

	/**
	 * A notification from the active connection: to every handler, then to
	 * every waiter it answers
	 * @param {string} hex
	 */
	receive(hex) {
		// A copy: a handler may unsubscribe (itself or another) meanwhile
		for (const handler of [...this.notificationHandlers]) {
			try {
				handler(hex);
			} catch (error) {
				console.error("Error in notification handler:", error);
			}
		}
		for (const waiter of this.waiters.filter((w) => hex.startsWith(w.prefix))) {
			this.removeWaiter(waiter);
			waiter.resolve(hex);
		}
	}

	/** Fail the replies still waited for: the connection is gone */
	clearWaiters() {
		for (const waiter of this.waiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error("Disconnected"));
		}
	}

	removeWaiter(waiter) {
		clearTimeout(waiter.timer);
		const index = this.waiters.indexOf(waiter);
		if (index >= 0) {
			this.waiters.splice(index, 1);
		}
	}

	/**
	 * Get device info
	 * @returns {Object|null} - Device info or null if not connected
	 */
	getDeviceInfo() {
		if (!this.activeConnection) return null;

		const info = this.activeConnection.getDeviceInfo();

		// Add connection type to info
		if (info) {
			info.connectionType = this.connectionType;
		}

		return info;
	}

	/**
	 * Check if Web Bluetooth is available
	 * @returns {boolean}
	 */
	static isWebBluetoothAvailable() {
		return "bluetooth" in navigator;
	}
}
