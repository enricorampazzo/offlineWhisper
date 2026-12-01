import { loadTranscriberModel, unloadTranscriberModel, isModelCached, transcribe, getModelToLoad, MODEL_ID, MODEL_LOADING_STATE_KEY, MODEL_LAST_SUCCESS_KEY } from './transcription.js';
import { recordAudio, stopRecording } from './mic.js';
import { srtToPlainText } from './srt-utils.js';
import { downloadICS } from './ics-utils.js';
import { loadLLMModelWithFallback, getLLMModelToLoad, isLLMModelCached, query, LLM_MODEL_LOADING_STATE_KEY, LLM_MODEL_LAST_SUCCESS_KEY } from './llm.js';
import { fileTypeFromBlob } from './lib/file-type/file-type.js';
import { t, changeLanguage, currentLanguage } from './i18n.js';
import { WHISPER_LANGUAGES } from './whisper-languages.js';

let tokenTranscribed = 0;

function isDeviceLostError(err) {
    return err?.message?.includes('Device') && err?.message?.includes('lost');
}

function deviceLostRace() {
    let rejectFn;
    const promise = new Promise((_, reject) => { rejectFn = reject; });
    const handler = (event) => {
        if (isDeviceLostError(event.reason)) {
            event.preventDefault();
            rejectFn(event.reason);
        }
    };
    window.addEventListener('unhandledrejection', handler);
    return { promise, cleanup: () => window.removeEventListener('unhandledrejection', handler) };
}

function applyTranslations() {
    document.title = t('app_title');
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.dataset.i18n;
        if (key.startsWith('app_bullet_')) {
            el.innerHTML = t(key);
        } else {
            el.textContent = t(key);
        }
    });
    document.getElementById('language-select').value = currentLanguage();
}

