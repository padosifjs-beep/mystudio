(() => {
  "use strict";

  const DB_NAME = "StudioArchiveDB_v2";
  const DB_VERSION = 1;

  const ACCENTS = {
    vermilion: { light: "#c84b31", lightFg: "#fbfaf7", dark: "#d95f44", darkFg: "#121211" },
    cobalt:    { light: "#234e9e", lightFg: "#fbfaf7", dark: "#5c8df0", darkFg: "#121211" },
    forest:    { light: "#2d6a4f", lightFg: "#fbfaf7", dark: "#58b087", darkFg: "#121211" },
    ink:       { light: "#181816", lightFg: "#fbfaf7", dark: "#eeebe4", darkFg: "#121211" }
  };

  const DEFAULT_CFG = {
    key: "cfg",
    title: "작업 기록장",
    sub: "ARCHIVE / NOTES",
    accent: "vermilion",
    theme: "light",
    editMode: true,
    viewMode: "grid",
    noteMono: false
  };

  let db = null;
  let cfg = { ...DEFAULT_CFG };
  let works = [];
  let notes = [];
  let activeNoteId = null;
  let editingWorkId = null;
  let saveTimer = null;

  let draftCover = { blob: null, name: "", type: "" };
  let draftFile = { blob: null, name: "", type: "", size: 0 };

  const objUrls = { list: [], detail: [], preview: null };
  const $ = (id) => document.getElementById(id);

  const uid = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeUrl(raw) {
    const t = String(raw ?? "").trim();
    if (!t) return "";
    if (/^https?:\/\//i.test(t)) return t;
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(t)) return "https://" + t;
    return "";
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1073741824) return `${(v / 1048576).toFixed(2)} MB`;
    return `${(v / 1073741824).toFixed(2)} GB`;
  }

  function fmtDate(ts, withTime = false) {
    if (!ts) return "";
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    if (!withTime) return `${y}-${m}-${day}`;
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${y}-${m}-${day} ${hh}:${mm}`;
  }

  function fileKind(mime, name) {
    const m = String(mime || "");
    const n = String(name || "");
    if (m.startsWith("audio/") || /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(n)) return "AUDIO";
    if (m.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(n)) return "VIDEO";
    if (m.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(n)) return "IMAGE";
    if (m === "application/pdf" || /\.pdf$/i.test(n)) return "PDF";
    return "FILE";
  }

  function makeUrl(blob, bucket) {
    const u = URL.createObjectURL(blob);
    if (Array.isArray(objUrls[bucket])) {
      objUrls[bucket].push(u);
    } else {
      if (objUrls[bucket]) URL.revokeObjectURL(objUrls[bucket]);
      objUrls[bucket] = u;
    }
    return u;
  }

  function revoke(bucket) {
    if (Array.isArray(objUrls[bucket])) {
      objUrls[bucket].forEach((u) => URL.revokeObjectURL(u));
      objUrls[bucket] = [];
    } else if (objUrls[bucket]) {
      URL.revokeObjectURL(objUrls[bucket]);
      objUrls[bucket] = null;
    }
  }

  let toastTimer;
  function notify(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2000);
  }

  /* IndexedDB 래퍼 */
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("no-idb"));
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains("works")) d.createObjectStore("works", { keyPath: "id" });
        if (!d.objectStoreNames.contains("notes")) d.createObjectStore("notes", { keyPath: "id" });
        if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta", { keyPath: "key" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = db.transaction([store], mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const getAll = (s) => tx(s, "readonly", (st) => st.getAll());
  const getOne = (s, k) => tx(s, "readonly", (st) => st.get(k));
  const putOne = (s, v) => tx(s, "readwrite", (st) => st.put(v));
  const delOne = (s, k) => tx(s, "readwrite", (st) => st.delete(k));
  const clearAll = (s) => tx(s, "readwrite", (st) => st.clear());

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(dataUrl) {
    const [head, body] = String(dataUrl).split(",");
    const mime = (head.match(/data:([^;]+);base64/) || [])[1] || "application/octet-stream";
    const bin = atob(body || "");
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  /* 초기화 */
  async function init() {
    try {
      db = await openDB();
    } catch {
      $("storageWarn").textContent = "IndexedDB를 사용할 수 없는 환경입니다. index.html 파일을 로컬에서 직접 열면 새로고침 후에도 데이터가 유지됩니다.";
      $("storageWarn").hidden = false;
      applyCfg();
      renderAll();
      return;
    }

    const saved = await getOne("meta", "cfg");
    if (!saved) {
      await putOne("meta", DEFAULT_CFG);
      cfg = { ...DEFAULT_CFG };
      const now = Date.now();
      await putOne("works", {
        id: uid(),
        title: "샘플 기록 (수정·삭제 가능)",
        category: "음악",
        status: "작업중",
        meta: "132 BPM · Demo",
        desc: "등록 버튼으로 커버 이미지나 음원(MP3·WAV), 영상, PDF 파일을 첨부할 수 있습니다.\n상세 창에서 바로 재생하거나 내려받을 수 있습니다.",
        link: "",
        coverBlob: null,
        coverName: "",
        coverType: "",
        fileBlob: null,
        fileName: "",
        fileType: "",
        fileSize: 0,
        createdAt: now,
        updatedAt: now
      });
      await putOne("notes", {
        id: uid(),
        title: "단축키 / 백업 메모",
        body: "- 작업물 탭에서 / 키를 누르면 검색창으로 바로 이동합니다.\n- Esc 키로 열려 있는 창을 닫습니다.\n- 상단 '편집' 버튼을 끄면 추가·수정·삭제 버튼이 숨겨집니다.\n- 브라우저 데이터를 지우기 전에 설정 탭에서 JSON 백업을 내려두세요.",
        tag: "작업",
        pinned: true,
        createdAt: now,
        updatedAt: now
      });
    } else {
      cfg = { ...DEFAULT_CFG, ...saved };
    }

    works = await getAll("works");
    notes = await getAll("notes");
    sortNotes();
    if (notes.length) activeNoteId = notes[0].id;

    applyCfg();
    renderAll();
  }

  function applyCfg() {
    const isDark = cfg.theme === "dark";
    const root = document.documentElement;
    root.setAttribute("data-theme", isDark ? "dark" : "light");
    root.setAttribute("data-edit", cfg.editMode ? "true" : "false");

    const ac = ACCENTS[cfg.accent] || ACCENTS.vermilion;
    root.style.setProperty("--accent", isDark ? ac.dark : ac.light);
    root.style.setProperty("--accent-fg", isDark ? ac.darkFg : ac.lightFg);

    document.title = cfg.title;
    $("brandTitle").textContent = cfg.title;
    $("brandSub").textContent = cfg.sub || "";

    $("themeToggle").textContent = isDark ? "라이트" : "다크";
    $("modeToggle").classList.toggle("active", Boolean(cfg.editMode));
    $("modeToggle").textContent = cfg.editMode ? "편집 ON" : "보기 전용";

    $("viewGridBtn").classList.toggle("active", cfg.viewMode !== "list");
    $("viewListBtn").classList.toggle("active", cfg.viewMode === "list");

    $("noteBody").classList.toggle("is-mono", Boolean(cfg.noteMono));
    $("noteFontBtn").classList.toggle("active", Boolean(cfg.noteMono));

    $("cfgTitle").value = cfg.title;
    $("cfgSub").value = cfg.sub || "";
    document.querySelectorAll(".swatch-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.accent === cfg.accent);
    });
  }

  async function saveCfg(patch) {
    cfg = { ...cfg, ...patch, key: "cfg" };
    if (db) await putOne("meta", cfg);
    applyCfg();
  }

  function switchTab(name) {
    flushNoteSave();
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + name));
    if (name === "config") updateStorage();
  }

  /* 작업물 렌더링 */
  function fileSummary() {
    let count = 0;
    let bytes = 0;
    works.forEach((w) => {
      if (w.coverBlob) { count++; bytes += w.coverBlob.size || 0; }
      if (w.fileBlob) { count++; bytes += w.fileBlob.size || 0; }
    });
    return { count, bytes };
  }

  function filteredWorks() {
    const q = $("searchInput").value.trim().toLowerCase();
    const cat = $("categoryFilter").value;
    const st = $("statusFilter").value;
    const sort = $("sortSelect").value;

    const out = works.filter((w) => {
      if (cat !== "all" && w.category !== cat) return false;
      if (st !== "all" && w.status !== st) return false;
      if (q) {
        const hay = `${w.title} ${w.meta || ""} ${w.desc || ""} ${w.category} ${w.fileName || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    out.sort((a, b) => {
      if (sort === "oldest") return (a.createdAt || 0) - (b.createdAt || 0);
      if (sort === "title") return (a.title || "").localeCompare(b.title || "", "ko");
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    });
    return out;
  }

  function statusDotClass(st) {
    if (st === "공개") return "pub";
    if (st === "작업중") return "wip";
    return "";
  }

  function renderWorks() {
    revoke("list");
    const list = filteredWorks();
    const fs = fileSummary();

    $("countArchive").textContent = works.length;
    $("archiveMeta").textContent = `표시 ${list.length} / 전체 ${works.length}건 · 첨부 ${fs.count}개 · ${fmtBytes(fs.bytes)}`;

    const box = $("worksContainer");
    if (!list.length) {
      box.className = "works-grid";
      box.innerHTML = `<div class="empty-box">등록된 항목이 없습니다.</div>`;
      return;
    }

    if (cfg.viewMode === "list") {
      box.className = "";
      box.innerHTML = `
        <table class="works-table">
          <thead>
            <tr>
              <th>#</th>
              <th>제목</th>
              <th class="col-hide">분류</th>
              <th>상태</th>
              <th class="col-hide">파일</th>
              <th class="col-hide">수정일</th>
              <th class="edit-only"></th>
            </tr>
          </thead>
          <tbody>
            ${list.map((w, i) => {
              const idx = String(i + 1).padStart(2, "0");
              const thumb = w.coverBlob
                ? `<img class="tbl-thumb" src="${makeUrl(w.coverBlob, "list")}" alt="" />`
                : "";
              const fileLabel = w.fileBlob ? `${fileKind(w.fileType, w.fileName)} · ${fmtBytes(w.fileBlob.size)}` : "—";
              return `
                <tr data-id="${esc(w.id)}">
                  <td class="tbl-idx">${idx}</td>
                  <td>
                    <div class="tbl-title-cell">
                      ${thumb}
                      <div>
                        <div style="font-weight:600;">${esc(w.title)}</div>
                        ${w.meta ? `<div class="mono">${esc(w.meta)}</div>` : ""}
                      </div>
                    </div>
                  </td>
                  <td class="col-hide mono">${esc(w.category)}</td>
                  <td class="mono"><span class="status-dot ${statusDotClass(w.status)}"></span>${esc(w.status)}</td>
                  <td class="col-hide mono">${esc(fileLabel)}</td>
                  <td class="col-hide mono">${fmtDate(w.updatedAt || w.createdAt)}</td>
                  <td class="edit-only" style="text-align:right; white-space:nowrap;">
                    <button type="button" class="util-btn" data-edit="${esc(w.id)}">수정</button>
                    <button type="button" class="util-btn danger" data-del="${esc(w.id)}">삭제</button>
                  </td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      `;
    } else {
      box.className = "works-grid";
      box.innerHTML = list.map((w, i) => {
        const idx = String(i + 1).padStart(2, "0");
        const cover = w.coverBlob
          ? `<img src="${makeUrl(w.coverBlob, "list")}" alt="${esc(w.title)}" />`
          : `<span>${w.fileBlob ? esc(fileKind(w.fileType, w.fileName)) : esc(w.category)}</span>`;
        return `
          <article class="work-card" data-id="${esc(w.id)}">
            <div class="work-thumb">${cover}</div>
            <div class="work-info">
              <div class="work-top">
                <span>${idx} / ${esc(w.category)}</span>
                <span><span class="status-dot ${statusDotClass(w.status)}"></span>${esc(w.status)}</span>
              </div>
              <div class="work-title">${esc(w.title)}</div>
              ${w.meta ? `<div class="work-sub">${esc(w.meta)}</div>` : ""}
              <div class="work-desc">${esc(w.desc || "")}</div>
              <div class="work-foot">
                <span>${fmtDate(w.updatedAt || w.createdAt)}${w.fileBlob ? ` · ${fileKind(w.fileType, w.fileName)}` : ""}</span>
                <div class="row-actions edit-only">
                  <button type="button" class="util-btn" data-edit="${esc(w.id)}">수정</button>
                  <button type="button" class="util-btn danger" data-del="${esc(w.id)}">삭제</button>
                </div>
              </div>
            </div>
          </article>
        `;
      }).join("");
    }

    box.querySelectorAll("[data-id]").forEach((el) => {
      el.addEventListener("click", () => openDetail(el.dataset.id));
    });
    box.querySelectorAll("[data-edit]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openWorkModal(btn.dataset.edit);
      });
    });
    box.querySelectorAll("[data-del]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteWork(btn.dataset.del);
      });
    });
  }

  /* 작업물 등록·수정 모달 */
  function openWorkModal(id = null) {
    editingWorkId = id;
    revoke("preview");
    $("workForm").reset();
    $("wfCover").value = "";
    $("wfFile").value = "";

    if (id) {
      const w = works.find((x) => x.id === id);
      if (!w) return;
      $("workModalTitle").textContent = "작업물 수정";
      $("wfTitle").value = w.title || "";
      $("wfCat").value = w.category || "기타";
      $("wfStatus").value = w.status || "공개";
      $("wfMeta").value = w.meta || "";
      $("wfDesc").value = w.desc || "";
      $("wfLink").value = w.link || "";
      draftCover = w.coverBlob ? { blob: w.coverBlob, name: w.coverName || "cover", type: w.coverType || "" } : { blob: null, name: "", type: "" };
      draftFile = w.fileBlob ? { blob: w.fileBlob, name: w.fileName || "file", type: w.fileType || "", size: w.fileBlob.size } : { blob: null, name: "", type: "", size: 0 };
    } else {
      $("workModalTitle").textContent = "작업물 등록";
      draftCover = { blob: null, name: "", type: "" };
      draftFile = { blob: null, name: "", type: "", size: 0 };
    }
    syncFormPreviews();
    $("workModal").hidden = false;
  }

  function closeWorkModal() {
    $("workModal").hidden = true;
    revoke("preview");
  }

  function syncFormPreviews() {
    if (draftCover.blob) {
      $("coverPreviewImg").src = makeUrl(draftCover.blob, "preview");
      $("coverPreviewName").textContent = `${draftCover.name} (${fmtBytes(draftCover.blob.size)})`;
      $("coverPreview").hidden = false;
    } else {
      $("coverPreview").hidden = true;
    }
    if (draftFile.blob) {
      $("filePreviewName").textContent = `${draftFile.name} (${fmtBytes(draftFile.blob.size)})`;
      $("filePreview").hidden = false;
    } else {
      $("filePreview").hidden = true;
    }
  }

  function setCover(file) {
    if (!file) return;
    if (!file.type.startsWith("image/")) return notify("이미지 파일만 올릴 수 있습니다.");
    draftCover = { blob: file, name: file.name, type: file.type };
    syncFormPreviews();
  }

  function setFile(file) {
    if (!file) return;
    draftFile = { blob: file, name: file.name, type: file.type || "application/octet-stream", size: file.size };
    syncFormPreviews();
  }

  function bindDrop(id, fn) {
    const el = $(id);
    ["dragenter", "dragover"].forEach((ev) => {
      el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.add("over"); });
    });
    ["dragleave", "drop"].forEach((ev) => {
      el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.remove("over"); });
    });
    el.addEventListener("drop", (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (f) fn(f);
    });
  }

  async function submitWork(e) {
    e.preventDefault();
    const title = $("wfTitle").value.trim();
    if (!title) return notify("제목을 입력하세요.");
    const rawLink = $("wfLink").value.trim();
    const link = safeUrl(rawLink);
    if (rawLink && !link) return notify("외부 링크 주소를 확인하세요.");

    const now = Date.now();
    const prev = editingWorkId ? works.find((x) => x.id === editingWorkId) : null;
    const item = {
      id: prev ? prev.id : uid(),
      title,
      category: $("wfCat").value,
      status: $("wfStatus").value,
      meta: $("wfMeta").value.trim(),
      desc: $("wfDesc").value.trim(),
      link,
      coverBlob: draftCover.blob || null,
      coverName: draftCover.blob ? draftCover.name : "",
      coverType: draftCover.blob ? draftCover.type : "",
      fileBlob: draftFile.blob || null,
      fileName: draftFile.blob ? draftFile.name : "",
      fileType: draftFile.blob ? draftFile.type : "",
      fileSize: draftFile.blob ? draftFile.blob.size : 0,
      createdAt: prev ? prev.createdAt : now,
      updatedAt: now
    };

    try {
      if (db) await putOne("works", item);
      if (prev) works = works.map((x) => (x.id === item.id ? item : x));
      else works.push(item);
      closeWorkModal();
      renderWorks();
      notify(prev ? "수정됨" : "등록됨");
    } catch {
      notify("저장 실패 — 파일 용량을 확인하세요.");
    }
  }

  async function deleteWork(id) {
    const w = works.find((x) => x.id === id);
    if (!w) return;
    if (!confirm(`"${w.title}" 항목과 첨부 파일을 삭제할까요?`)) return;
    if (db) await delOne("works", id);
    works = works.filter((x) => x.id !== id);
    closeDetail();
    renderWorks();
    notify("삭제됨");
  }

  /* 상세 모달 */
  function openDetail(id) {
    const w = works.find((x) => x.id === id);
    if (!w) return;
    revoke("detail");

    $("detailMeta").textContent = `${w.category} · ${w.status} · 수정 ${fmtDate(w.updatedAt || w.createdAt, true)}`;

    let html = "";
    if (w.coverBlob) {
      html += `<img class="detail-cover" src="${makeUrl(w.coverBlob, "detail")}" alt="${esc(w.title)}" />`;
    }
    html += `<h2 class="detail-title">${esc(w.title)}</h2>`;
    if (w.meta) html += `<div class="detail-sub">${esc(w.meta)}</div>`;
    if (w.desc) html += `<div class="detail-desc">${esc(w.desc)}</div>`;

    if (w.fileBlob) {
      const u = makeUrl(w.fileBlob, "detail");
      const kind = fileKind(w.fileType, w.fileName);
      let player = "";
      if (kind === "AUDIO") player = `<audio controls src="${u}"></audio>`;
      else if (kind === "VIDEO") player = `<video controls src="${u}"></video>`;
      else if (kind === "IMAGE") player = `<img src="${u}" alt="${esc(w.fileName)}" />`;
      html += `
        <div class="media-box">
          <div class="media-head">
            <span class="mono">${esc(w.fileName)} (${fmtBytes(w.fileBlob.size)})</span>
            <a class="util-btn" href="${u}" download="${esc(w.fileName || "file")}">다운로드</a>
          </div>
          ${player}
        </div>
      `;
    }

    const link = safeUrl(w.link);
    if (link) {
      html += `<a class="util-btn" href="${esc(link)}" target="_blank" rel="noopener noreferrer">링크 열기 ↗</a>`;
    }
    $("detailBody").innerHTML = html;

    if (cfg.editMode) {
      $("detailFoot").innerHTML = `
        <button type="button" class="btn danger-outline" id="dDelBtn">삭제</button>
        <button type="button" class="btn primary" id="dEditBtn">수정</button>
      `;
      $("dDelBtn").addEventListener("click", () => deleteWork(w.id));
      $("dEditBtn").addEventListener("click", () => { closeDetail(); openWorkModal(w.id); });
    } else {
      $("detailFoot").innerHTML = `<button type="button" class="btn secondary" id="dCloseBtn">닫기</button>`;
      $("dCloseBtn").addEventListener("click", closeDetail);
    }

    $("detailModal").hidden = false;
  }

  function closeDetail() {
    $("detailModal").hidden = true;
    revoke("detail");
  }

  /* 메모 */
  function sortNotes() {
    notes.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function renderNotes() {
    sortNotes();
    $("countNotes").textContent = notes.length;

    const q = $("noteSearch").value.trim().toLowerCase();
    const tag = $("noteTagFilter").value;
    const list = notes.filter((n) => {
      if (tag !== "all" && n.tag !== tag) return false;
      if (q && !`${n.title} ${n.body} ${n.tag}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const el = $("noteList");
    if (!list.length) {
      el.innerHTML = `<div style="padding:20px 14px; color:var(--muted); font-size:12.5px;">메모가 없습니다.</div>`;
    } else {
      el.innerHTML = list.map((n) => `
        <div class="note-row ${n.id === activeNoteId ? "active" : ""}" data-nid="${esc(n.id)}">
          <div class="note-row-title">${n.pinned ? `<span class="pin-mark">PIN</span>` : ""}${esc(n.title || "제목 없음")}</div>
          <div class="note-row-preview">${esc((n.body || "").replace(/\s+/g, " ").trim() || "—")}</div>
          <div class="note-row-meta">
            <span>${esc(n.tag || "기타")}</span>
            <span>${fmtDate(n.updatedAt).slice(5)}</span>
          </div>
        </div>
      `).join("");

      el.querySelectorAll("[data-nid]").forEach((row) => {
        row.addEventListener("click", () => {
          flushNoteSave();
          activeNoteId = row.dataset.nid;
          renderNotes();
          $("notesLayout").classList.add("editing");
        });
      });
    }

    const active = notes.find((n) => n.id === activeNoteId);
    const off = !active;
    ["noteTitle", "noteBody", "notePinBtn", "noteTagSelect", "noteCopyBtn", "noteExportBtn", "noteDeleteBtn"].forEach((id) => {
      $(id).disabled = off;
    });
    if (active) {
      $("noteTitle").value = active.title || "";
      $("noteBody").value = active.body || "";
      $("noteTagSelect").value = active.tag || "작업";
      $("notePinBtn").classList.toggle("active", Boolean(active.pinned));
      $("notePinBtn").textContent = active.pinned ? "고정됨" : "고정";
      $("noteStatus").textContent = "저장됨";
    } else {
      $("noteTitle").value = "";
      $("noteBody").value = "";
      $("noteStatus").textContent = "";
    }
  }

  async function createNote() {
    flushNoteSave();
    const now = Date.now();
    const n = { id: uid(), title: "", body: "", tag: "작업", pinned: false, createdAt: now, updatedAt: now };
    if (db) await putOne("notes", n);
    notes.unshift(n);
    activeNoteId = n.id;
    renderNotes();
    $("notesLayout").classList.add("editing");
    $("noteTitle").focus();
  }

  function scheduleNoteSave() {
    if (!activeNoteId) return;
    $("noteStatus").textContent = "저장 중";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      commitNote();
    }, 300);
  }

  function flushNoteSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      commitNote();
    }
  }

  async function commitNote() {
    const n = notes.find((x) => x.id === activeNoteId);
    if (!n) return;
    n.title = $("noteTitle").value;
    n.body = $("noteBody").value;
    n.tag = $("noteTagSelect").value;
    n.updatedAt = Date.now();
    if (db) await putOne("notes", n);
    $("noteStatus").textContent = "저장됨";

    const row = document.querySelector(`[data-nid="${n.id}"]`);
    if (row) {
      const tEl = row.querySelector(".note-row-title");
      const pEl = row.querySelector(".note-row-preview");
      if (tEl) tEl.innerHTML = `${n.pinned ? `<span class="pin-mark">PIN</span>` : ""}${esc(n.title || "제목 없음")}`;
      if (pEl) pEl.textContent = (n.body || "").replace(/\s+/g, " ").trim() || "—";
    }
  }

  async function deleteNote() {
    const n = notes.find((x) => x.id === activeNoteId);
    if (!n || !confirm(`"${n.title || "제목 없음"}" 메모를 삭제할까요?`)) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    if (db) await delOne("notes", n.id);
    notes = notes.filter((x) => x.id !== n.id);
    activeNoteId = notes[0]?.id || null;
    $("notesLayout").classList.remove("editing");
    renderNotes();
    notify("삭제됨");
  }

  /* 저장 용량 / 백업 */
  async function updateStorage() {
    const fs = fileSummary();
    if (navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const used = est.usage || fs.bytes;
        const quota = est.quota || 0;
        const pct = quota ? Math.min(100, Math.max(1, (used / quota) * 100)) : 2;
        $("storageText").textContent = quota
          ? `${fmtBytes(used)} / 할당량 약 ${fmtBytes(quota)}`
          : `첨부 합계 ${fmtBytes(fs.bytes)}`;
        $("storageBar").style.width = `${pct.toFixed(1)}%`;
        return;
      } catch {}
    }
    $("storageText").textContent = `첨부 합계 ${fmtBytes(fs.bytes)}`;
    $("storageBar").style.width = "4%";
  }

  async function exportData() {
    flushNoteSave();
    const outWorks = [];
    for (const w of works) {
      outWorks.push({
        ...w,
        coverBlob: undefined,
        fileBlob: undefined,
        coverDataUrl: w.coverBlob ? await blobToDataUrl(w.coverBlob) : null,
        fileDataUrl: w.fileBlob ? await blobToDataUrl(w.fileBlob) : null
      });
    }
    const blob = new Blob(
      [JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), cfg, works: outWorks, notes })],
      { type: "application/json" }
    );
    const u = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = `archive-backup-${fmtDate(Date.now())}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 1500);
    notify("백업 파일 저장됨");
  }

  async function importData(file) {
    if (!file) return;
    if (!confirm("현재 데이터를 백업 파일 내용으로 덮어쓸까요?")) {
      $("importInput").value = "";
      return;
    }
    try {
      const data = JSON.parse(await file.text());
      if (!Array.isArray(data.works) || !Array.isArray(data.notes)) throw new Error("bad");
      const nextWorks = data.works.map((w) => {
        const c = { ...w };
        c.coverBlob = c.coverDataUrl ? dataUrlToBlob(c.coverDataUrl) : null;
        c.fileBlob = c.fileDataUrl ? dataUrlToBlob(c.fileDataUrl) : null;
        delete c.coverDataUrl;
        delete c.fileDataUrl;
        return c;
      });
      const nextCfg = { ...DEFAULT_CFG, ...(data.cfg || {}), key: "cfg" };
      if (db) {
        await clearAll("works");
        await clearAll("notes");
        await putOne("meta", nextCfg);
        for (const w of nextWorks) await putOne("works", w);
        for (const n of data.notes) await putOne("notes", n);
      }
      cfg = nextCfg;
      works = nextWorks;
      notes = data.notes;
      sortNotes();
      activeNoteId = notes[0]?.id || null;
      applyCfg();
      renderAll();
      updateStorage();
      notify("복원 완료");
    } catch {
      notify("올바른 백업 JSON이 아닙니다.");
    } finally {
      $("importInput").value = "";
    }
  }

  function renderAll() {
    renderWorks();
    renderNotes();
  }

  /* 이벤트 연결 */
  $("brandBtn").addEventListener("click", () => switchTab("archive"));
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.view)));
  $("modeToggle").addEventListener("click", () => saveCfg({ editMode: !cfg.editMode }));
  $("themeToggle").addEventListener("click", () => saveCfg({ theme: cfg.theme === "dark" ? "light" : "dark" }));

  $("searchInput").addEventListener("input", renderWorks);
  $("categoryFilter").addEventListener("change", renderWorks);
  $("statusFilter").addEventListener("change", renderWorks);
  $("sortSelect").addEventListener("change", renderWorks);
  $("viewGridBtn").addEventListener("click", () => saveCfg({ viewMode: "grid" }).then(renderWorks));
  $("viewListBtn").addEventListener("click", () => saveCfg({ viewMode: "list" }).then(renderWorks));
  $("addWorkBtn").addEventListener("click", () => openWorkModal(null));

  $("closeWorkModal").addEventListener("click", closeWorkModal);
  $("cancelWorkModal").addEventListener("click", closeWorkModal);
  $("workModal").addEventListener("click", (e) => { if (e.target === $("workModal")) closeWorkModal(); });
  $("workForm").addEventListener("submit", submitWork);
  $("wfCover").addEventListener("change", (e) => setCover(e.target.files[0]));
  $("wfFile").addEventListener("change", (e) => setFile(e.target.files[0]));
  $("clearCover").addEventListener("click", () => { draftCover = { blob: null, name: "", type: "" }; $("wfCover").value = ""; syncFormPreviews(); });
  $("clearFile").addEventListener("click", () => { draftFile = { blob: null, name: "", type: "", size: 0 }; $("wfFile").value = ""; syncFormPreviews(); });
  bindDrop("coverDrop", setCover);
  bindDrop("fileDrop", setFile);

  $("closeDetailModal").addEventListener("click", closeDetail);
  $("detailModal").addEventListener("click", (e) => { if (e.target === $("detailModal")) closeDetail(); });

  $("newNoteBtn").addEventListener("click", createNote);
  $("noteSearch").addEventListener("input", renderNotes);
  $("noteTagFilter").addEventListener("change", renderNotes);
  $("noteTitle").addEventListener("input", scheduleNoteSave);
  $("noteBody").addEventListener("input", scheduleNoteSave);
  $("noteTagSelect").addEventListener("change", async () => { await commitNote(); renderNotes(); });
  $("notePinBtn").addEventListener("click", async () => {
    const n = notes.find((x) => x.id === activeNoteId);
    if (!n) return;
    n.pinned = !n.pinned;
    n.updatedAt = Date.now();
    if (db) await putOne("notes", n);
    renderNotes();
  });
  $("noteFontBtn").addEventListener("click", () => saveCfg({ noteMono: !cfg.noteMono }));
  $("noteCopyBtn").addEventListener("click", async () => {
    const txt = `${$("noteTitle").value}\n\n${$("noteBody").value}`.trim();
    if (!txt) return;
    try { await navigator.clipboard.writeText(txt); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = txt;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    notify("복사됨");
  });
  $("noteExportBtn").addEventListener("click", () => {
    const title = $("noteTitle").value.trim() || "note";
    const blob = new Blob([`# ${title}\n\n${$("noteBody").value}`], { type: "text/markdown;charset=utf-8" });
    const u = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = `${title.replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 1000);
  });
  $("noteDeleteBtn").addEventListener("click", deleteNote);
  $("noteBackBtn").addEventListener("click", () => { flushNoteSave(); $("notesLayout").classList.remove("editing"); });

  document.querySelectorAll(".swatch-btn").forEach((b) => {
    b.addEventListener("click", () => saveCfg({ accent: b.dataset.accent }));
  });
  $("cfgForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    await saveCfg({
      title: $("cfgTitle").value.trim() || "작업 기록장",
      sub: $("cfgSub").value.trim()
    });
    notify("설정 저장됨");
  });
  $("exportBtn").addEventListener("click", exportData);
  $("importInput").addEventListener("change", (e) => importData(e.target.files[0]));
  $("resetBtn").addEventListener("click", async () => {
    if (!confirm("모든 작업물, 메모, 설정을 초기화할까요?")) return;
    if (db) {
      await clearAll("works");
      await clearAll("notes");
      await putOne("meta", DEFAULT_CFG);
    }
    cfg = { ...DEFAULT_CFG };
    works = [];
    notes = [];
    activeNoteId = null;
    applyCfg();
    renderAll();
    updateStorage();
    notify("초기화 완료");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("workModal").hidden) closeWorkModal();
      if (!$("detailModal").hidden) closeDetail();
    }
    if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      if ($("view-archive").classList.contains("active")) {
        e.preventDefault();
        $("searchInput").focus();
      }
    }
  });
  window.addEventListener("beforeunload", flushNoteSave);

  init();
})();