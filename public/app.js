(function () {
  // Định danh phiên thiết bị tạm thời trên trình duyệt (không cần tài khoản)
  const PEER_KEY = 'cong_ephemeral_peer_id';
  let peerId = sessionStorage.getItem(PEER_KEY);
  if (!peerId) {
    peerId =
      (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
    sessionStorage.setItem(PEER_KEY, peerId);
  }

  // Kho giữ tham chiếu File gốc ngay trên máy gửi (0 byte tải lên server cho tới khi bên kia bấm Lấy!)
  const localFiles = new Map(); // itemId -> File
  const liveProgress = new Map(); // itemId -> { transferred, total, speedBps }
  const autoDownloadedIds = new Set();

  let serverInfo = { port: 3000, lanIps: [], primaryLanIp: null, publicUrl: null };
  let selectedOrigin = window.location.origin;
  let currentRoomId = '';
  let roomState = null;
  let eventSource = null;
  let receiptTimer = null;

  // DOM Elements
  const connectionPill = document.getElementById('connectionPill');
  const connectionText = document.getElementById('connectionText');
  const portalCodeDisplay = document.getElementById('portalCodeDisplay');
  const qrContainer = document.getElementById('qrContainer');
  const qrUrlHint = document.getElementById('qrUrlHint');
  const ipSwitcherRow = document.getElementById('ipSwitcherRow');
  const ipSelect = document.getElementById('ipSelect');
  const copyLinkBtn = document.getElementById('copyLinkBtn');
  const newPortalBtn = document.getElementById('newPortalBtn');
  const toggleJoinBtn = document.getElementById('toggleJoinBtn');
  const joinPortalForm = document.getElementById('joinPortalForm');
  const joinCodeInput = document.getElementById('joinCodeInput');
  const peerCountBadge = document.getElementById('peerCountBadge');
  const peerList = document.getElementById('peerList');
  const burnToggle = document.getElementById('burnToggle');
  const lockToggle = document.getElementById('lockToggle');
  const autoReceiveToggle = document.getElementById('autoReceiveToggle');
  const dropHatch = document.getElementById('dropHatch');
  const fileInput = document.getElementById('fileInput');
  const globalDropOverlay = document.getElementById('globalDropOverlay');
  const textPassForm = document.getElementById('textPassForm');
  const quickTextInput = document.getElementById('quickTextInput');
  const receiptBanner = document.getElementById('receiptBanner');
  const itemCountText = document.getElementById('itemCountText');
  const clearShelfBtn = document.getElementById('clearShelfBtn');
  const emptyShelf = document.getElementById('emptyShelf');
  const itemList = document.getElementById('itemList');

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / Math.pow(1024, idx);
    return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isLikelyUrl(text) {
    return /^https?:\/\/\S+$/i.test(text.trim());
  }

  function showReceipt(msg, isError = false) {
    clearTimeout(receiptTimer);
    receiptBanner.hidden = false;
    receiptBanner.textContent = msg;
    receiptBanner.style.background = isError ? '#FCEAEA' : '#E7F6EF';
    receiptBanner.style.borderColor = isError ? '#F2B8B8' : '#B4E2CD';
    receiptBanner.style.color = isError ? '#9C1C1C' : '#075E3A';
    receiptTimer = setTimeout(() => {
      receiptBanner.hidden = true;
    }, 6500);
  }

  function buildShareUrl(roomId) {
    return `${selectedOrigin.replace(/\/$/, '')}/#${encodeURIComponent(roomId)}`;
  }

  function rebuildOriginOptions() {
    const isLocalhost =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!isLocalhost) {
      selectedOrigin = window.location.origin;
      ipSwitcherRow.hidden = true;
      return;
    }

    const options = [];
    if (serverInfo.publicUrl) {
      options.push({
        label: `Internet / 4G (${serverInfo.publicUrl.replace(/^https?:\/\//, '')})`,
        value: serverInfo.publicUrl,
      });
    }
    for (const ip of serverInfo.lanIps || []) {
      options.push({
        label: `Wi-Fi nội bộ (${ip}:${serverInfo.port})`,
        value: `http://${ip}:${serverInfo.port}`,
      });
    }
    if (options.length === 0) {
      options.push({ label: window.location.origin, value: window.location.origin });
    }

    selectedOrigin = options[0].value;
    if (options.length > 1) {
      ipSwitcherRow.hidden = false;
      ipSelect.innerHTML = options
        .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`)
        .join('');
    } else {
      ipSwitcherRow.hidden = true;
    }
  }

  function updateQrAndHeader() {
    if (!currentRoomId) return;
    portalCodeDisplay.textContent = currentRoomId;
    portalCodeDisplay.classList.toggle('is-custom-name', currentRoomId.length > 6 || !/^\d+$/.test(currentRoomId));

    const url = buildShareUrl(currentRoomId);
    qrUrlHint.textContent = url;

    try {
      qrContainer.innerHTML = window.renderQrSvg(url, '#13202B');
    } catch (err) {
      qrContainer.innerHTML = `<div class="qr-placeholder">${escapeHtml(err.message)}</div>`;
    }
  }

  async function postAction(payload) {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: currentRoomId,
        peerId,
        ...payload,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Không thực hiện được thao tác');
    }
    return data;
  }

  function triggerDownload(itemId) {
    const url = `/api/download/${encodeURIComponent(itemId)}?room=${encodeURIComponent(currentRoomId)}&peer=${encodeURIComponent(peerId)}`;
    const a = document.createElement('a');
    a.href = url;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  /**
   * Khi đầu bên kia bấm "Lấy về", server gửi sự kiện SSE `pull_file` tới đúng máy đang giữ File gốc.
   * Máy gửi lập tức bơm File trực tiếp qua HTTP Stream sang đầu máy nhận (0 byte lưu ổ cứng).
   */
  function streamLocalFileToPortal(transferId, itemId) {
    const file = localFiles.get(itemId);
    if (!file) return;

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload/${encodeURIComponent(transferId)}`, true);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    const startedAt = Date.now();
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      liveProgress.set(itemId, {
        transferred: ev.loaded,
        total: ev.total,
        speedBps: Math.round(ev.loaded / elapsedSec),
      });
      updateProgressDom(itemId);
    };

    xhr.onload = () => {
      liveProgress.delete(itemId);
    };

    xhr.onerror = () => {
      liveProgress.delete(itemId);
      showReceipt('Đường truyền bị ngắt giữa chừng.', true);
    };

    xhr.send(file);
  }

  function updateProgressDom(itemId) {
    const prog = liveProgress.get(itemId);
    const row = document.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`);
    if (!row || !prog) return;

    const pct = prog.total > 0 ? Math.min(100, Math.round((prog.transferred / prog.total) * 100)) : 100;
    const fill = row.querySelector('.progress-fill');
    const leftStat = row.querySelector('.prog-bytes');
    const rightStat = row.querySelector('.prog-speed');

    if (fill) fill.style.width = `${pct}%`;
    if (leftStat) leftStat.textContent = `${pct}% · ${formatBytes(prog.transferred)} / ${formatBytes(prog.total)}`;
    if (rightStat) rightStat.textContent = `${formatBytes(prog.speedBps)}/s`;
  }

  function renderRoom() {
    if (!roomState) return;

    const peers = roomState.peers || [];
    const items = roomState.items || [];

    // Connection pill
    if (peers.length >= 2) {
      connectionPill.dataset.state = 'paired';
      connectionText.textContent = `${peers.length} thiết bị đang thông cổng`;
    } else {
      connectionPill.dataset.state = 'ready';
      connectionText.textContent = 'Cổng đang mở chờ thiết bị thứ 2';
    }

    // Peers list
    peerCountBadge.textContent = `${peers.length} máy`;
    peerList.innerHTML = peers
      .map((p) => {
        const isSelf = p.id === peerId;
        return `<li class="peer-item ${isSelf ? 'is-self' : ''}">
          <span>${escapeHtml(p.name)}</span>
          <span class="peer-tag">${isSelf ? 'Máy này' : 'Đã vào cổng'}</span>
        </li>`;
      })
      .join('');

    // Settings checkboxes
    burnToggle.checked = Boolean(roomState.burnAfterRead);
    lockToggle.checked = Boolean(roomState.locked);

    // Shelf items
    itemCountText.textContent = `(${items.length})`;
    clearShelfBtn.hidden = items.length === 0;
    emptyShelf.hidden = items.length > 0;

    itemList.innerHTML = items
      .slice()
      .reverse()
      .map((item) => {
        const isMine = item.ownerId === peerId;
        const prog = liveProgress.get(item.id);
        const isStreaming = item.status === 'streaming' || Boolean(prog);
        const pct =
          prog && prog.total > 0 ? Math.min(100, Math.round((prog.transferred / prog.total) * 100)) : 0;

        if (item.kind === 'text') {
          const textVal = item.text || '';
          const openLinkBtn = isLikelyUrl(textVal)
            ? `<a class="btn btn-outline" href="${escapeHtml(textVal.trim())}" target="_blank" rel="noopener noreferrer">Mở link</a>`
            : '';
          return `<li class="portal-item" data-item-id="${escapeHtml(item.id)}">
            <div class="item-main">
              <div class="item-info">
                <div class="item-title-row">
                  <span class="item-name">Đoạn chữ từ ${escapeHtml(isMine ? 'máy bạn' : item.ownerName)}</span>
                </div>
                <div class="text-preview">${escapeHtml(textVal)}</div>
              </div>
              <div class="item-actions">
                ${openLinkBtn}
                <button type="button" class="btn btn-primary" data-copy-text="${escapeHtml(item.id)}">Chép chữ</button>
                <button type="button" class="btn btn-outline" data-remove-id="${escapeHtml(item.id)}">Xóa</button>
              </div>
            </div>
          </li>`;
        }

        const statusLabel = isStreaming
          ? 'Đang truyền trực tiếp qua cổng...'
          : isMine
          ? 'Đang giữ trên máy bạn (0 byte tải lên) — chờ bên kia bấm Lấy về'
          : `Từ ${item.ownerName} — sẵn sàng lấy trực tiếp`;

        const actionButtons = isMine
          ? `<button type="button" class="btn btn-outline" data-remove-id="${escapeHtml(item.id)}">Gỡ khỏi cổng</button>`
          : `<button type="button" class="btn btn-primary" data-download-id="${escapeHtml(item.id)}" ${
              isStreaming ? 'disabled' : ''
            }>${isStreaming ? 'Đang lấy...' : 'Lấy về'}</button>`;

        const progressHtml = isStreaming
          ? `<div class="progress-wrap">
              <div class="progress-track">
                <div class="progress-fill" style="width: ${pct}%"></div>
              </div>
              <div class="progress-stats">
                <span class="prog-bytes">${
                  prog ? `${pct}% · ${formatBytes(prog.transferred)} / ${formatBytes(prog.total)}` : 'Đang bắt tay nối ống dẫn...'
                }</span>
                <span class="prog-speed">${prog ? `${formatBytes(prog.speedBps)}/s` : ''}</span>
              </div>
            </div>`
          : '';

        return `<li class="portal-item ${isStreaming ? 'is-streaming' : ''}" data-item-id="${escapeHtml(item.id)}">
          <div class="item-main">
            <div class="item-info">
              <div class="item-title-row">
                <span class="item-name">${escapeHtml(item.name)}</span>
              </div>
              <div class="item-meta">
                <span class="mono">${formatBytes(item.size)}</span> · ${escapeHtml(statusLabel)}
              </div>
            </div>
            <div class="item-actions">
              ${actionButtons}
            </div>
          </div>
          ${progressHtml}
        </li>`;
      })
      .join('');
  }

  function connectToRoom(roomId) {
    const normalized = String(roomId || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '')
      .slice(0, 24);
    if (!normalized) return;

    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    // Khi đổi sang cổng mới, dọn kho tham chiếu file cũ trên máy
    if (currentRoomId && currentRoomId !== normalized) {
      localFiles.clear();
      liveProgress.clear();
    }

    currentRoomId = normalized;
    if (window.location.hash !== `#${normalized}`) {
      history.replaceState(null, '', `#${normalized}`);
    }
    updateQrAndHeader();

    connectionPill.dataset.state = 'connecting';
    connectionText.textContent = 'Đang nối vào cổng...';

    const es = new EventSource(
      `/api/events?room=${encodeURIComponent(normalized)}&peer=${encodeURIComponent(peerId)}`
    );
    eventSource = es;

    es.addEventListener('connected', (ev) => {
      const data = JSON.parse(ev.data);
      if (data.publicUrl && data.publicUrl !== serverInfo.publicUrl) {
        serverInfo.publicUrl = data.publicUrl;
        rebuildOriginOptions();
        updateQrAndHeader();
      }
    });

    es.addEventListener('tunnel_ready', (ev) => {
      const data = JSON.parse(ev.data);
      if (data.publicUrl) {
        serverInfo.publicUrl = data.publicUrl;
        rebuildOriginOptions();
        updateQrAndHeader();
        showReceipt(`Đã mở đường hầm Internet/4G: ${data.publicUrl}`);
      }
    });

    es.addEventListener('room_state', (ev) => {
      roomState = JSON.parse(ev.data);
      renderRoom();
    });

    es.addEventListener('room_rejected', (ev) => {
      const data = JSON.parse(ev.data);
      es.close();
      connectionPill.dataset.state = 'error';
      connectionText.textContent = 'Cổng đang khóa 1-1';
      showReceipt(data.reason || 'Cổng này đã khóa chốt 1-1.', true);
    });

    es.addEventListener('pull_file', (ev) => {
      const data = JSON.parse(ev.data);
      streamLocalFileToPortal(data.transferId, data.itemId);
    });

    es.addEventListener('new_item', (ev) => {
      const data = JSON.parse(ev.data);
      if (autoReceiveToggle.checked && data.kind === 'file' && data.ownerId !== peerId) {
        if (!autoDownloadedIds.has(data.id)) {
          autoDownloadedIds.add(data.id);
          triggerDownload(data.id);
        }
      }
    });

    es.addEventListener('transfer_progress', (ev) => {
      const data = JSON.parse(ev.data);
      liveProgress.set(data.itemId, {
        transferred: data.transferred,
        total: data.total,
        speedBps: data.speedBps,
      });
      updateProgressDom(data.itemId);
    });

    es.addEventListener('transfer_complete', (ev) => {
      const data = JSON.parse(ev.data);
      liveProgress.delete(data.itemId);
      if (data.burned) {
        localFiles.delete(data.itemId);
      }
      const burnMsg = data.burned ? ' — Đã tự hủy khỏi cổng' : '';
      showReceipt(
        `Đã truyền xong "${data.name}" (${formatBytes(data.total)} · ${formatBytes(data.speedBps)}/s)${burnMsg}`
      );
    });

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        connectionPill.dataset.state = 'error';
        connectionText.textContent = 'Mất kết nối cổng';
      }
    };
  }

  async function addFilesToPortal(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (files.length === 0) return;

    const descriptors = files.map((file) => {
      const id =
        (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
      localFiles.set(id, file);
      return {
        id,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
      };
    });

    try {
      await postAction({ type: 'announce_files', files: descriptors });
    } catch (err) {
      showReceipt(err.message, true);
    }
  }

  // ================= EVENT LISTENERS =================

  dropHatch.addEventListener('click', () => fileInput.click());
  dropHatch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      addFilesToPortal(fileInput.files);
      fileInput.value = '';
    }
  });

  // Full-window Drag & Drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      dragDepth++;
      globalDropOverlay.hidden = false;
      dropHatch.classList.add('is-dragover');
    }
  });

  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
    }
  });

  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      globalDropOverlay.hidden = true;
      dropHatch.classList.remove('is-dragover');
    }
  });

  window.addEventListener('drop', (e) => {
    dragDepth = 0;
    globalDropOverlay.hidden = true;
    dropHatch.classList.remove('is-dragover');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      addFilesToPortal(e.dataTransfer.files);
    }
  });

  // Ctrl + V Paste Screenshot or Files anywhere on page
  window.addEventListener('paste', (e) => {
    const activeTag = document.activeElement ? document.activeElement.tagName : '';
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

    const items = e.clipboardData ? Array.from(e.clipboardData.items) : [];
    const pastedFiles = [];
    for (const it of items) {
      if (it.kind === 'file') {
        const blob = it.getAsFile();
        if (blob) {
          const now = new Date();
          const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
            .map((n) => String(n).padStart(2, '0'))
            .join('');
          const ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
          const namedFile =
            blob.name && blob.name !== 'image.png'
              ? blob
              : new File([blob], `anh-dan-${stamp}.${ext}`, { type: blob.type });
          pastedFiles.push(namedFile);
        }
      }
    }

    if (pastedFiles.length > 0) {
      e.preventDefault();
      addFilesToPortal(pastedFiles);
      return;
    }

    const plainText = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    if (plainText && plainText.trim()) {
      e.preventDefault();
      postAction({ type: 'send_text', text: plainText.trim() }).catch((err) =>
        showReceipt(err.message, true)
      );
    }
  });

  // Quick Text / Link Form
  textPassForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = quickTextInput.value.trim();
    if (!val) return;
    try {
      await postAction({ type: 'send_text', text: val });
      quickTextInput.value = '';
    } catch (err) {
      showReceipt(err.message, true);
    }
  });

  // Item List Delegated Clicks (Download / Copy Text / Remove)
  itemList.addEventListener('click', async (e) => {
    const dlBtn = e.target.closest('[data-download-id]');
    if (dlBtn) {
      const id = dlBtn.getAttribute('data-download-id');
      triggerDownload(id);
      return;
    }

    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      const id = copyBtn.getAttribute('data-copy-text');
      const target = (roomState?.items || []).find((x) => x.id === id);
      if (target && target.text) {
        await navigator.clipboard.writeText(target.text);
        copyBtn.textContent = 'Đã chép';
        setTimeout(() => {
          copyBtn.textContent = 'Chép chữ';
        }, 1500);
        if (roomState?.burnAfterRead && target.ownerId !== peerId) {
          postAction({ type: 'remove_item', itemId: id }).catch(() => {});
        }
      }
      return;
    }

    const rmBtn = e.target.closest('[data-remove-id]');
    if (rmBtn) {
      const id = rmBtn.getAttribute('data-remove-id');
      localFiles.delete(id);
      postAction({ type: 'remove_item', itemId: id }).catch((err) => showReceipt(err.message, true));
    }
  });

  clearShelfBtn.addEventListener('click', () => {
    localFiles.clear();
    postAction({ type: 'clear_all' }).catch((err) => showReceipt(err.message, true));
  });

  copyLinkBtn.addEventListener('click', async () => {
    const url = buildShareUrl(currentRoomId);
    try {
      await navigator.clipboard.writeText(url);
      copyLinkBtn.textContent = 'Đã chép!';
      setTimeout(() => {
        copyLinkBtn.textContent = 'Chép đường dẫn';
      }, 1600);
    } catch (_) {
      prompt('Sao chép đường dẫn cổng:', url);
    }
  });

  newPortalBtn.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/new-code');
      const data = await res.json();
      connectToRoom(data.code);
      showReceipt(`Đã chuyển sang cổng mới #${data.code}. Kết nối cũ đã đóng hoàn toàn.`);
    } catch (err) {
      showReceipt('Không tạo được mã mới', true);
    }
  });

  toggleJoinBtn.addEventListener('click', () => {
    const willShow = joinPortalForm.hidden;
    joinPortalForm.hidden = !willShow;
    toggleJoinBtn.setAttribute('aria-expanded', String(willShow));
    if (willShow) joinCodeInput.focus();
  });

  joinPortalForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = joinCodeInput.value.trim();
    if (!val) return;
    connectToRoom(val);
    joinCodeInput.value = '';
    joinPortalForm.hidden = true;
  });

  burnToggle.addEventListener('change', async () => {
    try {
      await postAction({ type: 'update_settings', burnAfterRead: burnToggle.checked });
    } catch (err) {
      burnToggle.checked = !burnToggle.checked;
      showReceipt(err.message, true);
    }
  });

  lockToggle.addEventListener('change', async () => {
    try {
      await postAction({ type: 'update_settings', locked: lockToggle.checked });
    } catch (err) {
      lockToggle.checked = !lockToggle.checked;
      showReceipt(err.message, true);
    }
  });

  ipSelect.addEventListener('change', () => {
    selectedOrigin = ipSelect.value;
    updateQrAndHeader();
  });

  window.addEventListener('hashchange', () => {
    const fromHash = decodeURIComponent(window.location.hash.replace(/^#/, '')).trim();
    if (fromHash && fromHash !== currentRoomId) {
      connectToRoom(fromHash);
    }
  });

  // ================= INITIALIZE =================
  async function init() {
    try {
      const res = await fetch('/api/info');
      serverInfo = await res.json();
    } catch (_) {}

    rebuildOriginOptions();

    const hashRoom = decodeURIComponent(window.location.hash.replace(/^#/, '')).trim();
    const initialRoom = hashRoom || serverInfo.suggestedRoom || String(Math.floor(1000 + Math.random() * 9000));
    connectToRoom(initialRoom);
  }

  init();
})();
