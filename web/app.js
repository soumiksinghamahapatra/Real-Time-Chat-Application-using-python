(() => {
  "use strict";

  const QUICK_REACTIONS = ["👍", "❤️", "😂", "🚀", "🎉", "👀", "🔥"];
  const EMOJI_PALETTE = [
    "😀", "😂", "😄", "😎", "🥳", "🤔", "🙏",
    "👍", "❤️", "🔥", "🚀", "🎉", "✨", "👀",
    "💯", "🤝", "💻", "🐍", "⚡", "📡", "🎯",
  ];
  const SLASH_COMMANDS = [
    { cmd: "/help", desc: "Show available commands" },
    { cmd: "/nick", desc: "Change nickname: /nick alice" },
    { cmd: "/join", desc: "Switch room: /join python" },
    { cmd: "/whoami", desc: "Show your session details" },
    { cmd: "/rooms", desc: "List active rooms" },
    { cmd: "/ping", desc: "Measure live WebSocket latency" },
    { cmd: "/cli", desc: "Toggle classic terminal mode" },
    { cmd: "/clear", desc: "Clear messages shown locally" },
  ];

  const DEFAULT_TITLE = document.title;
  const MAX_TRACE_ENTRIES = 120;
  const ROOM_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

  const state = {
    ws: null,
    connected: false,
    manualClose: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    pingTimer: null,
    typingTimer: null,
    isTyping: false,
    clientId: null,
    nickname: localStorage.getItem("pychat_nick") || "",
    color: localStorage.getItem("pychat_color") || "#10b981",
    room: getRoomFromUrl() || "general",
    topic: "",
    rooms: [],
    users: [],
    messages: [],
    seenIds: new Set(),
    typingUsers: new Map(),
    replyTo: null,
    searchQuery: "",
    cliMode: localStorage.getItem("pychat_cli") === "1",
    inspectorOpen: window.innerWidth > 1120,
    traceFormat: "wire",
    unread: 0,
    sourceCache: {},
    activeSourceFile: "server.py",
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const el = {
    navTabs: document.querySelectorAll(".nav-tab"),
    views: document.querySelectorAll(".view"),
    themeToggle: $("themeToggle"),
    globalStatusDot: $("globalStatusDot"),
    globalStatusLabel: $("globalStatusLabel"),
    joinOverlay: $("joinOverlay"),
    joinForm: $("joinForm"),
    nickInput: $("nickInput"),
    roomInput: $("roomInput"),
    joinRoomChips: $("joinRoomChips"),
    swatchRow: $("swatchRow"),
    workspace: $("chatWorkspace"),
    drawerBackdrop: $("drawerBackdrop"),
    sidebar: $("leftSidebar"),
    sidebarToggleBtn: $("sidebarToggleBtn"),
    newRoomToggle: $("newRoomToggle"),
    customRoomForm: $("customRoomForm"),
    customRoomInput: $("customRoomInput"),
    roomList: $("roomList"),
    onlineCount: $("onlineCount"),
    userList: $("userList"),
    sidebarStatusDot: $("sidebarStatusDot"),
    sidebarStatusText: $("sidebarStatusText"),
    rttValue: $("rttValue"),
    myNickLabel: $("myNickLabel"),
    wsSchemeLabel: $("wsSchemeLabel"),
    copyInviteBtn: $("copyInviteBtn"),
    openTabBtn: $("openTabBtn"),
    disconnectBtn: $("disconnectBtn"),
    activeRoomTitle: $("activeRoomTitle"),
    activeRoomTopic: $("activeRoomTopic"),
    headerMemberPill: $("headerMemberPill"),
    searchToggleBtn: $("searchToggleBtn"),
    searchBar: $("searchBar"),
    searchInput: $("searchInput"),
    searchCount: $("searchCount"),
    searchCloseBtn: $("searchCloseBtn"),
    cliModeBtn: $("cliModeBtn"),
    inspectorToggleBtn: $("inspectorToggleBtn"),
    inspectorDrawer: $("inspectorDrawer"),
    inspectorCloseBtn: $("inspectorCloseBtn"),
    traceFormatBtn: $("traceFormatBtn"),
    traceClearBtn: $("traceClearBtn"),
    traceList: $("traceList"),
    reconnectBanner: $("reconnectBanner"),
    reconnectText: $("reconnectText"),
    messagesScroll: $("messagesScroll"),
    messagesList: $("messagesList"),
    typingBar: $("typingBar"),
    replyPreview: $("replyPreview"),
    replyPreviewNick: $("replyPreviewNick"),
    replyPreviewSnippet: $("replyPreviewSnippet"),
    replyCancelBtn: $("replyCancelBtn"),
    slashPopover: $("slashPopover"),
    emojiPopover: $("emojiPopover"),
    emojiToggleBtn: $("emojiToggleBtn"),
    composerForm: $("composerForm"),
    messageInput: $("messageInput"),
    charCounter: $("charCounter"),
    toastStack: $("toastStack"),
    launchChatBtn: $("launchChatBtn"),
    brandLink: $("brandLink"),
    sourceCodeView: $("sourceCodeView"),
    copyCodeBtn: $("copyCodeBtn"),
  };

  function getRoomFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const raw = (params.get("room") || "").trim().toLowerCase().replace(/^#/, "");
    return ROOM_SLUG_RE.test(raw) ? raw : null;
  }

  function sanitizeRoomSlug(raw) {
    const slug = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/^#/, "")
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24);
    return ROOM_SLUG_RE.test(slug) ? slug : "general";
  }

  function updateRoomUrl(room) {
    const url = new URL(window.location.href);
    url.searchParams.set("room", room);
    window.history.replaceState({}, "", url.toString());
  }

  function formatTime(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return "--:--";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatTraceTime() {
    return new Date().toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function getInitials(name) {
    const parts = String(name || "?")
      .trim()
      .split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || "?").slice(0, 2).toUpperCase();
  }

  function toast(message, isError = false) {
    const node = document.createElement("div");
    node.className = "toast" + (isError ? " is-error" : "");
    node.textContent = message;
    el.toastStack.appendChild(node);
    setTimeout(() => node.remove(), 3000);
  }

  function setStatus(mode, label) {
    const dotClasses = ["status-dot"];
    if (mode === "online") dotClasses.push("is-online");
    else if (mode === "reconnecting") dotClasses.push("is-reconnecting");
    else if (mode === "offline") dotClasses.push("is-offline");

    el.globalStatusDot.className = dotClasses.join(" ");
    el.sidebarStatusDot.className = dotClasses.join(" ");
    el.globalStatusLabel.textContent = label;
    el.sidebarStatusText.textContent = label;
  }

  // Theme
  function initTheme() {
    const saved = localStorage.getItem("pychat_theme") || "dark";
    document.documentElement.setAttribute("data-theme", saved);
    el.themeToggle.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme") || "dark";
      const next = current === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("pychat_theme", next);
    });
  }

  // Primary View Switching
  function switchView(viewName) {
    el.navTabs.forEach((btn) => {
      const active = btn.dataset.view === viewName;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    el.views.forEach((v) => {
      v.classList.toggle("is-active", v.id === `view-${viewName}`);
    });
    if (viewName === "showcase") {
      loadSourceFile(state.activeSourceFile);
    }
    window.location.hash = viewName === "showcase" ? "architecture" : "chat";
  }

  function initTabs() {
    el.navTabs.forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    el.launchChatBtn.addEventListener("click", () => switchView("chat"));
    el.brandLink.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("chat");
    });
    if (window.location.hash === "#architecture" || window.location.hash === "#showcase") {
      switchView("showcase");
    }
  }

  // Source Code Viewer (loads real server.py / client.py from /api/source/)
  async function loadSourceFile(filename) {
    state.activeSourceFile = filename;
    document.querySelectorAll(".code-tab").forEach((t) => {
      t.classList.toggle("is-active", t.dataset.file === filename);
    });
    if (state.sourceCache[filename]) {
      el.sourceCodeView.textContent = state.sourceCache[filename];
      return;
    }
    el.sourceCodeView.textContent = `Loading ${filename}...`;
    try {
      const res = await fetch(`/api/source/${encodeURIComponent(filename)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      state.sourceCache[filename] = text;
      if (state.activeSourceFile === filename) {
        el.sourceCodeView.textContent = text;
      }
    } catch {
      el.sourceCodeView.textContent = `Could not load ${filename}.`;
    }
  }

  function initShowcase() {
    document.querySelectorAll(".code-tab").forEach((btn) => {
      btn.addEventListener("click", () => loadSourceFile(btn.dataset.file));
    });
    el.copyCodeBtn.addEventListener("click", async () => {
      const code = state.sourceCache[state.activeSourceFile] || el.sourceCodeView.textContent;
      try {
        await navigator.clipboard.writeText(code);
        toast(`Copied ${state.activeSourceFile}`);
      } catch {
        toast("Copy failed — select text manually", true);
      }
    });
  }

  // Inspector Trace
  function addTrace(direction, payload, wireText = null) {
    const entry = document.createElement("div");
    entry.className = "trace-entry";

    const head = document.createElement("div");
    head.className = "trace-entry-head";

    const dir = document.createElement("span");
    dir.className = "trace-dir " + (direction === "in" ? "is-in" : "is-out");
    dir.textContent = direction === "in" ? "← IN" : "→ OUT";

    const time = document.createElement("span");
    time.className = "trace-time";
    time.textContent = formatTraceTime();

    head.appendChild(dir);
    head.appendChild(time);

    const body = document.createElement("pre");
    body.className = "trace-body";
    body.dataset.wire = wireText || (payload && payload.wire) || payload.type || "";
    body.dataset.json = JSON.stringify(payload, null, 2);
    body.textContent = state.traceFormat === "wire" ? body.dataset.wire : body.dataset.json;

    entry.appendChild(head);
    entry.appendChild(body);
    el.traceList.appendChild(entry);

    while (el.traceList.children.length > MAX_TRACE_ENTRIES) {
      el.traceList.firstElementChild.remove();
    }
    el.traceList.scrollTop = el.traceList.scrollHeight;
  }

  function refreshTraceFormat() {
    el.traceFormatBtn.textContent = state.traceFormat === "wire" ? "Wire" : "JSON";
    el.traceList.querySelectorAll(".trace-body").forEach((body) => {
      body.textContent = state.traceFormat === "wire" ? body.dataset.wire : body.dataset.json;
    });
  }

  function applyInspectorState() {
    el.workspace.classList.toggle("is-inspector-closed", !state.inspectorOpen);
    el.inspectorToggleBtn.classList.toggle("is-active", state.inspectorOpen);
    el.inspectorToggleBtn.setAttribute("aria-pressed", String(state.inspectorOpen));
    const isNarrow = window.innerWidth <= 820;
    el.workspace.classList.toggle("is-mobile-inspector-open", isNarrow && state.inspectorOpen);
  }

  // Rendering: Rooms & Users
  function renderRooms() {
    el.roomList.textContent = "";
    const rooms = state.rooms.length
      ? state.rooms
      : [{ name: state.room, count: state.users.length, topic: state.topic }];

    rooms.forEach((r) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "room-item" + (r.name === state.room ? " is-active" : "");

      const nameSpan = document.createElement("span");
      nameSpan.textContent = `#${r.name}`;

      const countSpan = document.createElement("span");
      countSpan.className = "room-item-count";
      countSpan.textContent = String(r.count ?? 0);

      btn.appendChild(nameSpan);
      btn.appendChild(countSpan);
      btn.addEventListener("click", () => {
        if (r.name !== state.room) {
          sendPacket({ type: "switch_room", room: r.name });
        }
        el.workspace.classList.remove("is-sidebar-open");
      });
      li.appendChild(btn);
      el.roomList.appendChild(li);
    });
  }

  function renderUsers() {
    el.userList.textContent = "";
    const count = state.users.length;
    el.onlineCount.textContent = String(count);
    el.headerMemberPill.textContent = `${count} online`;

    state.users.forEach((u) => {
      const li = document.createElement("li");
      li.className = "user-item";

      const av = document.createElement("span");
      av.className = "avatar avatar-sm";
      av.style.background = u.color || "#10b981";
      av.textContent = getInitials(u.nickname);

      const info = document.createElement("div");
      info.className = "user-info";

      const nameRow = document.createElement("div");
      nameRow.className = "user-name";
      const nickSpan = document.createElement("span");
      nickSpan.textContent = u.nickname;
      nameRow.appendChild(nickSpan);

      if (u.client_id === state.clientId) {
        const you = document.createElement("span");
        you.className = "you-tag";
        you.textContent = "you";
        nameRow.appendChild(you);
      }

      info.appendChild(nameRow);

      if (state.typingUsers.has(u.client_id)) {
        const typing = document.createElement("div");
        typing.className = "typing-micro";
        typing.textContent = "typing...";
        info.appendChild(typing);
      }

      li.appendChild(av);
      li.appendChild(info);
      el.userList.appendChild(li);
    });
  }

  function renderTypingBar() {
    const names = Array.from(state.typingUsers.values());
    if (!names.length) {
      el.typingBar.textContent = "";
    } else if (names.length === 1) {
      el.typingBar.textContent = `${names[0]} is typing...`;
    } else if (names.length === 2) {
      el.typingBar.textContent = `${names[0]} and ${names[1]} are typing...`;
    } else {
      el.typingBar.textContent = `${names.slice(0, 2).join(", ")} and ${names.length - 2} more typing...`;
    }
  }

  // Rendering: Messages
  function isScrolledNearBottom() {
    const s = el.messagesScroll;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 100;
  }

  function scrollToBottom() {
    el.messagesScroll.scrollTop = el.messagesScroll.scrollHeight;
  }

  function renderMessages(forceScroll = false) {
    const stick = forceScroll || isScrolledNearBottom();
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = q
      ? state.messages.filter(
          (m) =>
            (m.text && m.text.toLowerCase().includes(q)) ||
            (m.nickname && m.nickname.toLowerCase().includes(q))
        )
      : state.messages;

    if (q) {
      el.searchCount.textContent = `${filtered.length} match${filtered.length === 1 ? "" : "es"}`;
    }

    el.messagesList.textContent = "";

    const hasChatMsg = filtered.some((m) => m.type === "chat");
    if (!hasChatMsg && !q) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const h3 = document.createElement("h3");
      h3.textContent = `Welcome to #${state.room}`;
      const p = document.createElement("p");
      p.textContent = "Say hello, open a second tab to see real-time WebSocket broadcasts, or type /help for commands.";
      const row = document.createElement("div");
      row.className = "starter-row";
      ["Hello everyone!", "Testing live WebSockets 🚀", "/help"].forEach((sample) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "starter-chip";
        b.textContent = sample;
        b.addEventListener("click", () => {
          el.messageInput.value = sample;
          handleComposerSubmit();
        });
        row.appendChild(b);
      });
      empty.appendChild(h3);
      empty.appendChild(p);
      empty.appendChild(row);
      el.messagesList.appendChild(empty);
    }

    let prev = null;
    filtered.forEach((msg) => {
      if (msg.type === "system") {
        const div = document.createElement("div");
        div.className = "system-msg";
        div.textContent = state.cliMode
          ? `${msg.text}`
          : `${msg.text}  ·  ${formatTime(msg.ts)}`;
        el.messagesList.appendChild(div);
        prev = msg;
        return;
      }

      const prevTime = prev && prev.ts ? new Date(prev.ts).getTime() : 0;
      const currTime = msg.ts ? new Date(msg.ts).getTime() : 0;
      const grouped =
        prev &&
        prev.type === "chat" &&
        prev.client_id === msg.client_id &&
        !msg.reply_to &&
        currTime - prevTime < 5 * 60 * 1000;

      const row = document.createElement("article");
      row.className =
        "msg-row" +
        (grouped ? " is-grouped" : "") +
        (msg.client_id === state.clientId ? " is-mine" : "");
      row.dataset.messageId = msg.id;

      // Avatar column
      const avCol = document.createElement("div");
      avCol.className = "msg-avatar-col";
      if (!grouped) {
        const av = document.createElement("span");
        av.className = "avatar avatar-md";
        av.style.background = msg.color || "#10b981";
        av.textContent = getInitials(msg.nickname);
        avCol.appendChild(av);
      } else {
        const hoverTime = document.createElement("span");
        hoverTime.className = "msg-hover-time";
        hoverTime.textContent = formatTime(msg.ts);
        avCol.appendChild(hoverTime);
      }

      // Body
      const body = document.createElement("div");
      body.className = "msg-body";

      if (!grouped) {
        const header = document.createElement("div");
        header.className = "msg-header";

        const author = document.createElement("span");
        author.className = "msg-author";
        author.style.color = msg.color || "var(--accent-bright)";
        author.textContent = msg.nickname;

        const time = document.createElement("span");
        time.className = "msg-time";
        time.textContent = formatTime(msg.ts);

        header.appendChild(author);
        header.appendChild(time);
        body.appendChild(header);
      }

      if (msg.reply_to) {
        const quote = document.createElement("div");
        quote.className = "msg-reply-quote";
        const qNick = document.createElement("strong");
        qNick.textContent = `@${msg.reply_to.nickname}`;
        const qText = document.createElement("span");
        qText.textContent = msg.reply_to.text;
        quote.appendChild(qNick);
        quote.appendChild(qText);
        body.appendChild(quote);
      }

      const textDiv = document.createElement("div");
      textDiv.className = "msg-text";
      textDiv.textContent = msg.text;
      body.appendChild(textDiv);

      const cliLine = document.createElement("div");
      cliLine.className = "cli-line";
      cliLine.textContent = `${msg.nickname}: ${msg.text}`;
      body.appendChild(cliLine);

      // Reactions
      const rx = msg.reactions || {};
      const rxEntries = Object.entries(rx).filter(([, list]) => Array.isArray(list) && list.length);
      if (rxEntries.length) {
        const rxBar = document.createElement("div");
        rxBar.className = "msg-reactions";
        rxEntries.forEach(([emoji, reactors]) => {
          const pill = document.createElement("button");
          pill.type = "button";
          const reacted = reactors.includes(state.clientId);
          pill.className = "reaction-pill" + (reacted ? " is-reacted" : "");
          pill.textContent = `${emoji} ${reactors.length}`;
          pill.addEventListener("click", () => {
            sendPacket({ type: "react", message_id: msg.id, emoji });
          });
          rxBar.appendChild(pill);
        });
        body.appendChild(rxBar);
      }

      // Hover actions
      const actions = document.createElement("div");
      actions.className = "msg-actions";
      ["👍", "❤️", "🚀", "😂"].forEach((emoji) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "msg-action-btn";
        b.title = `React ${emoji}`;
        b.textContent = emoji;
        b.addEventListener("click", () => {
          sendPacket({ type: "react", message_id: msg.id, emoji });
        });
        actions.appendChild(b);
      });
      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "msg-action-btn";
      replyBtn.title = "Reply";
      replyBtn.textContent = "↩";
      replyBtn.addEventListener("click", () => setReplyTo(msg));
      actions.appendChild(replyBtn);

      row.appendChild(avCol);
      row.appendChild(body);
      row.appendChild(actions);
      el.messagesList.appendChild(row);
      prev = msg;
    });

    if (stick) scrollToBottom();
  }

  function appendLocalNotice(text) {
    state.messages.push({
      id: `local-${Date.now()}-${Math.random()}`,
      type: "system",
      text,
      ts: new Date().toISOString(),
    });
    renderMessages(true);
  }

  function setReplyTo(msg) {
    state.replyTo = msg;
    el.replyPreviewNick.textContent = msg.nickname;
    const snip = msg.text.replace(/\n/g, " ");
    el.replyPreviewSnippet.textContent = snip.length > 80 ? snip.slice(0, 77) + "..." : snip;
    el.replyPreview.classList.remove("is-hidden");
    el.messageInput.focus();
  }

  function clearReplyTo() {
    state.replyTo = null;
    el.replyPreview.classList.add("is-hidden");
  }

  function applyRoomHeader() {
    el.activeRoomTitle.textContent = `#${state.room}`;
    el.activeRoomTopic.textContent =
      state.topic || `Room #${state.room} — share the link to invite others.`;
    el.messageInput.placeholder = `Message #${state.room} — try /help or Shift+Enter for newline`;
    updateRoomUrl(state.room);
  }

  // WebSocket Connection
  function wsUrl() {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    el.wsSchemeLabel.textContent = `${proto}//`;
    return `${proto}//${window.location.host}/api/ws`;
  }

  function sendPacket(payload, wireOverride = null) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    state.ws.send(JSON.stringify(payload));
    if (payload.type !== "typing") {
      addTrace("out", payload, wireOverride);
    }
    return true;
  }

  function startPingLoop() {
    stopPingLoop();
    sendPing();
    state.pingTimer = setInterval(sendPing, 20000);
  }

  function stopPingLoop() {
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
  }

  function sendPing() {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: "ping", t: Date.now() }));
    }
  }

  function connectWebSocket() {
    clearTimeout(state.reconnectTimer);
    state.manualClose = false;
    const isRetry = state.reconnectAttempts > 0;
    setStatus(isRetry ? "reconnecting" : "reconnecting", isRetry ? "Reconnecting..." : "Connecting...");

    const socket = new WebSocket(wsUrl());
    state.ws = socket;

    socket.addEventListener("open", () => {
      state.connected = true;
      state.reconnectAttempts = 0;
      el.reconnectBanner.classList.add("is-hidden");
      setStatus("online", "Live");
      startPingLoop();
    });

    socket.addEventListener("message", (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }

      if (data.type === "pong") {
        if (typeof data.t === "number") {
          const rtt = Math.max(0, Math.round(Date.now() - data.t));
          el.rttValue.textContent = `${rtt} ms`;
        }
        return;
      }

      if (data.type !== "typing") {
        addTrace("in", data, data.wire);
      }

      handleServerEvent(data);
    });

    socket.addEventListener("close", () => {
      state.connected = false;
      stopPingLoop();
      if (state.manualClose) {
        setStatus("offline", "Disconnected");
        return;
      }
      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      if (!state.connected) {
        setStatus("offline", "Error");
      }
    });
  }

  function scheduleReconnect() {
    state.reconnectAttempts += 1;
    const delay = Math.min(1000 * Math.pow(2, state.reconnectAttempts - 1), 15000);
    setStatus("reconnecting", "Reconnecting...");
    el.reconnectText.textContent = `Connection lost — reconnecting in ${Math.round(delay / 1000)}s (attempt ${state.reconnectAttempts})...`;
    el.reconnectBanner.classList.remove("is-hidden");
    state.reconnectTimer = setTimeout(connectWebSocket, delay);
  }

  function handleServerEvent(data) {
    switch (data.type) {
      case "nick_request":
        sendPacket(
          {
            type: "join",
            nickname: state.nickname,
            room: state.room,
            color: state.color,
          },
          `NICK -> ${state.nickname} (#${state.room})`
        );
        break;

      case "welcome":
        state.clientId = data.client_id;
        state.nickname = data.nickname;
        state.room = data.room;
        state.topic = data.topic || "";
        state.color = data.color || state.color;
        state.users = data.users || [];
        state.rooms = data.rooms || [];
        state.typingUsers.clear();
        loadHistory(data.history || []);
        el.myNickLabel.textContent = `@${state.nickname}`;
        el.joinOverlay.classList.add("is-hidden");
        el.workspace.setAttribute("aria-hidden", "false");
        applyRoomHeader();
        renderRooms();
        renderUsers();
        renderTypingBar();
        renderMessages(true);
        el.messageInput.focus();
        break;

      case "room_joined":
        state.room = data.room;
        state.topic = data.topic || "";
        state.nickname = data.nickname || state.nickname;
        state.users = data.users || [];
        state.rooms = data.rooms || [];
        state.typingUsers.clear();
        clearReplyTo();
        loadHistory(data.history || []);
        el.myNickLabel.textContent = `@${state.nickname}`;
        applyRoomHeader();
        renderRooms();
        renderUsers();
        renderTypingBar();
        renderMessages(true);
        toast(`Joined #${state.room}`);
        break;

      case "nick_changed":
        state.nickname = data.nickname;
        localStorage.setItem("pychat_nick", state.nickname);
        el.myNickLabel.textContent = `@${state.nickname}`;
        toast(`Nickname updated to ${state.nickname}`);
        break;

      case "chat":
      case "system":
        if (data.id && state.seenIds.has(data.id)) return;
        if (data.id) state.seenIds.add(data.id);
        state.messages.push(data);
        if (data.type === "chat" && data.client_id) {
          state.typingUsers.delete(data.client_id);
          renderTypingBar();
        }
        renderMessages();
        if (document.hidden && data.type === "chat" && data.client_id !== state.clientId) {
          state.unread += 1;
          document.title = `(${state.unread}) ${DEFAULT_TITLE}`;
        }
        break;

      case "reaction_update": {
        const target = state.messages.find((m) => m.id === data.message_id);
        if (target) {
          target.reactions = data.reactions || {};
          renderMessages();
        }
        break;
      }

      case "presence":
        state.users = data.users || [];
        renderUsers();
        break;

      case "rooms_update":
        state.rooms = data.rooms || [];
        renderRooms();
        break;

      case "typing":
        if (data.client_id === state.clientId) return;
        if (data.is_typing) {
          state.typingUsers.set(data.client_id, data.nickname);
        } else {
          state.typingUsers.delete(data.client_id);
        }
        renderTypingBar();
        renderUsers();
        break;

      case "error":
        toast(data.message || "Server error", true);
        break;
    }
  }

  function loadHistory(items) {
    state.messages = [];
    state.seenIds.clear();
    items.forEach((m) => {
      if (m.id) state.seenIds.add(m.id);
      state.messages.push(m);
    });
  }

  // Composer & Slash Commands
  function autoResizeComposer() {
    el.messageInput.style.height = "auto";
    el.messageInput.style.height = Math.min(el.messageInput.scrollHeight, 132) + "px";
  }

  function updateTyping(isTyping) {
    if (!state.connected) return;
    if (state.isTyping !== isTyping) {
      state.isTyping = isTyping;
      sendPacket({ type: "typing", is_typing: isTyping });
    }
    clearTimeout(state.typingTimer);
    if (isTyping) {
      state.typingTimer = setTimeout(() => {
        state.isTyping = false;
        sendPacket({ type: "typing", is_typing: false });
      }, 2200);
    }
  }

  function runSlashCommand(raw) {
    const parts = raw.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(" ").trim();

    switch (cmd) {
      case "/help":
        appendLocalNotice(
          "Commands: /help, /nick <name>, /join <room>, /whoami, /rooms, /ping, /cli, /clear"
        );
        return true;
      case "/nick":
        if (!arg) {
          appendLocalNotice("Usage: /nick <new-name>");
        } else {
          sendPacket({ type: "nick", nickname: arg }, `NICK -> ${arg}`);
        }
        return true;
      case "/join":
        if (!arg) {
          appendLocalNotice("Usage: /join <room-name>");
        } else {
          sendPacket({ type: "switch_room", room: sanitizeRoomSlug(arg) });
        }
        return true;
      case "/whoami":
        appendLocalNotice(`Signed in as ${state.nickname} (id: ${state.clientId}) in #${state.room}`);
        return true;
      case "/rooms": {
        const list = (state.rooms || []).map((r) => `#${r.name}(${r.count})`).join("  ");
        appendLocalNotice(`Rooms: ${list || `#${state.room}`}`);
        return true;
      }
      case "/ping":
        sendPing();
        appendLocalNotice(`Ping sent — last RTT: ${el.rttValue.textContent}`);
        return true;
      case "/cli":
        toggleCliMode();
        return true;
      case "/clear":
        state.messages = [];
        renderMessages(true);
        return true;
      default:
        appendLocalNotice(`Unknown command: ${cmd} (type /help)`);
        return true;
    }
  }

  function handleComposerSubmit() {
    const text = el.messageInput.value.trim();
    if (!text) return;
    el.slashPopover.classList.add("is-hidden");
    el.emojiPopover.classList.add("is-hidden");

    if (text.startsWith("/") && !text.startsWith("//")) {
      runSlashCommand(text);
      el.messageInput.value = "";
      autoResizeComposer();
      updateCharCounter();
      return;
    }

    const ok = sendPacket(
      {
        type: "chat",
        text,
        reply_to: state.replyTo ? state.replyTo.id : null,
      },
      `${state.nickname}: ${text}`
    );
    if (!ok) {
      toast("Not connected to server yet.", true);
      return;
    }
    el.messageInput.value = "";
    autoResizeComposer();
    updateCharCounter();
    clearReplyTo();
    updateTyping(false);
  }

  function updateCharCounter() {
    const len = el.messageInput.value.length;
    if (len >= 1600) {
      el.charCounter.textContent = `${len}/2000`;
      el.charCounter.classList.remove("is-hidden");
    } else {
      el.charCounter.classList.add("is-hidden");
    }
  }

  function renderSlashPopover(filterText) {
    const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(filterText.toLowerCase()));
    if (!matches.length) {
      el.slashPopover.classList.add("is-hidden");
      return;
    }
    el.slashPopover.textContent = "";
    matches.forEach((item) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "slash-item";
      const c = document.createElement("span");
      c.className = "slash-cmd";
      c.textContent = item.cmd;
      const d = document.createElement("span");
      d.className = "slash-desc";
      d.textContent = item.desc;
      b.appendChild(c);
      b.appendChild(d);
      b.addEventListener("click", () => {
        el.messageInput.value = item.cmd === "/nick" || item.cmd === "/join" ? `${item.cmd} ` : item.cmd;
        el.slashPopover.classList.add("is-hidden");
        el.messageInput.focus();
      });
      el.slashPopover.appendChild(b);
    });
    el.slashPopover.classList.remove("is-hidden");
  }

  function toggleCliMode() {
    state.cliMode = !state.cliMode;
    localStorage.setItem("pychat_cli", state.cliMode ? "1" : "0");
    el.messagesScroll.classList.toggle("is-cli-mode", state.cliMode);
    el.cliModeBtn.classList.toggle("is-active", state.cliMode);
    el.cliModeBtn.setAttribute("aria-pressed", String(state.cliMode));
    renderMessages(true);
  }

  // Initialization
  function initJoinForm() {
    el.nickInput.value = state.nickname;
    el.roomInput.value = state.room;

    // Highlight matching room chip
    document.querySelectorAll("#joinRoomChips .room-chip").forEach((chip) => {
      chip.classList.toggle("is-selected", chip.dataset.room === state.room);
      chip.addEventListener("click", () => {
        el.roomInput.value = chip.dataset.room;
        document.querySelectorAll("#joinRoomChips .room-chip").forEach((c) => {
          c.classList.toggle("is-selected", c === chip);
        });
      });
    });

    el.roomInput.addEventListener("input", () => {
      const slug = sanitizeRoomSlug(el.roomInput.value);
      document.querySelectorAll("#joinRoomChips .room-chip").forEach((c) => {
        c.classList.toggle("is-selected", c.dataset.room === slug);
      });
    });

    // Color swatches
    document.querySelectorAll("#swatchRow .swatch").forEach((sw) => {
      const selected = sw.dataset.color.toLowerCase() === state.color.toLowerCase();
      sw.classList.toggle("is-selected", selected);
      sw.setAttribute("aria-checked", String(selected));
      sw.addEventListener("click", () => {
        state.color = sw.dataset.color;
        document.querySelectorAll("#swatchRow .swatch").forEach((s) => {
          const active = s === sw;
          s.classList.toggle("is-selected", active);
          s.setAttribute("aria-checked", String(active));
        });
      });
    });

    el.joinForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const nick = el.nickInput.value.trim();
      if (!nick) return;
      state.nickname = nick.slice(0, 24);
      state.room = sanitizeRoomSlug(el.roomInput.value);
      localStorage.setItem("pychat_nick", state.nickname);
      localStorage.setItem("pychat_color", state.color);
      connectWebSocket();
    });
  }

  function initWorkspaceControls() {
    if (state.cliMode) {
      el.messagesScroll.classList.add("is-cli-mode");
      el.cliModeBtn.classList.add("is-active");
      el.cliModeBtn.setAttribute("aria-pressed", "true");
    }
    applyInspectorState();

    // Emoji palette
    EMOJI_PALETTE.forEach((em) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emoji-btn";
      b.textContent = em;
      b.addEventListener("click", () => {
        el.messageInput.value += em;
        el.emojiPopover.classList.add("is-hidden");
        el.messageInput.focus();
      });
      el.emojiPopover.appendChild(b);
    });

    el.emojiToggleBtn.addEventListener("click", () => {
      el.emojiPopover.classList.toggle("is-hidden");
      el.slashPopover.classList.add("is-hidden");
    });

    el.composerForm.addEventListener("submit", (e) => {
      e.preventDefault();
      handleComposerSubmit();
    });

    el.messageInput.addEventListener("input", () => {
      autoResizeComposer();
      updateCharCounter();
      const val = el.messageInput.value;
      if (val.startsWith("/") && !val.includes(" ")) {
        renderSlashPopover(val);
      } else {
        el.slashPopover.classList.add("is-hidden");
      }
      updateTyping(val.trim().length > 0 && !val.startsWith("/"));
    });

    el.messageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleComposerSubmit();
      } else if (e.key === "Escape") {
        el.slashPopover.classList.add("is-hidden");
        el.emojiPopover.classList.add("is-hidden");
        clearReplyTo();
      }
    });

    el.messageInput.addEventListener("blur", () => updateTyping(false));
    el.replyCancelBtn.addEventListener("click", clearReplyTo);

    // Search
    el.searchToggleBtn.addEventListener("click", () => {
      const open = el.searchBar.classList.toggle("is-hidden");
      el.searchToggleBtn.classList.toggle("is-active", !open);
      if (!open) el.searchInput.focus();
      else {
        state.searchQuery = "";
        el.searchInput.value = "";
        renderMessages();
      }
    });
    el.searchInput.addEventListener("input", () => {
      state.searchQuery = el.searchInput.value;
      renderMessages();
    });
    el.searchCloseBtn.addEventListener("click", () => {
      el.searchBar.classList.add("is-hidden");
      el.searchToggleBtn.classList.remove("is-active");
      state.searchQuery = "";
      el.searchInput.value = "";
      renderMessages();
    });

    // CLI mode & Inspector
    el.cliModeBtn.addEventListener("click", toggleCliMode);
    el.inspectorToggleBtn.addEventListener("click", () => {
      state.inspectorOpen = !state.inspectorOpen;
      applyInspectorState();
    });
    el.inspectorCloseBtn.addEventListener("click", () => {
      state.inspectorOpen = false;
      applyInspectorState();
    });
    el.traceFormatBtn.addEventListener("click", () => {
      state.traceFormat = state.traceFormat === "wire" ? "json" : "wire";
      refreshTraceFormat();
    });
    el.traceClearBtn.addEventListener("click", () => {
      el.traceList.textContent = "";
    });

    // Custom room form
    el.newRoomToggle.addEventListener("click", () => {
      const hidden = el.customRoomForm.classList.toggle("is-hidden");
      if (!hidden) el.customRoomInput.focus();
    });
    el.customRoomForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const slug = sanitizeRoomSlug(el.customRoomInput.value);
      el.customRoomInput.value = "";
      el.customRoomForm.classList.add("is-hidden");
      if (slug !== state.room) {
        sendPacket({ type: "switch_room", room: slug });
      }
    });

    // Mobile drawer
    el.sidebarToggleBtn.addEventListener("click", () => {
      el.workspace.classList.toggle("is-sidebar-open");
    });
    el.drawerBackdrop.addEventListener("click", () => {
      el.workspace.classList.remove("is-sidebar-open");
      if (window.innerWidth <= 820) {
        state.inspectorOpen = false;
        applyInspectorState();
      }
    });

    // Sidebar utility actions
    el.copyInviteBtn.addEventListener("click", async () => {
      const url = new URL(window.location.href);
      url.searchParams.set("room", state.room);
      url.hash = "chat";
      try {
        await navigator.clipboard.writeText(url.toString());
        toast(`Copied invite link for #${state.room}`);
      } catch {
        toast("Could not copy link", true);
      }
    });

    el.openTabBtn.addEventListener("click", () => {
      const url = new URL(window.location.href);
      url.searchParams.set("room", state.room);
      url.hash = "chat";
      window.open(url.toString(), "_blank", "noopener");
    });

    el.disconnectBtn.addEventListener("click", () => {
      state.manualClose = true;
      clearTimeout(state.reconnectTimer);
      stopPingLoop();
      if (state.ws) {
        state.ws.close();
        state.ws = null;
      }
      state.clientId = null;
      el.reconnectBanner.classList.add("is-hidden");
      el.workspace.setAttribute("aria-hidden", "true");
      el.joinOverlay.classList.remove("is-hidden");
      setStatus("idle", "Ready");
      el.rttValue.textContent = "— ms";
    });

    // Clear unread count when tab regains focus
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        state.unread = 0;
        document.title = DEFAULT_TITLE;
      }
    });

    // Close popovers on outside click
    document.addEventListener("click", (e) => {
      if (!el.emojiPopover.contains(e.target) && !el.emojiToggleBtn.contains(e.target)) {
        el.emojiPopover.classList.add("is-hidden");
      }
      if (!el.slashPopover.contains(e.target) && e.target !== el.messageInput) {
        el.slashPopover.classList.add("is-hidden");
      }
    });

    window.addEventListener("resize", applyInspectorState);
  }

  initTheme();
  initTabs();
  initJoinForm();
  initWorkspaceControls();
  initShowcase();
})();
