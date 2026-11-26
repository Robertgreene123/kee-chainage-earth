(function () {
  "use strict";

  const ALIGNMENTS = KEE_ALIGNMENT_DATA.alignments;
  const Geo = window.KEEGeo;
  const Cacher = window.KEETileCacher;

  const WEAK_GPS_THRESHOLD_M = 30;
  const TRANSPARENT_TILE =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  const state = {
    lockMode: "auto",
    activeAlignmentId: "mainline",
    followGps: true,
    lastFix: null,
    lastResolved: null,
    watchId: null,
    wakeLock: null,
    deferredInstallPrompt: null,
    simActive: false,
    simTimer: null,
    simAlignmentId: "mainline",
    simCh: 11850,
    simOffset: 7,
    downloadAbort: null,
    cachedTileCount: 0,
  };

  const el = {
    simBanner: document.getElementById("simBanner"),
    exitSimBtn: document.getElementById("exitSimBtn"),
    hudCard: document.getElementById("hudCard"),
    alignmentLabel: document.getElementById("alignmentLabel"),
    gpsPill: document.getElementById("gpsPill"),
    gpsStatusText: document.getElementById("gpsStatusText"),
    setupBtn: document.getElementById("setupBtn"),
    chainageReadout: document.getElementById("chainageReadout"),
    sidePill: document.getElementById("sidePill"),
    weakGpsStrip: document.getElementById("weakGpsStrip"),
    offAlignStrip: document.getElementById("offAlignStrip"),
    retryGpsBtn: document.getElementById("retryGpsBtn"),
    followBtn: document.getElementById("followBtn"),
    setupSheet: document.getElementById("setupSheet"),
    closeSetupBtn: document.getElementById("closeSetupBtn"),
    offlineSummary: document.getElementById("offlineSummary"),
    dlProgressWrap: document.getElementById("dlProgressWrap"),
    dlProgressFill: document.getElementById("dlProgressFill"),
    dlProgressText: document.getElementById("dlProgressText"),
    dlHiBtn: document.getElementById("dlHiBtn"),
    dlCancelBtn: document.getElementById("dlCancelBtn"),
    dlClearBtn: document.getElementById("dlClearBtn"),
    segBtns: Array.from(document.querySelectorAll(".seg-btn")),
    fitBtn: document.getElementById("fitBtn"),
    toggleSimBtn: document.getElementById("toggleSimBtn"),
    installBtn: document.getElementById("installBtn"),
    simDrawer: document.getElementById("simDrawer"),
    simLabel: document.getElementById("simLabel"),
    simRouteSelect: document.getElementById("simRouteSelect"),
    simChSlider: document.getElementById("simChSlider"),
    simOffSlider: document.getElementById("simOffSlider"),
    simDriveBtn: document.getElementById("simDriveBtn"),
    simOffRoadBtn: document.getElementById("simOffRoadBtn"),
    simCloseBtn: document.getElementById("simCloseBtn"),
  };

  function getAlignment(id) {
    return ALIGNMENTS.find((a) => a.id === id) || ALIGNMENTS[0];
  }

  function plainSideLabel(resolved) {
    // Only show plain carriageway bound when actually on the Mainline expressway
    if (resolved.offAlignment || resolved.alignmentId !== "mainline") return null;
    if (resolved.sideCode === "MEDIAN") return "Center";
    return resolved.sideCode === "LHS" ? "Entebbe Bound" : "Kampala Bound";
  }

  // --- Satellite-Only Dual-Layer Map (Never switches mode, never blanks on zoom) ---
  const map = L.map("map", {
    zoomControl: false,
    preferCanvas: true,
    maxZoom: 19,
    minZoom: 11,
  });

  // Base z16 satellite layer permanently underneath (scales smoothly up to z19)
  L.tileLayer(Cacher.ESRI_TEMPLATE, {
    minZoom: 11,
    maxZoom: 19,
    maxNativeZoom: 16,
    keepBuffer: 6,
    zIndex: 1,
    crossOrigin: true,
    errorTileUrl: TRANSPARENT_TILE,
    attribution: "Imagery © Esri",
  }).addTo(map);

  // High-detail z17 satellite layer on top (transparent fallback to z16 if missing)
  L.tileLayer(Cacher.ESRI_TEMPLATE, {
    minZoom: 17,
    maxZoom: 19,
    maxNativeZoom: 17,
    keepBuffer: 4,
    zIndex: 2,
    crossOrigin: true,
    errorTileUrl: TRANSPARENT_TILE,
  }).addTo(map);

  map.on("dragstart", () => {
    if (state.followGps) {
      state.followGps = false;
      el.followBtn.classList.remove("active");
    }
  });

  // --- Draw High-Contrast KMZ Alignments ---
  const allLatLngs = [];
  for (const align of ALIGNMENTS) {
    const latlngs = align.points.map((p) => [p[1], p[2]]);
    allLatLngs.push(...latlngs);
    const isMain = align.id === "mainline";

    L.polyline(latlngs, {
      color: "#0B1220",
      weight: isMain ? 8 : 7,
      opacity: 0.88,
      lineCap: "round",
      interactive: false,
    }).addTo(map);

    L.polyline(latlngs, {
      color: isMain ? "#F59E0B" : "#38BDF8",
      weight: isMain ? 4 : 3.5,
      opacity: 0.98,
      lineCap: "round",
      interactive: false,
    }).addTo(map);
  }

  const corridorBounds = L.latLngBounds(allLatLngs);
  map.fitBounds(corridorBounds, { paddingTopLeft: [20, 140], paddingBottomRight: [20, 90] });

  // --- Clean Zoom-Aware Station Markers ---
  const labelsLayer = L.layerGroup().addTo(map);

  function refreshStationLabels() {
    labelsLayer.clearLayers();
    const z = map.getZoom();
    const viewBounds = map.getBounds().pad(0.15);
    const stepM = z >= 16 ? 100 : z >= 14 ? 1000 : 5000;

    for (const align of ALIGNMENTS) {
      const isSpur = align.id === "kajjansi";
      if (isSpur && z < 13) continue;

      for (const [ch, lat, lon] of align.points) {
        const isEndpoint = ch === align.minCh || ch === align.maxCh;
        const isJunction = !isSpur && ch === 11850;
        const onStep = ch % stepM === 0;
        if (!isEndpoint && !isJunction && !onStep) continue;
        if (!isEndpoint && Math.abs(ch - align.maxCh) < 40 && z < 16) continue;
        if (z >= 14 && !viewBounds.contains([lat, lon])) continue;

        const isMajor = ch % 1000 === 0 || isEndpoint || isJunction;
        const text = isJunction
          ? "Kajjansi K11+850"
          : ch % 1000 === 0
            ? `K${ch / 1000}`
            : Geo.formatChainage(ch);

        const icon = L.divIcon({
          className: "",
          html: `<div class="ch-tick-label${isMajor ? "" : " minor"}${isSpur ? " spur" : ""}">${text}</div>`,
          iconSize: [0, 0],
        });
        L.marker([lat, lon], { icon, interactive: false }).addTo(labelsLayer);
      }
    }
  }

  map.on("zoomend moveend", refreshStationLabels);
  refreshStationLabels();

  // --- Map Markers ---
  let gpsMarker = null;
  let gpsAccCircle = null;
  let tapMarker = null;

  function updateGpsMapMarker(lat, lon, accuracyM) {
    const icon = L.divIcon({
      className: "",
      html: `<div class="gps-live-marker"></div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
    if (!gpsMarker) {
      gpsMarker = L.marker([lat, lon], { icon, zIndexOffset: 900 }).addTo(map);
    } else {
      gpsMarker.setLatLng([lat, lon]);
      gpsMarker.setIcon(icon);
    }

    const accRadius = Number.isFinite(accuracyM) ? Math.max(4, Math.min(accuracyM, 400)) : 10;
    if (!gpsAccCircle) {
      gpsAccCircle = L.circle([lat, lon], {
        radius: accRadius,
        color: "#3B82F6",
        fillColor: "#3B82F6",
        fillOpacity: 0.14,
        weight: 1.5,
        interactive: false,
      }).addTo(map);
    } else {
      gpsAccCircle.setLatLng([lat, lon]);
      gpsAccCircle.setRadius(accRadius);
    }

    if (state.followGps) {
      map.setView([lat, lon], Math.max(map.getZoom(), 16), { animate: true, duration: 0.4 });
    }
  }

  // --- Tap Anywhere on Satellite Map to Check Chainage ---
  map.on("click", (ev) => {
    const { lat, lng } = ev.latlng;
    const res = Geo.resolvePosition(lat, lng, ALIGNMENTS, { lockMode: state.lockMode });
    const sideText = plainSideLabel(res);
    const extraDist =
      state.lastResolved && state.lastResolved.alignmentId === res.alignmentId
        ? `<div class="popup-line">Distance from you: <b>${Geo.formatDistance(res.chainage - state.lastResolved.chainage)}</b></div>`
        : "";

    const html = `
      <div class="popup-ch">${res.formattedChainage}</div>
      ${sideText ? `<div class="popup-line"><b>${sideText}</b></div>` : ""}
      ${res.offAlignment ? `<div class="popup-line">${Geo.formatDistance(res.distanceM)} from road</div>` : ""}
      ${extraDist}
    `;

    const tapIcon = L.divIcon({
      className: "",
      html: `<div class="tap-pin-marker"></div>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
    if (!tapMarker) {
      tapMarker = L.marker([lat, lng], { icon: tapIcon }).addTo(map);
    } else {
      tapMarker.setLatLng([lat, lng]);
    }
    tapMarker.bindPopup(html, { closeButton: true, offset: [0, -6] }).openPopup();
  });

  // --- Plain-Language HUD Rendering ---
  function renderChainageMarkup(formatted) {
    const m = formatted.match(/^K(\d+)\+(\d{3})$/);
    if (!m) return formatted;
    return `<span class="ch-k">K</span>${m[1]}<span class="ch-plus">+</span>${m[2]}`;
  }

  function handlePositionUpdate(lat, lon, accuracyM) {
    const resolved = Geo.resolvePosition(lat, lon, ALIGNMENTS, {
      lockMode: state.lockMode,
      previousAlignmentId: state.activeAlignmentId,
    });
    state.activeAlignmentId = resolved.alignmentId;
    state.lastFix = { lat, lon, accuracyM };
    state.lastResolved = resolved;

    el.retryGpsBtn.classList.add("hidden");

    // Plain traffic-light GPS status
    el.gpsPill.classList.remove("good", "fair", "poor");
    const isWeakGps = !state.simActive && Number.isFinite(accuracyM) && accuracyM > WEAK_GPS_THRESHOLD_M;
    if (state.simActive) {
      el.gpsPill.classList.add("good");
      el.gpsStatusText.textContent = "Test Mode";
    } else if (Number.isFinite(accuracyM)) {
      if (accuracyM <= 12) {
        el.gpsPill.classList.add("good");
        el.gpsStatusText.textContent = "GPS Good";
      } else if (accuracyM <= WEAK_GPS_THRESHOLD_M) {
        el.gpsPill.classList.add("fair");
        el.gpsStatusText.textContent = "GPS Fair";
      } else {
        el.gpsPill.classList.add("poor");
        el.gpsStatusText.textContent = "Weak GPS";
      }
    }

    el.hudCard.classList.toggle("is-weak", isWeakGps);
    if (isWeakGps) {
      el.weakGpsStrip.classList.remove("hidden");
      el.weakGpsStrip.textContent = "Weak GPS — step into open sky before reading chainage.";
    } else {
      el.weakGpsStrip.classList.add("hidden");
    }

    // Subtle distance note when > 50 m off the road (no loud red alarm)
    if (resolved.offAlignment) {
      el.offAlignStrip.classList.remove("hidden");
      el.offAlignStrip.textContent = `${Geo.formatDistance(resolved.distanceM)} from road • Nearest ${resolved.formattedChainage}`;
    } else {
      el.offAlignStrip.classList.add("hidden");
    }

    const isSpur = resolved.alignmentId === "kajjansi";
    el.alignmentLabel.textContent = isSpur ? "Kajjansi Link" : "Kampala–Entebbe Expressway";
    el.alignmentLabel.classList.toggle("spur", isSpur);

    el.chainageReadout.innerHTML = renderChainageMarkup(resolved.formattedChainage);

    const sideText = plainSideLabel(resolved);
    if (sideText) {
      el.sidePill.className = "side-pill";
      if (resolved.sideCode === "LHS") el.sidePill.classList.add("lhs");
      else if (resolved.sideCode === "RHS") el.sidePill.classList.add("rhs");
      else el.sidePill.classList.add("median");
      el.sidePill.textContent = sideText;
    } else {
      el.sidePill.className = "side-pill hidden";
    }

    updateGpsMapMarker(lat, lon, accuracyM);
  }

  // --- Auto-Start Live GPS & Auto Stay-Awake ---
  async function keepAwake() {
    if (!("wakeLock" in navigator) || state.wakeLock) return;
    try {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
      });
    } catch (_) {}
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") keepAwake();
  });
  document.addEventListener("pointerdown", keepAwake, { once: true });

  function startLiveGps() {
    if (!("geolocation" in navigator)) {
      el.gpsStatusText.textContent = "No GPS";
      return;
    }
    if (state.watchId !== null) {
      navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
    }
    el.gpsPill.classList.remove("good", "fair", "poor");
    el.gpsStatusText.textContent = "Finding GPS…";

    state.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (state.simActive) return;
        handlePositionUpdate(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
      },
      (err) => {
        if (state.simActive) return;
        el.gpsPill.classList.remove("good", "fair");
        el.gpsPill.classList.add("poor");
        el.retryGpsBtn.classList.remove("hidden");
        if (err.code === 1) {
          el.gpsStatusText.textContent = "GPS Blocked";
          el.weakGpsStrip.classList.remove("hidden");
          el.weakGpsStrip.textContent = "Location is blocked — tap below and allow Precise Location.";
        } else {
          el.gpsStatusText.textContent = "No Signal";
          el.weakGpsStrip.classList.remove("hidden");
          el.weakGpsStrip.textContent = "No GPS signal yet — step outside into open sky.";
        }
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
    );
  }

  // --- Offline High-Detail Satellite Downloader (inside ⚙ Setup) ---
  const hiUrls = Cacher.computeCorridorTiles(ALIGNMENTS, [12, 13, 14, 15, 16, 17], Cacher.ESRI_TEMPLATE);
  const estMb = Math.max(1, Math.round((hiUrls.length * 18) / 1024));
  el.dlHiBtn.textContent = `Download High Detail (${hiUrls.length} tiles, ~${estMb} MB)`;

  async function updateCacheSummary() {
    try {
      state.cachedTileCount = await Cacher.countCachedTiles();
    } catch (_) {
      state.cachedTileCount = 0;
    }
    if (state.cachedTileCount >= hiUrls.length) {
      el.offlineSummary.textContent = `Ready for Airplane Mode: all ${state.cachedTileCount} high-detail satellite tiles are saved on this phone.`;
    } else if (state.cachedTileCount > 0) {
      el.offlineSummary.textContent = `${state.cachedTileCount} of ${hiUrls.length} high-detail tiles saved. Tap below while on Wi-Fi to finish downloading.`;
    } else {
      el.offlineSummary.textContent = "Download high-detail satellite imagery once on Wi-Fi so the map works completely offline in Airplane Mode.";
    }
  }

  async function startTileDownload() {
    if (state.downloadAbort) return;
    state.downloadAbort = new AbortController();
    el.dlProgressWrap.classList.remove("hidden");
    el.dlCancelBtn.classList.remove("hidden");
    el.dlHiBtn.disabled = true;
    el.dlProgressFill.style.width = "0%";
    el.dlProgressText.textContent = `Downloading ${hiUrls.length} high-detail tiles…`;

    try {
      const result = await Cacher.downloadTiles(
        hiUrls,
        ({ done, total, downloaded, skipped, failed }) => {
          const pct = Math.round((done / total) * 100);
          el.dlProgressFill.style.width = `${pct}%`;
          el.dlProgressText.textContent = `${done} / ${total} (${pct}%) • ${downloaded} saved, ${skipped} already cached${failed ? `, ${failed} failed` : ""}`;
        },
        state.downloadAbort.signal
      );
      el.dlProgressText.textContent = result.aborted
        ? `Stopped at ${result.done} / ${result.total}. Saved tiles remain on phone.`
        : `Done! ${result.downloaded + result.skipped} / ${result.total} high-detail tiles ready offline.`;
    } catch (err) {
      el.dlProgressText.textContent = `Download error: ${err.message}`;
    } finally {
      state.downloadAbort = null;
      el.dlCancelBtn.classList.add("hidden");
      el.dlHiBtn.disabled = false;
      updateCacheSummary();
    }
  }

  // --- Desk Test Simulator (tucked inside ⚙ Setup) ---
  function emitSim() {
    const align = getAlignment(state.simAlignmentId);
    const pt = Geo.pointAtChainageOffset(align, state.simCh, state.simOffset);
    const sideHint = state.simOffset > 2.5 ? "LHS" : state.simOffset < -2.5 ? "RHS" : "Center";
    el.simLabel.textContent = `${Geo.formatChainage(state.simCh)} • ${state.simOffset >= 0 ? "+" : ""}${state.simOffset} m ${sideHint}`;
    handlePositionUpdate(pt.lat, pt.lon, 4);
  }

  function stopSimDrive() {
    if (state.simTimer) {
      clearInterval(state.simTimer);
      state.simTimer = null;
      el.simDriveBtn.textContent = "Drive";
    }
  }

  function enterSim() {
    state.simActive = true;
    state.followGps = true;
    el.followBtn.classList.add("active");
    el.setupSheet.classList.add("hidden");
    el.simBanner.classList.remove("hidden");
    el.simDrawer.classList.remove("hidden");
    emitSim();
  }

  function exitSim() {
    state.simActive = false;
    stopSimDrive();
    el.simBanner.classList.add("hidden");
    el.simDrawer.classList.add("hidden");
    if (state.watchId === null) startLiveGps();
  }

  // --- Wire UI Events ---
  el.retryGpsBtn.addEventListener("click", () => {
    keepAwake();
    startLiveGps();
  });

  el.followBtn.addEventListener("click", () => {
    state.followGps = true;
    el.followBtn.classList.add("active");
    if (state.lastFix) {
      map.setView([state.lastFix.lat, state.lastFix.lon], Math.max(map.getZoom(), 16), { animate: true });
    } else {
      startLiveGps();
    }
  });

  el.setupBtn.addEventListener("click", () => {
    el.simDrawer.classList.add("hidden");
    el.setupSheet.classList.toggle("hidden");
    updateCacheSummary();
  });
  el.closeSetupBtn.addEventListener("click", () => el.setupSheet.classList.add("hidden"));

  el.dlHiBtn.addEventListener("click", startTileDownload);
  el.dlCancelBtn.addEventListener("click", () => state.downloadAbort && state.downloadAbort.abort());
  el.dlClearBtn.addEventListener("click", async () => {
    await Cacher.clearTileCache();
    el.dlProgressWrap.classList.add("hidden");
    updateCacheSummary();
  });

  el.segBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.lockMode = btn.dataset.lock;
      el.segBtns.forEach((b) => b.classList.toggle("active", b === btn));
      if (state.lastFix) {
        handlePositionUpdate(state.lastFix.lat, state.lastFix.lon, state.lastFix.accuracyM);
      }
    });
  });

  el.fitBtn.addEventListener("click", () => {
    state.followGps = false;
    el.followBtn.classList.remove("active");
    el.setupSheet.classList.add("hidden");
    map.fitBounds(corridorBounds, { paddingTopLeft: [20, 140], paddingBottomRight: [20, 90] });
  });

  // Simulator controls
  el.toggleSimBtn.addEventListener("click", () => (state.simActive ? exitSim() : enterSim()));
  el.exitSimBtn.addEventListener("click", exitSim);
  el.simCloseBtn.addEventListener("click", exitSim);
  el.simRouteSelect.addEventListener("change", () => {
    stopSimDrive();
    state.simAlignmentId = el.simRouteSelect.value;
    const align = getAlignment(state.simAlignmentId);
    el.simChSlider.max = String(align.maxCh);
    state.simCh = state.simAlignmentId === "kajjansi" ? 450 : 11850;
    el.simChSlider.value = String(state.simCh);
    emitSim();
  });
  el.simChSlider.addEventListener("input", () => {
    state.simCh = Number(el.simChSlider.value);
    emitSim();
  });
  el.simOffSlider.addEventListener("input", () => {
    state.simOffset = Number(el.simOffSlider.value);
    emitSim();
  });
  el.simOffRoadBtn.addEventListener("click", () => {
    stopSimDrive();
    state.simOffset = state.simOffset > 50 ? 7 : 75;
    el.simOffSlider.value = String(state.simOffset);
    emitSim();
  });
  el.simDriveBtn.addEventListener("click", () => {
    if (state.simTimer) {
      stopSimDrive();
      return;
    }
    el.simDriveBtn.textContent = "Pause";
    const align = getAlignment(state.simAlignmentId);
    state.simTimer = setInterval(() => {
      state.simCh += state.simAlignmentId === "mainline" ? 25 : 15;
      if (state.simCh > align.maxCh) state.simCh = 0;
      el.simChSlider.value = String(state.simCh);
      emitSim();
    }, 300);
  });

  // --- PWA Install & Auto-Updating Service Worker ---
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el.installBtn.classList.remove("hidden");
  });
  el.installBtn.addEventListener("click", async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    el.installBtn.classList.add("hidden");
  });

  if ("serviceWorker" in navigator) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!reloaded) {
        reloaded = true;
        window.location.reload();
      }
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  // Start GPS automatically on open!
  keepAwake();
  startLiveGps();
})();
