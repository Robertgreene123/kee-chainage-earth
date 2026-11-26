/**
 * Pure offline chainage projection & guidance engine for Kampala–Entebbe Expressway.
 * Works in both browser (global `KEEGeo`) and Node.js (CommonJS / ESM import).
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
  const EARTH_RADIUS_M = 6378137.0; // WGS84 equatorial radius (ideal near equator ~0.2°N)
  const DEG_TO_RAD = Math.PI / 180.0;
  const RAD_TO_DEG = 180.0 / Math.PI;

  const MEDIAN_HALF_WIDTH_M = 2.5;
  const OFF_ALIGNMENT_THRESHOLD_M = 50.0;
  const JUNCTION_HYSTERESIS_M = 15.0;

  /**
   * Format chainage in meters as K##+### (nearest 1 m), e.g. 12453 -> "K12+453"
   */
  function formatChainage(meters) {
    if (!Number.isFinite(meters)) return "K--+---";
    const clamped = Math.max(0, Math.round(meters));
    const km = Math.floor(clamped / 1000);
    const rem = clamped % 1000;
    return `K${km}+${String(rem).padStart(3, "0")}`;
  }

  /**
   * Format distance nicely for field supervisors (e.g. "12 m", "340 m", "1.75 km").
   */
  function formatDistance(meters) {
    if (!Number.isFinite(meters)) return "—";
    const abs = Math.abs(meters);
    if (abs >= 1000) {
      return `${(abs / 1000).toFixed(2)} km`;
    }
    if (abs >= 100) {
      return `${Math.round(abs)} m`;
    }
    return `${abs.toFixed(1)} m`;
  }

  /**
   * Parse user-typed chainage input into meters.
   * Accepts: "K14+200", "14+200", "k0+050", "14200", "14.2" (km if decimal <= 30), "K14"
   * Returns integer meters or null if invalid.
   */
  function parseChainageInput(raw) {
    if (typeof raw !== "string") return null;
    const cleaned = raw.trim().toUpperCase().replace(/\s+/g, "").replace(/^CH/, "").replace(/^K/, "");
    if (!cleaned) return null;

    // Pattern 1: KM+METERS (e.g. 14+200 or 0+50)
    const plusMatch = cleaned.match(/^(\d+)\+(\d+(?:\.\d+)?)$/);
    if (plusMatch) {
      const km = parseInt(plusMatch[1], 10);
      const m = parseFloat(plusMatch[2]);
      if (m < 0 || m >= 1000) return null;
      return Math.round(km * 1000 + m);
    }

    // Pattern 2: Decimal km (e.g. 14.25 -> 14250m)
    if (/^\d+\.\d+$/.test(cleaned)) {
      const val = parseFloat(cleaned);
      if (val <= 35) return Math.round(val * 1000);
      return Math.round(val);
    }

    // Pattern 3: Plain integer — if raw started with K and <= 30 treat as km (e.g. "K14" -> 14000), else meters
    if (/^\d+$/.test(cleaned)) {
      const val = parseInt(cleaned, 10);
      const hadKPrefix = /^\s*[Kk]/.test(raw);
      if (hadKPrefix && val <= 30) {
        return val * 1000;
      }
      return val;
    }

    return null;
  }

  /**
   * Project (lat, lon) onto an alignment defined by ordered [ch, lat, lon] 10 m ticks.
   * Uses local tangent-plane (ENU) meters per segment for sub-millimeter precision.
   *
   * Signed cross-track offset convention (looking along increasing chainage):
   *   +offset => LHS (left of centerline; Entebbe-bound on Mainline)
   *   -offset => RHS (right of centerline; Kampala-bound on Mainline)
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

      // Local ENU relative to A (east = x, north = y)
      const tx = (bLon - aLon) * metersPerDegLon;
      const ty = (bLat - aLat) * metersPerDegLat;
      const px = (lon - aLon) * metersPerDegLon;
      const py = (lat - aLat) * metersPerDegLat;

      const tLenSq = tx * tx + ty * ty;
      if (tLenSq < 1e-9) continue;

      let u = (px * tx + py * ty) / tLenSq;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;

      const projX = u * tx;
      const projY = u * ty;
      const dx = px - projX;
      const dy = py - projY;
      const distSq = dx * dx + dy * dy;

      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestSegIdx = i;
        bestU = u;
        const tLen = Math.sqrt(tLenSq);
        // 2D cross product T x P = tx*py - ty*px (>0 when P is to the LEFT of T)
        const cross = tx * py - ty * px;
        // Use perpendicular distance magnitude with sign from cross product
        const dist = Math.sqrt(distSq);
        bestSignedOffset = cross >= 0 ? dist : -dist;
        // Note: when u is clamped at endpoints (0 or 1), cross/tLen is exact perpendicular
        // offset to the extended tangent, while dist is Euclidean distance to the endpoint.
        // For interior segments (0 < u < 1), |cross / tLen| === dist.
        if (u > 0 && u < 1) {
          bestSignedOffset = cross / tLen;
        }
        bestSnappedLat = aLat + u * (bLat - aLat);
        bestSnappedLon = aLon + u * (bLon - aLon);
        bestBearing = ((Math.atan2(tx, ty) * RAD_TO_DEG) + 360) % 360;
      }
    }

    const chA = pts[bestSegIdx][0];
    const chB = pts[bestSegIdx + 1][0];
    const chainage = chA + bestU * (chB - chA);
    const distanceM = Math.sqrt(bestDistSq);

    return {
      alignmentId: alignment.id,
      alignmentName: alignment.name,
      alignmentShortName: alignment.shortName,
      chainage,
      formattedChainage: formatChainage(chainage),
      signedOffsetM: bestSignedOffset,
      distanceM,
      snappedLat: bestSnappedLat,
      snappedLon: bestSnappedLon,
      bearingDeg: bestBearing,
      segmentIndex: bestSegIdx,
    };
  }

  /**
   * Resolve a GPS fix across all alignments, applying manual lock or auto-switching
   * with junction hysteresis, carriageway side classification, and off-alignment check.
   */
  function resolvePosition(lat, lon, alignments, options) {
    const opts = options || {};
    const lockMode = opts.lockMode || "auto"; // "auto" | "mainline" | "kajjansi"
    const previousAlignmentId = opts.previousAlignmentId || null;
    const medianHalfWidth = opts.medianHalfWidth ?? MEDIAN_HALF_WIDTH_M;
    const offThreshold = opts.offAlignmentThreshold ?? OFF_ALIGNMENT_THRESHOLD_M;
    const hysteresis = opts.junctionHysteresis ?? JUNCTION_HYSTERESIS_M;

    const projections = alignments.map((a) => ({
      alignment: a,
      proj: projectOntoAlignment(lat, lon, a),
    }));

    let chosen = null;

    if (lockMode !== "auto") {
      chosen = projections.find((p) => p.alignment.id === lockMode) || projections[0];
    } else {
      // Pick nearest, but keep previous alignment unless challenger is closer by > hysteresis
      projections.sort((a, b) => a.proj.distanceM - b.proj.distanceM);
      const nearest = projections[0];
      if (previousAlignmentId && nearest.alignment.id !== previousAlignmentId) {
        const prev = projections.find((p) => p.alignment.id === previousAlignmentId);
        if (prev && prev.proj.distanceM - nearest.proj.distanceM < hysteresis) {
          chosen = prev;
        } else {
          chosen = nearest;
        }
      } else {
        chosen = nearest;
      }
    }

    const { alignment, proj } = chosen;
    const offAlignment = proj.distanceM > offThreshold;

    let sideCode = "MEDIAN";
    let sideLabel = "Median / Centerline";
    let boundLabel = "Centerline";

    if (proj.signedOffsetM > medianHalfWidth) {
      sideCode = "LHS";
      sideLabel = `LHS (${alignment.lhsBound})`;
      boundLabel = alignment.lhsBound;
    } else if (proj.signedOffsetM < -medianHalfWidth) {
      sideCode = "RHS";
      sideLabel = `RHS (${alignment.rhsBound})`;
      boundLabel = alignment.rhsBound;
    }

    return {
      ...proj,
      offAlignment,
      sideCode,
      sideLabel,
      boundLabel,
      absOffsetM: Math.abs(proj.signedOffsetM),
      minCh: alignment.minCh,
      maxCh: alignment.maxCh,
      increasingLabel: alignment.increasingLabel,
      decreasingLabel: alignment.decreasingLabel,
      allProjections: projections.map((p) => ({
        id: p.alignment.id,
        distanceM: p.proj.distanceM,
        chainage: p.proj.chainage,
      })),
    };
  }

  /**
   * Compute live guidance from current chainage to a target chainage on the active alignment.
   */
  function computeTargetGuidance(currentCh, targetCh, alignment) {
    if (!Number.isFinite(currentCh) || !Number.isFinite(targetCh) || !alignment) {
      return null;
    }
    const delta = targetCh - currentCh;
    const absDelta = Math.abs(delta);
    const arrived = absDelta <= 15;

    let direction = "arrived";
    let directionText = "At target location";
    let arrow = "●";

    if (!arrived) {
      if (delta > 0) {
        direction = "increasing";
        directionText = alignment.increasingLabel || "Increasing chainage";
        arrow = "↑";
      } else {
        direction = "decreasing";
        directionText = alignment.decreasingLabel || "Decreasing chainage";
        arrow = "↓";
      }
    }

    return {
      targetCh,
      formattedTarget: formatChainage(targetCh),
      deltaM: delta,
      absDeltaM: absDelta,
      formattedDistance: formatDistance(absDelta),
      arrived,
      direction,
      directionText,
      arrow,
      outOfRange: targetCh < alignment.minCh || targetCh > alignment.maxCh,
    };
  }

  /**
   * Find nearest landmark on the same alignment for quick supervisor orientation.
   */
  function findNearestLandmark(chainage, alignmentId, landmarks) {
    const list = (landmarks || []).filter((l) => l.alignmentId === alignmentId);
    if (!list.length) return null;
    let best = list[0];
    let bestDiff = Math.abs(chainage - best.ch);
    for (let i = 1; i < list.length; i++) {
      const diff = Math.abs(chainage - list[i].ch);
      if (diff < bestDiff) {
        best = list[i];
        bestDiff = diff;
      }
    }
    const signed = chainage - best.ch;
    return {
      landmark: best,
      signedDeltaM: signed,
      absDeltaM: bestDiff,
      text:
        bestDiff < 25
          ? `At ${best.label}`
          : `${formatDistance(bestDiff)} ${signed > 0 ? "past" : "before"} ${best.label}`,
    };
  }

  /**
   * Compute a synthetic point at a given chainage and lateral offset (+LHS / -RHS) on an alignment.
   * Useful for automated unit tests and the Desk Test Simulator.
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
    // Left normal of (tx, ty) is (-ty/len, tx/len)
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
    formatChainage,
    formatDistance,
    parseChainageInput,
    projectOntoAlignment,
    resolvePosition,
    computeTargetGuidance,
    findNearestLandmark,
    pointAtChainageOffset,
  };
});
