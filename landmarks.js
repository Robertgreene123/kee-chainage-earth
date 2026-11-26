/**
 * Editable reference landmarks along the Kampala–Entebbe Expressway.
 *
 * Only verified KMZ station boundaries and the Kajjansi Junction are enabled by default.
 * To add exact Toll Plazas, Interchanges, Bridges, or Culverts later, simply uncomment
 * or append objects below using chainage in meters (e.g. K12+450 => 12450).
 */
const KEE_LANDMARKS = [
  // Mainline verified endpoints & junction
  { alignmentId: "mainline", ch: 0, label: "Busega Start", kind: "terminus" },
  { alignmentId: "mainline", ch: 5000, label: "K5", kind: "km" },
  { alignmentId: "mainline", ch: 10000, label: "K10", kind: "km" },
  { alignmentId: "mainline", ch: 11850, label: "Kajjansi Jct", kind: "junction" },
  { alignmentId: "mainline", ch: 15000, label: "K15", kind: "km" },
  { alignmentId: "mainline", ch: 20000, label: "K20", kind: "km" },
  { alignmentId: "mainline", ch: 25019, label: "Entebbe End", kind: "terminus" },

  // Kajjansi Link / Spur verified endpoints
  { alignmentId: "kajjansi", ch: 0, label: "Mainline Jct", kind: "junction" },
  { alignmentId: "kajjansi", ch: 500, label: "K0+500", kind: "km" },
  { alignmentId: "kajjansi", ch: 1000, label: "K1+000", kind: "km" },
  { alignmentId: "kajjansi", ch: 1200, label: "Link End", kind: "terminus" },

  // --- Examples (uncomment & replace with your verified site chainages) ---
  // { alignmentId: "mainline", ch: 4200, label: "Mpigi / Busega Toll Plaza", kind: "toll" },
  // { alignmentId: "mainline", ch: 18500, label: "Nkumba Bridge", kind: "structure" },
];

if (typeof module !== "undefined" && module.exports) {
  module.exports = { KEE_LANDMARKS };
}
