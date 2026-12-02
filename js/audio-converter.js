/**
 * Audio Converter: decodes an audio file in the browser and encodes it as
 * the device's MP3 (mono, AUDIO_CONFIG) with lamejs
 */

import { AUDIO_CONFIG } from "./constants.js";

export class AudioConverter {
	/**
	 * Convert audio file to device-compatible MP3
	 * @param {File} file - Source audio file
	 * @param {number} kbps - Target bitrate
	 * @returns {Promise<{u8: Uint8Array, name: string}>}
	 */
	async convertToDeviceMp3(file, kbps = AUDIO_CONFIG.DEFAULT_MP3_KBPS) {
		if (typeof lamejs === "undefined" || !lamejs.Mp3Encoder) {
			throw new Error("MP3 encoder library (lamejs) not loaded");
		}

		// Decode audio
		const buffer = await file.arrayBuffer();
		const AudioContext = window.AudioContext || window.webkitAudioContext;
		if (!AudioContext) {
			throw new Error("Web Audio API not supported");
		}

		const context = new AudioContext();
		const audioBuffer = await context.decodeAudioData(buffer.slice(0));
		context.close?.();

		// Downmix to mono
		const monoData = this.downmixToMono(audioBuffer);

		// Resample to target rate
		const resampledData = this.resampleLinear(
			monoData,
			audioBuffer.sampleRate,
			AUDIO_CONFIG.TARGET_SAMPLE_RATE,
		);

		// Convert to 16-bit PCM
		const pcm16 = this.floatTo16BitPCM(resampledData);

		// Encode to MP3
		const encoder = new lamejs.Mp3Encoder(
			AUDIO_CONFIG.TARGET_CHANNELS,
			AUDIO_CONFIG.TARGET_SAMPLE_RATE,
			kbps | 0 || AUDIO_CONFIG.DEFAULT_MP3_KBPS,
		);

		const blockSize = AUDIO_CONFIG.MP3_ENCODE_BLOCK_SIZE;
		const mp3Parts = [];

		for (let i = 0; i < pcm16.length; i += blockSize) {
			const chunk = pcm16.subarray(i, Math.min(i + blockSize, pcm16.length));
			const mp3Data = encoder.encodeBuffer(chunk);
			if (mp3Data?.length) {
				mp3Parts.push(mp3Data);
			}
		}

		const endData = encoder.flush();
		if (endData?.length) {
			mp3Parts.push(endData);
		}

		// Create output
		const mp3Blob = new Blob(mp3Parts, { type: "audio/mpeg" });
		const u8 = new Uint8Array(await mp3Blob.arrayBuffer());
		const outputName = `${(file.name || "audio").replace(/\.\w+$/i, "")}.mp3`;

		return { u8, name: outputName };
	}

	/**
	 * Downmix audio to mono
	 * @private
	 */
	downmixToMono(audioBuffer) {
		if (audioBuffer.numberOfChannels === 1) {
			return new Float32Array(audioBuffer.getChannelData(0));
		}

		const length = audioBuffer.length;
		const output = new Float32Array(length);
		const channelCount = audioBuffer.numberOfChannels;

		for (let ch = 0; ch < channelCount; ch++) {
			const channelData = audioBuffer.getChannelData(ch);
			for (let i = 0; i < length; i++) {
				output[i] += channelData[i];
			}
		}

		for (let i = 0; i < length; i++) {
			output[i] /= channelCount;
		}

		return output;
	}

	/**
	 * Resample audio using linear interpolation
	 * @private
	 */
	resampleLinear(sourceData, sourceRate, targetRate) {
		if (sourceRate === targetRate) {
			return sourceData;
		}

		const ratio = sourceRate / targetRate;
		const targetLength = Math.max(1, Math.round(sourceData.length / ratio));
		const output = new Float32Array(targetLength);

		for (let i = 0; i < targetLength; i++) {
			const position = i * ratio;
			const i0 = Math.floor(position);
			const i1 = Math.min(i0 + 1, sourceData.length - 1);
			const t = position - i0;
			output[i] = (1 - t) * sourceData[i0] + t * sourceData[i1];
		}

		return output;
	}

	/**
	 * Convert float32 PCM to 16-bit PCM
	 * @private
	 */
	floatTo16BitPCM(float32Array) {
		const output = new Int16Array(float32Array.length);
		for (let i = 0; i < float32Array.length; i++) {
			const sample = Math.max(-1, Math.min(1, float32Array[i]));
			output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
		}
		return output;
	}
}
