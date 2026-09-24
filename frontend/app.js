document.addEventListener('DOMContentLoaded', () => {
  const loginBtn = document.getElementById('loginBtn');
  const appDiv = document.getElementById('app');
  const micBtn = document.getElementById('micBtn');

  const listeningStatusEl = document.getElementById('listeningStatus');
  const lastCommandEl = document.getElementById('lastCommand');
  const nowPlayingEl = document.getElementById('nowPlaying');
  const playbackStatusEl = document.getElementById('playbackStatus');

  const debugToggle = document.getElementById('debugToggle');
  const debugLog = document.getElementById('debugLog');

  let listening = false;
  let currentVolume = 70; // tracked locally so "volume up/down" can be relative

  loginBtn.addEventListener('click', () => {
    window.location.href = '/auth/login';
  });

  checkLoginStatus();

  async function checkLoginStatus() {
    try {
      const res = await fetch('/auth/status');
      const data = await res.json();

      if (data.logged_in) {
        loginBtn.classList.add('hidden');
        appDiv.classList.remove('hidden');
        setupPlayer();
        setupVoice();
      }
    } catch (err) {
      console.error('Failed to check login status:', err);
    }
  }

  function setupPlayer() {
    SpotifyController.init(
      () => {
        // Player device is ready (device id reporting to /auth/device happens
        // inside SpotifyController itself, for the debug panel).
        listeningStatusEl.textContent = 'Player ready';
      },
      (state) => {
        const track = state.track_window && state.track_window.current_track;
        nowPlayingEl.textContent = track
          ? `${track.name} — ${track.artists.map((a) => a.name).join(', ')}`
          : 'Nothing';
        playbackStatusEl.textContent = state.paused ? 'Paused' : 'Playing';
        // UI-only side effect (album art, equalizer, keyboard pause/resume state).
        try { window.dispatchEvent(new CustomEvent('akon:state', { detail: state })); } catch (e) { /* ignore */ }
      }
    );
  }

  function setupVoice() {
    const voiceReady = VoiceControl.init(handleCommand);

    micBtn.addEventListener('click', () => {
      if (!voiceReady) return;

      listening = !listening;

      if (listening) {
        VoiceControl.start();
        listeningStatusEl.textContent = 'Listening...';
        micBtn.textContent = 'Stop Listening';
      } else {
        VoiceControl.stop();
        listeningStatusEl.textContent = 'Idle';
        micBtn.textContent = 'Start Listening';
      }
    });
  }

  async function handleCommand(command, fullTranscript) {
    lastCommandEl.textContent = fullTranscript;

    if (command.startsWith('play ')) {
      const songName = command.slice('play '.length).trim();
      if (!songName) return;

      nowPlayingEl.textContent = `Searching: ${songName}...`;
      const track = await SpotifyController.playSongByName(songName);

      if (!track) {
        nowPlayingEl.textContent = 'Song not found';
      }
      // If found, the player_state_changed listener updates nowPlayingEl automatically.
      maybeRefreshDebugPanel();
      return;
    }

    if (command === 'pause' || command === 'stop') {
      await SpotifyController.pause();
      maybeRefreshDebugPanel();
      return;
    }

    if (command === 'play' || command === 'resume') {
      await SpotifyController.resume();
      maybeRefreshDebugPanel();
      return;
    }

    if (command === 'next' || command === 'skip') {
      await SpotifyController.nextTrack();
      maybeRefreshDebugPanel();
      return;
    }

    if (command === 'previous' || command === 'back') {
      await SpotifyController.previousTrack();
      maybeRefreshDebugPanel();
      return;
    }

    if (command.includes('volume up')) {
      currentVolume = Math.min(100, currentVolume + 15);
      await SpotifyController.setVolume(currentVolume);
      maybeRefreshDebugPanel();
      return;
    }

    if (command.includes('volume down')) {
      currentVolume = Math.max(0, currentVolume - 15);
      await SpotifyController.setVolume(currentVolume);
      maybeRefreshDebugPanel();
      return;
    }

    // Unrecognized command after wake word — log it (helps debug misheard
    // phrases) but stay silent in the UI to keep things fast/quiet.
    if (window.AkonDebug) {
      window.AkonDebug.log(`Unrecognized command after wake word: "${command}"`, 'warn');
    }
  }

  // ---- Debug panel: shows server auth/device state + recent client log ----
  if (debugToggle && debugLog) {
    debugToggle.addEventListener('click', async () => {
      const isHidden = debugLog.classList.contains('hidden');
      if (isHidden) {
        debugLog.classList.remove('hidden');
        debugToggle.textContent = 'Hide Debug Info';
        await refreshDebugPanel();
      } else {
        debugLog.classList.add('hidden');
        debugToggle.textContent = 'Show Debug Info';
      }
    });
  }

  function maybeRefreshDebugPanel() {
    if (debugLog && !debugLog.classList.contains('hidden')) refreshDebugPanel();
  }

  async function refreshDebugPanel() {
    if (!debugLog) return;

    let serverState = {};
    try {
      const res = await fetch('/auth/debug');
      serverState = await res.json();
    } catch (err) {
      serverState = { error: 'Could not reach /auth/debug' };
    }

    const clientLines = (window.AkonDebug && window.AkonDebug.logs) || [];
    debugLog.textContent =
      '--- Server auth/device state ---\n' +
      JSON.stringify(serverState, null, 2) +
      '\n\n--- Client log (most recent last) ---\n' +
      clientLines.join('\n');
  }
});
