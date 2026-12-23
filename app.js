const callButton = document.querySelector('#call');
const status = document.querySelector('#status');
const playButton = document.querySelector('#play');
const reply = document.querySelector('#reply');
const transcript = document.querySelector('#transcript');
const emptyTranscript = document.querySelector('#empty');
const eventDecoder = new TextDecoder();
const indicators = {
  connection: document.querySelector('#connection-state'),
  microphone: document.querySelector('#microphone-state'),
  gemini: document.querySelector('#gemini-state'),
  audio: document.querySelector('#audio-state'),
  time: document.querySelector('#time-state'),
};
const LIVE = 'gemini-live-1';
const DUPLEX = 'gemini-live-duplex-1';
const settingsPanel = document.querySelector('#settings');
const historyList = document.querySelector('#history');
const historyEmpty = document.querySelector('#history-empty');
const saveState = document.querySelector('#save-state');
const recordControls = document.querySelector('#record-controls');
const reuseButton = document.querySelector('#reuse');
const deleteButton = document.querySelector('#delete-call');
const deleteDialog = document.querySelector('#delete-dialog');
const muteButton = document.querySelector('#mute');
const recordMeta = document.querySelector('#record-meta');
const textForm = document.querySelector('#text-form');
const textMessage = document.querySelector('#message');
const numberFormat = new Intl.NumberFormat();
const moneyFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 6,
});
const control = field => document.getElementById(field.replaceAll('_', '-'));
const booleanSettings = ['save_transcript'];
const numberSettings = ['minutes', 'silence_ms', 'standby_seconds'];
let defaults;
let call = null;
let shownId = null;
let savedSettings = null;
let viewRequest = 0;
let pendingDeleteId = null;

