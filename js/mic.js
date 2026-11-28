let mediaRecorder = null;
let recordedChunks = [];

async function recordAudio({ onStop }) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    const mimeType = ['audio/webm', 'audio/ogg', 'audio/mp4'].find(mt => MediaRecorder.isTypeSupported(mt)) || '';
    mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});

    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) recordedChunks.push(e.data); };

    mediaRecorder.onstop = () => {
        stream.getTracks().forEach(track => track.stop());
        const blob = new Blob(recordedChunks, { type: mimeType || 'audio/webm' });
        onStop(blob);
    };

    mediaRecorder.start();
}

function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
    }
}

export { recordAudio, stopRecording };
