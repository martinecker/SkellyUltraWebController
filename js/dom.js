/**
 * DOM helpers shared by the UI modules
 */

import { LOG_CLASSES } from "./constants.js";

/** The first element matching a CSS selector, or null */
export const $ = (selector) => document.querySelector(selector);

/**
 * Set the text of the element matching a CSS selector, if the page has it
 * @param {string} selector
 * @param {string|number} text
 */
export function setText(selector, text) {
	const element = $(selector);
	if (element) element.textContent = text;
}

/**
 * Hand data to the browser as a file download
 * @param {string} fileName - Suggested name of the saved file
 * @param {Blob} blob
 */
export function downloadBlob(fileName, blob) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	link.click();
	URL.revokeObjectURL(url);
}

/**
 * Run what a UI control does when it talks to the device. A failure (a
 * write that didn't go out, no reply) is logged as "<action> failed: …"
 * instead of ending up as an unhandled rejection in the console.
 * @param {(message: string, className?: string) => void} log
 * @param {string} action - What the control does, e.g. "Set volume"
 * @param {() => Promise<*>} fn
 * @returns {Promise<boolean>} true if fn finished, false if it failed
 */
export async function trySend(log, action, fn) {
	try {
		await fn();
		return true;
	} catch (error) {
		log(`${action} failed: ${error.message}`, LOG_CLASSES.WARNING);
		return false;
	}
}