async function jsonRequest(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function applySettings(settings) {
  const model = defaults[settings.model];
  const levels = model.model === LIVE ? ['minimal', 'low', 'medium', 'high'] : ['low', 'medium', 'high'];
  control('thinking').replaceChildren(...levels.map(level => new Option(level, level)));
  for (const [field, value] of Object.entries({...model, ...settings})) {
    if (booleanSettings.includes(field)) control(field).checked = value;
    else control(field).value = value ?? '';
  }
  control('live-options').hidden = model.model === DUPLEX;
  control('duplex-options').hidden = model.model === LIVE;
  control('model-hint').textContent = model.model === LIVE
    ? 'Turn-based voice with barge-in. Recommended for Nepali.'
    : 'Overlapping speech and backchannels. Optimized for English.';
}

function readSettings() {
  const settings = {};
  for (const field of Object.keys(defaults[control('model').value])) {
    const input = control(field);
    if (!input.reportValidity()) return null;
    if (booleanSettings.includes(field)) settings[field] = input.checked;
    else if (numberSettings.includes(field)) settings[field] = input.value ? input.valueAsNumber : null;
    else settings[field] = input.value;
  }
  return settings;
}

function formatDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function modelLabel(model) {
  return model === DUPLEX ? 'Live Duplex 1' : 'Live 1';
}

function showStats(stats = {}, duration = null, model = LIVE) {
  const latency = ms => ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`;
  const values = {
    cost: stats.estimated_usd == null ? '—' : moneyFormat.format(stats.estimated_usd),
    duration: duration == null ? '—' : formatDuration(duration),
    total: stats.total_tokens, input: stats.input_tokens, output: stats.output_tokens,
    cached: stats.cached_tokens, thinking: stats.thinking_tokens,
    first: latency(stats.first_reply_ms), latency: latency(stats.last_turn_ms),
    responses: stats.response_count, interruptions: stats.interruptions,
    billed: stats.billed_seconds == null ? '—' : formatDuration(stats.billed_seconds * 1000),
  };
  for (const [name, value] of Object.entries(values)) {
    control(`${name}-stat`).textContent = typeof value === 'number' ? numberFormat.format(value) : value ?? '—';
  }
  control('cost-basis').textContent = stats.cost_basis ?? '';
  control('duplex-meter').hidden = model !== DUPLEX;
  const lines = [];
  for (const direction of ['input', 'output']) {
    for (const [modality, tokens] of Object.entries(stats[`${direction}_by_modality`] ?? {})) {
      lines.push(`${direction} ${modality} · ${numberFormat.format(tokens)} tokens`);
    }
  }
  if (stats.standby_seconds != null) lines.push(`Standby · ${formatDuration(stats.standby_seconds * 1000)}`);
  control('usage-breakdown').textContent = lines.join('\n');
  control('usage-details').hidden = lines.length === 0;
}

async function refreshHistory() {
  try {
    const records = await jsonRequest('/conversations');
    historyList.replaceChildren();
    historyEmpty.hidden = records.length > 0;
    historyEmpty.textContent = 'Completed and recent calls appear here.';
    for (const record of records) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      const detail = document.createElement('small');
      button.type = 'button';
      button.className = 'secondary';
      button.disabled = Boolean(call);
      if (shownId === record.id) button.setAttribute('aria-current', 'true');
      button.textContent = record.preview || modelLabel(record.model);
      detail.textContent = `${new Date(record.created_at).toLocaleString()} · ${formatDuration(record.duration_ms)} · ${record.state}`;
      button.append(detail);
      button.addEventListener('click', () => openRecord(record.id));
      row.append(button);
      historyList.append(row);
    }
  } catch (error) {
    historyEmpty.hidden = false;
    historyEmpty.textContent = error.message;
  }
}

function appendMessage(role, language, text = '') {
  const line = document.createElement('li');
  const speaker = document.createElement('strong');
  const body = document.createElement('span');
  speaker.textContent = role === 'user' ? 'You' : 'Gemini';
  if (role === 'model') body.lang = language;
  line.className = role;
  body.textContent = text;
  line.append(speaker, body);
  transcript.append(line);
  emptyTranscript.hidden = true;
  return body;
}

async function openRecord(id) {
  if (call) return;
  const request = ++viewRequest;
  try {
    const record = await jsonRequest(`/conversations/${id}`);
    if (call || request !== viewRequest) return;
    shownId = record.id;
    savedSettings = record.settings;
    recordControls.hidden = false;
    recordMeta.hidden = false;
    recordMeta.textContent = `${modelLabel(record.model)} · ${record.settings.voice} · ${record.settings.language} · ${record.state}`;
    transcript.replaceChildren();
    emptyTranscript.hidden = false;
    emptyTranscript.textContent = record.settings.save_transcript
      ? 'No transcript was received for this call.' : 'Transcript saving was turned off for this call.';
    for (const message of record.messages) appendMessage(message.role, record.settings.language, message.text);
    showStats(record.stats, record.duration_ms, record.model);
    saveState.textContent = 'Saved in SQLite.';
    refreshHistory();
  } catch (error) {
    if (request === viewRequest) saveState.textContent = error.message;
  }
}

async function deleteRecord(id) {
  deleteButton.disabled = true;
  saveState.textContent = 'Deleting saved call…';
  try {
    await jsonRequest(`/conversations/${id}`, {method: 'DELETE'});
    if (shownId === id) {
      shownId = null;
      savedSettings = null;
      recordControls.hidden = true;
      recordMeta.hidden = true;
      transcript.replaceChildren();
      emptyTranscript.hidden = false;
      emptyTranscript.textContent = 'Start a call or select one from history.';
      showStats({}, null, control('model').value);
      saveState.textContent = 'Saved call deleted.';
      callButton.focus();
    }
    await refreshHistory();
  } catch (error) {
    if (shownId === id) saveState.textContent = error.message;
  } finally {
    deleteButton.disabled = false;
    if (shownId === id) deleteButton.focus();
  }
}

function durationOf(current) {
  return current.startedAt == null ? 0 : Math.round((current.endedAt ?? performance.now()) - current.startedAt);
}

function snapshotOf(current) {
  return {
    revision: ++current.revision,
    state: current.recordState,
    duration_ms: durationOf(current),
    response_count: current.responseCount,
    interruptions: current.settings.model === LIVE ? current.interruptions : null,
    first_reply_ms: current.firstReplyMs,
    last_turn_ms: current.lastTurnMs,
    messages: current.settings.save_transcript
      ? current.messages.map(({role, text}) => ({role, text})) : [],
    usage: current.usageDeltas.length ? current.usageDeltas : current.usageSnapshot ? [current.usageSnapshot] : [],
  };
}

function queueSave(current, immediate = false) {
  if (!current.id) return;
  clearTimeout(current.saveTimer);
  if (immediate) flushSave(current);
  else current.saveTimer = setTimeout(() => flushSave(current), 450);
}

async function flushSave(current, retries = 2) {
  const snapshot = snapshotOf(current);
  try {
    const result = await jsonRequest(`/conversations/${current.id}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(snapshot),
    });
    if (snapshot.revision !== current.revision) return;
    current.stats = result.stats;
    if (shownId === current.id) {
      showStats(current.stats, durationOf(current), current.settings.model);
      saveState.textContent = current.recordState === 'Active'
        ? (current.settings.save_transcript ? 'Saving transcript and stats locally.' : 'Saving stats only.')
        : 'Saved in SQLite.';
    }
    if (current.recordState !== 'Active') refreshHistory();
  } catch (error) {
    if (snapshot.revision !== current.revision) return;
    if (shownId === current.id) saveState.textContent = `Save failed. ${error.message}`;
    if (retries) current.saveTimer = setTimeout(() => flushSave(current, retries - 1), 1200);
  }
}

