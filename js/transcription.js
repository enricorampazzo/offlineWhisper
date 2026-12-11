import { pipeline, env, WhisperTextStreamer, TextStreamer } from '/js/lib/huggingface_transformers/transformers.min.js';
import { supportsWebGPU } from './device-utils.js';
import { toSRT } from './srt-utils.js';

env.allowRemoteModels = true;
env.useBrowserCache = true;

const isLowMemoryDevice = navigator.deviceMemory !== undefined
    ? navigator.deviceMemory <= 3
    : /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
//
const MODELS = ['onnx-community/whisper-large-v3-ONNX', 'onnx-community/cohere-transcribe-03-2026-ONNX','rjwittams/cohere-transcribe-2-nano-onnx-q4',
    'onnx-community/whisper-medium', 'onnx-community/whisper-small', 'onnx-community/whisper-tiny']
const MODEL_LOADING_STATE_KEY = "MODEL_BEING_LOADED";
const MODEL_LAST_SUCCESS_KEY = "MODEL_LAST_SUCCESS";

let transcriber = null;

function updateProgressBar(progress) {
    const wrapper = document.getElementById('model-download');
    const bar = document.getElementById('download-progress-bar');
    if (!wrapper || !bar) return;

    if (progress.status === 'downloading') {
        wrapper.classList.remove('d-none');
        const pct = Math.round(progress.progress);
        bar.style.width = `${pct}%`;
        bar.textContent = `${pct}%`;
        bar.setAttribute('aria-valuenow', pct);
    }

    if (progress.status === 'done') {
        bar.style.width = '100%';
        bar.textContent = '100%';
        bar.classList.remove('progress-bar-animated');
    }
}

async function loadTranscriberModel(onProgress, modelName) {
    if (transcriber) return transcriber;
    localStorage.setItem(MODEL_LOADING_STATE_KEY, modelName);
    const device = (await supportsWebGPU()) ? 'webgpu' : 'wasm';
    console.log("using device " + device);
    transcriber = await pipeline(
        'automatic-speech-recognition',
        modelName,
        {
            device,
            dtype: {
                encoder_model: "q4",
                decoder_model_merged: "q4"
            },
            progress_callback: (progress) => {
                updateProgressBar(progress);
                if (typeof onProgress === 'function') {
                    onProgress(progress);
                }
            }
        }
    );

    transcriber.device = device;
    transcriber.modelName = modelName
    localStorage.setItem(MODEL_LAST_SUCCESS_KEY, modelName);
    return transcriber;
}

async function transcribe(audioData, onTranscriptionProgress, language = null) {
    let model = await loadTranscriberModel();
    const isWhisper = model.modelName?.toLowerCase().includes('whisper');
    const streamerOpts = { skip_prompt: true, callback_function: onTranscriptionProgress };
    let streamer = isWhisper
        ? new WhisperTextStreamer(model.tokenizer, streamerOpts)
        : new TextStreamer(model.tokenizer, streamerOpts);
    const whisperKwargs = isWhisper ? {
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
        task: 'transcribe',
    } : {
        max_new_tokens: 1024,  // Cohere splits audio into ~35s chunks; 1024 is generous headroom
    };
    const result = await model(audioData, {
        ...whisperKwargs,
        streamer,
        ...(language ? { language } : {}),
    });
    if (result.chunks) {
        return toSRT(result.chunks.filter((c) => c !== undefined));
    }
    return result.text ?? '';
}

async function isModelCached(modelId) {
    const cacheNames = await caches.keys();
    for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        if (keys.some(req => req.url.includes(modelId))) {
            return true;
        }
    }
    return false;
}

async function getModelToLoad() {
    const lastAttempted = localStorage.getItem(MODEL_LOADING_STATE_KEY);
    if (lastAttempted === null) {
        const lastSuccess = localStorage.getItem(MODEL_LAST_SUCCESS_KEY);
        if (lastSuccess && MODELS.includes(lastSuccess)) return lastSuccess;
        return isLowMemoryDevice ? MODELS[1] : MODELS[0];
    }
    const indexOf = MODELS.indexOf(lastAttempted);
    if (indexOf + 1 === MODELS.length) return null;
    return MODELS[indexOf + 1];
}

async function unloadTranscriberModel() {
    if (!transcriber) return;
    try { await transcriber.model?.dispose?.(); } catch (_) { /* device may already be lost */ }
    transcriber = null;
}

export { loadTranscriberModel, unloadTranscriberModel, transcribe, isModelCached, getModelToLoad, MODEL_LOADING_STATE_KEY, MODEL_LAST_SUCCESS_KEY };
