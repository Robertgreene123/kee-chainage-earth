/**
 * Pure offline chainage projection engine for Kampala–Entebbe Expressway
 * supporting Mainline, Nambigirwa Split, Munyonyo Spur (LK), and all coded
 * interchange ramps (AK, BK, CK, DK, EK, FK, GK, HK, RK, UK, ZK, YK, ACCESS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KEEGeo = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const EARTH_RADIUS_M = 6378137.0;
  const DEG_TO_RAD = Math.PI / 180.0;
  const RAD_TO_DEG = 180.0 / Math.PI;

  const MEDIAN_HALF_WIDTH_M = 2.5;
  const OFF_ALIGNMENT_THRESHOLD_M = 50.0;
  const JUNCTION_HYSTERESIS_M = 12.0;
  const BRIDGE_OVERLAP_THRESHOLD_M = 24.0;
  const BBOX_PAD_DEG = 0.0025; // ~275 m fast bounding-box prefilter

  /**
   * Format chainage in meters with true road prefix (K, LK, AK, BK, UK, RK, etc.).
   */
  function formatChainage(meters, prefix) {
    const pfx = prefix || "K";
    if (!Number.isFinite(meters)) return `${pfx}--+---`;
    const clamped = Math.max(0, Math.round(meters));
    const km = Math.floor(clamped / 1000);
    const rem = clamped % 1000;
    return `${pfx}${km}+${String(rem).padStart(3, "0")}`;
  }

  /**
   * Format distance nicely for field supervisors (e.g. "12 m", "340 m", "1.75 km").
   */
  function formatDistance(meters) {
    if (!Number.isFinite(meters)) return "—";
    const abs = Math.abs(meters);
    if (abs >= 1000) return `${(abs / 1000).toFixed(2)} km`;
    if (abs >= 100) return `${Math.round(abs)} m`;
    return `${abs.toFixed(1)} m`;
  }

  /**
   * Quick bounding-box check to avoid scanning distant interchanges on every GPS tick.
   */
  function withinBbox(lat, lon, bbox, padDeg) {
    if (!bbox) return true;
    return (
      lat >= bbox.minLat - padDeg &&
      lat <= bbox.maxLat + padDeg &&
      lon >= bbox.minLon - padDeg &&
      lon <= bbox.maxLon + padDeg
    );
  }

  /**
   * Project (lat, lon) onto an alignment defined by ordered [ch, lat, lon] 10 m ticks.
   * Uses local tangent-plane (ENU) meters per segment for sub-millimeter accuracy.
   */
  function projectOntoAlignment(lat, lon, alignment) {
    const pts = alignment.points;
    const n = pts.length;
    if (n < 2) return null;

    const cosLat = Math.cos(lat * DEG_TO_RAD);
    const metersPerDegLat = EARTH_RADIUS_M * DEG_TO_RAD;
    const metersPerDegLon = metersPerDegLat * cosLat;

    let bestDistSq = Infinity;
    let bestSegIdx = 0;
    let bestU = 0;
    let bestSignedOffset = 0;
    let bestSnappedLat = pts[0][1];
    let bestSnappedLon = pts[0][2];
    let bestBearing = 0;

    for (let i = 0; i < n - 1; i++) {
      const aLat = pts[i][1];
      const aLon = pts[i][2];
      const bLat = pts[i + 1][1];
      const bLon = pts[i + 1][2];

      const tx = (bLon - aLon) * metersPerDegLon;
      const ty = (bLat - aLat) * metersPerDegLat;
      const px = (lon - aLon) * metersPerDegLon;
      const py = (lat - aLat) * metersPerDegLat;

      const tLenSq = tx * tx + ty * ty;
      if (tLenSq < 1e-9) continue;

      let u = (px * tx + py * ty) / tLenSq;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;

      const dx = px - u * tx;
      const dy = py - u * ty;
      const distSq = dx * dx + dy * dy;

      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestSegIdx = i;
        bestU = u;
        const tLen = Math.sqrt(tLenSq);
        const cross = tx * py - ty * px;
        const dist = Math.sqrt(distSq);
        bestSignedOffset = u > 0 && u < 1 ? cross / tLen : cross >= 0 ? dist : -dist;
        bestSnappedLat = aLat + u * (bLat - aLat);
        bestSnappedLon = aLon + u * (bLon - aLon);
        bestBearing = ((Math.atan2(tx, ty) * RAD_TO_DEG) + 360) % 360;
      }
    }

    const chA = pts[bestSegIdx][0];
    const chB = pts[bestSegIdx + 1][0];
    const chainage = chA + bestU * (chB - chA);
    const distanceM = Math.sqrt(bestDistSq);
    const prefix = alignment.prefix || "K";

    return {
      alignmentId: alignment.id,
      alignmentName: alignment.name,
      alignmentShortName: alignment.shortName || alignment.name,
      group: alignment.group || alignment.name,
      groupShort: alignment.groupShort || alignment.shortName || alignment.name,
      code: alignment.code || prefix,
      prefix,
      kind: alignment.kind || "spine",
      desc: alignment.desc || "",
      color: alignment.color || "#F59E0B",
      pillBg: alignment.pillBg || "#0F172A",
      fixedBound: alignment.fixedBound || null,
      chainage,
      formattedChainage: formatChainage(chainage, prefix),
      signedOffsetM: bestSignedOffset,
      distanceM,
      snappedLat: bestSnappedLat,
      snappedLon: bestSnappedLon,
      bearingDeg: bestBearing,
      segmentIndex: bestSegIdx,
    };
  }

  /**
   * Resolve a GPS fix across all 32 alignments with fast bbox prefiltering,
   * junction hysteresis, manual lock/override, and bridge/overpass overlap alternatives.
   */
  function resolvePosition(lat, lon, alignments, options) {
    const opts = options || {};
    const lockMode = opts.lockMode || "auto"; // "auto" or any specific alignmentId
    const previousAlignmentId = opts.previousAlignmentId || null;
    const medianHalfWidth = opts.medianHalfWidth ?? MEDIAN_HALF_WIDTH_M;
    const offThreshold = opts.offAlignmentThreshold ?? OFF_ALIGNMENT_THRESHOLD_M;
    const hysteresis = opts.junctionHysteresis ?? JUNCTION_HYSTERESIS_M;

    // Fast bbox prefilter; if far away from everything, fall back to spines + all
    let candidates = alignments.filter(
      (a) =>
        a.id === lockMode ||
        a.id === previousAlignmentId ||
        a.kind === "spine" ||
        withinBbox(lat, lon, a.bbox, BBOX_PAD_DEG)
    );
    if (!candidates.length) candidates = alignments;

    const projections = candidates.map((a) => ({
      alignment: a,
      proj: projectOntoAlignment(lat, lon, a),
    }));
    projections.sort((a, b) => a.proj.distanceM - b.proj.distanceM);

    let chosen = projections[0];

    if (lockMode !== "auto") {
      const locked = projections.find((p) => p.alignment.id === lockMode);
      if (locked) chosen = locked;
    } else if (previousAlignmentId && chosen.alignment.id !== previousAlignmentId) {
      const prev = projections.find((p) => p.alignment.id === previousAlignmentId);
      if (prev && prev.proj.distanceM - chosen.proj.distanceM < hysteresis) {
        chosen = prev;
      }
    }

    const { alignment, proj } = chosen;
    const offAlignment = proj.distanceM > offThreshold;

    // Plain carriageway bound (ONLY on Mainline / Split RHS when on-road)
    let sideCode = "MEDIAN";
    let plainBound = null;
    if (!offAlignment) {
      if (alignment.fixedBound) {
        sideCode = alignment.fixedBound === "Kampala Bound" ? "RHS" : "LHS";
        plainBound = alignment.fixedBound;
      } else if (alignment.id === "mainline") {
        if (proj.signedOffsetM > medianHalfWidth) {
          sideCode = "LHS";
          plainBound = "Entebbe Bound";
        } else if (proj.signedOffsetM < -medianHalfWidth) {
          sideCode = "RHS";
          plainBound = "Kampala Bound";
        } else {
          sideCode = "MEDIAN";
          plainBound = "Center";
        }
      }
    }

    // Collect nearby crossing/overpass alignments (e.g. Bridge Zero K11+720 vs AK0+000 vs LK0+000)
    const nearbyAlternatives = [];
    if (!offAlignment) {
      for (const item of projections) {
        if (item.alignment.id === alignment.id) continue;
        if (item.proj.distanceM <= BRIDGE_OVERLAP_THRESHOLD_M) {
          nearbyAlternatives.push({
            alignmentId: item.alignment.id,
            code: item.alignment.code,
            groupShort: item.alignment.groupShort,
            formattedChainage: item.proj.formattedChainage,
            color: item.alignment.color,
            pillBg: item.alignment.pillBg,
            distanceM: item.proj.distanceM,
          });
          if (nearbyAlternatives.length >= 2) break;
        }
      }
    }

    return {
      ...proj,
      offAlignment,
      sideCode,
      plainBound,
      absOffsetM: Math.abs(proj.signedOffsetM),
      minCh: alignment.minCh,
      maxCh: alignment.maxCh,
      nearbyAlternatives,
    };
  }

  /**
   * Compute a synthetic point at a given chainage and lateral offset on an alignment.
   */
  function pointAtChainageOffset(alignment, targetCh, signedOffsetM) {
    const pts = alignment.points;
    const ch = Math.max(alignment.minCh, Math.min(alignment.maxCh, targetCh));
    let segIdx = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      if (ch >= pts[i][0] && ch <= pts[i + 1][0]) {
        segIdx = i;
        break;
      }
    }
    const a = pts[segIdx];
    const b = pts[segIdx + 1];
    const span = b[0] - a[0] || 1;
    const u = (ch - a[0]) / span;
    const lat = a[1] + u * (b[1] - a[1]);
    const lon = a[2] + u * (b[2] - a[2]);

    if (!signedOffsetM) return { lat, lon };

    const cosLat = Math.cos(lat * DEG_TO_RAD);
    const mPerDegLat = EARTH_RADIUS_M * DEG_TO_RAD;
    const mPerDegLon = mPerDegLat * cosLat;
    const tx = (b[2] - a[2]) * mPerDegLon;
    const ty = (b[1] - a[1]) * mPerDegLat;
    const len = Math.hypot(tx, ty) || 1;
    const nx = -ty / len;
    const ny = tx / len;
    return {
      lat: lat + (ny * signedOffsetM) / mPerDegLat,
      lon: lon + (nx * signedOffsetM) / mPerDegLon,
    };
  }

  return {
    MEDIAN_HALF_WIDTH_M,
    OFF_ALIGNMENT_THRESHOLD_M,
    JUNCTION_HYSTERESIS_M,
    BRIDGE_OVERLAP_THRESHOLD_M,
    formatChainage,
    formatDistance,
    projectOntoAlignment,
    resolvePosition,
    pointAtChainageOffset,
  };
});