function showStatus(message, states) {
  for (const [name, value] of Object.entries(states)) {
    indicators[name].textContent = value;
  }
  if (message && status.textContent !== message) status.textContent = message;
}

function updateTime(deadline) {
  const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  indicators.time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function closeCall(current, message, connection = 'Disconnected') {
  if (call !== current) return;
  call = null;
  current.endedAt ??= performance.now();
  current.recordState = connection === 'Failed' ? 'Failed' :
    current.endMessage || connection === 'Ended' ? 'Ended' : 'Interrupted';
  clearTimeout(current.timer);
  clearInterval(current.clock);
  current.abort.abort();
  current.stream?.getTracks().forEach(track => track.stop());
  current.peer?.close();
  reply.srcObject = null;
  playButton.hidden = true;
  muteButton.hidden = true;
  textForm.hidden = true;
  settingsPanel.disabled = false;
  for (const button of historyList.querySelectorAll('button')) button.disabled = false;
  callButton.removeAttribute('aria-disabled');
  callButton.textContent = 'Start conversation';
  showStatus(message, {connection, microphone: 'Off', gemini: 'Idle', audio: 'Off', time: '—'});
  queueSave(current, true);
}

function endCall(current, message) {
  if (call !== current || current.endMessage) return;
  current.endMessage = message;
  current.endedAt = performance.now();
  if (current.events?.readyState !== 'open') {
    closeCall(current, message);
    return;
  }

  // Release the mic immediately and keep the channel open for Gemini's acknowledgement.
  current.stream.getTracks().forEach(track => track.stop());
  reply.srcObject = null;
  playButton.hidden = true;
  muteButton.hidden = true;
  textForm.hidden = true;
  callButton.setAttribute('aria-disabled', 'true');
  callButton.textContent = 'Ending conversation';
  showStatus('Microphone off. Ending the call…', {
    connection: 'Closing', microphone: 'Off', gemini: 'Idle', audio: 'Off',
  });
  clearTimeout(current.timer);
  clearInterval(current.clock);
  current.timer = setTimeout(() => closeCall(current, message), 1500);
  try {
    current.events.send(JSON.stringify({event_type: 'interaction.complete'}));
  } catch {
    closeCall(current, message);
  }
}

function sendText(current, text) {
  current.events.send(JSON.stringify({event_type: 'input', content: [{type: 'text', text}]}));
}

function sendWelcome(current) {
  if (call !== current || current.endMessage || current.welcomeSent ||
      current.settings.model !== LIVE || !current.settings.greeting ||
      current.events?.readyState !== 'open' || !playButton.hidden) return;
  try {
    sendText(current, `Open the call by speaking only this greeting verbatim: ${current.settings.greeting}`);
    current.welcomeSent = true;
    showStatus('Waiting for Gemini’s greeting…', {gemini: 'Preparing greeting'});
  } catch {
    closeCall(current, 'Could not start the greeting. Try again.', 'Failed');
  }
}

function showReply(current) {
  const now = performance.now();
  if (!current.replyActive) {
    current.replyActive = true;
    current.responseCount++;
    if (current.startedAt != null) current.firstReplyMs ??= Math.round(now - current.startedAt);
    if (current.questionAt != null) {
      current.lastTurnMs = Math.round(now - current.questionAt);
      current.questionAt = null;
    }
    queueSave(current);
  }
  current.replyStarted = true;
  showStatus(current.greetingFinished ? 'Gemini is answering…' : 'Gemini is greeting you…', {gemini: 'Speaking'});
}

function showListening(current) {
  if (!current.greetingFinished && !current.replyStarted) return;
  current.replyActive = false;
  current.greetingFinished = true;
  showStatus('Ask a question out loud, then pause for the answer.', {gemini: 'Listening'});
}

function showTranscript(current, event) {
  const id = event.transcript_id;
  if (event.event_type === 'output.transcript.start') {
    const user = event.source === 'user';
    if (id) current.transcripts.set(id, {user});
    if (user) showStatus('Gemini is hearing your question…', {gemini: 'Hearing you'});
    else showReply(current);
    return;
  }
  if (event.event_type === 'output.transcript.stop') {
    const entry = current.transcripts.get(id);
    if (entry?.user && !current.replyActive) current.questionAt = performance.now();
    if (entry && !entry.user && current.settings.model === DUPLEX) showListening(current);
    current.transcripts.delete(id);
    return;
  }
  const entry = current.transcripts.get(id);
  if (!entry || event.transcription_type === 'interim' || !event.text) return;
  if (!entry.body) {
    entry.role = entry.user ? 'user' : 'model';
    entry.body = appendMessage(entry.role, current.settings.language);
    entry.text = '';
    current.messages.push(entry);
  }
  entry.text += event.text;
  entry.body.append(event.text);
  queueSave(current);
}

function receiveEvents(current, data) {
  if (call !== current) return;
  let frame;
  try {
    frame = JSON.parse(typeof data === 'string' ? data : eventDecoder.decode(data));
  } catch {
    return;
  }
  for (const event of Array.isArray(frame?.events) ? frame.events : [frame]) {
    if (call !== current) break;
    handleEvent(current, event);
  }
}

function handleEvent(current, event) {
  const type = event?.event_type;
  const usage = event?.usage ?? event?.usage_delta;
  if (usage && typeof usage === 'object') {
    if (type === 'usage_update' && current.settings.model === LIVE) {
      if (!event.event_id || !current.usageIds.has(event.event_id)) {
        if (event.event_id) current.usageIds.add(event.event_id);
        current.usageDeltas.push(usage);
      }
    } else if (type?.startsWith('interaction.')) {
      // Live 1 WebRTC can report cumulative usage here instead of sending deltas.
      current.usageSnapshot = {...current.usageSnapshot, ...usage};
    }
    queueSave(current);
  }
  if (current.endMessage && ![
    'interaction.cancelled', 'interaction.canceled', 'interaction.completed', 'error',
  ].includes(event?.event_type)) return;
  switch (type) {
    case 'interaction.status_update':
      if (event.status === 'idle') showListening(current);
      else if (event.status === 'in_progress' && current.greetingFinished &&
               ['Hearing you', 'Listening'].includes(indicators.gemini.textContent)) {
        showStatus('Gemini is preparing an answer…', {gemini: 'Preparing reply'});
      } else if (event.status === 'failed' || event.status === 'budget_exceeded') {
        closeCall(current, 'Gemini could not continue this call. Check the project’s quota and try again.', 'Failed');
      }
      break;
    case 'output.audio.start':
      showReply(current);
      break;
    case 'output.audio.stop':
      showStatus('Gemini is finishing its turn…', {gemini: 'Finishing reply'});
      break;
    case 'output.interrupted':
      current.interruptions++;
      current.replyActive = false;
      queueSave(current);
      showStatus('Gemini was interrupted and is listening.', {gemini: 'Listening'});
      break;
    case 'media.standby':
      showStatus('Gemini is in standby. Speak to wake it.', {gemini: 'Standby'});
      break;
    case 'media.active':
      if (!current.replyActive) showListening(current);
      break;
    case 'output.transcript.start':
    case 'output.transcript.delta':
    case 'output.transcript.stop':
      showTranscript(current, event);
      break;
    case 'interaction.cancelled':
    case 'interaction.canceled':
    case 'interaction.completed':
      closeCall(current, current.endMessage ?? 'Conversation ended.', 'Ended');
      break;
    case 'interaction.requires_reconnection':
      closeCall(current, 'Gemini closed this connection. Start a new conversation to continue.');
      break;
    case 'error':
      closeCall(current, current.endMessage ?? event.error?.message ?? 'Gemini ended the call with an error.', 'Failed');
      break;
  }
}

function connectEvents(current, channel) {
  channel.binaryType = 'arraybuffer';
  current.channels.add(channel);
  channel.addEventListener('message', event => receiveEvents(current, event.data));
  channel.addEventListener('close', () => {
    current.channels.delete(channel);
    if (channel !== current.events) return;
    current.events = [...current.channels].find(candidate => candidate.readyState === 'open');
    if (!current.events) closeCall(current, current.endMessage ?? 'The call disconnected. Try again.');
  });

  function onOpen() {
    if (call !== current || current.endMessage) return;
    current.events = channel;
    if (current.connected) return;
    current.connected = true;
    current.startedAt = performance.now();
    clearTimeout(current.timer);
    const callLimitMs = current.settings.minutes * 60 * 1000;
    const deadline = Date.now() + callLimitMs;
    updateTime(deadline);
    current.clock = setInterval(() => {
      updateTime(deadline);
      control('duration-stat').textContent = formatDuration(durationOf(current));
    }, 1000);
    current.timer = setTimeout(() => endCall(current, 'Call time limit reached.'), callLimitMs);
    callButton.textContent = 'End conversation';
    muteButton.textContent = 'Mute microphone';
    muteButton.hidden = false;
    textForm.hidden = current.settings.model !== LIVE;
    showStatus(playButton.hidden ? 'Connected to Gemini.' : null, {connection: 'Connected', microphone: 'On'});
    if (!current.settings.greeting) showListening(current);
    else if (current.settings.model === DUPLEX) showStatus('Waiting for Gemini’s greeting…', {gemini: 'Preparing greeting'});
    else sendWelcome(current);
    queueSave(current, true);
  }

  if (channel.readyState === 'open') onOpen();
  else channel.addEventListener('open', onOpen);
}

async function playReply(current) {
  if (!current || call !== current) return;
  try {
    await reply.play();
    if (call === current && !current.endMessage) {
      playButton.hidden = true;
      showStatus(null, {audio: 'Ready'});
      sendWelcome(current);
    }
  } catch {
    if (call === current && !current.endMessage) {
      playButton.hidden = false;
      showStatus('Choose Play Gemini audio to enable sound.', {audio: 'Click to enable'});
    }
  }
}

function gatherCandidates(peer, signal) {
  if (peer.iceGatheringState === 'complete' || signal.aborted) return;
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', checkState);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    function checkState() {
      if (peer.iceGatheringState === 'complete') finish();
    }
    // The single HTTP offer carries any candidates gathered by this point.
    const timer = setTimeout(finish, 2000);
    peer.addEventListener('icegatheringstatechange', checkState);
    signal.addEventListener('abort', finish, {once: true});
  });
}

