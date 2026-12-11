(() => {
  'use strict';

  // ---------- tiny helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  // Build DOM safely: all user text goes in as text nodes, never as HTML.
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return n;
  }

  async function api(path, method = 'GET', body) {
    const res = await fetch('/api' + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Something went wrong');
      err.status = res.status;
      err.code = data && data.code;
      err.email = data && data.email;
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
  }

  const fmtTime = (iso) =>
    new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fmtClock = (iso) =>
    new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // Phones handle embedded video poorly, so there we open the call in its own tab or the Jitsi app.
  const onPhone = () => window.matchMedia('(max-width: 700px)').matches;

  const state = { user: null, room: null, socket: null, online: new Set(), jitsi: null, resetToken: null };

  const VIEWS = ['auth', 'lobby', 'room', 'settings', 'admin'];
  function show(view) {
    VIEWS.forEach((v) => { $('#view-' + v).hidden = v !== view; });
    state.view = view;
    $('#nav-back').hidden = view === 'lobby' || view === 'auth';
    window.scrollTo(0, 0);
  }

  function setUser(user) {
    state.user = user;
    $('#nav').hidden = !user;
    $('#whoami-name').textContent = user ? user.name : '';
    $('#open-admin').hidden = !(user && user.is_admin);
  }

  async function refreshUser() {
    const { user } = await api('/me');
    setUser(user);
    return user;
  }

  const formError = (form, msg) => { $('.error', form).textContent = msg || ''; };

  // Anything that comes back 401 means the session ended: go to the sign-in screen.
  function handleApiError(e) {
    if (e.status === 401) { leaveRoomView(); setUser(null); show('auth'); toast('Please log in again'); }
    else toast(e.message);
  }

  // ---------- sign in, register, forgot, reset ----------
  function authMode(mode) {
    ['login', 'register', 'otp', 'forgot', 'reset'].forEach((m) => { $('#form-' + m).hidden = m !== mode; });
    $$('[data-auth]').forEach((t) => t.classList.toggle('active', t.dataset.auth === mode));
    $('#auth-tabs').hidden = mode === 'forgot' || mode === 'reset' || mode === 'otp';
  }
  $$('[data-auth]').forEach((tab) => tab.addEventListener('click', () => authMode(tab.dataset.auth)));
  $$('[data-auth-link]').forEach((b) => b.addEventListener('click', () => authMode(b.dataset.authLink)));

  // ---------- email code (OTP) step ----------
  let resendTimer;
  function startOtp(email, { cooldown = true } = {}) {
    state.pendingEmail = email;
    $('#otp-email').textContent = email;
    const form = $('#form-otp');
    form.reset(); formError(form); $('.notice', form).textContent = '';
    authMode('otp');
    show('auth');
    if (cooldown) startResendCooldown(60);
    form.elements.otp.focus();
  }
  function startResendCooldown(seconds) {
    const btn = $('#otp-resend');
    clearInterval(resendTimer);
    let left = seconds;
    const tick = () => {
      btn.disabled = left > 0;
      btn.textContent = left > 0 ? `Send me a new code (${left}s)` : 'Send me a new code';
      left--;
      if (left < -1) clearInterval(resendTimer);
    };
    tick();
    resendTimer = setInterval(tick, 1000);
  }
  $('#form-otp').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    try {
      await api('/verify-otp', 'POST', { email: state.pendingEmail, otp: form.elements.otp.value.trim() });
      authMode('login');
      $('#form-login').elements.email.value = state.pendingEmail;
      $('#form-login .error').textContent = '';
      $('#form-login').elements.password.focus();
      toast('Email verified. Please log in.');
    } catch (err) {
      formError(form, err.message);
    }
  });
  $('#otp-resend').addEventListener('click', async () => {
    const form = $('#form-otp');
    formError(form);
    try {
      await api('/resend-otp', 'POST', { email: state.pendingEmail });
      $('.notice', form).textContent = 'A new code is on its way. Older codes no longer work.';
      startResendCooldown(60);
    } catch (err) {
      formError(form, err.message);
    }
  });

  async function submitAuth(form, path, extra = {}) {
    formError(form);
    const data = { ...Object.fromEntries(new FormData(form)), ...extra };
    try {
      const res = await api(path, 'POST', data);
      form.reset();
      if (res.needs_verification) {
        startOtp(res.email);
        toast('Account created. Enter the code we emailed you.');
        return;
      }
      setUser(res.user);
      await showLobby();
    } catch (e) {
      // Correct password but unverified email: no session, so go to the code step.
      if (e.code === 'email_unverified' && e.email) { startOtp(e.email); return; }
      formError(form, e.message);
    }
  }
  $('#form-login').addEventListener('submit', (e) => { e.preventDefault(); submitAuth(e.target, '/login'); });
  $('#form-register').addEventListener('submit', (e) => {
    e.preventDefault();
    submitAuth(e.target, '/register', { accept_terms: e.target.elements.accept_terms.checked });
  });

  $('#form-forgot').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    $('.notice', form).textContent = '';
    try {
      await api('/forgot-password', 'POST', { email: form.elements.email.value });
      $('.notice', form).textContent = 'If that email has an account, we have sent a link to reset the password. Check your inbox.';
    } catch (err) {
      formError(form, err.message);
    }
  });

  $('#form-reset').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    try {
      await api('/reset-password', 'POST', { token: state.resetToken, password: form.elements.password.value });
      form.reset();
      state.resetToken = null;
      setUser(null);
      authMode('login');
      toast('Password changed. Please log in.');
    } catch (err) {
      formError(form, err.message);
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('/logout', 'POST').catch(() => {});
    leaveRoomView();
    setUser(null);
    authMode('login');
    show('auth');
  });

  // ---------- navigation ----------
  $('#home-link').addEventListener('click', (e) => {
    e.preventDefault();
    if (state.user) showLobby();
  });
  const goRooms = () => { if (state.user) { leaveRoomView(); showLobby(); } };
  $('#nav-rooms').addEventListener('click', goRooms);
  $('#nav-back').addEventListener('click', goRooms);
  $('#scroll-up').addEventListener('click', () => window.scrollBy({ top: -Math.round(window.innerHeight * 0.8), behavior: 'smooth' }));
  $('#scroll-down').addEventListener('click', () => window.scrollBy({ top: Math.round(window.innerHeight * 0.8), behavior: 'smooth' }));
  $('#open-settings').addEventListener('click', showSettings);
  $('#open-admin').addEventListener('click', showAdmin);

  // ---------- lobby ----------
  let filterTimer;
  $('#filter').addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(loadRooms, 250);
  });

  $('#toggle-create').addEventListener('click', () => {
    const form = $('#form-create');
    form.hidden = !form.hidden;
    if (!form.hidden) {
      const d = new Date(Date.now() + 3600e3); // default: next full hour
      d.setMinutes(0, 0, 0);
      form.elements.starts_at.value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      form.elements.title.focus();
    }
  });
  $('#cancel-create').addEventListener('click', () => { $('#form-create').hidden = true; });

  $('#form-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    const f = form.elements;
    try {
      const { room } = await api('/rooms', 'POST', {
        title: f.title.value,
        course_code: f.course_code.value,
        topic: f.topic.value,
        starts_at: new Date(f.starts_at.value).toISOString(),
        duration_min: f.duration_min.value,
        capacity: f.capacity.value,
        audio_only: f.audio_only.checked,
      });
      form.reset();
      form.hidden = true;
      toast('Room created');
      await openRoom(room.id);
    } catch (err) {
      formError(form, err.message);
    }
  });

  async function showLobby() {
    leaveRoomView();
    show('lobby');
    await loadRooms();
  }

  async function loadRooms() {
    const q = $('#filter').value.trim();
    try {
      const { rooms } = await api('/rooms' + (q ? '?q=' + encodeURIComponent(q) : ''));
      $('#rooms').replaceChildren(...rooms.map(roomCard));
      $('#rooms-empty').hidden = rooms.length > 0;
    } catch (e) {
      handleApiError(e);
    }
  }

  function roomCard(r) {
    const full = r.member_count >= r.capacity && !r.joined;
    const live = new Date(r.starts_at) <= new Date();
    let action;
    if (r.joined) action = el('button', { class: 'btn small', type: 'button', onclick: () => openRoom(r.id) }, 'Open room');
    else if (r.locked) action = el('button', { class: 'btn small', type: 'button', disabled: true }, 'Locked');
    else if (full) action = el('button', { class: 'btn small', type: 'button', disabled: true }, 'Room full');
    else action = el('button', { class: 'btn small', type: 'button', onclick: () => joinRoom(r.id) }, 'Join room');

    return el('article', { class: 'card room-card' },
      el('h3', {}, r.title),
      el('div', {},
        r.course_code && el('span', { class: 'tag' }, r.course_code),
        live && el('span', { class: 'tag warn' }, 'Happening now'),
        r.locked && el('span', { class: 'tag warn' }, 'Locked'),
        r.audio_only && el('span', { class: 'tag' }, 'Low-data')
      ),
      r.topic && el('div', {}, r.topic),
      el('div', { class: 'muted' }, `${fmtTime(r.starts_at)} · ${r.duration_min} min`),
      el('div', { class: 'muted' }, `Hosted by ${r.owner_name} · ${r.member_count}/${r.capacity} seats taken`),
      el('div', { class: 'actions' }, action)
    );
  }

  async function joinRoom(id) {
    try {
      await api(`/rooms/${id}/join`, 'POST');
      await openRoom(id);
    } catch (e) {
      toast(e.message);
      loadRooms();
    }
  }

  // ---------- room ----------
  let notesTimer;
  let suppressNotesEmit = false;

  async function openRoom(id) {
    let room;
    try {
      ({ room } = await api(`/rooms/${id}`));
    } catch (e) {
      handleApiError(e);
      return;
    }
    if (!room.joined) { toast('Join the room first'); return; }

    leaveRoomView();
    state.room = room;
    show('room');

    $('#room-title').textContent = room.title;
    $('#room-meta').textContent =
      [room.course_code, room.topic, `${fmtTime(room.starts_at)} · ${room.duration_min} min`].filter(Boolean).join(' · ');
    $('#delete-room').hidden = !room.is_owner;
    $('#lock-room').hidden = !room.is_owner;
    $('#lock-room').textContent = room.locked ? 'Unlock room' : 'Lock room';
    $('#report-room').hidden = room.is_owner;
    $('#leave').hidden = room.is_owner;
    $('#audio-only').checked = room.audio_only;
    setupVideoControls();
    selectPanel('chat');
    renderPeople(room.members);

    const [msgs, notes, res] = await Promise.all([
      api(`/rooms/${id}/messages`),
      api(`/rooms/${id}/notes`),
      api(`/rooms/${id}/resources`),
    ]).catch((e) => { toast(e.message); return [{ messages: [] }, { notes: { body: '' } }, { resources: [] }]; });

    $('#chat-log').replaceChildren(...msgs.messages.map(chatLine));
    scrollChat();
    suppressNotesEmit = true;
    $('#notes').value = notes.notes.body;
    suppressNotesEmit = false;
    setNotesBy(notes.notes.updated_by);
    $('#resource-list').replaceChildren(...res.resources.map(resourceItem));

    connectSocket(id);
  }

  function leaveRoomView() {
    stopVideo();
    if (state.socket) { state.socket.disconnect(); state.socket = null; }
    state.room = null;
    state.online = new Set();
  }

  function connectSocket(roomId) {
    const socket = io();
    state.socket = socket;

    // Runs on first connect and on every automatic reconnect (phones lose signal a lot).
    socket.on('connect', () => {
      socket.emit('room:enter', roomId, (ack) => {
        if (!ack || !ack.ok) toast((ack && ack.error) || 'Could not join live updates');
      });
    });
    socket.on('presence', ({ ids }) => {
      state.online = new Set(ids);
      if (state.room) renderPeople(state.room.members);
    });
    socket.on('members:changed', async () => {
      try {
        const { room } = await api(`/rooms/${roomId}`);
        if (state.room && state.room.id === roomId && room.members) {
          state.room.members = room.members;
          renderPeople(room.members);
        }
      } catch { /* the next presence update will retry */ }
    });
    socket.on('chat:new', (m) => {
      const log = $('#chat-log');
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      log.append(chatLine(m));
      if (atBottom || m.user_id === state.user.id) scrollChat();
    });
    socket.on('chat:removed', ({ id }) => {
      const node = $(`#chat-log [data-id="${Number(id)}"]`);
      if (node) node.remove();
    });
    socket.on('notes:update', ({ body, by }) => {
      const ta = $('#notes');
      const pos = ta.selectionStart;
      suppressNotesEmit = true;
      ta.value = body;
      suppressNotesEmit = false;
      if (document.activeElement === ta) ta.setSelectionRange(pos, pos);
      setNotesBy(by);
    });
    socket.on('resource:new', (r) => { $('#resource-list').prepend(resourceItem(r)); });
    socket.on('room:deleted', () => { toast('This room was deleted'); showLobby(); });
    socket.on('room:removed', () => { toast('You were removed from this room by its host'); showLobby(); });
    socket.on('connect_error', () => toast('Live connection lost. Trying to reconnect...'));
  }

  function chatLine(m) {
    const mine = m.user_id === state.user.id;
    return el('div', { class: 'msg' + (mine ? ' mine' : ''), 'data-id': m.id },
      el('span', { class: 'who' }, m.name),
      el('span', { class: 'when' }, fmtClock(m.created_at)),
      !mine && el('button', { class: 'report-btn', type: 'button', onclick: () => reportMessage(m) }, 'Report'),
      el('div', { class: 'text' }, m.body)
    );
  }
  function scrollChat() { const l = $('#chat-log'); l.scrollTop = l.scrollHeight; }

  async function reportMessage(m) {
    const reason = window.prompt(`Report this message from ${m.name}. What is wrong with it?`);
    if (!reason || !reason.trim()) return;
    try {
      await api(`/rooms/${state.room.id}/messages/${m.id}/report`, 'POST', { reason });
      toast('Thanks. Our team will look at it.');
    } catch (e) { toast(e.message); }
  }

  function resourceItem(r) {
    return el('li', {},
      el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, r.title),
      el('div', { class: 'muted small-text' }, `Shared by ${r.added_by}`)
    );
  }

  function renderPeople(members = []) {
    const isOwner = state.room && state.room.is_owner;
    $('#people-list').replaceChildren(
      ...members.map((m) =>
        el('li', { class: 'person' },
          el('span', {},
            el('span', { class: 'dot' + (state.online.has(m.id) ? ' on' : ''), title: state.online.has(m.id) ? 'Online' : 'Offline' }),
            m.name,
            (m.course || m.level) && el('span', { class: 'muted small-text' }, ' · ' + [m.course, m.level && 'Level ' + m.level].filter(Boolean).join(', '))
          ),
          isOwner && m.id !== state.user.id &&
            el('button', { class: 'btn small ghost', type: 'button', onclick: () => removeMember(m) }, 'Remove')
        )
      )
    );
  }

  async function removeMember(m) {
    if (!window.confirm(`Remove ${m.name} from this room? They will not be able to rejoin.`)) return;
    try { await api(`/rooms/${state.room.id}/members/${m.id}/remove`, 'POST'); toast(`${m.name} was removed`); } catch (e) { toast(e.message); }
  }

  function setNotesBy(name) {
    $('#notes-by').textContent = name ? `Last edited by ${name}` : '';
  }

  function selectPanel(name) {
    $$('[data-panel]').forEach((t) => t.classList.toggle('active', t.dataset.panel === name));
    for (const p of ['chat', 'notes', 'resources', 'people']) $('#panel-' + p).hidden = p !== name;
  }
  $$('[data-panel]').forEach((t) => t.addEventListener('click', () => selectPanel(t.dataset.panel)));

  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text || !state.socket) return;
    state.socket.emit('chat:send', text, (ack) => {
      if (ack && ack.ok) input.value = '';
      else toast((ack && ack.error) || 'Message not sent');
    });
  });

  // Notes: send our edits shortly after the user stops typing.
  $('#notes').addEventListener('input', () => {
    if (suppressNotesEmit || !state.socket) return;
    clearTimeout(notesTimer);
    notesTimer = setTimeout(() => state.socket && state.socket.emit('notes:update', $('#notes').value), 400);
  });

  $('#resource-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    try {
      await api(`/rooms/${state.room.id}/resources`, 'POST', Object.fromEntries(new FormData(form)));
      form.reset();
    } catch (err) {
      formError(form, err.message);
    }
  });

  $('#back').addEventListener('click', showLobby);
  $('#leave').addEventListener('click', async () => {
    if (!state.room || !confirm('Leave this room? You can join again later if there is space.')) return;
    try { await api(`/rooms/${state.room.id}/leave`, 'POST'); await showLobby(); } catch (e) { toast(e.message); }
  });
  $('#delete-room').addEventListener('click', async () => {
    if (!state.room || !confirm('Delete this room for everyone? This cannot be undone.')) return;
    try { await api(`/rooms/${state.room.id}`, 'DELETE'); toast('Room deleted'); await showLobby(); } catch (e) { toast(e.message); }
  });
  $('#lock-room').addEventListener('click', async () => {
    if (!state.room) return;
    try {
      const { locked } = await api(`/rooms/${state.room.id}/lock`, 'POST', { locked: !state.room.locked });
      state.room.locked = locked;
      $('#lock-room').textContent = locked ? 'Unlock room' : 'Lock room';
      toast(locked ? 'Room locked: nobody new can join' : 'Room unlocked');
    } catch (e) { toast(e.message); }
  });
  $('#report-room').addEventListener('click', async () => {
    const reason = window.prompt('Report this room. What is wrong with it?');
    if (!reason || !reason.trim()) return;
    try { await api(`/rooms/${state.room.id}/report`, 'POST', { reason }); toast('Thanks. Our team will look at it.'); } catch (e) { toast(e.message); }
  });

  // ---------- video (Jitsi) ----------
  function videoLink() {
    const r = state.room;
    const params = [
      `config.startAudioOnly=${$('#audio-only').checked}`,
      `userInfo.displayName=${encodeURIComponent(JSON.stringify(state.user.name))}`,
    ];
    return `https://${r.jitsi_domain}/${r.jitsi_room}#${params.join('&')}`;
  }

  function setupVideoControls() {
    const phone = onPhone();
    $('#video-toggle').hidden = phone;
    const link = $('#video-newtab');
    link.className = phone ? 'btn' : 'btn small ghost';
    link.textContent = phone ? 'Join video call' : 'Open in new tab';
    $('#video-hint').textContent = phone
      ? 'The call opens in a new tab or the Jitsi Meet app, which works best on phones. Tick "Audio only" first to save data.'
      : 'Video starts only when you press the button, so you stay in control of your data.';
    $('#video-hint').hidden = false;
    link.href = videoLink();
  }
  $('#audio-only').addEventListener('change', () => { if (state.room) $('#video-newtab').href = videoLink(); });

  let jitsiScript = null;
  function loadJitsi(domain) {
    if (window.JitsiMeetExternalAPI) return Promise.resolve();
    if (!jitsiScript) {
      jitsiScript = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = `https://${domain}/external_api.js`;
        s.onload = resolve;
        s.onerror = () => { jitsiScript = null; reject(new Error('Could not load the video service')); };
        document.head.append(s);
      });
    }
    return jitsiScript;
  }

  async function startVideo() {
    const room = state.room;
    const btn = $('#video-toggle');
    btn.disabled = true;
    try {
      await loadJitsi(room.jitsi_domain);
      const box = $('#jitsi');
      box.hidden = false;
      $('#video-hint').hidden = true;
      state.jitsi = new window.JitsiMeetExternalAPI(room.jitsi_domain, {
        roomName: room.jitsi_room,
        parentNode: box,
        width: '100%',
        height: '100%',
        userInfo: { displayName: state.user.name },
        configOverwrite: {
          startAudioOnly: $('#audio-only').checked,
          prejoinPageEnabled: false,
          disableDeepLinking: true,
        },
      });
      btn.textContent = 'Stop video';
    } catch (e) {
      toast(e.message + '. You can use "Open in new tab" instead.');
    } finally {
      btn.disabled = false;
    }
  }

  function stopVideo() {
    if (state.jitsi) { state.jitsi.dispose(); state.jitsi = null; }
    $('#jitsi').hidden = true;
    $('#jitsi').replaceChildren();
    $('#video-hint').hidden = false;
    $('#video-toggle').textContent = 'Start video';
  }
  $('#video-toggle').addEventListener('click', () => (state.jitsi ? stopVideo() : startVideo()));

  // ---------- settings ----------
  async function showSettings() {
    leaveRoomView();
    try { await refreshUser(); } catch (e) { return handleApiError(e); }
    const f = $('#form-settings').elements;
    const u = state.user;
    f.name.value = u.name;
    f.course.value = u.course || '';
    f.level.value = u.level || '';
    f.phone.value = u.phone || '';
    f.notify_email.checked = u.notify_email;
    f.notify_sms.checked = u.notify_sms;
    formError($('#form-settings'));
    formError($('#form-delete'));
    show('settings');
  }

  $('#form-settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const f = form.elements;
    formError(form);
    try {
      const { user } = await api('/me', 'PUT', {
        name: f.name.value, course: f.course.value, level: f.level.value, phone: f.phone.value,
        notify_email: f.notify_email.checked, notify_sms: f.notify_sms.checked,
      });
      setUser(user);
      toast('Settings saved');
    } catch (err) {
      formError(form, err.message);
    }
  });

  $('#form-delete').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    formError(form);
    if (!confirm('Delete your account permanently? Your rooms and messages will be removed.')) return;
    try {
      await api('/me', 'DELETE', { password: form.elements.password.value });
      form.reset();
      setUser(null);
      authMode('login');
      show('auth');
      toast('Your account was deleted');
    } catch (err) {
      formError(form, err.message);
    }
  });

  // ---------- admin ----------
  async function showAdmin() {
    leaveRoomView();
    show('admin');
    selectAdminTab('reports');
  }

  function selectAdminTab(name) {
    $$('[data-admin]').forEach((t) => t.classList.toggle('active', t.dataset.admin === name));
    for (const p of ['reports', 'users', 'stats']) $('#admin-' + p).hidden = p !== name;
    if (name === 'reports') loadReports();
    if (name === 'users') loadUsers();
    if (name === 'stats') loadStats();
  }
  $$('[data-admin]').forEach((t) => t.addEventListener('click', () => selectAdminTab(t.dataset.admin)));

  async function loadReports() {
    try {
      const { reports } = await api('/admin/reports');
      const box = $('#admin-reports');
      if (!reports.length) { box.replaceChildren(el('p', { class: 'muted' }, 'No open reports. All clear.')); return; }
      box.replaceChildren(...reports.map(reportItem));
    } catch (e) { handleApiError(e); }
  }

  function reportItem(r) {
    const act = (action, confirmText) => async () => {
      if (confirmText && !confirm(confirmText)) return;
      try { await api(`/admin/reports/${r.id}/resolve`, 'POST', { action }); toast('Done'); loadReports(); } catch (e) { toast(e.message); }
    };
    return el('div', { class: 'report' },
      el('div', {},
        el('span', { class: 'tag warn' }, r.kind),
        `Reported by ${r.reporter_name || 'someone'} · ${fmtTime(r.created_at)}`
      ),
      el('blockquote', {}, r.snapshot),
      el('div', { class: 'muted' }, `Reason: ${r.reason}`),
      el('div', { class: 'actions' },
        el('button', { class: 'btn small ghost', type: 'button', onclick: act('dismiss') }, 'Dismiss'),
        el('button', { class: 'btn small', type: 'button', onclick: act('remove_content', `Remove this ${r.kind}?`) }, `Remove ${r.kind}`),
        r.target_user_id && !r.target_banned &&
          el('button', { class: 'btn small danger', type: 'button', onclick: act('ban_user', `Suspend ${r.target_name}'s account?`) }, `Ban ${r.target_name}`)
      )
    );
  }

  let userSearchTimer;
  $('#admin-user-search').addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(loadUsers, 250);
  });

  async function loadUsers() {
    const q = $('#admin-user-search').value.trim();
    try {
      const { users } = await api('/admin/users' + (q ? '?q=' + encodeURIComponent(q) : ''));
      $('#admin-user-list').replaceChildren(...users.map((u) =>
        el('li', { class: 'person' },
          el('span', {},
            el('strong', {}, u.name), ` · ${u.email}`,
            !u.email_verified && el('span', { class: 'tag warn' }, 'unverified'),
            u.banned && el('span', { class: 'tag warn' }, 'banned')
          ),
          el('button', {
            class: 'btn small ' + (u.banned ? '' : 'danger'), type: 'button',
            onclick: async () => {
              if (!u.banned && !confirm(`Suspend ${u.name}?`)) return;
              try { await api(`/admin/users/${u.id}/ban`, 'POST', { banned: !u.banned }); loadUsers(); } catch (e) { toast(e.message); }
            },
          }, u.banned ? 'Unban' : 'Ban')
        )
      ));
    } catch (e) { handleApiError(e); }
  }

  async function loadStats() {
    try {
      const s = await api('/admin/stats');
      const items = [
        ['Students', s.users], ['Verified', s.verified_users], ['Banned', s.banned_users],
        ['Active rooms', s.active_rooms], ['Messages', s.messages_total], ['Open reports', s.open_reports],
      ];
      $('#admin-stats').replaceChildren(el('div', { class: 'stats' },
        ...items.map(([label, n]) => el('div', { class: 'stat' }, el('b', {}, n), label))));
    } catch (e) { handleApiError(e); }
  }

  // ---------- start-up ----------
  // Password-reset links look like /#reset=TOKEN. The token stays in the URL fragment,
  // so it is never sent to the server in a web address or logs.
  async function handleEmailLink() {
    const m = /^#reset=([a-f0-9]+)$/.exec(location.hash);
    if (!m) return null;
    history.replaceState(null, '', location.pathname + location.search);
    state.resetToken = m[1];
    return 'reset';
  }

  (async function boot() {
    const action = await handleEmailLink();
    if (action === 'reset') {
      setUser(null);
      authMode('reset');
      show('auth');
      return;
    }
    try {
      await refreshUser();
      await showLobby();
    } catch {
      authMode('login');
      show('auth');
    }
  })();

  // Lets phones install CampusLink to the home screen and reopen it quickly.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
})();