async function extractTasks() {
    const btn = document.getElementById('extract-tasks-btn');
    const llmLoading = document.getElementById('llm-loading');
    const tasksResult = document.getElementById('tasks-result');

    btn.disabled = true;
    llmLoading.classList.remove('d-none');
    tasksResult.classList.add('d-none');

    try {
        const modelName = await getLLMModelToLoad();
        if (!modelName) {
            tasksResult.textContent = 'No compatible AI model available on this device.';
            tasksResult.classList.remove('d-none');
            return;
        }

        await unloadTranscriberModel();

        const progressWrapper = document.getElementById('model-download');
        const progressBar = document.getElementById('download-progress-bar');
        document.getElementById('download-label').textContent = t('downloading_llm');
        progressWrapper.classList.remove('d-none');
        // progressBar.classList.add('progress-bar-animated');

        await loadLLMModelWithFallback(modelName, (progress) => {
            const pct = Math.round((progress.progress ?? 0) * 100);
            progressBar.style.width = `${pct}%`;
            progressBar.textContent = `${pct}%`;
            progressBar.setAttribute('aria-valuenow', pct);
        });

        progressBar.style.width = '100%';
        progressBar.textContent = '100%';
        progressBar.classList.remove('progress-bar-animated');
        progressWrapper.classList.add('d-none');
        llmLoading.classList.add('d-none');
        await updateOfflineReadyMessage();

        const now = new Date().toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short', hour12: false });
        const deviceLost = deviceLostRace();
        let csv;
        try {
            csv = await Promise.race([
                query(
                    `Extract tasks and events from transcriptions. For each one output a single CSV line: description, date, time, people, location.
- Format dates as dd/mm/yyyy and times as HH:MM (24h).
- Resolve relative expressions (e.g. "tomorrow", "next week", "in 2 hours") using today's date and time: ${now}.
- If a field is unknown leave it empty.
- Output only CSV lines, nothing else.`,
                    srtToPlainText(lastTranscriptionText)
                ),
                deviceLost.promise,
            ]);
        } finally {
            deviceLost.cleanup();
        }
        const rows = csv.split('\n').filter(r => r.trim() && !r.toLowerCase().startsWith('description'));

        if (rows.length === 0) {
            tasksResult.textContent = t('tasks_none_found');
        } else {
            const table = document.createElement('table');
            table.className = 'table table-sm table-bordered';
            table.innerHTML = `<thead><tr>
                <th>${t('tasks_col_description')}</th><th>${t('tasks_col_date')}</th><th>${t('tasks_col_time')}</th><th>${t('tasks_col_people')}</th><th>${t('tasks_col_location')}</th><th></th>
            </tr></thead>`;
            const tbody = document.createElement('tbody');
            rows.forEach(row => {
                const [description, date, time, people, location] = row.split(',').map(c => c.trim());
                const tr = document.createElement('tr');
                tr.innerHTML = `<td>${description ?? ''}</td><td>${date ?? ''}</td><td>${time ?? ''}</td><td>${people ?? ''}</td><td>${location ?? ''}</td><td></td>`;
                const btn = document.createElement('button');
                const hasDate = !!date;
                btn.className = `btn btn-sm ${hasDate ? 'btn-outline-primary' : 'btn-outline-warning'}`;
                btn.textContent = hasDate ? t('add_to_calendar') : t('add_to_calendar_warning');
                btn.addEventListener('click', () => downloadICS(description, date, time, people, location));
                tr.lastElementChild.appendChild(btn);
                tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            tasksResult.innerHTML = '';
            tasksResult.appendChild(table);
        }
        tasksResult.classList.remove('d-none');
    } catch (err) {
        llmLoading.classList.add('d-none');
        document.getElementById('model-download').classList.add('d-none');
        tasksResult.textContent = `Error: ${err.message}`;
        tasksResult.classList.remove('d-none');
    } finally {
        btn.disabled = false;
    }
}

function initSearchableSelect(id) {
    const hidden = document.getElementById(id);
    const input = document.getElementById(id + '-input');
    const list = document.getElementById(id + '-list');

    function getItems() {
        return Array.from(list.querySelectorAll('li'));
    }

    function filterList(q) {
        const lower = q.toLowerCase();
        let visible = 0;
        getItems().forEach(li => {
            const match = !lower || li.textContent.toLowerCase().includes(lower);
            li.classList.toggle('d-none', !match);
            if (match) visible++;
        });
        list.classList.toggle('d-none', visible === 0);
    }

    let savedLabel = '';

    input.addEventListener('focus', () => {
        savedLabel = input.value;
        input.value = '';
        filterList('');
    });
    input.addEventListener('input', () => filterList(input.value));
    input.addEventListener('blur', () => {
        setTimeout(() => {
            list.classList.add('d-none');
            if (input.value === '') input.value = savedLabel;
        }, 150);
    });

    list.addEventListener('mousedown', (e) => {
        const li = e.target.closest('li');
        if (!li) return;
        hidden.value = li.dataset.value;
        input.value = li.textContent;
        savedLabel = li.textContent;
        list.classList.add('d-none');
        hidden.dispatchEvent(new Event('change'));
    });

    hidden.addEventListener('change', () => {
        const li = getItems().find(li => li.dataset.value === hidden.value);
        if (li) input.value = li.textContent;
    });
}

function populateLanguageSelect(id) {
    const hidden = document.getElementById(id);
    const list = document.getElementById(id + '-list');
    const input = document.getElementById(id + '-input');
    const preserved = hidden.value;

    list.innerHTML = '';

    const locale = currentLanguage();
    const displayNames = new Intl.DisplayNames([locale], { type: 'language' });

    const localeLang = WHISPER_LANGUAGES.find(({ code }) => code === locale);
    const orderedLangs = localeLang
        ? [localeLang, ...WHISPER_LANGUAGES.filter(({ code }) => code !== locale)]
        : WHISPER_LANGUAGES;

    orderedLangs.forEach(({ code, name }) => {
        const li = document.createElement('li');
        li.dataset.value = code;
        try {
            const localized = displayNames.of(code);
            li.textContent = (localized && localized !== code) ? localized : name;
        } catch {
            li.textContent = name;
        }
        li.className = 'combobox-option';
        list.appendChild(li);
    });

    const newValue = preserved;
    hidden.value = newValue;
    if (input) {
        const selectedLi = Array.from(list.querySelectorAll('li')).find(li => li.dataset.value === newValue);
        input.value = selectedLi ? selectedLi.textContent : '';
    }
}

function repopulateLanguageSelects() {
    ['file-language-select', 'mic-language-select'].forEach(id => {
        const list = document.getElementById(id + '-list');
        if (list && list.children.length > 0) populateLanguageSelect(id);
    });
}
function updateTranscribeBtn() {
    const hasFile = document.getElementById('audio-file').files.length > 0;
    document.getElementById('transcribe-btn').classList.toggle('d-none', !hasFile);
}

function afterTranscriberLoaded(model) {
    document.getElementById('file-picker').classList.remove('d-none');
    document.getElementById("settings-model-name").innerText = t("transcriber_model_loaded") + ": " + model.modelName

    populateLanguageSelect('file-language-select');
    populateLanguageSelect('mic-language-select');
    initSearchableSelect('file-language-select');
    initSearchableSelect('mic-language-select');
    updateMicDeviceLabel();
    navigator.mediaDevices?.addEventListener('devicechange', updateMicDeviceLabel);

    const fileSelect = document.getElementById('file-language-select');
    const micSelect = document.getElementById('mic-language-select');
    fileSelect.addEventListener('change', () => {
        if (micSelect.value !== fileSelect.value) {
            micSelect.value = fileSelect.value;
            micSelect.dispatchEvent(new Event('change'));
        }
    });
    micSelect.addEventListener('change', () => {
        if (fileSelect.value !== micSelect.value) {
            fileSelect.value = micSelect.value;
            fileSelect.dispatchEvent(new Event('change'));
        }
    });

    document.getElementById('mic-btn').addEventListener('click', () => {
        if (document.getElementById('mic-btn').classList.contains('btn-danger')) {
            stopRecording();
        } else {
            startMicFlow();
        }
    });

    document.getElementById('audio-file').addEventListener('change', () => {
        updateTranscribeBtn();
        document.getElementById('download-btn').classList.add('d-none');
        document.getElementById('extract-tasks-section').classList.add('d-none');
        hideLiveTranscription();
    });

    fileSelect.addEventListener('change', () => updateTranscribeBtn());

    document.getElementById('transcribe-btn').addEventListener('click', inspect);
    webgpuAvailable = model.device === 'webgpu';

    if (model.device === "webgpu") {
        document.getElementById('extract-tasks-btn').addEventListener('click', extractTasks);
    }
}

async function updateOfflineReadyMessage() {
    const span = document.querySelector('#offline-ready [data-i18n]');
    if (!span) return;
    const llmModel = await getLLMModelToLoad();
    const llmCached = !llmModel || await isLLMModelCached(llmModel);
    const key = llmCached ? 'offline_ready' : 'offline_ready_transcription';
    span.setAttribute('data-i18n', key);
    span.textContent = t(key);
}

function showLanguageToast() {
    const toast = new bootstrap.Toast(document.getElementById('language-toast'), { delay: 4000 });
    toast.show();
}

async function inspect() {
    const file = document.getElementById('audio-file').files[0];
    if (!file) return;

    const language = document.getElementById('file-language-select').value || null;
    if (!language) { showLanguageToast(); return; }

    document.getElementById('mic-btn').disabled = true;

    const type = await fileTypeFromBlob(file);

    if (type?.mime.startsWith('video/')) {
        return extractAudioTrack(file, language);
    }

    return onTranscribe(file, language);
}

async function extractAudioTrack(file, language = null) {
    const transcribeBtn = document.getElementById('transcribe-btn');
    transcribeBtn.disabled = true;
    transcribeBtn.textContent = t('extracting_audio');

    const { FFmpeg } = await import('./lib/ffmpeg/index.js');
    const { fetchFile } = await import('./lib/ffmpeg-utils/index.js');

    const ffmpeg = new FFmpeg();
    await ffmpeg.load({
        coreURL: new URL('./lib/ffmpeg/ffmpeg-core.js', import.meta.url).href,
        wasmURL: new URL('./lib/ffmpeg/ffmpeg-core.wasm', import.meta.url).href,
    });

    const ext = file.name.substring(file.name.lastIndexOf('.'));
    const inputName = 'input' + ext;
    await ffmpeg.writeFile(inputName, await fetchFile(file));
    await ffmpeg.exec(['-i', inputName, '-vn', '-acodec', 'libmp3lame', '-q:a', '2', 'output.mp3']);

    const data = await ffmpeg.readFile('output.mp3');
    const mp3File = new File([data], file.name.replace(/\.[^.]+$/, '.mp3'), { type: 'audio/mpeg' });

    await onTranscribe(mp3File, language);
}

function getAudioDuration(url) {
    return new Promise(resolve => {
        const audio = new Audio(url);
        audio.addEventListener('loadedmetadata', () => resolve(audio.duration));
        audio.addEventListener('error', () => resolve(null));
    });
}

function showTranscriptionProgress(url) {
    const progressBar = document.getElementById('download-progress-bar');
    document.getElementById('download-label').textContent = t('transcribing_progress');
    progressBar.style.width = '100%';
    progressBar.textContent = '';
    progressBar.setAttribute('aria-valuenow', 100);
    progressBar.classList.add('progress-bar-striped', 'progress-bar-animated');
    document.getElementById('model-download').classList.remove('d-none');
    return getAudioDuration(url);
}

function hideTranscriptionProgress() {
    const progressBar = document.getElementById('download-progress-bar');
    progressBar.classList.remove('progress-bar-striped', 'progress-bar-animated');
    document.getElementById('model-download').classList.add('d-none');
}

async function runTranscription(url, language, onTranscriptionProgress) {
    await showTranscriptionProgress(url);
    const deviceLost = deviceLostRace();
    try {
        return await Promise.race([
            transcribe(url, onTranscriptionProgress, language),
            deviceLost.promise,
        ]);
    } finally {
        deviceLost.cleanup();
    }
}

function updateTranscriptionProgress(text) {
    const ta = document.getElementById('live-transcription-text');
    ta.value += text;
    ta.scrollTop = ta.scrollHeight;
}

function showLiveTranscription() {
    const el = document.getElementById('live-transcription');
    document.getElementById('live-transcription-text').value = '';
    el.classList.remove('d-none');
}

function hideLiveTranscription() {
    document.getElementById('live-transcription').classList.add('d-none');
}

async function onTranscribe(file, language = null) {
    tokenTranscribed = 0;
    showLiveTranscription();
    document.getElementById('download-btn').classList.add('d-none');
    if (!file) {
        file = document.getElementById('audio-file').files[0];
    }
    if (!file) return;

    const transcribeBtn = document.getElementById('transcribe-btn');
    const downloadBtn = document.getElementById('download-btn');

    transcribeBtn.disabled = true;
    transcribeBtn.textContent = t('transcribing');

    let srt;
    const blobUrl = URL.createObjectURL(file);
    try {
        srt = await runTranscription(blobUrl, language, updateTranscriptionProgress);
    } catch (err) {
        if (!isDeviceLostError(err)) throw err;

        await unloadTranscriberModel();
        const failedModel = localStorage.getItem(MODEL_LAST_SUCCESS_KEY);
        if (failedModel) localStorage.setItem(MODEL_LOADING_STATE_KEY, failedModel);

        const nextModel = await getModelToLoad();
        if (!nextModel) throw new Error(t('no_model_error'));

        document.getElementById('model-loading-text').textContent = t('switching_model', { model: nextModel });
        document.getElementById('model-loading').classList.remove('d-none');
        await loadModelWithFallback(nextModel);
        document.getElementById('model-loading').classList.add('d-none');
        document.getElementById("reset-model-btn").removeAttribute("disabled")

        srt = await runTranscription(blobUrl, language, updateTranscriptionProgress);
    } finally {
        hideTranscriptionProgress();
        URL.revokeObjectURL(blobUrl);
        transcribeBtn.disabled = false;
        transcribeBtn.textContent = t('transcribe_btn');
        document.getElementById('mic-btn').disabled = false;
        tokenTranscribed = 0;
    }

    const blob = new Blob([srt], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const filename = file.name.replace(/\.[^.]+$/, '-transcription.txt');

    lastTranscriptionText = srt;

    downloadBtn.href = url;
    downloadBtn.download = filename;
    downloadBtn.classList.remove('d-none');

    if (webgpuAvailable) {
        const modelToCheck = await getLLMModelToLoad();
        const cached = modelToCheck ? await isLLMModelCached(modelToCheck) : false;
        document.getElementById('extract-tasks-hint').classList.toggle('d-none', cached);
        document.getElementById('extract-tasks-section').classList.remove('d-none');
        document.getElementById('tasks-result').classList.add('d-none');
        document.getElementById('tasks-result').innerHTML = '';
    }
}

let lastTranscriptionText = null;
let webgpuAvailable = false;
let recordingTimer = null;
let recordingSeconds = 0;

function setMicBtnReady() {
    const micBtn = document.getElementById('mic-btn');
    micBtn.disabled = false;
    micBtn.classList.replace('btn-danger', 'btn-outline-danger');
    micBtn.innerHTML = `<i class="bi bi-mic me-1"></i><span>${t('mic_btn_start')}</span>`;
}

function setMicBtnRecording() {
    const micBtn = document.getElementById('mic-btn');
    micBtn.classList.replace('btn-outline-danger', 'btn-danger');
    micBtn.innerHTML = `<i class="bi bi-stop-circle me-1"></i><span>${t('mic_btn_stop')}</span>`;
}

function setMicBtnProcessing() {
    const micBtn = document.getElementById('mic-btn');
    micBtn.disabled = true;
    micBtn.innerHTML = `<i class="bi bi-hourglass-split me-1"></i><span>${t('mic_btn_processing')}</span>`;
}

function startRecordingTimer() {
    recordingSeconds = 0;
    const micTimerText = document.getElementById('mic-timer-text');
    const micTimer = document.getElementById('mic-timer');
    micTimerText.textContent = '0:00';
    micTimer.classList.remove('d-none');
    recordingTimer = setInterval(() => {
        recordingSeconds++;
        const m = Math.floor(recordingSeconds / 60);
        const s = recordingSeconds % 60;
        micTimerText.textContent = `${m}:${String(s).padStart(2, '0')}`;
    }, 1000);
}

function stopRecordingTimer() {
    clearInterval(recordingTimer);
    document.getElementById('mic-timer').classList.add('d-none');
}

function showMicReview(file) {
    document.getElementById('mic-btn-section').classList.add('d-none');
    document.getElementById('mic-review-section').classList.remove('d-none');

    const audio = new Audio(URL.createObjectURL(file));
    const playBtn = document.getElementById('mic-play-btn');

    function resetPlayBtn() {
        playBtn.innerHTML = `<i class="bi bi-play-fill me-1"></i>${t('mic_play_btn')}`;
    }

    function dismissReview() {
        audio.pause();
        URL.revokeObjectURL(audio.src);
        document.getElementById('mic-review-section').classList.add('d-none');
        document.getElementById('mic-btn-section').classList.remove('d-none');
        resetPlayBtn();
        hideLiveTranscription();
        setMicBtnReady();
    }

    audio.addEventListener('ended', resetPlayBtn);

    playBtn.addEventListener('click', () => {
        if (audio.paused) {
            audio.play();
            playBtn.innerHTML = `<i class="bi bi-pause-fill me-1"></i>${t('mic_pause_btn')}`;
        } else {
            audio.pause();
            resetPlayBtn();
        }
    });

    document.getElementById('mic-transcribe-btn').addEventListener('click', async () => {
        const language = document.getElementById('mic-language-select').value || null;
        if (!language) { showLanguageToast(); return; }
        dismissReview();
        setMicBtnProcessing();
        try {
            await onTranscribe(file, language);
        } finally {
            setMicBtnReady();
        }
    }, { once: true });

    document.getElementById('mic-download-btn').addEventListener('click', () => {
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url;
        a.download = `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
        a.click();
        URL.revokeObjectURL(url);
        dismissReview();
    }, { once: true });

    document.getElementById('mic-discard-btn').addEventListener('click', () => {
        dismissReview();
    }, { once: true });

    resetPlayBtn();
}

async function updateMicDeviceLabel() {
    const el = document.getElementById('mic-device-name');
    if (!el) return;
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const granted = devices.find(d => d.kind === 'audioinput' && d.label);
        el.textContent = granted ? granted.label : t('mic_default_device');
    } catch {
        el.textContent = t('mic_default_device');
    }
}

async function startMicFlow() {
    try {
        await recordAudio({
            onStop: (blob) => {
                stopRecordingTimer();
                updateMicDeviceLabel();
                const file = new File([blob], 'recording.webm', { type: blob.type });
                showMicReview(file);
            }
        });
        setMicBtnRecording();
        startRecordingTimer();
    } catch {
        const modal = new bootstrap.Modal(document.getElementById('mic-permission-modal'));
        document.getElementById('mic-permission-retry').onclick = () => {
            modal.hide();
            startMicFlow();
        };
        modal.show();
    }
}

const LOAD_TIMEOUT_MS = 120_000;

async function loadModelWithFallback(modelName) {
    const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), LOAD_TIMEOUT_MS)
    );

    try {
        let v =  await Promise.race([loadTranscriberModel(null, modelName), timeout]);
        localStorage.removeItem(MODEL_LOADING_STATE_KEY);
        return v;
    } catch (err) {
        const isRecoverable = err.message === 'timeout' || err.message?.includes('Device') && err.message?.includes('lost');
        if (!isRecoverable) throw err;

        const nextModel = await getModelToLoad();
        if (!nextModel) throw new Error(t('no_model_error'));

        document.getElementById('model-loading-text').textContent =
            t('switching_model', { model: nextModel });
        return loadModelWithFallback(nextModel);
    }
}

async function setup() {
    let modelToLoad = await getModelToLoad();
    if (modelToLoad === null) {
        alert(t('no_model_error'));
        return;
    }
    const cached = await isModelCached(modelToLoad);

    if (!cached) {
        const conn = navigator.connection;
        const safeTypes = ['wifi', 'ethernet', 'wimax', 'unknown', undefined];
        const isCellular = conn?.type === 'cellular' ||
            (!safeTypes.includes(conn?.type) && conn?.effectiveType && ['slow-2g', '2g', '3g', '4g'].includes(conn.effectiveType));
        if (isCellular) {
            await new Promise(resolve => {
                const modal = new bootstrap.Modal(document.getElementById('wifi-warning'), { keyboard: false, backdrop: 'static' });
                document.getElementById('wifi-warning-dismiss').addEventListener('click', () => {
                    modal.hide();
                    resolve();
                }, { once: true });
                modal.show();
            });
        }
        document.getElementById('model-download').classList.remove('d-none');
    }

    document.getElementById('model-loading-text').textContent = t('loading_model', { model: modelToLoad });
    document.getElementById('model-loading').classList.remove('d-none');
    const model = await loadModelWithFallback(modelToLoad);
    document.getElementById('model-loading').classList.add('d-none');
    document.getElementById('model-download').classList.add('d-none');
    document.getElementById('offline-ready').classList.remove('d-none');
    updateOfflineReadyMessage();

    const minimize = (el) => {
        el.classList.add('d-none');
        const checkmark = document.createElement('span');
        checkmark.textContent = '✅';
        checkmark.title = 'Click to expand';
        checkmark.style.cursor = 'pointer';
        checkmark.style.fontSize = '1.25rem';
        el.parentNode.insertBefore(checkmark, el);
        checkmark.addEventListener('click', () => {
            checkmark.remove();
            el.classList.remove('d-none');
        }, { once: true });
    };

    ['offline-ready', 'device-notice'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('click', (e) => {
            if (e.target.closest('.btn-close')) return;
            if (!el.classList.contains('d-none')) minimize(el);
        });
    });

    setTimeout(() => {
        ['offline-ready', 'device-notice'].forEach(id => {
            const el = document.getElementById(id);
            if (!el || el.classList.contains('d-none')) return;
            minimize(el);
        });
    }, 5000);

    const notice = document.getElementById('device-notice');
    const noticeText = document.getElementById('device-notice-text');
    if (model.device === 'webgpu') {
        notice.classList.add('alert-success');
        noticeText.textContent = t('webgpu_notice');
    } else {
        notice.classList.add('alert-warning');
        noticeText.textContent = t('wasm_notice');
    }
    notice.classList.remove('d-none');

    afterTranscriberLoaded(model);
}

function init() {
    window.addEventListener('beforeunload', () => localStorage.removeItem(MODEL_LOADING_STATE_KEY));
    applyTranslations();
    setup();

    ['settings-modal', 'wifi-warning'].forEach(id => {
        document.getElementById(id).addEventListener('hide.bs.modal', () => {
            document.activeElement?.blur();
        });
    });

    let resetTranscriberModelSelectionBtn = document.getElementById('reset-model-btn');
    resetTranscriberModelSelectionBtn.addEventListener('click', () => {
        localStorage.removeItem(MODEL_LOADING_STATE_KEY);
        localStorage.removeItem(LLM_MODEL_LOADING_STATE_KEY)
        localStorage.removeItem(MODEL_LAST_SUCCESS_KEY)
        localStorage.removeItem(LLM_MODEL_LAST_SUCCESS_KEY)
        window.location.reload()
    });

    document.getElementById('language-select').addEventListener('change', async (e) => {
        await changeLanguage(e.target.value);
        applyTranslations();
        repopulateLanguageSelects();
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}