async function startCall() {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    status.textContent = 'Open this local address in a browser with microphone and WebRTC support.';
    return;
  }

  const settings = readSettings();
  if (!settings) return;
  const current = {
    settings, abort: new AbortController(), transcripts: new Map(), channels: new Set(), messages: [],
    revision: 0, usageDeltas: [], usageIds: new Set(), responseCount: 0, interruptions: 0,
    recordState: 'Active', greetingFinished: !settings.greeting,
  };
  call = current;
  ++viewRequest;
  shownId = null;
  settingsPanel.disabled = true;
  for (const button of historyList.querySelectorAll('button')) button.disabled = true;
  recordControls.hidden = true;
  recordMeta.hidden = true;
  textMessage.value = '';
  saveState.textContent = '';
  showStats({}, null, settings.model);
  transcript.replaceChildren();
  emptyTranscript.hidden = false;
  emptyTranscript.textContent = 'Spoken questions and replies will appear here.';
  callButton.textContent = 'Cancel';
  showStatus('Waiting for microphone access…', {connection: 'Starting', microphone: 'Permission requested'});

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true},
    });
    if (call !== current) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    current.stream = stream;
    showStatus('Connecting to Gemini…', {connection: 'Connecting', microphone: 'Ready', audio: 'Connecting'});
    current.timer = setTimeout(() => {
      closeCall(current, 'The connection timed out. Start a new conversation to retry.', 'Failed');
    }, 35000);

    const peer = new RTCPeerConnection();
    current.peer = peer;
    for (const track of stream.getAudioTracks()) {
      peer.addTrack(track, stream);
      track.addEventListener('ended', () => endCall(current, 'Microphone disconnected.'));
    }
    peer.addEventListener('track', event => {
      if (call !== current || current.endMessage || event.track.kind !== 'audio') return;
      reply.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      playReply(current);
    });
    peer.addEventListener('connectionstatechange', () => {
      if (call !== current || current.endMessage) return;
      if (peer.connectionState === 'failed') {
        closeCall(current, 'The audio connection failed. Try again.', 'Failed');
      } else if (peer.connectionState === 'disconnected') {
        showStatus('Audio connection interrupted. Waiting for it to recover…', {connection: 'Interrupted'});
      } else if (peer.connectionState === 'connected' && current.events?.readyState === 'open') {
        showStatus('Audio connection restored.', {connection: 'Connected'});
      }
    });

    peer.addEventListener('datachannel', ({channel}) => {
      if (channel.label === 'events') connectEvents(current, channel);
    });
    connectEvents(current, peer.createDataChannel('events'));

    await peer.setLocalDescription(await peer.createOffer());
    await gatherCandidates(peer, current.abort.signal);
    if (call !== current) return;
    const result = await jsonRequest('/session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({offer_sdp: peer.localDescription.sdp, settings}),
      signal: current.abort.signal,
    });
    if (call !== current) return;
    current.id = result.id;
    shownId = result.id;
    showStatus('Gemini session created. Opening the audio connection…', {connection: 'Opening audio'});
    await peer.setRemoteDescription({type: 'answer', sdp: result.answer_sdp});
  } catch (error) {
    const message = error.name === 'NotAllowedError'
      ? 'Microphone access was denied. Allow it in your browser and try again.'
      : error.name === 'NotFoundError'
        ? 'No microphone found. Connect one and try again.'
        : error.message || 'Could not start the voice conversation.';
    closeCall(current, message, 'Failed');
  }
}

