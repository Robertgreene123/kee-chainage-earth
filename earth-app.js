(function () {
  "use strict";

  const ALIGNMENTS = KEE_ALIGNMENT_DATA.alignments;
  const Geo = window.KEEGeo;
  const Cacher = window.KEETileCacher;

  const WEAK_GPS_THRESHOLD_M = 30;
  const MANUAL_BRIDGE_RELEASE_M = 38;
  const TRANSPARENT_TILE =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  const INTERCHANGE_VIEWS = {
    busega: { label: "Busega", lat: 0.3095, lon: 32.5138, zoom: 17 },
    kajjansi: { label: "Kajjansi", lat: 0.2145, lon: 32.5322, zoom: 17 },
    lweza: { label: "Lweza", lat: 0.2108, lon: 32.5425, zoom: 17 },
    mpala: { label: "Mpala / AA", lat: 0.1058, lon: 32.5112, zoom: 17 },
  };

  const state = {
    manualBridgeLockId: null, // Temporary 1-tap override at overpass/bridge crossings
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
    simCh: 11720,
    simOffset: 0,
    downloadAbort: null,
    cachedTileCount: 0,
  };

  const el = {
    simBanner: document.getElementById("simBanner"),
    exitSimBtn: document.getElementById("exitSimBtn"),
    hudCard: document.getElementById("hudCard"),
    codeTag: document.getElementById("codeTag"),
    alignmentLabel: document.getElementById("alignmentLabel"),
    gpsPill: document.getElementById("gpsPill"),
    gpsStatusText: document.getElementById("gpsStatusText"),
    setupBtn: document.getElementById("setupBtn"),
    chainageReadout: document.getElementById("chainageReadout"),
    sidePill: document.getElementById("sidePill"),
    rampDesc: document.getElementById("rampDesc"),
    altRow: document.getElementById("altRow"),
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
    jumpBtns: Array.from(document.querySelectorAll("[data-jump]")),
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

  // --- Satellite-Only Dual-Layer Map (Never switches mode, never blanks on zoom) ---
  const map = L.map("map", {
    zoomControl: false,
    preferCanvas: true,
    maxZoom: 19,
    minZoom: 11,
  });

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

  // --- Draw All 32 Color-Coded As-Built Alignments ---
  const allLatLngs = [];

  // Draw spines first, then ramps on top so interchange ramps stand out clearly
  const drawOrder = [
    ...ALIGNMENTS.filter((a) => a.kind === "spine"),
    ...ALIGNMENTS.filter((a) => a.kind !== "spine"),
  ];

  for (const align of drawOrder) {
    const latlngs = align.points.map((p) => [p[1], p[2]]);
    allLatLngs.push(...latlngs);
    const isSpine = align.kind === "spine";

    // Soft color halo on ramps (matching your printed aerial markups)
    if (!isSpine) {
      L.polyline(latlngs, {
        color: align.color,
        weight: 10,
        opacity: 0.24,
        lineCap: "round",
        interactive: false,
      }).addTo(map);
    }

    // Dark casing so every line stays razor-sharp on bright or dark terrain
    L.polyline(latlngs, {
      color: "#0B1220",
      weight: isSpine ? 7.5 : 5.5,
      opacity: 0.88,
      lineCap: "round",
      interactive: false,
    }).addTo(map);

    // Bright color centerline
    L.polyline(latlngs, {
      color: align.color,
      weight: isSpine ? 3.8 : 3.0,
      opacity: 0.98,
      lineCap: "round",
      interactive: false,
    }).addTo(map);
  }

  const corridorBounds = L.latLngBounds(allLatLngs);
  map.fitBounds(corridorBounds, { paddingTopLeft: [20, 140], paddingBottomRight: [20, 60] });

  // --- Zoom-Aware 50 m Station Markers & Color-Coded Ramp Badges (With Pixel Collision Guard) ---
  const labelsLayer = L.layerGroup().addTo(map);

  function refreshStationLabels() {
    labelsLayer.clearLayers();
    const z = map.getZoom();
    const viewBounds = map.getBounds().pad(0.12);
    const placedBoxes = [];

    function tryPlace(lat, lon, halfW, halfH, html, zOffset) {
      const pt = map.latLngToContainerPoint([lat, lon]);
      for (let i = 0; i < placedBoxes.length; i++) {
        const b = placedBoxes[i];
        if (Math.abs(pt.x - b.x) < halfW + b.w && Math.abs(pt.y - b.y) < halfH + b.h) {
          return false;
        }
      }
      placedBoxes.push({ x: pt.x, y: pt.y, w: halfW, h: halfH });
      const icon = L.divIcon({ className: "", html, iconSize: [0, 0] });
      L.marker([lat, lon], { icon, interactive: false, zIndexOffset: zOffset || 0 }).addTo(labelsLayer);
      return true;
    }

    // 1) Overview interchange badges when zoomed out (z <= 14)
    if (z <= 14) {
      for (const info of Object.values(INTERCHANGE_VIEWS)) {
        tryPlace(
          info.lat,
          info.lon,
          34,
          11,
          `<div class="interchange-badge">${info.label}</div>`,
          220
        );
      }
    }

    // 2) Ramp midpoint code badges first at z >= 15 so supervisors always spot AK/BK/CK/UK/RK cleanly
    if (z >= 15) {
      for (const align of ALIGNMENTS) {
        if (align.kind === "spine") continue;
        if (
          align.bbox.maxLat < viewBounds.getSouth() ||
          align.bbox.minLat > viewBounds.getNorth() ||
          align.bbox.maxLon < viewBounds.getWest() ||
          align.bbox.minLon > viewBounds.getEast()
        ) {
          continue;
        }
        const midPt = align.points[Math.floor(align.points.length / 2)];
        if (viewBounds.contains([midPt[1], midPt[2]])) {
          const badgeTxt = align.code === "ACCESS" ? "ACCESS" : align.code;
          tryPlace(
            midPt[1],
            midPt[2],
            18,
            11,
            `<div class="ramp-code-badge" style="background:${align.pillBg}">${badgeTxt}</div>`,
            260
          );
        }
        // Subtle green start dot (0+000) at z >= 16
        if (z >= 16) {
          const stPt = align.points[0];
          if (viewBounds.contains([stPt[1], stPt[2]])) {
            const dotIcon = L.divIcon({
              className: "",
              html: `<div class="ramp-start-dot"></div>`,
              iconSize: [10, 10],
              iconAnchor: [5, 5],
            });
            L.marker([stPt[1], stPt[2]], { icon: dotIcon, interactive: false, zIndexOffset: 150 }).addTo(labelsLayer);
          }
        }
      }
    }

    // 3) Spine ticks: 5km (z<=13), 1km (z=14), 200m (z=15), 50m (z>=16)
    const spineStep = z >= 16 ? 50 : z === 15 ? 200 : z === 14 ? 1000 : 5000;
    // 4) Ramp ticks: 100m (z=16), 50m (z>=17)
    const rampStep = z >= 17 ? 50 : z === 16 ? 100 : null;

    for (const align of ALIGNMENTS) {
      const isSpine = align.kind === "spine";
      const isRhsSplit = align.id === "mainline_rhs";

      if (
        z >= 14 &&
        (align.bbox.maxLat < viewBounds.getSouth() ||
          align.bbox.minLat > viewBounds.getNorth() ||
          align.bbox.maxLon < viewBounds.getWest() ||
          align.bbox.minLon > viewBounds.getEast())
      ) {
        continue;
      }
      if (isRhsSplit && z < 16) continue;

      if (isSpine) {
        if (align.id === "lk_spur" && z <= 13) continue;
        for (let i = 0; i < align.points.length; i++) {
          const [ch, lat, lon] = align.points[i];
          const isEndpoint = i === 0 || i === align.points.length - 1;
          const onStep = Math.abs(ch % spineStep) < 0.1;
          if (!isEndpoint && !onStep) continue;
          if (z >= 14 && !viewBounds.contains([lat, lon])) continue;
          if (isRhsSplit && isEndpoint) continue;

          const isMajor = Math.abs(ch % 1000) < 0.1 || isEndpoint;
          const text =
            Math.abs(ch % 1000) < 0.1 && z <= 14
              ? `${align.prefix}${Math.round(ch / 1000)}`
              : Geo.formatChainage(ch, align.prefix);

          tryPlace(
            lat,
            lon,
            25,
            9,
            `<div class="ch-tick-label${isMajor ? "" : " minor"}" style="border-color:${align.color}">${text}</div>`,
            isMajor ? 180 : 120
          );
        }
      } else if (rampStep) {
        for (let i = 0; i < align.points.length; i++) {
          const [ch, lat, lon] = align.points[i];
          if (Math.abs(ch % rampStep) >= 0.1) continue;
          if (ch === 0 && z < 17) continue;
          if (!viewBounds.contains([lat, lon])) continue;

          const lbl =
            align.code === "ACCESS"
              ? `ACC+${String(Math.round(ch)).padStart(3, "0")}`
              : Geo.formatChainage(ch, align.prefix);

          tryPlace(
            lat,
            lon,
            26,
            9,
            `<div class="ch-tick-label minor" style="border-color:${align.color}">${lbl}</div>`,
            100
          );
        }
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

  // --- Tap Anywhere on Satellite Map to Inspect Exact Code & Chainage ---
  map.on("click", (ev) => {
    const { lat, lng } = ev.latlng;
    const res = Geo.resolvePosition(lat, lng, ALIGNMENTS, { lockMode: "auto" });

    const headerTitle =
      res.kind === "ramp"
        ? `<span class="popup-badge" style="background:${res.pillBg}">${res.code}</span> <span>${res.groupShort}</span>`
        : `<span>${res.groupShort}</span>`;

    const extraDist =
      state.lastResolved && state.lastResolved.alignmentId === res.alignmentId
        ? `<div class="popup-line">Distance from you: <b>${Geo.formatDistance(res.chainage - state.lastResolved.chainage)}</b></div>`
        : "";

    const html = `
      <div class="popup-head">${headerTitle}</div>
      <div class="popup-ch" style="color:${res.color}">${res.formattedChainage}</div>
      ${res.plainBound ? `<div class="popup-line"><b>${res.plainBound}</b></div>` : ""}
      ${res.kind === "ramp" && res.desc ? `<div class="popup-line">${res.desc}</div>` : ""}
      ${res.offAlignment ? `<div class="popup-line">${Geo.formatDistance(res.distanceM)} from road</div>` : ""}
      ${extraDist}
    `;

    const tapIcon = L.divIcon({
      className: "",
      html: `<div class="tap-pin-marker" style="background:${res.color}"></div>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
    if (!tapMarker) {
      tapMarker = L.marker([lat, lng], { icon: tapIcon }).addTo(map);
    } else {
      tapMarker.setLatLng([lat, lng]);
      tapMarker.setIcon(tapIcon);
    }
    tapMarker.bindPopup(html, { closeButton: true, offset: [0, -6] }).openPopup();
  });

  // --- Plain-Language HUD Rendering ---
  function renderChainageMarkup(formatted, prefixColor) {
    const m = formatted.match(/^([A-Z]+)(\d+)\+(\d{3})$/);
    if (!m) return formatted;
    return `<span class="ch-k" style="color:${prefixColor}">${m[1]}</span>${m[2]}<span class="ch-plus">+</span>${m[3]}`;
  }

  function handlePositionUpdate(lat, lon, accuracyM) {
    // Auto-release manual bridge override if user moves > 38 m away from that road
    if (state.manualBridgeLockId) {
      const lockedAlign = getAlignment(state.manualBridgeLockId);
      const chk = Geo.projectOntoAlignment(lat, lon, lockedAlign);
      if (!chk || chk.distanceM > MANUAL_BRIDGE_RELEASE_M) {
        state.manualBridgeLockId = null;
      }
    }

    const resolved = Geo.resolvePosition(lat, lon, ALIGNMENTS, {
      lockMode: state.manualBridgeLockId || "auto",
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

    // Calm muted note when > 50 m off any road
    if (resolved.offAlignment) {
      el.offAlignStrip.classList.remove("hidden");
      el.offAlignStrip.textContent = `${Geo.formatDistance(resolved.distanceM)} from road • Nearest ${resolved.formattedChainage}`;
    } else {
      el.offAlignStrip.classList.add("hidden");
    }

    // Route title & ramp color badge
    if (resolved.kind === "ramp") {
      el.codeTag.classList.remove("hidden");
      el.codeTag.textContent = resolved.code;
      el.codeTag.style.background = resolved.pillBg;
      el.alignmentLabel.textContent = resolved.group;
      el.alignmentLabel.style.color = resolved.color;
    } else if (resolved.alignmentId === "lk_spur") {
      el.codeTag.classList.remove("hidden");
      el.codeTag.textContent = "LK";
      el.codeTag.style.background = resolved.pillBg;
      el.alignmentLabel.textContent = "Kajjansi–Lweza Spur";
      el.alignmentLabel.style.color = resolved.color;
    } else {
      el.codeTag.classList.add("hidden");
      el.alignmentLabel.textContent = "Kampala–Entebbe Expressway";
      el.alignmentLabel.style.color = "#CBD5E1";
    }

    el.chainageReadout.innerHTML = renderChainageMarkup(resolved.formattedChainage, resolved.color);

    // Plain bound badge ONLY on Mainline when on-road
    if (resolved.plainBound) {
      el.sidePill.className = "side-pill";
      if (resolved.sideCode === "LHS") el.sidePill.classList.add("lhs");
      else if (resolved.sideCode === "RHS") el.sidePill.classList.add("rhs");
      else el.sidePill.classList.add("median");
      el.sidePill.textContent = resolved.plainBound;
    } else {
      el.sidePill.className = "side-pill hidden";
    }

    // Short ramp description when on a ramp
    if (resolved.kind === "ramp" && !resolved.offAlignment && resolved.desc) {
      el.rampDesc.classList.remove("hidden");
      el.rampDesc.textContent = resolved.desc;
    } else {
      el.rampDesc.classList.add("hidden");
    }

    // Smart bridge / overpass 1-tap switcher when roads cross within 24 m
    if (resolved.nearbyAlternatives && resolved.nearbyAlternatives.length > 0) {
      el.altRow.classList.remove("hidden");
      el.altRow.innerHTML =
        `<span>Bridge / crossing:</span>` +
        resolved.nearbyAlternatives
          .map(
            (alt) =>
              `<button type="button" class="alt-chip" data-switch-id="${alt.alignmentId}" style="border-color:${alt.color}">${alt.formattedChainage}</button>`
          )
          .join("");
    } else {
      el.altRow.classList.add("hidden");
      el.altRow.innerHTML = "";
    }

    updateGpsMapMarker(lat, lon, accuracyM);
  }

  el.altRow.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-switch-id]");
    if (!btn || !state.lastFix) return;
    state.manualBridgeLockId = btn.dataset.switchId;
    handlePositionUpdate(state.lastFix.lat, state.lastFix.lon, state.lastFix.accuracyM);
  });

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

  // --- Offline High-Detail Satellite Downloader (Full Mainline + Lweza + All 4 Interchanges) ---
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
      el.offlineSummary.textContent = "Download high-detail satellite imagery once on Wi-Fi (Mainline, Busega, Kajjansi, Lweza & Mpala) so it works in Airplane Mode.";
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

  // --- Populate Desk Test Simulator Dropdown With All 32 Alignments ---
  for (const a of ALIGNMENTS) {
    const opt = document.createElement("option");
    opt.value = a.id;
    opt.textContent = `${a.name} (${Geo.formatChainage(a.minCh, a.prefix)}–${Geo.formatChainage(a.maxCh, a.prefix)})`;
    el.simRouteSelect.appendChild(opt);
  }

  function emitSim() {
    const align = getAlignment(state.simAlignmentId);
    const pt = Geo.pointAtChainageOffset(align, state.simCh, state.simOffset);
    el.simLabel.textContent = `${Geo.formatChainage(state.simCh, align.prefix)} • ${state.simOffset} m`;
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
    state.manualBridgeLockId = null;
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
      map.setView([state.lastFix.lat, state.lastFix.lon], Math.max(map.getZoom(), 17), { animate: true });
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

  el.jumpBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = INTERCHANGE_VIEWS[btn.dataset.jump];
      if (!target) return;
      state.followGps = false;
      el.followBtn.classList.remove("active");
      el.setupSheet.classList.add("hidden");
      map.setView([target.lat, target.lon], target.zoom, { animate: true });
    });
  });

  el.fitBtn.addEventListener("click", () => {
    state.followGps = false;
    el.followBtn.classList.remove("active");
    el.setupSheet.classList.add("hidden");
    map.fitBounds(corridorBounds, { paddingTopLeft: [20, 140], paddingBottomRight: [20, 60] });
  });

  // Simulator controls
  el.toggleSimBtn.addEventListener("click", () => (state.simActive ? exitSim() : enterSim()));
  el.exitSimBtn.addEventListener("click", exitSim);
  el.simCloseBtn.addEventListener("click", exitSim);
  el.simRouteSelect.addEventListener("change", () => {
    stopSimDrive();
    state.simAlignmentId = el.simRouteSelect.value;
    state.manualBridgeLockId = state.simAlignmentId;
    const align = getAlignment(state.simAlignmentId);
    el.simChSlider.min = String(Math.floor(align.minCh));
    el.simChSlider.max = String(Math.ceil(align.maxCh));
    state.simCh = Math.round((align.minCh + align.maxCh) / 2);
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
    state.simOffset = state.simOffset > 50 ? 0 : 75;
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
      state.simCh += align.kind === "spine" ? 25 : 10;
      if (state.simCh > align.maxCh) state.simCh = align.minCh;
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

  keepAwake();
  startLiveGps();
})();
