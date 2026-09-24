/**
 * VoiceControl
 * Wraps the browser's Web Speech API.
 * Listens continuously, detects the wake word "akon", and passes
 * whatever comes after it to a callback as the "command".
 *
 * Works best in Chrome/Edge (desktop). Safari/Firefox support is limited.
 */
const VoiceControl = (() => {
  const WAKE_WORD = 'akon';

  let recognition = null;
  let isListening = false;
  let onCommandCallback = null;

  function init(onCommand) {
    onCommandCallback = onCommand;

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      alert('Speech recognition is not supported in this browser. Please use Chrome or Edge.');
      return false;
    }

    recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = 'en-US';

    recognition.onresult = handleResult;

    recognition.onerror = (event) => {
      // "no-speech" and "aborted" are normal/expected in continuous mode — ignore quietly
      if (event.error !== 'no-speech' && event.error !== 'aborted') {
        console.warn('Speech recognition error:', event.error);
      }
    };

    // Browsers auto-stop recognition after a period of silence.
    // Restart immediately so listening feels continuous.
    recognition.onend = () => {
      if (isListening) {
        try {
          recognition.start();
        } catch (e) {
          // already running — safe to ignore
        }
      }
    };

    return true;
  }

  function handleResult(event) {
    const lastResult = event.results[event.results.length - 1];
    const transcript = lastResult[0].transcript.trim().toLowerCase();

    if (!transcript.includes(WAKE_WORD)) return;

    // UI-only side effect (wake flash / chime). Never affects command handling.
    try { window.dispatchEvent(new CustomEvent('akon:wake')); } catch (e) { /* ignore */ }

    // Everything after the wake word is treated as the command,
    // e.g. "akon play believer" -> "play believer"
    // Trailing punctuation ("next.", "pause!") that some browsers add after
    // a pause in speech is stripped so exact-match commands (e.g. "next")
    // don't silently fail to match.
    const command = transcript
      .split(WAKE_WORD)
      .pop()
      .trim()
      .replace(/[.,!?]+$/, '')
      .trim();

    if (window.AkonDebug) {
      window.AkonDebug.log(`Heard "${transcript}" -> command "${command}"`);
    }

    // UI-only side effect (history strip / searching skeleton).
    try { window.dispatchEvent(new CustomEvent('akon:heard', { detail: { command, transcript } })); } catch (e) { /* ignore */ }

    if (command && onCommandCallback) {
      onCommandCallback(command, transcript);
    }
  }

  function start() {
    if (!recognition) return;
    isListening = true;
    try {
      recognition.start();
    } catch (e) {
      // already started — safe to ignore
    }
  }

  function stop() {
    isListening = false;
    if (recognition) recognition.stop();
  }

  return { init, start, stop };
})();
