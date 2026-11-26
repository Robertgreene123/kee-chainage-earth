/**
 * Offline Corridor Tile Cacher for KEE Chainage Earth.
 * Computes the exact minimal set of Web Mercator satellite tiles covering
 * Mainline (K0+000 -> K25+019) and Kajjansi Link (K0+000 -> K1+200),
 * and downloads them into CacheStorage (`kee-earth-tiles-v1`) for Airplane Mode use.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KEETileCacher = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const TILE_CACHE_NAME = "kee-earth-tiles-v1";
  const ESRI_TEMPLATE =
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const OSM_TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

  function latLonToTile(lat, lon, z) {
    const n = Math.pow(2, z);
    const x = Math.floor(((lon + 180) / 360) * n);
    const latRad = (lat * Math.PI) / 180;
    const y = Math.floor(
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
    );
    return { x, y };
  }

  function tileUrl(template, z, x, y) {
    return template.replace("{z}", z).replace("{x}", x).replace("{y}", y);
  }

  /**
   * Compute deduplicated corridor tile URLs for the given zoom list.
   * Uses a 1-tile lateral pad at every zoom level (3-tile-wide swath) so phone screen
   * edges left and right of the expressway stay 100% covered in satellite imagery offline.
   */
  function computeCorridorTiles(alignments, zooms, template) {
    const tpl = template || ESRI_TEMPLATE;
    const seen = new Set();
    const urls = [];

    for (const z of zooms) {
      const pad = 1;
      const stride = z <= 13 ? 25 : z <= 15 ? 10 : z === 16 ? 5 : 3;

      for (const align of alignments) {
        const pts = align.points;
        for (let i = 0; i < pts.length; i += stride) {
          const t = latLonToTile(pts[i][1], pts[i][2], z);
          for (let dx = -pad; dx <= pad; dx++) {
            for (let dy = -pad; dy <= pad; dy++) {
              const key = `${z}/${t.x + dx}/${t.y + dy}`;
              if (!seen.has(key)) {
                seen.add(key);
                urls.push(tileUrl(tpl, z, t.x + dx, t.y + dy));
              }
            }
          }
        }
        // Always include final endpoint + pad
        const last = pts[pts.length - 1];
        const lt = latLonToTile(last[1], last[2], z);
        for (let dx = -pad; dx <= pad; dx++) {
          for (let dy = -pad; dy <= pad; dy++) {
            const lkey = `${z}/${lt.x + dx}/${lt.y + dy}`;
            if (!seen.has(lkey)) {
              seen.add(lkey);
              urls.push(tileUrl(tpl, z, lt.x + dx, lt.y + dy));
            }
          }
        }
      }
    }

    return urls;
  }

  async function countCachedTiles() {
    if (typeof caches === "undefined") return 0;
    const cache = await caches.open(TILE_CACHE_NAME);
    const keys = await cache.keys();
    return keys.length;
  }

  async function clearTileCache() {
    if (typeof caches === "undefined") return;
    await caches.delete(TILE_CACHE_NAME);
  }

  /**
   * Download tile URLs concurrently into CacheStorage with progress & cancellation.
   */
  async function downloadTiles(urls, onProgress, signal) {
    if (typeof caches === "undefined") {
      throw new Error("Offline CacheStorage is not available in this browser.");
    }
    const cache = await caches.open(TILE_CACHE_NAME);
    let done = 0;
    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    const total = urls.length;
    let idx = 0;

    async function worker() {
      while (idx < total) {
        if (signal && signal.aborted) return;
        const url = urls[idx++];
        try {
          const existing = await cache.match(url);
          if (existing) {
            skipped++;
          } else {
            const resp = await fetch(url, { mode: "cors", signal });
            if (resp && resp.ok) {
              await cache.put(url, resp);
              downloaded++;
            } else {
              failed++;
            }
          }
        } catch (err) {
          if (err && err.name === "AbortError") return;
          failed++;
        }
        done++;
        if (onProgress) {
          onProgress({ done, total, downloaded, skipped, failed });
        }
      }
    }

    const concurrency = 6;
    const workers = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return { done, total, downloaded, skipped, failed, aborted: !!(signal && signal.aborted) };
  }

  return {
    TILE_CACHE_NAME,
    ESRI_TEMPLATE,
    OSM_TEMPLATE,
    latLonToTile,
    computeCorridorTiles,
    countCachedTiles,
    clearTileCache,
    downloadTiles,
  };
});