control('model').addEventListener('change', () => applySettings(defaults[control('model').value]));
reuseButton.addEventListener('click', () => {
  if (!call && savedSettings) {
    applySettings(savedSettings);
    control('model').focus();
    saveState.textContent = 'Saved settings loaded for the next call.';
  }
});

deleteButton.addEventListener('click', () => {
  if (call || !shownId) return;
  ++viewRequest;
  pendingDeleteId = shownId;
  deleteDialog.showModal();
});

deleteDialog.addEventListener('cancel', () => {
  pendingDeleteId = null;
});

deleteDialog.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  const id = pendingDeleteId;
  pendingDeleteId = null;
  deleteDialog.close();
  if (event.submitter?.value === 'delete' && id && !call) deleteRecord(id);
});

muteButton.addEventListener('click', () => {
  if (!call?.stream || call.endMessage) return;
  const tracks = call.stream.getAudioTracks();
  const mute = tracks.some(track => track.enabled);
  for (const track of tracks) track.enabled = !mute;
  muteButton.textContent = mute ? 'Unmute microphone' : 'Mute microphone';
  showStatus(mute ? 'Microphone muted.' : 'Microphone on.', {microphone: mute ? 'Muted' : 'On'});
});

textForm.addEventListener('submit', event => {
  event.preventDefault();
  const current = call;
  const text = textMessage.value.trim();
  if (!text || current?.settings.model !== LIVE || current.endMessage || current.events?.readyState !== 'open') return;
  try {
    sendText(current, text);
    current.questionAt = performance.now();
    current.messages.push({role: 'user', text});
    appendMessage('user', current.settings.language, text);
    textMessage.value = '';
    showStatus('Gemini is preparing an answer…', {gemini: 'Preparing reply'});
    queueSave(current);
  } catch {
    showStatus('Could not send the question. Try again.', {});
  }
});

callButton.addEventListener('click', () => {
  if (!call) startCall();
  else if (!call.endMessage) endCall(call, 'Conversation ended.');
});
playButton.addEventListener('click', () => playReply(call));
window.addEventListener('pagehide', () => {
  if (!call) return;
  if (call.id) {
    call.recordState = 'Interrupted';
    const body = new Blob([JSON.stringify(snapshotOf(call))], {type: 'application/json'});
    if (body.size < 60_000) navigator.sendBeacon(`/conversations/${call.id}`, body);
  }
  endCall(call, 'Conversation ended.');
});

jsonRequest('/config').then(result => {
  defaults = result.defaults;
  applySettings(defaults[LIVE]);
  settingsPanel.disabled = false;
  callButton.disabled = false;
  showStatus('Start a call and allow microphone access when prompted.', {});
  refreshHistory();
}).catch(() => {
  showStatus('Could not load call settings. Restart the Python server and refresh this page.', {connection: 'Failed'});
  historyEmpty.textContent = 'History unavailable.';
});
