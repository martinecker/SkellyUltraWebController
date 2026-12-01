// AudioConverter's sample helpers: downmix, resample, 16-bit PCM. Run with
// `npm test` (node:test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { AudioConverter } from "../js/file-manager.js";

const converter = new AudioConverter(() => {});

// A stand-in for an AudioBuffer
const audioBuffer = (...channels) => ({
	numberOfChannels: channels.length,
	length: channels[0].length,
	getChannelData: (ch) => Float32Array.from(channels[ch]),
});

test("downmixing averages the channels", () => {
	const mono = converter.downmixToMono(audioBuffer([1, 0.5, -1], [0, 0.5, 1]));
	assert.deepEqual([...mono], [0.5, 0.5, 0]);
});

test("a mono buffer is copied as it is", () => {
	const mono = converter.downmixToMono(audioBuffer([0.25, -0.5]));
	assert.deepEqual([...mono], [0.25, -0.5]);
});

test("resampling interpolates linearly", () => {
	const data = Float32Array.of(0, 1, 2, 3);
	assert.equal(converter.resampleLinear(data, 44100, 44100), data);
	assert.deepEqual([...converter.resampleLinear(data, 2, 1)], [0, 2]);
	// Up: halfway values, the last one held
	assert.deepEqual(
		[...converter.resampleLinear(Float32Array.of(0, 1), 1, 2)],
		[0, 0.5, 1, 1],
	);
	// Never empty
	assert.equal(converter.resampleLinear(Float32Array.of(1), 4, 1).length, 1);
});

test("16-bit PCM: full scale both ways, clipped beyond", () => {
	const pcm = converter.floatTo16BitPCM(
		Float32Array.of(-2, -1, -0.5, 0, 0.5, 1, 2),
	);
	assert.deepEqual([...pcm], [-32768, -32768, -16384, 0, 16383, 32767, 32767]);
});
